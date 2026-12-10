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
  StreamSubscription<void>? _voiceFailureSubscription;
  InviteDetails? _lastInvite;
  Uri? _backend;
  String? _roomId;
  String? _viewerToken;
  bool _disposed = false;
  bool _authenticated = false;
  int _sessionGeneration = 0;
  Future<void> _voiceActionTail = Future<void>.value();
  int _voiceActionsInFlight = 0;
  bool _voiceEnabledDesired = false;
  ({bool enabled, bool muted})? _lastPublishedVoice;
  VoiceState _localVoiceState = const VoiceState.initial();
  VoiceState _hostVoiceState = const VoiceState.initial();
  double _selectedHostVoiceVolume = 1.0;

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
  VoiceState get hostVoiceState => _hostVoiceState;
  double get selectedHostVoiceVolume => _selectedHostVoiceVolume;

  bool get canControl =>
      phase == WatchPhase.watching && hostConnected && playback != null;

  Future<void> join(InviteDetails invite) async {
    if (phase == WatchPhase.joining || phase == WatchPhase.connecting) return;
    await _cleanupSession(clearCredentials: true);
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
      debugPrint('WatchTogether: room join completed');
      _backend = invite.backend;
      _roomId = invite.roomId;
      _viewerToken = joined.viewerToken;
      _lastInvite = null;
      await _connectSession();
    } on RoomApiException catch (error) {
      _fail(_apiErrorMessage(error));
    } catch (error) {
      debugPrint('WatchTogether: join failed (${error.runtimeType})');
      _fail('Odaya bağlanılamadı. Backend adresini ve ağı kontrol edin.');
    }
  }

  Future<void> _connectSession() async {
    final backend = _backend;
    final roomId = _roomId;
    final token = _viewerToken;
    if (backend == null || roomId == null || token == null) {
      throw StateError('Viewer credentials are unavailable');
    }
    phase = WatchPhase.connecting;
    errorMessage = null;
    _resetVoiceState();
    _notify();
    final generation = ++_sessionGeneration;
    final turn = await _api.turnCredentials(backend, roomId, token);
    debugPrint('WatchTogether: TURN lookup completed');
    await viewer.initialize(turn);
    if (!_isCurrentSession(generation)) return;
    debugPrint('WatchTogether: WebRTC viewer initialized');
    viewer.onLocalIce = _control.sendIce;
    _connectionSubscription = viewer.connectionStates.listen((value) {
      if (!_isCurrentSession(generation)) return;
      connectionState = value;
      _notify();
    });
    _iceSubscription = viewer.iceStates.listen((value) {
      if (!_isCurrentSession(generation)) return;
      iceState = value;
      _notify();
    });
    _localVoiceSubscription = viewer.localVoiceStates.listen(
      (state) => _handleLocalVoiceState(state, generation),
    );
    _hostVoiceSubscription = viewer.hostVoiceStates.listen((state) {
      if (!_isCurrentSession(generation)) return;
      _hostVoiceState = state;
      _notify();
    });
    _hostVolumeSubscription = viewer.hostVoiceVolumes.listen((value) {
      if (!_isCurrentSession(generation)) return;
      _selectedHostVoiceVolume = clampVoiceVolume(value);
      _notify();
    });
    _voiceFailureSubscription = viewer.stateFailures.listen((_) {
      if (!_isCurrentSession(generation)) return;
      voiceError = 'Mikrofon kullanılamadı. Tekrar deneyin.';
      _notify();
    });
    _controlSubscription = _control.events.listen(
      (event) => _handleEvent(event, generation),
      onError: (Object error) {
        if (_isCurrentSession(generation)) {
          _fail('Kontrol bağlantısı kesildi. Yeniden deneyin.');
        }
      },
    );
    await _control.connect(RoomApi.socketUri(backend, roomId), token);
    if (!_isCurrentSession(generation)) return;
    debugPrint('WatchTogether: control socket connected');
    await _enableWakelock();
    debugPrint('WatchTogether: wakelock enabled');
  }

  Future<void> retry() async {
    await _cleanupSession();
    try {
      if (_viewerToken != null) {
        await _connectSession();
      } else if (_lastInvite != null) {
        await join(_lastInvite!);
      }
    } on RoomApiException catch (error) {
      _fail(_apiErrorMessage(error));
    } catch (_) {
      _fail('Yeniden bağlanılamadı. Backend adresini ve ağı kontrol edin.');
    }
  }

  Future<void> _handleEvent(ServerEvent event, int generation) async {
    if (!_isCurrentSession(generation)) return;
    try {
      switch (event) {
        case SessionAuthenticated():
          _authenticated = true;
          phase = WatchPhase.watching;
          _notify();
        case PresenceSnapshot():
          hostConnected = event.hostConnected;
          if (!event.hostConnected) {
            await _applyHostVoiceState(const VoiceState.initial(), generation);
          }
          _notify();
        case SignalOffer():
          if (event.from != ActorRole.host) return;
          final answer = await viewer.acceptOffer(event.sdp);
          if (_isCurrentSession(generation)) _control.sendAnswer(answer);
        case SignalIce():
          if (event.ice.from == ActorRole.host) {
            await viewer.addRemoteIce(event.ice);
          }
        case PlaybackStateEvent():
          playback = reducePlayback(playback, event.state);
          _notify();
        case ChatMessage():
          chat.add(event);
          _notify();
        case RoomEnded():
          roomEndReason = event.reason;
          phase = WatchPhase.ended;
          await _cleanupSession(clearCredentials: true);
          _notify();
        case ProtocolErrorEvent():
          if (event.currentState != null) {
            playback = reducePlayback(playback, event.currentState!);
          }
          errorMessage = _protocolErrorMessage(event.code, event.message);
          _notify();
        case VoiceStateEvent():
          if (event.from == ActorRole.host) {
            await _applyHostVoiceState(event.state, generation);
          }
        case SignalAnswer() || PlaybackCommandEvent():
          break;
      }
    } catch (_) {
      _fail('Medya bağlantısı kurulamadı. Yeniden deneyin.');
    }
  }

  Future<void> enableMicrophone() {
    if (_localVoiceState.phase != VoicePhase.off &&
        _localVoiceState.phase != VoicePhase.denied &&
        _localVoiceState.phase != VoicePhase.unavailable) {
      return Future<void>.value();
    }
    _voiceEnabledDesired = true;
    return _queueVoiceAction((_) => viewer.enableMicrophone());
  }

  Future<void> muteMicrophone() {
    if (_localVoiceState.phase != VoicePhase.live) return Future<void>.value();
    return _queueVoiceAction((_) => viewer.setMicrophoneMuted(true));
  }

  Future<void> unmuteMicrophone() {
    if (_localVoiceState.phase != VoicePhase.muted) return Future<void>.value();
    return _queueVoiceAction((_) => viewer.setMicrophoneMuted(false));
  }

  Future<void> disableMicrophone() async {
    final generation = _sessionGeneration;
    if (!_canUseVoice(generation) ||
        (_localVoiceState.phase != VoicePhase.live &&
            _localVoiceState.phase != VoicePhase.muted &&
            _localVoiceState.phase != VoicePhase.requesting)) {
      return;
    }
    _voiceEnabledDesired = false;
    _beginVoiceAction();
    try {
      await viewer.disableMicrophone();
    } catch (_) {
      if (_canUseVoice(generation)) {
        voiceError = 'Mikrofon kullanılamadı. Tekrar deneyin.';
      }
    } finally {
      _endVoiceAction(generation);
    }
  }

  Future<void> _queueVoiceAction(Future<void> Function(int generation) action) {
    final generation = _sessionGeneration;
    if (!_canUseVoice(generation)) return Future<void>.value();
    _beginVoiceAction();
    final operation = _voiceActionTail.then((_) async {
      if (!_canUseVoice(generation)) return;
      try {
        await action(generation);
      } catch (_) {
        if (_canUseVoice(generation)) {
          voiceError = 'Mikrofon kullanılamadı. Tekrar deneyin.';
        }
      }
    });
    _voiceActionTail = operation.then<void>((_) {}, onError: (_) {});
    return operation.whenComplete(() => _endVoiceAction(generation));
  }

  void _beginVoiceAction() {
    _voiceActionsInFlight += 1;
    voiceActionPending = true;
    voiceError = null;
    _notify();
  }

  void _endVoiceAction(int generation) {
    if (!_isCurrentSession(generation)) return;
    _voiceActionsInFlight = (_voiceActionsInFlight - 1)
        .clamp(0, 1 << 20)
        .toInt();
    voiceActionPending = _voiceActionsInFlight > 0;
    _notify();
  }

  Future<void> setHostVoiceVolume(num volume) async {
    final generation = _sessionGeneration;
    if (!_canUseVoice(generation)) return;
    _selectedHostVoiceVolume = clampVoiceVolume(volume);
    _notify();
    try {
      await viewer.setHostVoiceVolume(_selectedHostVoiceVolume);
    } catch (_) {
      if (_isCurrentSession(generation)) {
        voiceError = 'Ses düzeyi ayarlanamadı. Tekrar deneyin.';
        _notify();
      }
    }
  }

  void _handleLocalVoiceState(VoiceState state, int generation) {
    if (!_isCurrentSession(generation)) return;
    if (state.enabled && !_voiceEnabledDesired) {
      unawaited(Future<void>.microtask(viewer.disableMicrophone));
      return;
    }
    if (state.phase == VoicePhase.denied ||
        state.phase == VoicePhase.unavailable) {
      _voiceEnabledDesired = false;
    }
    _localVoiceState = state;
    if (state.phase == VoicePhase.denied ||
        state.phase == VoicePhase.unavailable) {
      voiceError = 'Mikrofon kullanılamadı. Tekrar deneyin.';
    } else if (state.phase == VoicePhase.live ||
        state.phase == VoicePhase.muted) {
      voiceError = null;
    }
    _publishVoiceState(state, generation);
    _notify();
  }

  void _publishVoiceState(VoiceState state, int generation) {
    if (!_canPublishVoice(generation)) return;
    final next = (enabled: state.enabled, muted: state.muted);
    final previous = _lastPublishedVoice;
    if (previous == next) return;
    if (!next.enabled && previous?.enabled != true) return;
    try {
      _control.sendVoiceState(enabled: next.enabled, muted: next.muted);
      _lastPublishedVoice = next;
    } catch (_) {
      if (_isCurrentSession(generation)) {
        voiceError = 'Mikrofon durumu gönderilemedi. Tekrar deneyin.';
      }
    }
  }

  Future<void> _applyHostVoiceState(VoiceState state, int generation) async {
    if (!_isCurrentSession(generation)) return;
    _hostVoiceState = state;
    await viewer.applyHostVoiceState(state);
    if (_isCurrentSession(generation)) _notify();
  }

  bool _isCurrentSession(int generation) =>
      !_disposed && generation == _sessionGeneration;

  bool _canUseVoice(int generation) =>
      _isCurrentSession(generation) &&
      _authenticated &&
      phase == WatchPhase.watching;

  bool _canPublishVoice(int generation) => _canUseVoice(generation);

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

  void _fail(String message) {
    if (_disposed) return;
    errorMessage = message;
    phase = WatchPhase.error;
    unawaited(_cleanupSession());
    _notify();
  }

  Future<void> leave() async {
    await _cleanupSession(clearCredentials: true);
    _lastInvite = null;
    phase = WatchPhase.idle;
    errorMessage = null;
    _notify();
  }

  Future<void> _cleanupSession({bool clearCredentials = false}) async {
    final published = _lastPublishedVoice;
    if (_authenticated && published?.enabled == true) {
      try {
        _control.sendVoiceState(enabled: false, muted: false);
      } catch (_) {
        // The control socket may already be unavailable.
      }
    }
    _authenticated = false;
    _lastPublishedVoice = null;
    ++_sessionGeneration;
    _resetVoiceState();
    viewer.onLocalIce = null;
    await _controlSubscription?.cancel();
    _controlSubscription = null;
    await _connectionSubscription?.cancel();
    _connectionSubscription = null;
    await _iceSubscription?.cancel();
    _iceSubscription = null;
    await _localVoiceSubscription?.cancel();
    _localVoiceSubscription = null;
    await _hostVoiceSubscription?.cancel();
    _hostVoiceSubscription = null;
    await _hostVolumeSubscription?.cancel();
    _hostVolumeSubscription = null;
    await _voiceFailureSubscription?.cancel();
    _voiceFailureSubscription = null;
    await viewer.resetSession();
    await _control.close();
    if (clearCredentials) {
      _backend = null;
      _roomId = null;
      _viewerToken = null;
    }
    hostConnected = false;
    try {
      await _disableWakelock();
    } catch (_) {
      // Platform may already be detached during shutdown.
    }
  }

  void _resetVoiceState() {
    _localVoiceState = const VoiceState.initial();
    _hostVoiceState = const VoiceState.initial();
    _selectedHostVoiceVolume = 1.0;
    _voiceActionsInFlight = 0;
    _voiceEnabledDesired = false;
    voiceActionPending = false;
    voiceError = null;
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    unawaited(_disposeAsync());
    super.dispose();
  }

  Future<void> _disposeAsync() async {
    await _cleanupSession(clearCredentials: true);
    await _control.dispose();
    await viewer.dispose();
    _api.close();
  }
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
