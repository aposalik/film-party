import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:uuid/uuid.dart';
import 'package:wakelock_plus/wakelock_plus.dart';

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
  }) : _api = api ?? RoomApi(),
       _control = control ?? ControlClient(),
       viewer = viewer ?? WebRtcViewer(),
       _uuid = uuid ?? const Uuid();

  final RoomApi _api;
  final ControlClient _control;
  final Uuid _uuid;
  final WebRtcViewer viewer;
  StreamSubscription<ServerEvent>? _controlSubscription;
  StreamSubscription<String>? _connectionSubscription;
  StreamSubscription<String>? _iceSubscription;
  InviteDetails? _lastInvite;
  Uri? _backend;
  String? _roomId;
  String? _viewerToken;
  bool _disposed = false;

  WatchPhase phase = WatchPhase.idle;
  String? errorMessage;
  String? roomEndReason;
  bool hostConnected = false;
  String connectionState = 'new';
  String iceState = 'new';
  PlaybackState? playback;
  final List<ChatMessage> chat = [];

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
    _notify();
    final turn = await _api.turnCredentials(backend, roomId, token);
    debugPrint('WatchTogether: TURN lookup completed');
    await viewer.initialize(turn);
    debugPrint('WatchTogether: WebRTC viewer initialized');
    viewer.onLocalIce = _control.sendIce;
    _connectionSubscription = viewer.connectionStates.listen((value) {
      connectionState = value;
      _notify();
    });
    _iceSubscription = viewer.iceStates.listen((value) {
      iceState = value;
      _notify();
    });
    _controlSubscription = _control.events.listen(
      _handleEvent,
      onError: (Object error) =>
          _fail('Kontrol bağlantısı kesildi. Yeniden deneyin.'),
    );
    await _control.connect(RoomApi.socketUri(backend, roomId), token);
    debugPrint('WatchTogether: control socket connected');
    await WakelockPlus.enable();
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

  Future<void> _handleEvent(ServerEvent event) async {
    try {
      switch (event) {
        case SessionAuthenticated():
          phase = WatchPhase.watching;
          _notify();
        case PresenceSnapshot():
          hostConnected = event.hostConnected;
          _notify();
        case SignalOffer():
          if (event.from != ActorRole.host) return;
          final answer = await viewer.acceptOffer(event.sdp);
          _control.sendAnswer(answer);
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
        case SignalAnswer() || PlaybackCommandEvent() || VoiceStateEvent():
          break;
      }
    } catch (_) {
      _fail('Medya bağlantısı kurulamadı. Yeniden deneyin.');
    }
  }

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
    viewer.onLocalIce = null;
    await _controlSubscription?.cancel();
    _controlSubscription = null;
    await _connectionSubscription?.cancel();
    _connectionSubscription = null;
    await _iceSubscription?.cancel();
    _iceSubscription = null;
    await _control.close();
    await viewer.resetSession();
    if (clearCredentials) {
      _backend = null;
      _roomId = null;
      _viewerToken = null;
    }
    hostConnected = false;
    try {
      await WakelockPlus.disable();
    } catch (_) {
      // Platform may already be detached during shutdown.
    }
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
