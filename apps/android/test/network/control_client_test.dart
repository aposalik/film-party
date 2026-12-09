import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:uuid/uuid.dart';
import 'package:watch_together/src/network/control_client.dart';

void main() {
  final now = DateTime.utc(2026, 12, 9, 7, 16);

  test(
    'connect preserves authentication over the configured transport',
    () async {
      final transport = FakeControlTransport();
      final client = ControlClient(
        uuid: const FixedUuid(),
        transportFactory: (_) => transport,
        now: () => now,
      );
      addTearDown(client.dispose);

      await client.connect(
        Uri.parse('ws://localhost/rooms/room/socket'),
        'test-token',
      );

      expect(transport.sent, hasLength(1));
      expect(jsonDecode(transport.sent.single), {
        'protocolVersion': 1,
        'eventId': FixedUuid.value,
        'sentAt': now.toIso8601String(),
        'type': 'session.authenticate',
        'payload': {'token': 'test-token'},
      });
    },
  );

  test(
    'sends exact protocol v1 voice.state JSON without identity fields',
    () async {
      final transport = FakeControlTransport();
      final client = ControlClient(
        uuid: const FixedUuid(),
        transportFactory: (_) => transport,
        now: () => now,
      );
      addTearDown(client.dispose);
      await client.connect(
        Uri.parse('ws://localhost/rooms/room/socket'),
        'test-token',
      );
      transport.sent.clear();

      client.sendVoiceState(enabled: true, muted: false);

      expect(transport.sent, hasLength(1));
      expect(jsonDecode(transport.sent.single), {
        'protocolVersion': 1,
        'eventId': FixedUuid.value,
        'sentAt': now.toIso8601String(),
        'type': 'voice.state',
        'payload': {'enabled': true, 'muted': false},
      });
    },
  );

  test('normalizes disabled muted voice before sending', () async {
    final transport = FakeControlTransport();
    final client = ControlClient(transportFactory: (_) => transport);
    addTearDown(client.dispose);
    await client.connect(
      Uri.parse('ws://localhost/rooms/room/socket'),
      'test-token',
    );
    transport.sent.clear();

    client.sendVoiceState(enabled: false, muted: true);

    final envelope = jsonDecode(transport.sent.single) as Map<String, dynamic>;
    expect(envelope['payload'], {'enabled': false, 'muted': false});
  });

  test('throws when voice state is sent while disconnected', () {
    final client = ControlClient();
    addTearDown(client.dispose);

    expect(
      () => client.sendVoiceState(enabled: true, muted: false),
      throwsStateError,
    );
  });
}

class FixedUuid extends Uuid {
  const FixedUuid();

  static const value = '123e4567-e89b-42d3-a456-426614174000';

  @override
  String v4({Map<String, dynamic>? options, dynamic config}) => value;
}

class FakeControlTransport implements ControlTransport {
  final StreamController<Object?> _messages = StreamController<Object?>();
  final List<String> sent = [];
  int? closeCode;
  String? closeReason;

  @override
  Future<void> get ready async {}

  @override
  Stream<Object?> get messages => _messages.stream;

  @override
  void send(String message) => sent.add(message);

  @override
  Future<void> close([int? code, String? reason]) async {
    closeCode = code;
    closeReason = reason;
    await _messages.close();
  }
}
