import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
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
}
