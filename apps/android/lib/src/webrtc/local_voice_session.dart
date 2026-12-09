import 'dart:async';

import 'package:flutter_webrtc/flutter_webrtc.dart';

import '../../models/voice_state.dart';
import 'serial_operation_queue.dart';
import 'webrtc_viewer_dependencies.dart';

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
  final void Function() onFailure;
  final Set<MediaStreamTrack> _stoppedTracks = Set<MediaStreamTrack>.identity();
  RTCRtpSender? _sender;
  MediaStream? _localStream;
  MediaStreamTrack? _localTrack;
  StreamTrackCallback? _localTrackEnded;
  VoiceState _state = const VoiceState.initial();
  Future<void>? _enablePromise;
  Future<void>? _resetPromise;
  Future<void>? _disposePromise;
  Future<void>? _cancellationClearPromise;
  Future<void>? _senderClearInFlight;
  final SerialOperationQueue _senderQueue = SerialOperationQueue();
  int _generation = 0;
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
    if (_disposed ||
        track == null ||
        (!_state.enabled) ||
        _state.muted == muted) {
      return;
    }
    final generation = _generation;
    try {
      await setMicrophoneMute(muted, track);
    } catch (_) {
      if (_isCurrent(generation) && identical(_localTrack, track)) {
        await _makeUnavailable();
      }
      return;
    }
    if (!_isCurrent(generation) || !identical(_localTrack, track)) return;
    _setState(VoiceState(phase: muted ? VoicePhase.muted : VoicePhase.live));
  }

  Future<void> disable() => _disableCurrent();

  Future<void> reset() {
    final pending = _resetPromise;
    if (pending != null) return pending;
    final operation = _disableCurrent();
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
    final generation = ++_generation;
    _enablePromise = null;
    final stream = _detachLocalStream();
    final needsClear = _state.phase != VoicePhase.off || stream != null;
    _state = const VoiceState.initial();
    final operation = _finishDispose(
      stream,
      needsClear ? _beginSenderClear() : Future<void>.value(),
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
      await _awaitCancellationClear();
      await _stopStream(stream);
      return;
    }

    final audioTracks = stream.getAudioTracks();
    final track = audioTracks.isEmpty ? null : audioTracks.first;
    for (final candidate in stream.getTracks()) {
      if (!identical(candidate, track)) await _stopTrack(candidate);
    }
    if (track == null) {
      await _stopStream(stream);
      if (_isCurrent(generation)) {
        _setState(
          const VoiceState(phase: VoicePhase.unavailable),
          failure: true,
        );
      }
      return;
    }

    var endedDuringAttach = false;
    void ended() {
      if (!identical(_localTrack, track)) endedDuringAttach = true;
      unawaited(_handleTrackEnded(track));
    }

    track.onEnded = ended;
    final attached = await _queueSenderMutation(() async {
      if (!_isCurrent(generation)) return false;
      final sender = _sender;
      if (sender == null) return false;
      try {
        await sender.replaceTrack(track);
        return true;
      } catch (_) {
        try {
          await sender.replaceTrack(null);
        } catch (_) {
          // Cleanup below still leaves local voice safely unpublished.
        }
        return false;
      }
    });

    if (!attached || !_isCurrent(generation)) {
      track.onEnded = null;
      await _awaitCancellationClear();
      await _stopStream(stream);
      if (_isCurrent(generation)) {
        _setState(
          const VoiceState(phase: VoicePhase.unavailable),
          failure: true,
        );
      }
      return;
    }

    if (endedDuringAttach) {
      track.onEnded = null;
      await _beginSenderClear();
      await _stopStream(stream);
      if (_isCurrent(generation)) {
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
    _setState(const VoiceState(phase: VoicePhase.live));
  }

  Future<void> _handleTrackEnded(MediaStreamTrack track) async {
    if (_disposed || !identical(_localTrack, track)) return;
    final generation = ++_generation;
    _enablePromise = null;
    final stream = _detachLocalStream();
    await _beginSenderClear();
    await _stopStream(stream);
    if (_isCurrent(generation)) {
      _setState(const VoiceState(phase: VoicePhase.unavailable), failure: true);
    }
  }

  Future<void> _makeUnavailable() async {
    final generation = ++_generation;
    _enablePromise = null;
    final stream = _detachLocalStream();
    await _beginSenderClear();
    await _stopStream(stream);
    if (_isCurrent(generation)) {
      _setState(const VoiceState(phase: VoicePhase.unavailable), failure: true);
    }
  }

  Future<void> _disableCurrent() async {
    if (_disposed) return;
    final generation = ++_generation;
    _enablePromise = null;
    final stream = _detachLocalStream();
    final wasInactive = _state.phase == VoicePhase.off && stream == null;
    _state = const VoiceState.initial();
    final clear = wasInactive ? null : _beginSenderClear();
    if (clear != null) await clear;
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

  Future<void> _stopStream(MediaStream? stream) async {
    if (stream == null) return;
    for (final track in stream.getTracks()) {
      await _stopTrack(track);
    }
  }

  Future<void> _stopTrack(MediaStreamTrack track) async {
    if (!_stoppedTracks.add(track)) return;
    track.onEnded = null;
    try {
      await track.stop();
    } catch (_) {
      // A stopped or platform-owned track is already safe to discard.
    }
  }

  Future<void> _beginSenderClear() {
    final pending = _senderClearInFlight;
    if (pending != null) return pending;
    final clear = _replaceSenderTrack(null);
    _senderClearInFlight = clear;
    _cancellationClearPromise = clear;
    void finish() {
      if (identical(_senderClearInFlight, clear)) {
        _senderClearInFlight = null;
      }
    }

    unawaited(clear.then((_) => finish(), onError: (_) => finish()));
    return clear;
  }

  Future<void> _awaitCancellationClear() =>
      _cancellationClearPromise ?? Future<void>.value();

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
    int generation,
  ) async {
    await senderClear;
    await _stopStream(stream);
    if (_generation == generation) _sender = null;
  }

  bool _isCurrent(int generation) => !_disposed && _generation == generation;

  void _setState(VoiceState state, {bool failure = false}) {
    _state = state;
    if (_disposed) return;
    onState(state);
    if (failure) onFailure();
  }
}
