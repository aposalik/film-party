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

class WebRtcViewer {
  WebRtcViewer({
    ViewerPeerFactory? peerFactory,
    ViewerRendererBinding? rendererBinding,
    TrackVolumeSetter? setTrackVolume,
    UserMediaGetter? getUserMedia,
    MicrophoneMuteSetter? setMicrophoneMute,
    PermissionFailureClassifier? isPermissionFailure,
  }) : _peerFactory = peerFactory ?? createPluginViewerPeer,
       _rendererBinding = rendererBinding ?? PluginViewerRenderer(),
       _setTrackVolume = setTrackVolume ?? Helper.setVolume {
    _localVoice = LocalVoiceSession(
      getUserMedia: getUserMedia ?? getPluginUserMedia,
      setMicrophoneMute: setMicrophoneMute ?? setPluginMicrophoneMute,
      isPermissionFailure: isPermissionFailure ?? isPluginPermissionFailure,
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
  final StreamController<void> _stateFailures = StreamController.broadcast();
  late final LocalVoiceSession _localVoice;
  RTCPeerConnection? _peer;
  void Function(IcePayload ice)? onLocalIce;
  final List<RTCIceCandidate> _pendingRemoteIce = [];
  bool _remoteDescriptionSet = false;
  bool _rendererInitialized = false;
  RTCRtpTransceiver? _movieVideoTransceiver;
  RTCRtpTransceiver? _movieAudioTransceiver;
  RTCRtpTransceiver? _hostVoiceTransceiver;
  RTCRtpTransceiver? _viewerVoiceTransceiver;
  RTCRtpSender? _viewerVoiceSender;
  MediaStreamTrack? _hostVoiceTrack;
  final HostVoiceSettings _hostVoiceSettings = HostVoiceSettings();
  final SerialOperationQueue _remoteVolumeQueue = SerialOperationQueue();
  final Set<Future<void>> _hostTrackRoutes = {};
  Future<void>? _resetPromise;
  Future<void>? _disposePromise;
  int _peerGeneration = 0;
  bool _resetting = false;
  bool _disposed = false;

  RTCVideoRenderer get renderer => _rendererBinding.view;
  Stream<String> get connectionStates => _connectionStates.stream;
  Stream<String> get iceStates => _iceStates.stream;
  Stream<VoiceState> get hostVoiceStates => _hostVoiceStates.stream;
  Stream<double> get hostVoiceVolumes => _hostVoiceVolumes.stream;
  Stream<VoiceState> get localVoiceStates => _localVoiceStates.stream;
  Stream<void> get stateFailures => _stateFailures.stream;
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

  Future<void> initialize(List<IceServerConfig> turnServers) async {
    if (_disposed) throw StateError('WebRTC viewer is disposed');
    await resetSession();
    final peerGeneration = ++_peerGeneration;
    if (!_rendererInitialized) {
      await _rendererBinding.initialize();
      _rendererInitialized = true;
    }
    final iceServers = <Map<String, dynamic>>[
      const {'urls': 'stun:stun.l.google.com:19302'},
      ...turnServers.map((server) => server.toWebRtc()),
    ];
    final peer = await _peerFactory(
      {'iceServers': iceServers, 'sdpSemantics': 'unified-plan'},
      {'mandatory': <String, dynamic>{}, 'optional': <Map<String, dynamic>>[]},
    );
    _peer = peer;
    _movieVideoTransceiver = await peer.addTransceiver(
      kind: RTCRtpMediaType.RTCRtpMediaTypeVideo,
      init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
    );
    _movieAudioTransceiver = await peer.addTransceiver(
      kind: RTCRtpMediaType.RTCRtpMediaTypeAudio,
      init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
    );
    _hostVoiceTransceiver = await peer.addTransceiver(
      kind: RTCRtpMediaType.RTCRtpMediaTypeAudio,
      init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
    );
    _viewerVoiceTransceiver = await peer.addTransceiver(
      kind: RTCRtpMediaType.RTCRtpMediaTypeAudio,
      init: RTCRtpTransceiverInit(direction: TransceiverDirection.SendOnly),
    );
    _viewerVoiceSender = _viewerVoiceTransceiver!.sender;
    _localVoice.bindSender(_viewerVoiceSender);
    peer.onIceCandidate = (candidate) {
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
    peer.onTrack = (event) => _routeTrack(event, peerGeneration);
    peer.onConnectionState = (state) => _connectionStates.add(state.name);
    peer.onIceConnectionState = (state) => _iceStates.add(state.name);
  }

  Future<void> _routeTrack(RTCTrackEvent event, int generation) async {
    final operation = _handleTrack(event, generation);
    _hostTrackRoutes.add(operation);
    try {
      await operation;
    } finally {
      _hostTrackRoutes.remove(operation);
    }
  }

  Future<void> _handleTrack(RTCTrackEvent event, int generation) async {
    if (!_isPeerGenerationCurrent(generation)) return;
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
    await _replaceHostVoiceTrack(event.track, generation);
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
    int generation,
  ) async {
    if (!_isPeerGenerationCurrent(generation)) {
      await _queueHostVoiceVolume(track, 0.0);
      return;
    }
    final oldTrack = _hostVoiceTrack;
    if (identical(oldTrack, track)) {
      await _queueHostVoiceVolume(track, effectiveHostVoiceVolume);
      if (!_isPeerGenerationCurrent(generation)) {
        await _queueHostVoiceVolume(track, 0.0);
      }
      return;
    }
    if (oldTrack != null) {
      oldTrack.onEnded = null;
      await _queueHostVoiceVolume(oldTrack, 0.0);
      if (!_isPeerGenerationCurrent(generation)) {
        await _queueHostVoiceVolume(track, 0.0);
        return;
      }
    }
    if (!_isPeerGenerationCurrent(generation)) {
      await _queueHostVoiceVolume(track, 0.0);
      return;
    }
    _hostVoiceTrack = track;
    track.onEnded = () {
      if (!_isPeerGenerationCurrent(generation) ||
          !identical(_hostVoiceTrack, track)) {
        return;
      }
      _hostVoiceTrack = null;
      _setHostVoiceState(const VoiceState(phase: VoicePhase.unavailable));
    };
    await _queueHostVoiceVolume(track, effectiveHostVoiceVolume);
    if (!_isPeerGenerationCurrent(generation)) {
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
    await _applyHostVoiceVolume();
  }

  Future<void> setHostVoiceVolume(num volume) async {
    if (_disposed || _resetting) return;
    _hostVoiceSettings.selectVolume(volume);
    if (!_hostVoiceVolumes.isClosed) {
      _hostVoiceVolumes.add(_hostVoiceSettings.selectedVolume);
    }
    await _applyHostVoiceVolume();
  }

  void _setHostVoiceState(VoiceState state) {
    _hostVoiceSettings.applyState(state);
    if (!_hostVoiceStates.isClosed) _hostVoiceStates.add(state);
  }

  Future<void> _applyHostVoiceVolume() {
    final track = _hostVoiceTrack;
    if (track == null) return Future<void>.value();
    return _queueHostVoiceVolume(track, effectiveHostVoiceVolume);
  }

  Future<void> _queueHostVoiceVolume(MediaStreamTrack track, double volume) {
    return _remoteVolumeQueue.run(() async {
      try {
        await _setTrackVolume(volume, track);
      } catch (_) {
        if (!_resetting && !_disposed) {
          _setHostVoiceState(const VoiceState(phase: VoicePhase.unavailable));
        }
        _publishStateFailure();
      }
    });
  }

  void _publishStateFailure() {
    if (!_stateFailures.isClosed) _stateFailures.add(null);
  }

  Future<String> acceptOffer(String sdp) async {
    final peer = _requirePeer();
    await peer.setRemoteDescription(RTCSessionDescription(sdp, 'offer'));
    _remoteDescriptionSet = true;
    for (final candidate in _pendingRemoteIce) {
      await peer.addCandidate(candidate);
    }
    _pendingRemoteIce.clear();
    final answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    final answerSdp = answer.sdp;
    if (answerSdp == null || answerSdp.isEmpty) {
      throw StateError('WebRTC answer SDP is empty');
    }
    return answerSdp;
  }

  Future<void> addRemoteIce(IcePayload ice) async {
    final candidate = RTCIceCandidate(
      ice.candidate,
      ice.sdpMid,
      ice.sdpMLineIndex,
    );
    if (!_remoteDescriptionSet) {
      _pendingRemoteIce.add(candidate);
      return;
    }
    await _requirePeer().addCandidate(candidate);
  }

  RTCPeerConnection _requirePeer() {
    final peer = _peer;
    if (peer == null) throw StateError('WebRTC viewer is not initialized');
    return peer;
  }

  Future<void> resetSession() {
    final pending = _resetPromise;
    if (pending != null) return pending;
    _resetting = true;
    ++_peerGeneration;
    final routes = _hostTrackRoutes.toList(growable: false);
    final operation = _resetSession(routes);
    _resetPromise = operation;
    void finish() {
      if (identical(_resetPromise, operation)) {
        _resetPromise = null;
        _resetting = false;
      }
    }

    unawaited(operation.then((_) => finish(), onError: (_) => finish()));
    return operation;
  }

  Future<void> _resetSession(List<Future<void>> staleRoutes) async {
    onLocalIce = null;
    _peer?.onTrack = null;
    _pendingRemoteIce.clear();
    _remoteDescriptionSet = false;
    final hostVoiceTrack = _hostVoiceTrack;
    _hostVoiceTrack = null;
    if (hostVoiceTrack != null) hostVoiceTrack.onEnded = null;
    _hostVoiceTransceiver = null;
    _movieVideoTransceiver = null;
    _movieAudioTransceiver = null;
    _hostVoiceSettings.reset();
    if (!_hostVoiceStates.isClosed) {
      _hostVoiceStates.add(_hostVoiceSettings.state);
    }
    if (!_hostVoiceVolumes.isClosed) {
      _hostVoiceVolumes.add(_hostVoiceSettings.selectedVolume);
    }
    await _localVoice.reset();
    for (final route in staleRoutes) {
      try {
        await route;
      } catch (_) {
        _publishStateFailure();
      }
    }
    _localVoice.bindSender(null);
    _viewerVoiceSender = null;
    _viewerVoiceTransceiver = null;
    if (hostVoiceTrack != null) {
      await _queueHostVoiceVolume(hostVoiceTrack, 0.0);
    } else {
      await _remoteVolumeQueue.idle;
    }
    if (_rendererInitialized) _rendererBinding.setStream(null);
    final peer = _peer;
    _peer = null;
    if (peer != null) {
      await peer.close();
      await peer.dispose();
    }
  }

  bool _isPeerGenerationCurrent(int generation) =>
      !_disposed && !_resetting && _peerGeneration == generation;

  String? _nonEmpty(String? value) =>
      value == null || value.isEmpty ? null : value;

  Future<void> dispose() {
    final pending = _disposePromise;
    if (pending != null) return pending;
    _disposed = true;
    final operation = _dispose();
    _disposePromise = operation;
    return operation;
  }

  Future<void> _dispose() async {
    await resetSession();
    await _localVoice.dispose();
    if (_rendererInitialized) await _rendererBinding.dispose();
    _rendererInitialized = false;
    await _connectionStates.close();
    await _iceStates.close();
    await _hostVoiceStates.close();
    await _hostVoiceVolumes.close();
    await _localVoiceStates.close();
    await _stateFailures.close();
  }
}
