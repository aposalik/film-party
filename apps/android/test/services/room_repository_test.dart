import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/models/voice_state.dart';
import 'package:watch_together/services/room_repository.dart';
import 'package:watch_together/src/protocol/protocol.dart';

void main() {
  final sentAt = DateTime.utc(2026, 12, 9, 6, 54);

  Map<String, Object?> voiceEnvelope(Object? payload) => {
    'protocolVersion': 1,
    'eventId': '7b8ed8af-a283-4ab8-b99b-fd813982f230',
    'sentAt': sentAt.toIso8601String(),
    'type': 'voice.state',
    'payload': payload,
  };

  group('decodeRoomServerEvent voice.state', () {
    test('parses a valid authenticated host voice event', () {
      final event = decodeRoomServerEvent(
        jsonEncode(
          voiceEnvelope({'from': 'host', 'enabled': true, 'muted': false}),
        ),
      );

      expect(event, isA<VoiceStateEvent>());
      final voice = event as VoiceStateEvent;
      expect(voice.from, ActorRole.host);
      expect(voice.state.phase, VoicePhase.live);
      expect(voice.state.enabled, isTrue);
      expect(voice.state.muted, isFalse);
    });

    test('accepts viewer as the authenticated sender role', () {
      final event = decodeRoomServerEvent(
        voiceEnvelope({'from': 'viewer', 'enabled': true, 'muted': true}),
      ) as VoiceStateEvent;

      expect(event.from, ActorRole.viewer);
      expect(event.state.phase, VoicePhase.muted);
    });

    test('rejects malformed sender roles', () {
      expect(
        () => decodeRoomServerEvent(
          voiceEnvelope({'from': 'admin', 'enabled': true, 'muted': false}),
        ),
        throwsA(isA<ProtocolException>()),
      );
      expect(
        () => decodeRoomServerEvent(
          voiceEnvelope({'from': 1, 'enabled': true, 'muted': false}),
        ),
        throwsA(isA<ProtocolException>()),
      );
    });

    test('rejects non-boolean enabled and muted fields', () {
      expect(
        () => decodeRoomServerEvent(
          voiceEnvelope({'from': 'host', 'enabled': 1, 'muted': false}),
        ),
        throwsA(isA<ProtocolException>()),
      );
      expect(
        () => decodeRoomServerEvent(
          voiceEnvelope({'from': 'host', 'enabled': true, 'muted': 'false'}),
        ),
        throwsA(isA<ProtocolException>()),
      );
    });

    test('rejects disabled and muted wire state', () {
      expect(
        () => decodeRoomServerEvent(
          voiceEnvelope({'from': 'host', 'enabled': false, 'muted': true}),
        ),
        throwsA(isA<ProtocolException>()),
      );
    });

    test('rejects unknown payload fields', () {
      expect(
        () => decodeRoomServerEvent(
          voiceEnvelope({
            'from': 'host',
            'enabled': true,
            'muted': false,
            'deviceLabel': 'Built-in Microphone',
          }),
        ),
        throwsA(isA<ProtocolException>()),
      );
    });

    test('rejects a non-map payload', () {
      expect(
        () => decodeRoomServerEvent(voiceEnvelope('invalid')),
        throwsA(isA<ProtocolException>()),
      );
    });
  });

  group('RoomRepository.sendVoiceState', () {
    test('sends an exact protocol v1 voice.state envelope', () {
      final socket = FakeRoomSocket();
      final repository = RoomRepository(
        socket: socket,
        createEventId: () => '123e4567-e89b-42d3-a456-426614174000',
        now: () => sentAt,
      );

      repository.sendVoiceState(enabled: true, muted: false);

      expect(socket.sent, hasLength(1));
      expect(jsonDecode(socket.sent.single), {
        'protocolVersion': 1,
        'eventId': '123e4567-e89b-42d3-a456-426614174000',
        'sentAt': sentAt.toIso8601String(),
        'type': 'voice.state',
        'payload': {'enabled': true, 'muted': false},
      });
    });

    test('normalizes disabled muted state before sending', () {
      final socket = FakeRoomSocket();
      final repository = RoomRepository(socket: socket);

      repository.sendVoiceState(enabled: false, muted: true);

      final envelope = jsonDecode(socket.sent.single) as Map<String, dynamic>;
      expect(envelope['payload'], {'enabled': false, 'muted': false});
    });

    test('throws when sending while disconnected', () {
      final repository = RoomRepository();

      expect(
        () => repository.sendVoiceState(enabled: true, muted: false),
        throwsStateError,
      );
    });
  });
}

class FakeRoomSocket implements RoomSocket {
  final StreamController<Object?> _messages = StreamController<Object?>();
  final List<String> sent = [];

  @override
  Stream<Object?> get messages => _messages.stream;

  @override
  void send(String message) => sent.add(message);

  @override
  Future<void> close() async {
    await _messages.close();
  }
}
