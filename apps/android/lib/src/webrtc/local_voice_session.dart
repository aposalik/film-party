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
  final SerialOperationQueue _senderQueue = SerialOperationQueue();
  final SerialOperationQueue _muteQueue = SerialOperationQueue();
  int _generation = 0;
  int _muteRevision = 0;
  bool _disposed = false;

  VoiceState get state => _state;
  MediaStreamTrack? get track => _localTrack;

  void bindSender(RTCRtpSender? sender) {
    if (_disposed) return;
    _sender = sender;
  }

  Future<void> enable() {
    if (_disposed || _state.enabled) return Future<void>.value();
    final pending = _enablePromise;
    if (pending != null) return pending;
    if (_sender == null) {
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
    var currentFailure = false;
    await _muteQueue.run(() async {
      if (!_isCurrent(generation) || !identical(_localTrack, track)) return;
      try {
        await setMicrophoneMute(muted, track);
      } catch (_) {
        currentFailure =
            _isCurrent(generation) &&
            identical(_localTrack, track) &&
            revision == _muteRevision;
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
    if (pending != null &&
        _state.phase == VoicePhase.off &&
        _enablePromise == null &&
        _localTrack == null) {
      return pending;
    }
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
    final cancelledGeneration = _generation;
    final generation = ++_generation;
    ++_muteRevision;
    _enablePromise = null;
    final stream = _detachLocalStream();
    _state = const VoiceState.initial();
    final cancellation = _beginCancellation(cancelledGeneration);
    final operation = _finishDispose(
      stream,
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
      await _awaitCancellation(generation);
      await _stopStream(stream);
      return;
    }

    final audioTracks = stream.getAudioTracks();
    final track = audioTracks.isEmpty ? null : audioTracks.first;
    for (final candidate in stream.getTracks()) {
      if (!identical(candidate, track)) await _stopTrack(candidate);
    }
    if (track == null) {
      final unavailableGeneration = ++_generation;
      ++_muteRevision;
      final cancellation = _beginCancellation(generation);
      await Future.wait([cancellation.$1, cancellation.$2]);
      await _stopStream(stream);
      if (_isCurrent(unavailableGeneration)) {
        _setState(
          const VoiceState(phase: VoicePhase.unavailable),
          failure: true,
        );
      }
      return;
    }
    if (!_isCurrent(generation)) {
      await _awaitCancellation(generation);
      await _stopStream(stream);
      return;
    }

    await _muteQueue.idle;
    if (!_isCurrent(generation)) {
      await _awaitCancellation(generation);
      await _stopStream(stream);
      return;
    }

    var endedDuringAttach = false;
    void ended() {
      if (!identical(_localTrack, track)) endedDuringAttach = true;
      unawaited(_handleTrackEnded(track));
    }

    track.onEnded = ended;
    final attached = await _queueSenderMutation(() async {
      final sender = _sender;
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
        ++_muteRevision;
        final cancellation = _beginCancellation(generation);
        await Future.wait([cancellation.$1, cancellation.$2]);
        await _stopStream(stream);
        if (_isCurrent(unavailableGeneration)) {
          _setState(
            const VoiceState(phase: VoicePhase.unavailable),
            failure: true,
          );
        }
      } else {
        await _awaitCancellation(generation);
        await _stopStream(stream);
      }
      return;
    }

    if (endedDuringAttach) {
      track.onEnded = null;
      final unavailableGeneration = ++_generation;
      ++_muteRevision;
      final cancellation = _beginCancellation(generation);
      await Future.wait([cancellation.$1, cancellation.$2]);
      await _stopStream(stream);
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
    try {
      await _muteQueue.run(() async {
        if (!_isCurrent(generation) || !identical(_localTrack, track)) return;
        await setMicrophoneMute(false, track);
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
    ++_muteRevision;
    _enablePromise = null;
    final stream = _detachLocalStream();
    final cancellation = _beginCancellation(cancelledGeneration);
    await Future.wait([cancellation.$1, cancellation.$2]);
    await _stopStream(stream);
    if (_isCurrent(generation)) {
      _setState(const VoiceState(phase: VoicePhase.unavailable), failure: true);
    }
  }

  Future<void> _makeUnavailable() async {
    final cancelledGeneration = _generation;
    final generation = ++_generation;
    ++_muteRevision;
    _enablePromise = null;
    final stream = _detachLocalStream();
    final cancellation = _beginCancellation(cancelledGeneration);
    await Future.wait([cancellation.$1, cancellation.$2]);
    await _stopStream(stream);
    if (_isCurrent(generation)) {
      _setState(const VoiceState(phase: VoicePhase.unavailable), failure: true);
    }
  }

  Future<void> _disableCurrent({bool forceClear = false}) async {
    if (_disposed) return;
    final cancelledGeneration = _generation;
    final generation = ++_generation;
    ++_muteRevision;
    _enablePromise = null;
    final stream = _detachLocalStream();
    final wasInactive = _state.phase == VoicePhase.off && stream == null;
    _state = const VoiceState.initial();
    final cancellation = wasInactive && !forceClear
        ? null
        : _beginCancellation(cancelledGeneration);
    if (cancellation != null) {
      await Future.wait([cancellation.$1, cancellation.$2]);
    }
    await _stopStream(stream);
    if (_isCurrent(generation)) _setState(const VoiceState.initial());
  }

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
    for (final track in stream.getTracks()) {
      await _stopTrack(track);
    }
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
    final clear = _replaceSenderTrack(null);
    _cancellationClears[cancelledGeneration] = clear;
    void finish() {
      if (identical(_cancellationClears[cancelledGeneration], clear)) {
        _cancellationClears.remove(cancelledGeneration);
      }
    }

    unawaited(clear.then((_) => finish(), onError: (_) => finish()));
    return clear;
  }

  (Future<void>, Future<void>) _beginCancellation(int cancelledGeneration) {
    final clear = _beginSenderClear(cancelledGeneration);
    final muteBarrier = _muteQueue.idle;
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

  Future<void> _awaitCancellation(int generation) => Future.wait([
    _cancellationClears[generation] ?? Future<void>.value(),
    _cancellationMuteBarriers[generation] ?? Future<void>.value(),
  ]);

  Future<void> _replaceSenderTrack(MediaStreamTrack? track) =>
      _queueSenderMutation(() async {
        final sender = _sender;
        if (sender == null) return;
        try {
          await sender.replaceTrack(track);
        } catch (_) {
          // Cleanup must continue even if the peer is already closed.
        }
      });

  Future<T> _queueSenderMutation<T>(Future<T> Function() operation) =>
      _senderQueue.run(operation);

  Future<void> _finishDispose(
    MediaStream? stream,
    Future<void> senderClear,
    Future<void> muteBarrier,
    int generation,
  ) async {
    await Future.wait([senderClear, muteBarrier]);
    await _stopStream(stream);
    if (_generation == generation) _sender = null;
  }

  bool _isCurrent(int generation) => !_disposed && _generation == generation;

  void _setState(VoiceState state, {bool failure = false}) {
    _state = state;
    if (_disposed) return;
    onState(state);
    if (failure) onFailure(WebRtcStateFailureSource.localMicrophone);
  }
}
