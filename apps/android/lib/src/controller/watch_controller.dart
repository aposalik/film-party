import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:uuid/uuid.dart';
import 'package:wakelock_plus/wakelock_plus.dart';

import '../../models/voice_state.dart';
import '../invite/invite_parser.dart';
import '../network/control_client.dart';
import '../network/room_api.dart';
import '../protocol/protocol.dart';
import '../webrtc/webrtc_viewer.dart';

enum WatchPhase { idle, joining, connecting, watching, ended, error }

class WatchController extends ChangeNotifier {
  WatchController({
    RoomApi? api,
    ControlClient? control,
    WebRtcViewer? viewer,
    Uuid? uuid,
    Future<void> Function()? enableWakelock,
    Future<void> Function()? disableWakelock,
  }) : _api = api ?? RoomApi(),
       _control = control ?? ControlClient(),
       viewer = viewer ?? WebRtcViewer(),
       _uuid = uuid ?? const Uuid(),
       _enableWakelock = enableWakelock ?? WakelockPlus.enable,
       _disableWakelock = disableWakelock ?? WakelockPlus.disable;

  final RoomApi _api;
  final ControlClient _control;
  final Uuid _uuid;
  final Future<void> Function() _enableWakelock;
  final Future<void> Function() _disableWakelock;
  final WebRtcViewer viewer;

  StreamSubscription<ServerEvent>? _controlSubscription;
  StreamSubscription<String>? _connectionSubscription;
  StreamSubscription<String>? _iceSubscription;
  StreamSubscription<VoiceState>? _localVoiceSubscription;
  StreamSubscription<VoiceState>? _hostVoiceSubscription;
  StreamSubscription<double>? _hostVolumeSubscription;
  StreamSubscription<WebRtcStateFailureSource>? _voiceFailureSubscription;
  InviteDetails? _lastInvite;
  Uri? _backend;
  String? _roomId;
  String? _viewerToken;
  _SessionAttempt? _attempt;
  _SessionAttempt? _desiredWakelockOwner;
  _SessionAttempt? _actualWakelockOwner;
  Future<void> _wakelockTail = Future<void>.value();
  bool _wakelockEnabled = false;
  Future<void> _cleanupTail = Future<void>.value();
  int _nextAttemptId = 0;
  int _cleanupRevision = 0;
  int _hostVoiceRevision = 0;
  int _hostVolumeCommandRevision = 0;
  bool _disposed = false;
  bool _authenticated = false;
  ({bool enabled, bool muted})? _lastPublishedVoice;
  VoiceState _localVoiceState = const VoiceState.initial();
  VoiceState _remoteHostVoiceState = const VoiceState.initial();
  VoiceState _hostVoiceState = const VoiceState.initial();
  VoiceState _expectedHostVoiceState = const VoiceState.initial();
  double _selectedHostVoiceVolume = 1.0;
  bool hostVoiceLocallyMuted = false;

  WatchPhase phase = WatchPhase.idle;
  String? errorMessage;
  String? roomEndReason;
  bool hostConnected = false;
  String connectionState = 'new';
  String iceState = 'new';
  PlaybackState? playback;
  final List<ChatMessage> chat = [];
  bool voiceActionPending = false;
  String? voiceError;

  VoiceState get localVoiceState => _localVoiceState;
  VoiceState get remoteHostVoiceState => _remoteHostVoiceState;
  VoiceState get hostVoiceState => _hostVoiceState;
  double get selectedHostVoiceVolume => _selectedHostVoiceVolume;

  bool get canControlHostVoice =>
      _attempt != null &&
      _authenticated &&
      phase == WatchPhase.watching &&
      _remoteHostVoiceState.enabled;

  bool get canControl =>
      phase == WatchPhase.watching && hostConnected && playback != null;

  Future<void> join(InviteDetails invite) async {
    if (phase == WatchPhase.joining || phase == WatchPhase.connecting) return;
    final cleanup = _beginCleanup(clearCredentials: true);
    await cleanup.future;
    if (!_ownsCleanup(cleanup.revision)) return;
    final attempt = _createAttempt();
    await _joinAttempt(attempt, invite);
  }

  Future<void> _joinAttempt(
    _SessionAttempt attempt,
    InviteDetails invite,
  ) async {
    if (!_isCurrentAttempt(attempt)) return;
    _lastInvite = invite;
    phase = WatchPhase.joining;
    errorMessage = null;
    roomEndReason = null;
    chat.clear();
    playback = null;
    _notify();
    try {
      final joined = await _api.join(
        invite.backend,
        invite.roomId,
        invite.inviteToken,
      );
      if (!_isCurrentAttempt(attempt)) return;
      debugPrint('WatchTogether: room join completed');
      _backend = invite.backend;
      _roomId = invite.roomId;
      _viewerToken = joined.viewerToken;
      _lastInvite = null;
      await _connectSession(
        attempt,
        invite.backend,
        invite.roomId,
        joined.viewerToken,
      );
    } on RoomApiException catch (error) {
      if (_isCurrentAttempt(attempt)) {
        _fail(_apiErrorMessage(error), attempt);
      }
    } catch (error) {
      if (_isCurrentAttempt(attempt)) {
        debugPrint('WatchTogether: join failed (${error.runtimeType})');
        _fail(
          'Odaya bağlanılamadı. Backend adresini ve ağı kontrol edin.',
          attempt,
        );
      }
    }
  }

  Future<void> _connectSession(
    _SessionAttempt attempt,
    Uri backend,
    String roomId,
    String token,
  ) async {
    if (!_isCurrentAttempt(attempt)) return;
    phase = WatchPhase.connecting;
    errorMessage = null;
    _resetVoiceState();
    _notify();

    final turn = await _api.turnCredentials(backend, roomId, token);
    if (!_isCurrentAttempt(attempt)) return;
    debugPrint('WatchTogether: TURN lookup completed');
    await viewer.initialize(turn);
    if (!_isCurrentAttempt(attempt)) return;
    debugPrint('WatchTogether: WebRTC viewer initialized');
    _installSessionSubscriptions(attempt);

    await _control.connect(RoomApi.socketUri(backend, roomId), token);
    if (!_isCurrentAttempt(attempt)) return;
    debugPrint('WatchTogether: control socket connected');
    await _setDesiredWakelockOwner(attempt);
    if (!_isCurrentAttempt(attempt)) return;
    debugPrint('WatchTogether: wakelock enabled');
  }

  void _installSessionSubscriptions(_SessionAttempt attempt) {
    if (!_isCurrentAttempt(attempt)) return;
    viewer.onLocalIce = (ice) {
      if (_isCurrentAttempt(attempt)) _control.sendIce(ice);
    };
    _connectionSubscription = viewer.connectionStates.listen((value) {
      if (!_isCurrentAttempt(attempt)) return;
      connectionState = value;
      _notify();
    });
    _iceSubscription = viewer.iceStates.listen((value) {
      if (!_isCurrentAttempt(attempt)) return;
      iceState = value;
      _notify();
    });
    _localVoiceSubscription = viewer.localVoiceStates.listen(
      (state) => _handleLocalVoiceState(state, attempt),
    );
    _hostVoiceSubscription = viewer.hostVoiceStates.listen((state) {
      if (!_isCurrentAttempt(attempt)) return;
      if (state.phase == VoicePhase.unavailable) {
        _remoteHostVoiceState = state;
        _expectedHostVoiceState = state;
        _hostVoiceState = state;
        ++_hostVoiceRevision;
        _notify();
        return;
      }
      if (!hostConnected || state.phase != _expectedHostVoiceState.phase) {
        return;
      }
      _hostVoiceState = state;
      _notify();
    });
    _hostVolumeSubscription = viewer.hostVoiceVolumes.listen((value) {
      if (!_isCurrentAttempt(attempt)) return;
      _selectedHostVoiceVolume = clampVoiceVolume(value);
      _notify();
    });
    _voiceFailureSubscription = viewer.stateFailures.listen((source) {
      if (!_isCurrentAttempt(attempt)) return;
      voiceError = switch (source) {
        WebRtcStateFailureSource.localMicrophone =>
          'Mikrofon kullanılamadı. Tekrar deneyin.',
        WebRtcStateFailureSource.hostVoicePlayback =>
          'Sunucu sesi kullanılamadı. Tekrar deneyin.',
        WebRtcStateFailureSource.routing =>
          'Medya yönlendirmesi kullanılamadı. Tekrar deneyin.',
      };
      _notify();
    });
    _controlSubscription = _control.events.listen(
      (event) => _handleEvent(event, attempt),
      onError: (Object error) {
        if (_isCurrentAttempt(attempt)) {
          _fail('Kontrol bağlantısı kesildi. Yeniden deneyin.', attempt);
        }
      },
    );
  }

  Future<void> retry() async {
    final backend = _backend;
    final roomId = _roomId;
    final token = _viewerToken;
    final invite = _lastInvite;
    final cleanup = _beginCleanup();
    await cleanup.future;
    if (!_ownsCleanup(cleanup.revision)) return;
    final attempt = _createAttempt();
    try {
      if (backend != null && roomId != null && token != null) {
        await _connectSession(attempt, backend, roomId, token);
      } else if (invite != null) {
        await _joinAttempt(attempt, invite);
      }
    } on RoomApiException catch (error) {
      if (_isCurrentAttempt(attempt)) {
        _fail(_apiErrorMessage(error), attempt);
      }
    } catch (_) {
      if (_isCurrentAttempt(attempt)) {
        _fail(
          'Yeniden bağlanılamadı. Backend adresini ve ağı kontrol edin.',
          attempt,
        );
      }
    }
  }

  Future<void> _handleEvent(ServerEvent event, _SessionAttempt attempt) async {
    if (!_isCurrentAttempt(attempt)) return;
    try {
      switch (event) {
        case SessionAuthenticated():
          if (!_isCurrentAttempt(attempt)) return;
          _authenticated = true;
          phase = WatchPhase.watching;
          _notify();
        case PresenceSnapshot():
          if (!_isCurrentAttempt(attempt)) return;
          final wasHostConnected = hostConnected;
          hostConnected = event.hostConnected;
          if (event.hostConnected) {
            if (!wasHostConnected) {
              _lastPublishedVoice = null;
              _publishVoiceState(_localVoiceState, attempt);
            }
            _notify();
          } else {
            _lastPublishedVoice = null;
            await _setHostVoiceState(
              const VoiceState.initial(),
              attempt,
              revision: ++_hostVoiceRevision,
            );
          }
        case SignalOffer():
          if (event.from != ActorRole.host) return;
          final answer = await viewer.acceptOffer(event.sdp);
          if (_isCurrentAttempt(attempt)) _control.sendAnswer(answer);
        case SignalIce():
          if (event.ice.from == ActorRole.host) {
            await viewer.addRemoteIce(event.ice);
          }
        case PlaybackStateEvent():
          if (!_isCurrentAttempt(attempt)) return;
          playback = reducePlayback(playback, event.state);
          _notify();
        case ChatMessage():
          if (!_isCurrentAttempt(attempt)) return;
          chat.add(event);
          _notify();
        case RoomEnded():
          if (!_isCurrentAttempt(attempt)) return;
          roomEndReason = event.reason;
          phase = WatchPhase.ended;
          _beginCleanup(clearCredentials: true);
          _notify();
        case ProtocolErrorEvent():
          if (!_isCurrentAttempt(attempt)) return;
          if (event.code == 'PEER_UNAVAILABLE') {
            hostConnected = false;
            _lastPublishedVoice = null;
            await _setHostVoiceState(
              const VoiceState.initial(),
              attempt,
              revision: ++_hostVoiceRevision,
            );
            if (!_isCurrentAttempt(attempt)) return;
          }
          if (event.currentState != null) {
            playback = reducePlayback(playback, event.currentState!);
          }
          errorMessage = _protocolErrorMessage(event.code, event.message);
          _notify();
        case VoiceStateEvent():
          if (event.from != ActorRole.host || !hostConnected) return;
          await _setHostVoiceState(
            event.state,
            attempt,
            revision: ++_hostVoiceRevision,
          );
        case SignalAnswer() || PlaybackCommandEvent():
          break;
      }
    } catch (_) {
      if (_isCurrentAttempt(attempt)) {
        _fail('Medya bağlantısı kurulamadı. Yeniden deneyin.', attempt);
      }
    }
  }

  Future<void> _setHostVoiceState(
    VoiceState state,
    _SessionAttempt attempt, {
    required int revision,
  }) async {
    if (!_isCurrentAttempt(attempt) || revision != _hostVoiceRevision) return;
    _remoteHostVoiceState = state;
    await _applyEffectiveHostVoiceState(attempt, revision);
  }

  Future<void> toggleHostVoiceMuted() async {
    final attempt = _activeVoiceAttempt();
    if (attempt == null || !canControlHostVoice) return;
    hostVoiceLocallyMuted = !hostVoiceLocallyMuted;
    await _applyEffectiveHostVoiceState(attempt, ++_hostVoiceRevision);
  }

  Future<void> _applyEffectiveHostVoiceState(
    _SessionAttempt attempt,
    int revision,
  ) async {
    if (!_isCurrentAttempt(attempt) || revision != _hostVoiceRevision) return;
    final state = _effectiveHostVoiceState();
    _expectedHostVoiceState = state;
    _hostVoiceState = state;
    _notify();
    try {
      await viewer.applyHostVoiceState(state);
    } catch (_) {
      if (_isCurrentAttempt(attempt) && revision == _hostVoiceRevision) {
        voiceError = 'Ses kanalı kullanılamadı. Tekrar deneyin.';
        _notify();
      }
    }
  }

  VoiceState _effectiveHostVoiceState() {
    final remote = _remoteHostVoiceState;
    if (remote.phase == VoicePhase.live && hostVoiceLocallyMuted) {
      return const VoiceState(phase: VoicePhase.muted);
    }
    return remote;
  }

  Future<void> enableMicrophone() {
    final attempt = _activeVoiceAttempt();
    if (attempt == null) return Future<void>.value();
    final epoch = attempt.voiceEpoch;
    if (epoch.desiredEnabled) return epoch.tail;
    if (_localVoiceState.phase != VoicePhase.off &&
        _localVoiceState.phase != VoicePhase.denied &&
        _localVoiceState.phase != VoicePhase.unavailable) {
      return Future<void>.value();
    }
    epoch.desiredEnabled = true;
    epoch.desiredMuted = false;
    return _queueVoiceAction(epoch, viewer.enableMicrophone);
  }

  Future<void> muteMicrophone() {
    final attempt = _activeVoiceAttempt();
    if (attempt == null) return Future<void>.value();
    final epoch = attempt.voiceEpoch;
    if (!epoch.desiredEnabled && !_localVoiceState.enabled) {
      return Future<void>.value();
    }
    if (epoch.desiredMuted) return epoch.tail;
    epoch.desiredEnabled = true;
    epoch.desiredMuted = true;
    return _queueVoiceAction(epoch, () => viewer.setMicrophoneMuted(true));
  }

  Future<void> unmuteMicrophone() {
    final attempt = _activeVoiceAttempt();
    if (attempt == null) return Future<void>.value();
    final epoch = attempt.voiceEpoch;
    if (!epoch.desiredEnabled && !_localVoiceState.enabled) {
      return Future<void>.value();
    }
    if (!epoch.desiredMuted) return epoch.tail;
    epoch.desiredEnabled = true;
    epoch.desiredMuted = false;
    return _queueVoiceAction(epoch, () => viewer.setMicrophoneMuted(false));
  }

  Future<void> disableMicrophone() {
    final attempt = _activeVoiceAttempt();
    if (attempt == null) return Future<void>.value();
    final oldEpoch = attempt.voiceEpoch;
    if (oldEpoch.disabling) return oldEpoch.tail;
    if (!oldEpoch.desiredEnabled &&
        _localVoiceState.phase != VoicePhase.live &&
        _localVoiceState.phase != VoicePhase.muted &&
        _localVoiceState.phase != VoicePhase.requesting) {
      return oldEpoch.tail;
    }

    oldEpoch.valid = false;
    final epoch = _VoiceActionEpoch(attempt)
      ..desiredEnabled =
          oldEpoch.desiredEnabled ||
          _localVoiceState.phase == VoicePhase.live ||
          _localVoiceState.phase == VoicePhase.muted ||
          _localVoiceState.phase == VoicePhase.requesting
      ..desiredMuted = oldEpoch.desiredMuted || _localVoiceState.muted
      ..disabling = true;
    attempt.voiceEpoch = epoch;
    _beginVoiceAction(epoch);

    late final Future<void> operation;
    try {
      operation = viewer.disableMicrophone();
    } catch (_) {
      operation = Future<void>.error(StateError('Voice disable failed'));
    }
    final handled = operation.then<void>(
      (_) {
        if (!_ownsVoiceEpoch(epoch)) return;
        epoch.desiredEnabled = false;
        epoch.desiredMuted = false;
        epoch.disabling = false;
        _localVoiceState = const VoiceState.initial();
        _publishVoiceState(_localVoiceState, attempt);
      },
      onError: (Object _) {
        if (!_ownsVoiceEpoch(epoch)) return;
        epoch.disabling = false;
        voiceError = 'Mikrofon kullanılamadı. Tekrar deneyin.';
      },
    );
    epoch.tail = handled.then<void>((_) {}, onError: (_) {});
    return handled.whenComplete(() => _endVoiceAction(epoch));
  }

  Future<void> _queueVoiceAction(
    _VoiceActionEpoch epoch,
    Future<void> Function() action,
  ) {
    if (!_ownsVoiceEpoch(epoch)) return Future<void>.value();
    _beginVoiceAction(epoch);
    final operation = epoch.tail.then((_) async {
      if (!_ownsVoiceEpoch(epoch)) return;
      try {
        await action();
      } catch (_) {
        if (_ownsVoiceEpoch(epoch)) {
          voiceError = 'Mikrofon kullanılamadı. Tekrar deneyin.';
        }
      }
    });
    epoch.tail = operation.then<void>((_) {}, onError: (_) {});
    return operation.whenComplete(() => _endVoiceAction(epoch));
  }

  void _beginVoiceAction(_VoiceActionEpoch epoch) {
    epoch.pending += 1;
    if (_ownsVoiceEpoch(epoch)) {
      voiceActionPending = true;
      voiceError = null;
      _notify();
    }
  }

  void _endVoiceAction(_VoiceActionEpoch epoch) {
    if (!_ownsVoiceEpoch(epoch)) return;
    epoch.pending = (epoch.pending - 1).clamp(0, 1 << 20).toInt();
    voiceActionPending = epoch.pending > 0;
    _notify();
  }

  Future<void> setHostVoiceVolume(num volume) async {
    final attempt = _activeVoiceAttempt();
    if (attempt == null || !canControlHostVoice) return;
    final revision = ++_hostVolumeCommandRevision;
    _selectedHostVoiceVolume = clampVoiceVolume(volume);
    _notify();
    try {
      await viewer.setHostVoiceVolume(_selectedHostVoiceVolume);
    } catch (_) {
      if (_isCurrentAttempt(attempt) &&
          revision == _hostVolumeCommandRevision) {
        voiceError = 'Ses düzeyi ayarlanamadı. Tekrar deneyin.';
        _notify();
      }
    }
  }

  void _handleLocalVoiceState(VoiceState state, _SessionAttempt attempt) {
    if (!_isCurrentAttempt(attempt)) return;
    final epoch = attempt.voiceEpoch;
    if (!_ownsVoiceEpoch(epoch)) return;

    if (state.phase == VoicePhase.requesting) {
      if (!epoch.desiredEnabled) return;
    } else if (state.enabled) {
      if (!epoch.desiredEnabled || state.muted != epoch.desiredMuted) return;
    } else if (state.phase == VoicePhase.off) {
      if (epoch.desiredEnabled) return;
    } else if (state.phase == VoicePhase.denied ||
        state.phase == VoicePhase.unavailable) {
      epoch.desiredEnabled = false;
      epoch.desiredMuted = false;
    }

    _localVoiceState = state;
    if (state.phase == VoicePhase.denied ||
        state.phase == VoicePhase.unavailable) {
      voiceError = 'Mikrofon kullanılamadı. Tekrar deneyin.';
    } else if (state.enabled) {
      voiceError = null;
    }
    _publishVoiceState(state, attempt);
    _notify();
  }

  void _publishVoiceState(VoiceState state, _SessionAttempt attempt) {
    if (!_canPublishVoice(attempt)) return;
    final next = (enabled: state.enabled, muted: state.muted);
    final previous = _lastPublishedVoice;
    if (previous == next) return;
    if (!next.enabled && previous?.enabled != true) return;
    try {
      _control.sendVoiceState(enabled: next.enabled, muted: next.muted);
      _lastPublishedVoice = next;
    } catch (_) {
      if (_isCurrentAttempt(attempt)) {
        voiceError = 'Mikrofon durumu gönderilemedi. Tekrar deneyin.';
      }
    }
  }

  _SessionAttempt? _activeVoiceAttempt() {
    final attempt = _attempt;
    if (attempt == null ||
        !_isCurrentAttempt(attempt) ||
        !_authenticated ||
        phase != WatchPhase.watching) {
      return null;
    }
    return attempt;
  }

  bool _ownsVoiceEpoch(_VoiceActionEpoch epoch) =>
      epoch.valid &&
      _isCurrentAttempt(epoch.attempt) &&
      identical(epoch.attempt.voiceEpoch, epoch);

  bool _canPublishVoice(_SessionAttempt attempt) =>
      _isCurrentAttempt(attempt) &&
      _authenticated &&
      phase == WatchPhase.watching;

  void playPause() {
    final state = playback;
    if (!canControl || state == null) return;
    final action = state.status == PlaybackStatus.playing ? 'pause' : 'play';
    _control.sendPlayback(
      PlaybackCommand(
        commandId: _uuid.v4(),
        baseRevision: state.revision,
        action: action,
      ),
    );
  }

  void seek(Duration position) {
    final state = playback;
    if (!canControl || state == null) return;
    _control.sendPlayback(
      PlaybackCommand(
        commandId: _uuid.v4(),
        baseRevision: state.revision,
        action: 'seek',
        targetPositionMs: position.inMilliseconds.clamp(
          0,
          state.durationMs ?? position.inMilliseconds,
        ),
      ),
    );
  }

  void sendChat(String text) {
    final value = text.trim();
    if (phase != WatchPhase.watching || value.isEmpty || value.length > 1000) {
      return;
    }
    _control.sendChat(value);
  }

  void _fail(String message, _SessionAttempt attempt) {
    if (!_isCurrentAttempt(attempt)) return;
    errorMessage = message;
    phase = WatchPhase.error;
    _beginCleanup();
    _notify();
  }

  Future<void> leave() async {
    final cleanup = _beginCleanup(clearCredentials: true);
    _lastInvite = null;
    phase = WatchPhase.idle;
    errorMessage = null;
    _notify();
    await cleanup.future;
  }

  _CleanupOperation _beginCleanup({bool clearCredentials = false}) {
    final revision = ++_cleanupRevision;
    final attempt = _attempt;
    attempt?.voiceEpoch.valid = false;
    _attempt = null;
    final wakelockReconcile = _setDesiredWakelockOwner(null);

    final published = _lastPublishedVoice;
    final shouldPublishOff =
        attempt != null && _authenticated && published?.enabled == true;
    _authenticated = false;
    ++_hostVoiceRevision;
    hostConnected = false;
    viewer.onLocalIce = null;

    final controlSubscription = _controlSubscription;
    final connectionSubscription = _connectionSubscription;
    final iceSubscription = _iceSubscription;
    final localVoiceSubscription = _localVoiceSubscription;
    final hostVoiceSubscription = _hostVoiceSubscription;
    final hostVolumeSubscription = _hostVolumeSubscription;
    final voiceFailureSubscription = _voiceFailureSubscription;
    _controlSubscription = null;
    _connectionSubscription = null;
    _iceSubscription = null;
    _localVoiceSubscription = null;
    _hostVoiceSubscription = null;
    _hostVolumeSubscription = null;
    _voiceFailureSubscription = null;

    if (clearCredentials) {
      _backend = null;
      _roomId = null;
      _viewerToken = null;
    }

    final operation = _cleanupTail.then((_) async {
      Object? firstError;
      StackTrace? firstStack;

      Future<void> runStep(FutureOr<void> Function() step) async {
        try {
          await step();
        } catch (error, stack) {
          firstError ??= error;
          firstStack ??= stack;
        }
      }

      await runStep(() => controlSubscription?.cancel());
      await runStep(() => connectionSubscription?.cancel());
      await runStep(() => iceSubscription?.cancel());
      await runStep(() => localVoiceSubscription?.cancel());
      await runStep(() => hostVoiceSubscription?.cancel());
      await runStep(() => hostVolumeSubscription?.cancel());
      await runStep(() => voiceFailureSubscription?.cancel());
      await runStep(viewer.resetSession);
      if (shouldPublishOff) {
        await runStep(
          () => _control.sendVoiceState(enabled: false, muted: false),
        );
      }
      _lastPublishedVoice = null;
      _resetVoiceState();
      _notify();
      await runStep(_control.close);
      await runStep(() => wakelockReconcile);

      if (firstError != null && firstStack != null) {
        debugPrint(
          'WatchTogether: cleanup completed with a recoverable error.',
        );
      }
    });
    _cleanupTail = operation;
    return _CleanupOperation(revision, operation);
  }

  Future<void> _setDesiredWakelockOwner(_SessionAttempt? owner) {
    _desiredWakelockOwner = owner;
    final operation = _wakelockTail.then((_) => _reconcileWakelock());
    _wakelockTail = operation.then<void>((_) {}, onError: (_) {});
    return operation;
  }

  Future<void> _reconcileWakelock() async {
    while (true) {
      final desired = _desiredWakelockOwner;
      if (desired == null) {
        if (!_wakelockEnabled) {
          _actualWakelockOwner = null;
          return;
        }
        await _disableWakelock();
        _wakelockEnabled = false;
        _actualWakelockOwner = null;
        continue;
      }

      if (_wakelockEnabled && identical(_actualWakelockOwner, desired)) {
        return;
      }
      if (_wakelockEnabled) {
        await _disableWakelock();
        _wakelockEnabled = false;
        _actualWakelockOwner = null;
        continue;
      }

      await _enableWakelock();
      _wakelockEnabled = true;
      _actualWakelockOwner = desired;
    }
  }

  _SessionAttempt _createAttempt() {
    final attempt = _SessionAttempt(++_nextAttemptId);
    _attempt = attempt;
    return attempt;
  }

  bool _isCurrentAttempt(_SessionAttempt attempt) =>
      !_disposed && identical(_attempt, attempt);

  bool _ownsCleanup(int revision) =>
      !_disposed && _cleanupRevision == revision && _attempt == null;

  void _resetVoiceState() {
    _localVoiceState = const VoiceState.initial();
    _remoteHostVoiceState = const VoiceState.initial();
    _hostVoiceState = const VoiceState.initial();
    _expectedHostVoiceState = const VoiceState.initial();
    _selectedHostVoiceVolume = 1.0;
    hostVoiceLocallyMuted = false;
    voiceActionPending = false;
    voiceError = null;
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    final cleanup = _beginCleanup(clearCredentials: true);
    unawaited(_disposeAsync(cleanup.future));
    super.dispose();
  }

  Future<void> _disposeAsync(Future<void> cleanup) async {
    var failed = false;

    Future<void> runStep(FutureOr<void> Function() step) async {
      try {
        await step();
      } catch (_) {
        failed = true;
      }
    }

    await runStep(() => cleanup);
    await runStep(_control.dispose);
    await runStep(viewer.dispose);
    await runStep(_api.close);
    if (failed) {
      debugPrint('WatchTogether: disposal completed with a recoverable error.');
    }
  }
}

class _SessionAttempt {
  _SessionAttempt(this.id) {
    voiceEpoch = _VoiceActionEpoch(this);
  }

  final int id;
  late _VoiceActionEpoch voiceEpoch;
}

class _VoiceActionEpoch {
  _VoiceActionEpoch(this.attempt);

  final _SessionAttempt attempt;
  Future<void> tail = Future<void>.value();
  bool valid = true;
  bool desiredEnabled = false;
  bool desiredMuted = false;
  bool disabling = false;
  int pending = 0;
}

class _CleanupOperation {
  const _CleanupOperation(this.revision, this.future);

  final int revision;
  final Future<void> future;
}

PlaybackState reducePlayback(PlaybackState? current, PlaybackState incoming) {
  if (current == null || incoming.revision >= current.revision) return incoming;
  return current;
}

String _apiErrorMessage(RoomApiException error) => switch (error.code) {
  'ROOM_NOT_FOUND' => 'Oda bulunamadı veya sona erdi.',
  'INVALID_INVITE' => 'Davet bağlantısı geçersiz.',
  'INVITE_CONSUMED' => 'Bu davet daha önce kullanılmış.',
  'INVITE_EXPIRED' => 'Davet bağlantısının süresi dolmuş.',
  'RATE_LIMITED' => 'Çok fazla istek gönderildi. Biraz bekleyin.',
  _ => 'Sunucu isteği başarısız (${error.statusCode}).',
};

String _protocolErrorMessage(String code, String fallback) => switch (code) {
  'STALE_REVISION' => 'Oynatma durumu değişti; güncel durum uygulandı.',
  'HOST_UNAVAILABLE' || 'PEER_UNAVAILABLE' => 'Sunucu henüz bağlı değil.',
  'RATE_LIMITED' => 'Çok hızlı işlem yapılıyor. Biraz bekleyin.',
  _ => fallback,
};
