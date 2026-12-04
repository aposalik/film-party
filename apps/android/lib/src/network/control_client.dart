import 'dart:async';
import 'dart:convert';

import 'package:uuid/uuid.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import '../protocol/protocol.dart';

class ControlClient {
  ControlClient({Uuid? uuid, DateTime Function()? now})
    : _uuid = uuid ?? const Uuid(),
      _now = now ?? DateTime.now;

  final Uuid _uuid;
  final DateTime Function() _now;
  final StreamController<ServerEvent> _events = StreamController.broadcast();
  WebSocketChannel? _channel;
  StreamSubscription<Object?>? _subscription;
  bool _closed = false;

  Stream<ServerEvent> get events => _events.stream;

  Future<void> connect(Uri socketUri, String token) async {
    if (_channel != null) {
      throw StateError('Control client is already connected');
    }
    _closed = false;
    final channel = WebSocketChannel.connect(socketUri);
    _channel = channel;
    await channel.ready;
    _subscription = channel.stream.listen(
      (raw) {
        try {
          _events.add(decodeServerEvent(raw));
        } catch (error, stack) {
          _events.addError(error, stack);
        }
      },
      onError: (Object error, StackTrace stack) {
        if (!_closed) _events.addError(error, stack);
      },
      onDone: () {
        if (!_closed) _events.addError(const ControlDisconnectedException());
      },
      cancelOnError: false,
    );
    _send('session.authenticate', {'token': token});
  }

  void sendAnswer(String sdp) => _send('signal.answer', {'sdp': sdp});
  void sendOffer(String sdp) => _send('signal.offer', {'sdp': sdp});
  void sendIce(IcePayload ice) => _send('signal.ice', ice.toJson());
  void sendChat(String text) => _send('chat.send', {'text': text.trim()});
  void sendPlayback(PlaybackCommand command) =>
      _send('playback.command', command.toJson());

  void _send(String type, Map<String, dynamic> payload) {
    final channel = _channel;
    if (channel == null || _closed) {
      throw StateError('Control socket is not connected');
    }
    channel.sink.add(
      jsonEncode(clientEnvelope(type, payload, _uuid.v4(), _now())),
    );
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await _subscription?.cancel();
    _subscription = null;
    await _channel?.sink.close(1000, 'Client closed');
    _channel = null;
  }

  Future<void> dispose() async {
    await close();
    await _events.close();
  }
}

class ControlDisconnectedException implements Exception {
  const ControlDisconnectedException();
  @override
  String toString() => 'Control connection closed';
}
