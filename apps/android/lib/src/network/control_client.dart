import 'dart:async';
import 'dart:convert';

import 'package:uuid/uuid.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import '../protocol/protocol.dart';

typedef ControlTransportFactory = ControlTransport Function(Uri socketUri);

abstract interface class ControlTransport {
  Future<void> get ready;
  Stream<Object?> get messages;
  void send(String message);
  Future<void> close([int? code, String? reason]);
}

class ControlClient {
  ControlClient({
    Uuid? uuid,
    DateTime Function()? now,
    ControlTransportFactory? transportFactory,
  }) : _uuid = uuid ?? const Uuid(),
       _now = now ?? DateTime.now,
       _transportFactory = transportFactory ?? _WebSocketControlTransport.new;

  final Uuid _uuid;
  final DateTime Function() _now;
  final ControlTransportFactory _transportFactory;
  final StreamController<ServerEvent> _events = StreamController.broadcast();
  ControlTransport? _transport;
  StreamSubscription<Object?>? _subscription;
  bool _closed = false;

  Stream<ServerEvent> get events => _events.stream;

  Future<void> connect(Uri socketUri, String token) async {
    if (_transport != null) {
      throw StateError('Control client is already connected');
    }
    _closed = false;
    final transport = _transportFactory(socketUri);
    _transport = transport;
    await transport.ready;
    _subscription = transport.messages.listen(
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
  void sendVoiceState({required bool enabled, required bool muted}) => _send(
    'voice.state',
    {'enabled': enabled, 'muted': enabled ? muted : false},
  );

  void _send(String type, Map<String, dynamic> payload) {
    final transport = _transport;
    if (transport == null || _closed) {
      throw StateError('Control socket is not connected');
    }
    transport.send(
      jsonEncode(clientEnvelope(type, payload, _uuid.v4(), _now())),
    );
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await _subscription?.cancel();
    _subscription = null;
    await _transport?.close(1000, 'Client closed');
    _transport = null;
  }

  Future<void> dispose() async {
    await close();
    await _events.close();
  }
}

class _WebSocketControlTransport implements ControlTransport {
  _WebSocketControlTransport(Uri socketUri)
    : _channel = WebSocketChannel.connect(socketUri);

  final WebSocketChannel _channel;

  @override
  Future<void> get ready => _channel.ready;

  @override
  Stream<Object?> get messages => _channel.stream;

  @override
  void send(String message) => _channel.sink.add(message);

  @override
  Future<void> close([int? code, String? reason]) =>
      _channel.sink.close(code, reason);
}

class ControlDisconnectedException implements Exception {
  const ControlDisconnectedException();
  @override
  String toString() => 'Control connection closed';
}
