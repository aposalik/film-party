import 'dart:async';

import 'package:flutter_webrtc/flutter_webrtc.dart';

import '../../models/voice_state.dart';
import '../network/room_api.dart';
import '../protocol/protocol.dart';
import 'host_voice_settings.dart';
import 'local_voice_session.dart';
import 'serial_operation_queue.dart';
import 'webrtc_viewer_dependencies.dart';

export 'webrtc_viewer_dependencies.dart';
export 'local_voice_session.dart' show WebRtcStateFailureSource;

class WebRtcViewer {
  WebRtcViewer({
    ViewerPeerFactory? peerFactory,
    ViewerRendererBinding? rendererBinding,
    TrackVolumeSetter? setTrackVolume,
    UserMediaGetter? getUserMedia,
    MicrophoneMuteSetter? setMicrophoneMute,
    PermissionFailureClassifier? isPermissionFailure,
    Duration localVoiceCleanupTimeout = const Duration(milliseconds: 750),
  }) : _peerFactory = peerFactory ?? createPluginViewerPeer,
       _rendererBinding = rendererBinding ?? PluginViewerRenderer(),
       _setTrackVolume = setTrackVolume ?? Helper.setVolume {
    _localVoice = LocalVoiceSession(
      getUserMedia: getUserMedia ?? getPluginUserMedia,
      setMicrophoneMute: setMicrophoneMute ?? setPluginMicrophoneMute,
      isPermissionFailure: isPermissionFailure ?? isPluginPermissionFailure,
      cleanupTimeout: localVoiceCleanupTimeout,
      onState: (state) {
        if (!_localVoiceStates.isClosed) _localVoiceStates.add(state);
      },
      onFailure: _publishStateFailure,
    );
  }

  final ViewerPeerFactory _peerFactory;
  final ViewerRendererBinding _rendererBinding;
  final TrackVolumeSetter _setTrackVolume;
  final StreamController<String> _connectionStates =
      StreamController.broadcast();
  final StreamController<String> _iceStates = StreamController.broadcast();
  final StreamController<VoiceState> _hostVoiceStates =
      StreamController.broadcast();
  final StreamController<double> _hostVoiceVolumes =
      StreamController.broadcast();
  final StreamController<VoiceState> _localVoiceStates =
      StreamController.broadcast();
  final StreamController<WebRtcStateFailureSource> _stateFailures =
      StreamController.broadcast();
  late final LocalVoiceSession _localVoice;
  final HostVoiceSettings _hostVoiceSettings = HostVoiceSettings();
  final SerialOperationQueue _lifecycleQueue = SerialOperationQueue();
  SerialOperationQueue _signalingQueue = SerialOperationQueue();
  final SerialOperationQueue _remoteVolumeQueue = SerialOperationQueue();
  final Set<Future<void>> _hostTrackRoutes = {};
  final List<Object> _deferredLifecycleErrors = [];
  final Map<int, List<RTCIceCandidate>> _pendingRemoteIce = {};
  RTCPeerConnection? _peer;
  void Function(IcePayload ice)? onLocalIce;
  int? _remoteDescriptionGeneration;
  bool _rendererInitialized = false;
  RTCRtpTransceiver? _movieVideoTransceiver;
  RTCRtpTransceiver? _movieAudioTransceiver;
  RTCRtpTransceiver? _hostVoiceTransceiver;
  RTCRtpTransceiver? _viewerVoiceTransceiver;
  RTCRtpSender? _viewerVoiceSender;
  MediaStreamTrack? _hostVoiceTrack;
  Future<void>? _resetPromise;
  Future<void>? _disposePromise;
  int _peerGeneration = 0;
  int _hostVolumeRevision = 0;
  bool _resetting = false;
  bool _disposed = false;

  RTCVideoRenderer get renderer => _rendererBinding.view;
  Stream<String> get connectionStates => _connectionStates.stream;
  Stream<String> get iceStates => _iceStates.stream;
  Stream<VoiceState> get hostVoiceStates => _hostVoiceStates.stream;
  Stream<double> get hostVoiceVolumes => _hostVoiceVolumes.stream;
  Stream<VoiceState> get localVoiceStates => _localVoiceStates.stream;
  Stream<WebRtcStateFailureSource> get stateFailures => _stateFailures.stream;
  RTCRtpTransceiver? get movieVideoTransceiver => _movieVideoTransceiver;
  RTCRtpTransceiver? get movieAudioTransceiver => _movieAudioTransceiver;
  RTCRtpTransceiver? get hostVoiceTransceiver => _hostVoiceTransceiver;
  RTCRtpTransceiver? get viewerVoiceTransceiver => _viewerVoiceTransceiver;
  RTCRtpSender? get viewerVoiceSender => _viewerVoiceSender;
  MediaStreamTrack? get hostVoiceTrack => _hostVoiceTrack;
  VoiceState get hostVoiceState => _hostVoiceSettings.state;
  VoiceState get localVoiceState => _localVoice.state;
  double get selectedHostVoiceVolume => _hostVoiceSettings.selectedVolume;
  double get effectiveHostVoiceVolume => _hostVoiceSettings.effectiveVolume;

  Future<void> initialize(List<IceServerConfig> turnServers) {
    if (_disposed) {
      return Future<void>.error(StateError('WebRTC viewer is disposed'));
    }
    final generation = ++_peerGeneration;
    _invalidateSignalingState();
    ++_hostVolumeRevision;
    _resetting = true;
    return _lifecycleQueue.run(
      () => _initializeLifecycle(generation, turnServers),
    );
  }

  Future<void> _initializeLifecycle(
    int generation,
    List<IceServerConfig> turnServers,
  ) async {
    final teardownErrors = await _teardownOwnedPeer();
    if (teardownErrors.isNotEmpty) {
      _publishStateFailure(WebRtcStateFailureSource.routing);
      if (_isLifecycleGenerationCurrent(generation)) _resetting = false;
      throw StateError('WebRTC cleanup failed');
    }
    if (!_isLifecycleGenerationCurrent(generation)) return;

    if (!_rendererInitialized) {
      try {
        await _rendererBinding.initialize();
        _rendererInitialized = true;
      } catch (_) {
        if (_isLifecycleGenerationCurrent(generation)) _resetting = false;
        _publishStateFailure(WebRtcStateFailureSource.routing);
        throw StateError('WebRTC initialization failed');
      }
      if (!_isLifecycleGenerationCurrent(generation)) return;
    }

    final iceServers = <Map<String, dynamic>>[
      const {'urls': 'stun:stun.l.google.com:19302'},
      ...turnServers.map((server) => server.toWebRtc()),
    ];
    RTCPeerConnection? provisionalPeer;
    var provisionalCleaned = false;
    try {
      provisionalPeer = await _peerFactory(
        {'iceServers': iceServers, 'sdpSemantics': 'unified-plan'},
        {
          'mandatory': <String, dynamic>{},
          'optional': <Map<String, dynamic>>[],
        },
      );
      final peer = provisionalPeer;
      Future<bool> cleanIfStale() async {
        if (_isLifecycleGenerationCurrent(generation)) return false;
        final errors = await _cleanupPeer(peer);
        provisionalCleaned = true;
        _recordDeferredLifecycleErrors(errors);
        if (errors.isNotEmpty) {
          throw StateError('WebRTC provisional cleanup failed');
        }
        return true;
      }

      if (await cleanIfStale()) return;
      final movieVideo = await peer.addTransceiver(
        kind: RTCRtpMediaType.RTCRtpMediaTypeVideo,
        init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
      );
      if (await cleanIfStale()) return;
      final movieAudio = await peer.addTransceiver(
        kind: RTCRtpMediaType.RTCRtpMediaTypeAudio,
        init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
      );
      if (await cleanIfStale()) return;
      final hostVoice = await peer.addTransceiver(
        kind: RTCRtpMediaType.RTCRtpMediaTypeAudio,
        init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
      );
      if (await cleanIfStale()) return;
      final viewerVoice = await peer.addTransceiver(
        kind: RTCRtpMediaType.RTCRtpMediaTypeAudio,
        init: RTCRtpTransceiverInit(direction: TransceiverDirection.SendOnly),
      );
      if (await cleanIfStale()) return;

      _installPeerCallbacks(peer, generation);
      _peer = peer;
      _movieVideoTransceiver = movieVideo;
      _movieAudioTransceiver = movieAudio;
      _hostVoiceTransceiver = hostVoice;
      _viewerVoiceTransceiver = viewerVoice;
      _viewerVoiceSender = viewerVoice.sender;
      _localVoice.bindSender(_viewerVoiceSender);
      _resetting = false;
    } catch (_) {
      if (provisionalPeer != null && !provisionalCleaned) {
        if (identical(_peer, provisionalPeer)) {
          _peer = null;
          _movieVideoTransceiver = null;
          _movieAudioTransceiver = null;
          _hostVoiceTransceiver = null;
          _viewerVoiceTransceiver = null;
          _viewerVoiceSender = null;
          _localVoice.bindSender(null);
        }
        final cleanupErrors = await _cleanupPeer(provisionalPeer);
        _recordDeferredLifecycleErrors(cleanupErrors);
      }
      if (_isLifecycleGenerationCurrent(generation)) _resetting = false;
      _publishStateFailure(WebRtcStateFailureSource.routing);
      throw StateError('WebRTC initialization failed');
    }
  }

  void _installPeerCallbacks(RTCPeerConnection peer, int generation) {
    peer.onIceCandidate = (candidate) {
      if (!_ownsPeer(peer, generation)) return;
      final value = candidate.candidate;
      if (value == null || value.isEmpty) return;
      onLocalIce?.call(
        IcePayload(
          candidate: value,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
        ),
      );
    };
    peer.onTrack = (event) {
      unawaited(_routeTrack(event, peer, generation));
    };
    peer.onConnectionState = (state) {
      if (!_ownsPeer(peer, generation) || _connectionStates.isClosed) return;
      _connectionStates.add(state.name);
    };
    peer.onIceConnectionState = (state) {
      if (!_ownsPeer(peer, generation) || _iceStates.isClosed) return;
      _iceStates.add(state.name);
    };
  }

  Future<void> _routeTrack(
    RTCTrackEvent event,
    RTCPeerConnection peer,
    int generation,
  ) async {
    final operation = _handleTrack(event, peer, generation);
    _hostTrackRoutes.add(operation);
    try {
      await operation;
    } catch (_) {
      if (_ownsPeer(peer, generation) && !_stateFailures.isClosed) {
        _publishStateFailure(WebRtcStateFailureSource.routing);
      }
    } finally {
      _hostTrackRoutes.remove(operation);
    }
  }

  Future<void> _handleTrack(
    RTCTrackEvent event,
    RTCPeerConnection peer,
    int generation,
  ) async {
    if (!_ownsPeer(peer, generation)) return;
    if (_matches(event, _movieVideoTransceiver)) {
      if (event.track.kind == 'video' && event.streams.isNotEmpty) {
        _rendererBinding.setStream(event.streams.first);
      }
      return;
    }
    if (!_matches(event, _hostVoiceTransceiver) ||
        event.track.kind != 'audio') {
      return;
    }
    await _replaceHostVoiceTrack(event.track, peer, generation);
  }

  bool _matches(RTCTrackEvent event, RTCRtpTransceiver? reserved) {
    if (reserved == null) return false;
    final eventIdentity = _nonEmpty(event.transceiver?.transceiverId);
    final reservedIdentity = _nonEmpty(reserved.transceiverId);
    if (eventIdentity != null && reservedIdentity != null) {
      return eventIdentity == reservedIdentity;
    }
    final eventReceiver = _nonEmpty(event.receiver?.receiverId);
    final reservedReceiver = _nonEmpty(reserved.receiver.receiverId);
    return eventReceiver != null && eventReceiver == reservedReceiver;
  }

  Future<void> _replaceHostVoiceTrack(
    MediaStreamTrack track,
    RTCPeerConnection peer,
    int generation,
  ) async {
    if (!_ownsPeer(peer, generation)) {
      await _queueHostVoiceVolume(track, 0.0);
      return;
    }
    ++_hostVolumeRevision;
    final oldTrack = _hostVoiceTrack;
    if (identical(oldTrack, track)) {
      final revision = ++_hostVolumeRevision;
      await _queueHostVoiceVolume(
        track,
        effectiveHostVoiceVolume,
        generation: generation,
        revision: revision,
        reportFailure: true,
      );
      if (!_ownsPeer(peer, generation)) {
        await _queueHostVoiceVolume(track, 0.0);
      }
      return;
    }
    if (oldTrack != null) {
      oldTrack.onEnded = null;
      await _queueHostVoiceVolume(oldTrack, 0.0);
      if (!_ownsPeer(peer, generation)) {
        await _queueHostVoiceVolume(track, 0.0);
        return;
      }
    }
    if (!_ownsPeer(peer, generation)) {
      await _queueHostVoiceVolume(track, 0.0);
      return;
    }
    _hostVoiceTrack = track;
    track.onEnded = () {
      if (!_ownsPeer(peer, generation) || !identical(_hostVoiceTrack, track)) {
        return;
      }
      ++_hostVolumeRevision;
      _hostVoiceTrack = null;
      _setHostVoiceState(const VoiceState(phase: VoicePhase.unavailable));
    };
    final revision = ++_hostVolumeRevision;
    await _queueHostVoiceVolume(
      track,
      effectiveHostVoiceVolume,
      generation: generation,
      revision: revision,
      reportFailure: true,
    );
    if (!_ownsPeer(peer, generation)) {
      if (identical(_hostVoiceTrack, track)) _hostVoiceTrack = null;
      track.onEnded = null;
      await _queueHostVoiceVolume(track, 0.0);
    }
  }

  Future<void> enableMicrophone() =>
      _disposed || _resetting ? Future<void>.value() : _localVoice.enable();

  Future<void> setMicrophoneMuted(bool muted) => _disposed || _resetting
      ? Future<void>.value()
      : _localVoice.setMuted(muted);

  Future<void> disableMicrophone() =>
      _disposed || _resetting ? Future<void>.value() : _localVoice.disable();

  Future<void> applyHostVoiceState(VoiceState state) async {
    if (_disposed || _resetting) return;
    _setHostVoiceState(state);
    final track = _hostVoiceTrack;
    final revision = ++_hostVolumeRevision;
    if (track == null) return;
    await _queueHostVoiceVolume(
      track,
      effectiveHostVoiceVolume,
      generation: _peerGeneration,
      revision: revision,
      reportFailure: true,
    );
  }

  Future<void> setHostVoiceVolume(num volume) async {
    if (_disposed || _resetting) return;
    _hostVoiceSettings.selectVolume(volume);
    if (!_hostVoiceVolumes.isClosed) {
      _hostVoiceVolumes.add(_hostVoiceSettings.selectedVolume);
    }
    final track = _hostVoiceTrack;
    final revision = ++_hostVolumeRevision;
    if (track == null) return;
    await _queueHostVoiceVolume(
      track,
      effectiveHostVoiceVolume,
      generation: _peerGeneration,
      revision: revision,
      reportFailure: true,
    );
  }

  void _setHostVoiceState(VoiceState state) {
    _hostVoiceSettings.applyState(state);
    if (!_hostVoiceStates.isClosed) _hostVoiceStates.add(state);
  }

  Future<void> _queueHostVoiceVolume(
    MediaStreamTrack track,
    double volume, {
    int? generation,
    int? revision,
    bool reportFailure = false,
  }) {
    return _remoteVolumeQueue.run(() async {
      try {
        await _setTrackVolume(volume, track);
      } catch (_) {
        if (reportFailure &&
            generation != null &&
            revision != null &&
            _ownsHostVolumeRequest(track, generation, revision)) {
          _setHostVoiceState(const VoiceState(phase: VoicePhase.unavailable));
          _publishStateFailure(WebRtcStateFailureSource.hostVoicePlayback);
        }
      }
    });
  }

  bool _ownsHostVolumeRequest(
    MediaStreamTrack track,
    int generation,
    int revision,
  ) =>
      !_disposed &&
      !_resetting &&
      _peerGeneration == generation &&
      _hostVolumeRevision == revision &&
      identical(_hostVoiceTrack, track);

  void _publishStateFailure(WebRtcStateFailureSource source) {
    if (!_stateFailures.isClosed) _stateFailures.add(source);
  }

  Future<String> acceptOffer(String sdp) {
    try {
      final peer = _requirePeer();
      final generation = _peerGeneration;
      final queue = _signalingQueue;
      return queue.run(() => _acceptOffer(peer, generation, sdp));
    } catch (_) {
      return Future<String>.error(StateError('WebRTC signaling unavailable'));
    }
  }

  Future<String> _acceptOffer(
    RTCPeerConnection peer,
    int generation,
    String sdp,
  ) async {
    try {
      _ensureSignalingOwner(peer, generation);
      await peer.setRemoteDescription(RTCSessionDescription(sdp, 'offer'));
      _ensureSignalingOwner(peer, generation);
      _remoteDescriptionGeneration = generation;

      final pending = _pendingRemoteIce[generation];
      if (pending != null) {
        for (final candidate in List<RTCIceCandidate>.of(pending)) {
          await peer.addCandidate(candidate);
          _ensureSignalingOwner(peer, generation);
        }
        if (identical(_pendingRemoteIce[generation], pending)) {
          _pendingRemoteIce.remove(generation);
        }
      }

      final answer = await peer.createAnswer();
      _ensureSignalingOwner(peer, generation);
      await peer.setLocalDescription(answer);
      _ensureSignalingOwner(peer, generation);
      final answerSdp = answer.sdp;
      if (answerSdp == null || answerSdp.isEmpty) {
        throw StateError('WebRTC answer SDP is empty');
      }
      return answerSdp;
    } catch (_) {
      throw StateError('WebRTC signaling failed');
    }
  }

  Future<void> addRemoteIce(IcePayload ice) {
    try {
      final peer = _requirePeer();
      final generation = _peerGeneration;
      final queue = _signalingQueue;
      final candidate = RTCIceCandidate(
        ice.candidate,
        ice.sdpMid,
        ice.sdpMLineIndex,
      );
      return queue.run(() => _addRemoteIce(peer, generation, candidate));
    } catch (_) {
      return Future<void>.error(StateError('WebRTC signaling unavailable'));
    }
  }

  Future<void> _addRemoteIce(
    RTCPeerConnection peer,
    int generation,
    RTCIceCandidate candidate,
  ) async {
    try {
      _ensureSignalingOwner(peer, generation);
      if (_remoteDescriptionGeneration != generation) {
        _pendingRemoteIce.putIfAbsent(generation, () => []).add(candidate);
        return;
      }
      await peer.addCandidate(candidate);
      _ensureSignalingOwner(peer, generation);
    } catch (_) {
      throw StateError('WebRTC signaling failed');
    }
  }

  void _ensureSignalingOwner(RTCPeerConnection peer, int generation) {
    if (!_ownsPeer(peer, generation)) {
      throw StateError('WebRTC viewer session changed');
    }
  }

  void _invalidateSignalingState() {
    _signalingQueue = SerialOperationQueue();
    _remoteDescriptionGeneration = null;
    _pendingRemoteIce.clear();
  }

  RTCPeerConnection _requirePeer() {
    final peer = _peer;
    if (peer == null || _disposed || _resetting) {
      throw StateError('WebRTC viewer is not initialized');
    }
    return peer;
  }

  Future<void> resetSession() {
    if (_disposed) return _disposePromise ?? Future<void>.value();
    final generation = ++_peerGeneration;
    _invalidateSignalingState();
    ++_hostVolumeRevision;
    _resetting = true;
    final operation = _lifecycleQueue.run(() async {
      final errors = await _teardownOwnedPeer();
      if (_isLifecycleGenerationCurrent(generation)) _resetting = false;
      if (errors.isNotEmpty) {
        _publishStateFailure(WebRtcStateFailureSource.routing);
        throw StateError('WebRTC cleanup failed');
      }
    });
    _resetPromise = operation;
    void finish() {
      if (identical(_resetPromise, operation)) _resetPromise = null;
    }

    unawaited(operation.then((_) => finish(), onError: (_) => finish()));
    return operation;
  }

  Future<List<Object>> _teardownOwnedPeer() async {
    final errors = <Object>[..._deferredLifecycleErrors];
    _deferredLifecycleErrors.clear();
    onLocalIce = null;

    final peer = _peer;
    final hostTrack = _hostVoiceTrack;
    final routes = _hostTrackRoutes.toList(growable: false);
    _peer = null;
    _hostVoiceTrack = null;
    _movieVideoTransceiver = null;
    _movieAudioTransceiver = null;
    _hostVoiceTransceiver = null;
    _viewerVoiceTransceiver = null;
    _viewerVoiceSender = null;
    if (hostTrack != null) hostTrack.onEnded = null;
    if (peer != null) errors.addAll(_detachPeerCallbacks(peer));

    _hostVoiceSettings.reset();
    if (!_hostVoiceStates.isClosed) {
      _hostVoiceStates.add(_hostVoiceSettings.state);
    }
    if (!_hostVoiceVolumes.isClosed) {
      _hostVoiceVolumes.add(_hostVoiceSettings.selectedVolume);
    }

    try {
      await _localVoice.reset();
    } catch (error) {
      errors.add(error);
    }
    for (final route in routes) {
      try {
        await route;
      } catch (error) {
        errors.add(error);
      }
    }
    if (hostTrack != null) {
      await _queueHostVoiceVolume(hostTrack, 0.0);
    } else {
      await _remoteVolumeQueue.idle;
    }
    _localVoice.bindSender(null);

    if (_rendererInitialized) {
      try {
        _rendererBinding.setStream(null);
      } catch (error) {
        errors.add(error);
      }
    }
    if (peer != null) {
      try {
        await peer.close();
      } catch (error) {
        errors.add(error);
      }
      try {
        await peer.dispose();
      } catch (error) {
        errors.add(error);
      }
    }
    return errors;
  }

  List<Object> _detachPeerCallbacks(RTCPeerConnection peer) {
    final errors = <Object>[];
    try {
      peer.onIceCandidate = null;
    } catch (error) {
      errors.add(error);
    }
    try {
      peer.onTrack = null;
    } catch (error) {
      errors.add(error);
    }
    try {
      peer.onConnectionState = null;
    } catch (error) {
      errors.add(error);
    }
    try {
      peer.onIceConnectionState = null;
    } catch (error) {
      errors.add(error);
    }
    return errors;
  }

  Future<List<Object>> _cleanupPeer(RTCPeerConnection peer) async {
    final errors = _detachPeerCallbacks(peer);
    try {
      await peer.close();
    } catch (error) {
      errors.add(error);
    }
    try {
      await peer.dispose();
    } catch (error) {
      errors.add(error);
    }
    return errors;
  }

  void _recordDeferredLifecycleErrors(List<Object> errors) {
    if (errors.isEmpty) return;
    _deferredLifecycleErrors.addAll(errors);
    _publishStateFailure(WebRtcStateFailureSource.routing);
  }

  bool _isLifecycleGenerationCurrent(int generation) =>
      !_disposed && _peerGeneration == generation;

  bool _ownsPeer(RTCPeerConnection peer, int generation) =>
      !_disposed &&
      !_resetting &&
      _peerGeneration == generation &&
      identical(_peer, peer);

  String? _nonEmpty(String? value) =>
      value == null || value.isEmpty ? null : value;

  Future<void> dispose() {
    final pending = _disposePromise;
    if (pending != null) return pending;
    _disposed = true;
    ++_peerGeneration;
    _invalidateSignalingState();
    ++_hostVolumeRevision;
    _resetting = true;
    final operation = _lifecycleQueue.run(_disposeLifecycle);
    _disposePromise = operation;
    return operation;
  }

  Future<void> _disposeLifecycle() async {
    final errors = await _teardownOwnedPeer();
    try {
      await _localVoice.dispose();
    } catch (error) {
      errors.add(error);
    }
    if (_rendererInitialized) {
      try {
        await _rendererBinding.dispose();
      } catch (error) {
        errors.add(error);
      }
    }
    _rendererInitialized = false;
    if (errors.isNotEmpty) {
      _publishStateFailure(WebRtcStateFailureSource.routing);
    }

    await _closeController(_connectionStates, errors);
    await _closeController(_iceStates, errors);
    await _closeController(_hostVoiceStates, errors);
    await _closeController(_hostVoiceVolumes, errors);
    await _closeController(_localVoiceStates, errors);
    await _closeController(_stateFailures, errors);
    if (errors.isNotEmpty) throw StateError('WebRTC disposal failed');
  }

  Future<void> _closeController<T>(
    StreamController<T> controller,
    List<Object> errors,
  ) async {
    if (controller.isClosed) return;
    try {
      await controller.close();
    } catch (error) {
      errors.add(error);
    }
  }
}
