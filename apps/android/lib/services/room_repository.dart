import 'dart:async';
import 'dart:convert';

import 'package:uuid/uuid.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

import '../models/voice_state.dart';
import '../src/protocol/protocol.dart';

sealed class RoomEvent {
  const RoomEvent(this.eventId, this.sentAt);

  final String eventId;
  final DateTime sentAt;
}

class ProtocolRoomEvent extends RoomEvent {
  ProtocolRoomEvent(this.event) : super(event.eventId, event.sentAt);

  final ServerEvent event;
}

class VoiceStateEvent extends RoomEvent {
  const VoiceStateEvent(
    super.eventId,
    super.sentAt, {
    required this.from,
    required this.state,
  });

  final ActorRole from;
  final VoiceState state;
}

RoomEvent decodeRoomServerEvent(Object? raw) {
  final decoded = raw is String ? jsonDecode(raw) : raw;
  if (decoded is! Map) {
    throw const ProtocolException('Invalid protocol envelope');
  }
  final root = Map<String, dynamic>.from(decoded);
  if (root['type'] != 'voice.state') {
    return ProtocolRoomEvent(decodeServerEvent(root));
  }

  if (root['protocolVersion'] != 1 ||
      !_hasExactKeys(root, const {
        'protocolVersion',
        'eventId',
        'sentAt',
        'type',
        'payload',
      })) {
    throw const ProtocolException('Invalid voice.state envelope');
  }

  final eventId = root['eventId'];
  final sentAtValue = root['sentAt'];
  final payloadValue = root['payload'];
  if (eventId is! String || sentAtValue is! String || payloadValue is! Map) {
    throw const ProtocolException('Invalid voice.state envelope');
  }
  final sentAt = DateTime.tryParse(sentAtValue);
  if (sentAt == null) {
    throw const ProtocolException('Invalid voice.state sentAt');
  }

  final payload = Map<String, dynamic>.from(payloadValue);
  if (!_hasExactKeys(payload, const {'from', 'enabled', 'muted'})) {
    throw const ProtocolException('Invalid voice.state payload');
  }

  final from = switch (payload['from']) {
    'host' => ActorRole.host,
    'viewer' => ActorRole.viewer,
    _ => throw const ProtocolException('Invalid voice.state sender'),
  };
  final enabled = payload['enabled'];
  final muted = payload['muted'];
  if (enabled is! bool || muted is! bool) {
    throw const ProtocolException('Invalid voice.state flags');
  }
  if (!enabled && muted) {
    throw const ProtocolException('Disabled voice cannot be muted');
  }

  return VoiceStateEvent(
    eventId,
    sentAt,
    from: from,
    state: VoiceState.fromWire(enabled: enabled, muted: muted),
  );
}

bool _hasExactKeys(Map<String, dynamic> value, Set<String> expected) =>
    value.length == expected.length && value.keys.every(expected.contains);

abstract interface class RoomSocket {
  Stream<Object?> get messages;
  void send(String message);
  Future<void> close();
}

class RoomRepository {
  RoomRepository({
    RoomSocket? socket,
    String Function()? createEventId,
    DateTime Function()? now,
  }) : _createEventId = createEventId ?? const Uuid().v4,
       _now = now ?? DateTime.now {
    if (socket != null) _attach(socket);
  }

  final String Function() _createEventId;
  final DateTime Function() _now;
  final StreamController<RoomEvent> _events = StreamController.broadcast();
  RoomSocket? _socket;
  StreamSubscription<Object?>? _subscription;
  bool _closed = false;

  Stream<RoomEvent> get events => _events.stream;

  static Future<RoomRepository> connect(
    Uri socketUri, {
    required String token,
    String Function()? createEventId,
    DateTime Function()? now,
  }) async {
    final channel = WebSocketChannel.connect(socketUri);
    await channel.ready;
    final repository = RoomRepository(
      socket: _WebSocketRoomSocket(channel),
      createEventId: createEventId,
      now: now,
    );
    repository._send('session.authenticate', {'token': token});
    return repository;
  }

  void sendVoiceState({required bool enabled, required bool muted}) {
    _send('voice.state', {
      'enabled': enabled,
      'muted': enabled ? muted : false,
    });
  }

  void _attach(RoomSocket socket) {
    if (_socket != null) {
      throw StateError('Room repository is already connected');
    }
    _socket = socket;
    _subscription = socket.messages.listen((raw) {
      try {
        _events.add(decodeRoomServerEvent(raw));
      } catch (error, stack) {
        _events.addError(error, stack);
      }
    }, onError: _events.addError);
  }

  void _send(String type, Map<String, dynamic> payload) {
    final socket = _socket;
    if (socket == null || _closed) {
      throw StateError('Room socket is not connected');
    }
    socket.send(
      jsonEncode(clientEnvelope(type, payload, _createEventId(), _now())),
    );
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await _subscription?.cancel();
    _subscription = null;
    await _socket?.close();
    _socket = null;
  }

  Future<void> dispose() async {
    await close();
    await _events.close();
  }
}

class _WebSocketRoomSocket implements RoomSocket {
  const _WebSocketRoomSocket(this._channel);

  final WebSocketChannel _channel;

  @override
  Stream<Object?> get messages => _channel.stream;

  @override
  void send(String message) => _channel.sink.add(message);

  @override
  Future<void> close() async {
    await _channel.sink.close(1000, 'Client closed');
  }
}
