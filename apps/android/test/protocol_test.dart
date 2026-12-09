import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/models/voice_state.dart';
import 'package:watch_together/src/controller/watch_controller.dart';
import 'package:watch_together/src/protocol/protocol.dart';

void main() {
  PlaybackState state(
    int revision, {
    PlaybackStatus status = PlaybackStatus.paused,
  }) => PlaybackState(
    revision: revision,
    status: status,
    sourceKind: SourceKind.chromeTab,
    positionMs: 1200,
    durationMs: 5000,
    updatedAt: DateTime.utc(2026),
  );

  test('decodes exact playback.state v1 envelope', () {
    final event = decodeServerEvent(
      jsonEncode({
        'protocolVersion': 1,
        'eventId': '123e4567-e89b-42d3-a456-426614174000',
        'sentAt': '2026-01-01T00:00:00.000Z',
        'type': 'playback.state',
        'payload': {
          'revision': 4,
          'status': 'playing',
          'sourceKind': 'chrome-tab',
          'positionMs': 1200,
          'durationMs': 5000,
          'updatedAt': '2026-01-01T00:00:00.000Z',
        },
      }),
    );
    expect(event, isA<PlaybackStateEvent>());
    expect((event as PlaybackStateEvent).state.revision, 4);
    expect(event.state.sourceKind, SourceKind.chromeTab);
  });

  test('decodes protocol error with authoritative current state', () {
    final event = decodeServerEvent({
      'protocolVersion': 1,
      'eventId': '123e4567-e89b-42d3-a456-426614174000',
      'sentAt': '2026-01-01T00:00:00.000Z',
      'type': 'error.protocol',
      'payload': {
        'code': 'STALE_REVISION',
        'message': 'stale',
        'currentState': {
          'revision': 8,
          'status': 'paused',
          'sourceKind': 'chrome-tab',
          'positionMs': 2000,
          'durationMs': 5000,
          'updatedAt': '2026-01-01T00:00:00.000Z',
        },
      },
    });
    expect((event as ProtocolErrorEvent).currentState?.revision, 8);
  });

  test('authoritative reducer ignores older revisions', () {
    expect(reducePlayback(state(5), state(4)).revision, 5);
    expect(reducePlayback(state(5), state(6)).revision, 6);
    expect(reducePlayback(null, state(1)).revision, 1);
  });

  Map<String, Object?> voiceEnvelope(Object? payload) => {
    'protocolVersion': 1,
    'eventId': '7b8ed8af-a283-4ab8-b99b-fd813982f230',
    'sentAt': '2026-12-08T00:00:00.000Z',
    'type': 'voice.state',
    'payload': payload,
  };

  test('decodes authenticated host and viewer voice.state events', () {
    for (final role in ['host', 'viewer']) {
      final event = decodeServerEvent(
        voiceEnvelope({
          'from': role,
          'enabled': true,
          'muted': role == 'viewer',
        }),
      );

      expect(event, isA<VoiceStateEvent>());
      final voice = event as VoiceStateEvent;
      expect(voice.from.name, role);
      expect(
        voice.state.phase,
        role == 'viewer' ? VoicePhase.muted : VoicePhase.live,
      );
    }
  });

  test('rejects malformed voice.state roles', () {
    for (final role in ['admin', 1, null]) {
      expect(
        () => decodeServerEvent(
          voiceEnvelope({'from': role, 'enabled': true, 'muted': false}),
        ),
        throwsA(isA<ProtocolException>()),
      );
    }
  });

  test('rejects voice.state payload maps with non-string keys', () {
    expect(
      () => decodeServerEvent(
        voiceEnvelope(<Object?, Object?>{
          'from': 'host',
          'enabled': true,
          'muted': false,
          1: 'invalid',
        }),
      ),
      throwsA(isA<ProtocolException>()),
    );
  });

  test('rejects malformed voice.state flag types', () {
    expect(
      () => decodeServerEvent(
        voiceEnvelope({'from': 'host', 'enabled': 1, 'muted': false}),
      ),
      throwsA(isA<ProtocolException>()),
    );
    expect(
      () => decodeServerEvent(
        voiceEnvelope({'from': 'host', 'enabled': true, 'muted': 'false'}),
      ),
      throwsA(isA<ProtocolException>()),
    );
  });

  test('rejects invalid and extra voice.state fields', () {
    expect(
      () => decodeServerEvent(
        voiceEnvelope({'from': 'host', 'enabled': false, 'muted': true}),
      ),
      throwsA(isA<ProtocolException>()),
    );
    expect(
      () => decodeServerEvent(
        voiceEnvelope({
          'from': 'host',
          'enabled': true,
          'muted': false,
          'deviceLabel': 'Built-in Microphone',
        }),
      ),
      throwsA(isA<ProtocolException>()),
    );
    expect(
      () => decodeServerEvent({
        ...voiceEnvelope({'from': 'host', 'enabled': true, 'muted': false}),
        'extra': true,
      }),
      throwsA(isA<ProtocolException>()),
    );
  });

  test('rejects malformed voice.state envelopes', () {
    expect(
      () => decodeServerEvent(voiceEnvelope('invalid')),
      throwsA(isA<ProtocolException>()),
    );
    expect(
      () => decodeServerEvent({
        ...voiceEnvelope({'from': 'host', 'enabled': true, 'muted': false}),
        'protocolVersion': 2,
      }),
      throwsA(isA<ProtocolException>()),
    );
    expect(
      () => decodeServerEvent({
        ...voiceEnvelope({'from': 'host', 'enabled': true, 'muted': false}),
        'sentAt': 'not-a-date',
      }),
      throwsA(isA<ProtocolException>()),
    );
  });

  test('accepts shared-schema UUID voice.state event ids', () {
    for (final eventId in [
      '7b8ed8af-a283-4ab8-b99b-fd813982f230',
      '01890f47-e5d8-7cc2-98c4-dc0c0c07398f',
    ]) {
      final event = decodeServerEvent({
        ...voiceEnvelope({'from': 'host', 'enabled': true, 'muted': false}),
        'eventId': eventId,
      });

      expect(event.eventId, eventId);
    }
  });

  test('rejects malformed voice.state event ids', () {
    for (final eventId in [
      'plain-string',
      '123e4567-e89b-42d3-a456-42661417400',
      '123e4567-e89b-02d3-a456-426614174000',
      '123e4567-e89b-92d3-a456-426614174000',
      '123e4567-e89b-42d3-7456-426614174000',
    ]) {
      expect(
        () => decodeServerEvent({
          ...voiceEnvelope({'from': 'host', 'enabled': true, 'muted': false}),
          'eventId': eventId,
        }),
        throwsA(isA<ProtocolException>()),
        reason: eventId,
      );
    }
  });

  test('accepts canonical UTC voice.state timestamps', () {
    for (final sentAt in [
      '2026-12-08T00:00:00Z',
      '2026-12-08T00:00:00.000Z',
      '2026-12-08T23:59:59.123456789Z',
      '2024-02-29T12:34:56.1Z',
    ]) {
      final event = decodeServerEvent({
        ...voiceEnvelope({'from': 'host', 'enabled': true, 'muted': false}),
        'sentAt': sentAt,
      });

      expect(event.sentAt.isUtc, isTrue);
    }
  });

  test('rejects non-canonical or impossible voice.state timestamps', () {
    for (final sentAt in [
      '2026-12-08',
      '2026-02-30T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-12-08T00:00:00',
      '2026-12-08T00:00:00+03:00',
      '2026-12-08T00:00:00.Z',
      '2026-12-08T24:00:00Z',
      '2026-12-08T00:60:00Z',
      '2026-12-08T00:00:60Z',
    ]) {
      expect(
        () => decodeServerEvent({
          ...voiceEnvelope({'from': 'host', 'enabled': true, 'muted': false}),
          'sentAt': sentAt,
        }),
        throwsA(isA<ProtocolException>()),
        reason: sentAt,
      );
    }
  });
}
