import 'dart:async';

import 'package:flutter_webrtc/flutter_webrtc.dart';

import '../../models/voice_state.dart';
import 'serial_operation_queue.dart';
import 'webrtc_viewer_dependencies.dart';

enum WebRtcStateFailureSource { localMicrophone, hostVoicePlayback, routing }

class LocalVoiceSession {
  LocalVoiceSession({
    required this.getUserMedia,
    required this.setMicrophoneMute,
    required this.isPermissionFailure,
    required this.onState,
    required this.onFailure,
    this.cleanupTimeout = const Duration(milliseconds: 750),
  });

  static const Map<String, dynamic> microphoneConstraints = {
    'video': false,
    'audio': {
      'echoCancellation': true,
      'noiseSuppression': true,
      'autoGainControl': true,
    },
  };

  final UserMediaGetter getUserMedia;
  final MicrophoneMuteSetter setMicrophoneMute;
  final PermissionFailureClassifier isPermissionFailure;
  final void Function(VoiceState state) onState;
  final void Function(WebRtcStateFailureSource source) onFailure;
  final Duration cleanupTimeout;
  final Expando<bool> _stoppedTracks = Expando<bool>('stopped tracks');
  final Expando<Future<void>> _streamCleanup = Expando<Future<void>>(
    'stream cleanup',
  );
  RTCRtpSender? _sender;
  MediaStream? _localStream;
  MediaStreamTrack? _localTrack;
  StreamTrackCallback? _localTrackEnded;
  VoiceState _state = const VoiceState.initial();
  Future<void>? _enablePromise;
  Future<void>? _resetPromise;
  Future<void>? _disposePromise;
  final Map<int, Future<void>> _cancellationClears = {};
  final Map<int, Future<void>> _cancellationMuteBarriers = {};
  final Map<int, MediaStream> _ownedStreams = {};
  SerialOperationQueue _senderQueue = SerialOperationQueue();
  SerialOperationQueue _muteQueue = SerialOperationQueue();
  int _generation = 0;
  int _senderQueueGeneration = 0;
  int _muteQueueGeneration = 0;
  int _muteRevision = 0;
  bool _desiredMuted = false;
  bool _enabledIntent = false;
  bool _disposed = false;

  VoiceState get state => _state;
  MediaStreamTrack? get track => _localTrack;

  void bindSender(RTCRtpSender? sender) {
    if (_disposed) return;
    if (identical(_sender, sender)) return;
    _sender = sender;
    _senderQueue = SerialOperationQueue();
    ++_senderQueueGeneration;
  }

  Future<void> enable() {
    if (_disposed || _enabledIntent) return Future<void>.value();
    _enabledIntent = true;
    _desiredMuted = false;
    final pending = _enablePromise;
    if (pending != null) return pending;
    if (_sender == null) {
      _enabledIntent = false;
      _setState(const VoiceState(phase: VoicePhase.unavailable), failure: true);
      return Future<void>.value();
    }

    final generation = ++_generation;
    _setState(const VoiceState(phase: VoicePhase.requesting));
    final operation = _acquireAndAttach(generation);
    _enablePromise = operation;
    void finish() {
      if (identical(_enablePromise, operation)) _enablePromise = null;
    }

    unawaited(operation.then((_) => finish(), onError: (_) => finish()));
    return operation;
  }

  Future<void> setMuted(bool muted) async {
    final track = _localTrack;
    if (_disposed || track == null || !_state.enabled) return;
    final generation = _generation;
    final revision = ++_muteRevision;
    _desiredMuted = muted;
    final queue = _muteQueue;
    final queueGeneration = _muteQueueGeneration;
    var currentFailure = false;
    await queue.run(() async {
      if (!_isCurrent(generation) || !identical(_localTrack, track)) return;
      try {
        await setMicrophoneMute(muted, track);
      } catch (_) {
        currentFailure =
            _isCurrent(generation) &&
            identical(_localTrack, track) &&
            revision == _muteRevision;
        if (queueGeneration != _muteQueueGeneration) {
          _reapplyCurrentMuteAfterStaleCompletion();
        }
        return;
      }
      if (queueGeneration != _muteQueueGeneration) {
        _reapplyCurrentMuteAfterStaleCompletion();
        return;
      }
      if (!_isCurrent(generation) ||
          !identical(_localTrack, track) ||
          revision != _muteRevision) {
        return;
      }
      _setState(VoiceState(phase: muted ? VoicePhase.muted : VoicePhase.live));
    });
    if (currentFailure &&
        _isCurrent(generation) &&
        identical(_localTrack, track) &&
        revision == _muteRevision) {
      await _makeUnavailable();
    }
  }

  Future<void> disable() => _disableCurrent();

  Future<void> reset() {
    final pending = _resetPromise;
    if (pending != null) return pending;
    final operation = _disableCurrent(forceClear: true);
    _resetPromise = operation;
    void finish() {
      if (identical(_resetPromise, operation)) _resetPromise = null;
    }

    unawaited(operation.then((_) => finish(), onError: (_) => finish()));
    return operation;
  }

  Future<void> dispose() {
    final pending = _disposePromise;
    if (pending != null) return pending;
    _disposed = true;
    _enabledIntent = false;
    final cancelledGeneration = _generation;
    final generation = ++_generation;
    ++_muteRevision;
    _enablePromise = null;
    final stream = _detachLocalStream();
    final streams = _takeOwnedStreams(cancelledGeneration, stream);
    final cancellation = _beginCancellation(cancelledGeneration);
    final stopping = _stopStreamsSoon(streams);
    final operation = _finishDispose(
      stopping,
      cancellation.$1,
      cancellation.$2,
      generation,
    );
    _disposePromise = operation;
    return operation;
  }

  Future<void> _acquireAndAttach(int generation) async {
    late final MediaStream stream;
    try {
      stream = await getUserMedia(microphoneConstraints);
    } catch (error) {
      if (!_isCurrent(generation)) return;
      _enabledIntent = false;
      var denied = false;
      try {
        denied = isPermissionFailure(error);
      } catch (_) {
        denied = false;
      }
      _setState(
        VoiceState(phase: denied ? VoicePhase.denied : VoicePhase.unavailable),
        failure: true,
      );
      return;
    }

    if (!_isCurrent(generation)) {
      await _stopStream(stream);
      return;
    }
    _ownedStreams[generation] = stream;

    final audioTracks = stream.getAudioTracks();
    final track = audioTracks.isEmpty ? null : audioTracks.first;
    for (final candidate in stream.getTracks()) {
      if (!identical(candidate, track)) await _stopTrack(candidate);
    }
    if (track == null) {
      final unavailableGeneration = ++_generation;
      _enabledIntent = false;
      ++_muteRevision;
      final streams = _takeOwnedStreams(generation, stream);
      final cancellation = _beginCancellation(generation);
      final stopping = _stopStreamsSoon(streams);
      await Future.wait([cancellation.$1, cancellation.$2]);
      await stopping;
      if (_isCurrent(unavailableGeneration)) {
        _setState(
          const VoiceState(phase: VoicePhase.unavailable),
          failure: true,
        );
      }
      return;
    }
    if (!_isCurrent(generation)) {
      await _stopStream(stream);
      return;
    }

    await _muteQueue.idle;
    if (!_isCurrent(generation)) {
      await _stopStream(stream);
      return;
    }

    var endedDuringAttach = false;
    void ended() {
      if (!identical(_localTrack, track)) endedDuringAttach = true;
      unawaited(_handleTrackEnded(track));
    }

    track.onEnded = ended;
    final sender = _sender;
    final senderQueue = _senderQueue;
    final attached = await senderQueue.run(() async {
      if (sender == null) return false;
      try {
        await sender.replaceTrack(track);
        return true;
      } catch (_) {
        return false;
      }
    });

    if (!attached || !_isCurrent(generation)) {
      track.onEnded = null;
      if (!attached && _isCurrent(generation)) {
        final unavailableGeneration = ++_generation;
        _enabledIntent = false;
        ++_muteRevision;
        final streams = _takeOwnedStreams(generation, stream);
        final cancellation = _beginCancellation(generation);
        final stopping = _stopStreamsSoon(streams);
        await Future.wait([cancellation.$1, cancellation.$2]);
        await stopping;
        if (_isCurrent(unavailableGeneration)) {
          _setState(
            const VoiceState(phase: VoicePhase.unavailable),
            failure: true,
          );
        }
      } else {
        await _stopStream(stream);
      }
      return;
    }

    if (endedDuringAttach) {
      track.onEnded = null;
      final unavailableGeneration = ++_generation;
      _enabledIntent = false;
      ++_muteRevision;
      final streams = _takeOwnedStreams(generation, stream);
      final cancellation = _beginCancellation(generation);
      final stopping = _stopStreamsSoon(streams);
      await Future.wait([cancellation.$1, cancellation.$2]);
      await stopping;
      if (_isCurrent(unavailableGeneration)) {
        _setState(
          const VoiceState(phase: VoicePhase.unavailable),
          failure: true,
        );
      }
      return;
    }

    _localStream = stream;
    _localTrack = track;
    _localTrackEnded = ended;
    var unmuted = false;
    final muteQueue = _muteQueue;
    final muteQueueGeneration = _muteQueueGeneration;
    try {
      await muteQueue.run(() async {
        if (!_isCurrent(generation) || !identical(_localTrack, track)) return;
        await setMicrophoneMute(false, track);
        if (muteQueueGeneration != _muteQueueGeneration) {
          _reapplyCurrentMuteAfterStaleCompletion();
          return;
        }
        if (_isCurrent(generation) && identical(_localTrack, track)) {
          unmuted = true;
        }
      });
    } catch (_) {
      if (_isCurrent(generation) && identical(_localTrack, track)) {
        await _makeUnavailable();
      }
      return;
    }
    if (!_isCurrent(generation) || !identical(_localTrack, track) || !unmuted) {
      return;
    }
    _setState(const VoiceState(phase: VoicePhase.live));
  }

  Future<void> _handleTrackEnded(MediaStreamTrack track) async {
    if (_disposed || !identical(_localTrack, track)) return;
    final cancelledGeneration = _generation;
    final generation = ++_generation;
    _enabledIntent = false;
    ++_muteRevision;
    _enablePromise = null;
    final stream = _detachLocalStream();
    final streams = _takeOwnedStreams(cancelledGeneration, stream);
    final cancellation = _beginCancellation(cancelledGeneration);
    final stopping = _stopStreamsSoon(streams);
    await Future.wait([cancellation.$1, cancellation.$2]);
    await stopping;
    if (_isCurrent(generation)) {
      _setState(const VoiceState(phase: VoicePhase.unavailable), failure: true);
    }
  }

  Future<void> _makeUnavailable() async {
    final cancelledGeneration = _generation;
    final generation = ++_generation;
    _enabledIntent = false;
    ++_muteRevision;
    _enablePromise = null;
    final stream = _detachLocalStream();
    final streams = _takeOwnedStreams(cancelledGeneration, stream);
    final cancellation = _beginCancellation(cancelledGeneration);
    final stopping = _stopStreamsSoon(streams);
    await Future.wait([cancellation.$1, cancellation.$2]);
    await stopping;
    if (_isCurrent(generation)) {
      _setState(const VoiceState(phase: VoicePhase.unavailable), failure: true);
    }
  }

  Future<void> _disableCurrent({bool forceClear = false}) async {
    if (_disposed) return;
    _enabledIntent = false;
    final cancelledGeneration = _generation;
    final generation = ++_generation;
    ++_muteRevision;
    _enablePromise = null;
    final stream = _detachLocalStream();
    final streams = _takeOwnedStreams(cancelledGeneration, stream);
    final wasInactive = _state.phase == VoicePhase.off && stream == null;
    final cancellation = wasInactive && !forceClear
        ? null
        : _beginCancellation(cancelledGeneration);
    final stopping = _stopStreamsSoon(streams);
    if (cancellation != null) {
      await Future.wait([cancellation.$1, cancellation.$2]);
    }
    await stopping;
    if (_isCurrent(generation)) _setState(const VoiceState.initial());
  }

  List<MediaStream> _takeOwnedStreams(int generation, MediaStream? detached) {
    final streams = <MediaStream>[];
    final owned = _ownedStreams.remove(generation);
    if (owned != null) streams.add(owned);
    if (detached != null &&
        !streams.any((value) => identical(value, detached))) {
      streams.add(detached);
    }
    return streams;
  }

  Future<void> _stopStreamsSoon(List<MediaStream> streams) =>
      Future<void>.microtask(() async {
        for (final stream in streams) {
          await _stopStream(stream);
        }
      });

  MediaStream? _detachLocalStream() {
    final stream = _localStream;
    if (_localTrack != null && _localTrackEnded != null) {
      _localTrack!.onEnded = null;
    }
    _localStream = null;
    _localTrack = null;
    _localTrackEnded = null;
    return stream;
  }

  Future<void> _stopStream(MediaStream? stream) {
    if (stream == null) return Future<void>.value();
    final existing = _streamCleanup[stream];
    if (existing != null) return existing;
    final operation = _cleanupStream(stream);
    _streamCleanup[stream] = operation;
    return operation;
  }

  Future<void> _cleanupStream(MediaStream stream) async {
    final stopping = [
      for (final track in stream.getTracks()) _stopTrack(track),
    ];
    final disposing = _disposeStream(stream);
    await Future.wait([...stopping, disposing]);
  }

  Future<void> _disposeStream(MediaStream stream) async {
    try {
      await stream.dispose();
    } catch (_) {
      // Track shutdown already made the stream safe to discard.
    }
  }

  Future<void> _stopTrack(MediaStreamTrack track) async {
    if (_stoppedTracks[track] == true) return;
    _stoppedTracks[track] = true;
    track.onEnded = null;
    try {
      await track.stop();
    } catch (_) {
      // A stopped or platform-owned track is already safe to discard.
    }
  }

  Future<void> _beginSenderClear(int cancelledGeneration) {
    final sender = _sender;
    final queue = _senderQueue;
    final queueGeneration = _senderQueueGeneration;
    final rawClear = queue.run(() async {
      if (sender == null) return;
      try {
        await sender.replaceTrack(null);
      } catch (_) {
        // Cleanup must continue even if the peer is already closed.
      }
    });
    _senderQueue = SerialOperationQueue();
    ++_senderQueueGeneration;
    final clear = _bounded(rawClear);
    _cancellationClears[cancelledGeneration] = clear;
    void finish() {
      if (identical(_cancellationClears[cancelledGeneration], clear)) {
        _cancellationClears.remove(cancelledGeneration);
      }
    }

    unawaited(clear.then((_) => finish(), onError: (_) => finish()));
    unawaited(
      rawClear.then((_) {
        if (queueGeneration != _senderQueueGeneration) {
          _reapplyCurrentTrackAfterStaleClear(sender);
        }
      }, onError: (_) {}),
    );
    return clear;
  }

  (Future<void>, Future<void>) _beginCancellation(int cancelledGeneration) {
    final clear = _beginSenderClear(cancelledGeneration);
    final muteBarrier = _bounded(_muteQueue.idle);
    _muteQueue = SerialOperationQueue();
    ++_muteQueueGeneration;
    _cancellationMuteBarriers[cancelledGeneration] = muteBarrier;
    void finishMuteBarrier() {
      if (identical(
        _cancellationMuteBarriers[cancelledGeneration],
        muteBarrier,
      )) {
        _cancellationMuteBarriers.remove(cancelledGeneration);
      }
    }

    unawaited(
      muteBarrier.then(
        (_) => finishMuteBarrier(),
        onError: (_) => finishMuteBarrier(),
      ),
    );
    return (clear, muteBarrier);
  }

  Future<void> _bounded(Future<void> operation) async {
    try {
      await operation.timeout(cleanupTimeout);
    } on TimeoutException {
      // Native barriers are advisory; capture has its own immediate shutdown.
    } catch (_) {
      // Cleanup errors are normalized at this boundary.
    }
  }

  void _reapplyCurrentTrackAfterStaleClear(RTCRtpSender? clearedSender) {
    final sender = _sender;
    final track = _localTrack;
    final generation = _generation;
    if (_disposed ||
        sender == null ||
        !identical(sender, clearedSender) ||
        track == null ||
        !_enabledIntent) {
      return;
    }
    final queue = _senderQueue;
    unawaited(
      queue.run(() async {
        if (!_isCurrent(generation) ||
            !identical(_sender, sender) ||
            !identical(_localTrack, track)) {
          return;
        }
        try {
          await sender.replaceTrack(track);
        } catch (_) {
          // A later lifecycle operation owns any unavailable transition.
        }
      }),
    );
  }

  void _reapplyCurrentMuteAfterStaleCompletion() {
    final track = _localTrack;
    final generation = _generation;
    if (_disposed || track == null || !_enabledIntent) return;
    final desiredMuted = _desiredMuted;
    final revision = _muteRevision;
    _muteQueue = SerialOperationQueue();
    final queue = _muteQueue;
    final queueGeneration = ++_muteQueueGeneration;
    unawaited(
      queue.run(() async {
        if (!_isCurrent(generation) || !identical(_localTrack, track)) return;
        try {
          await setMicrophoneMute(desiredMuted, track);
        } catch (_) {
          return;
        }
        if (queueGeneration != _muteQueueGeneration ||
            !_isCurrent(generation) ||
            !identical(_localTrack, track) ||
            revision != _muteRevision) {
          return;
        }
        _setState(
          VoiceState(phase: desiredMuted ? VoicePhase.muted : VoicePhase.live),
        );
      }),
    );
  }

  Future<void> _finishDispose(
    Future<void> stopping,
    Future<void> senderClear,
    Future<void> muteBarrier,
    int generation,
  ) async {
    await Future.wait([senderClear, muteBarrier, stopping]);
    if (_generation == generation) {
      _state = const VoiceState.initial();
      _sender = null;
    }
  }

  bool _isCurrent(int generation) => !_disposed && _generation == generation;

  void _setState(VoiceState state, {bool failure = false}) {
    _state = state;
    if (_disposed) return;
    onState(state);
    if (failure) onFailure(WebRtcStateFailureSource.localMicrophone);
  }
}
