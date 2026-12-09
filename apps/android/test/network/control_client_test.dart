import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:uuid/uuid.dart';
import 'package:watch_together/src/network/control_client.dart';

void main() {
  final now = DateTime.utc(2026, 12, 9, 7, 16);
  final socketUri = Uri.parse('ws://localhost/rooms/room/socket');

  ControlClient clientFor(List<FakeControlTransport> transports) {
    var index = 0;
    return ControlClient(
      uuid: const FixedUuid(),
      now: () => now,
      transportFactory: (_) => transports[index++],
    );
  }

  test(
    'connect preserves authentication over the configured transport',
    () async {
      final transport = FakeControlTransport();
      final client = clientFor([transport]);
      addTearDown(client.dispose);

      await client.connect(socketUri, 'test-token');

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
      final client = clientFor([transport]);
      addTearDown(client.dispose);
      await client.connect(socketUri, 'test-token');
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
    final client = clientFor([transport]);
    addTearDown(client.dispose);
    await client.connect(socketUri, 'test-token');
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

  test('connect after dispose fails without creating a transport', () async {
    var transportsCreated = 0;
    final client = ControlClient(
      transportFactory: (_) {
        transportsCreated += 1;
        return FakeControlTransport();
      },
    );

    await client.dispose();

    await expectLater(
      client.connect(socketUri, 'test-token'),
      throwsA(isA<StateError>()),
    );
    expect(transportsCreated, 0);
    expect(
      () => client.sendVoiceState(enabled: true, muted: false),
      throwsStateError,
    );
  });

  test(
    'dispose while ready is pending cleans transport and fails connect',
    () async {
      final readyGate = Completer<void>();
      final transport = FakeControlTransport(readyGate: readyGate);
      final client = clientFor([transport]);

      final connecting = client.connect(socketUri, 'test-token');
      await Future<void>.delayed(Duration.zero);
      await client.dispose();

      expect(transport.closeCalls, 1);
      readyGate.complete();
      await expectLater(connecting, throwsA(isA<StateError>()));
    },
  );

  test('repeated dispose is idempotent and keeps events closed', () async {
    final client = ControlClient();

    final first = client.dispose();
    final second = client.dispose();

    await Future.wait([first, second]);
    await expectLater(client.events, emitsDone);
  });

  test('cleans up a failed ready and permits a successful retry', () async {
    final failed = FakeControlTransport(readyError: StateError('ready failed'));
    final retry = FakeControlTransport();
    final client = clientFor([failed, retry]);
    addTearDown(client.dispose);

    await expectLater(
      client.connect(socketUri, 'test-token'),
      throwsA(isA<StateError>()),
    );
    expect(failed.closeCalls, 1);

    await client.connect(socketUri, 'test-token');
    expect(retry.sent, hasLength(1));
  });

  test('cleans up a failed authentication send and permits retry', () async {
    final failed = FakeControlTransport(sendError: StateError('send failed'));
    final retry = FakeControlTransport();
    final client = clientFor([failed, retry]);
    addTearDown(client.dispose);

    await expectLater(
      client.connect(socketUri, 'test-token'),
      throwsA(isA<StateError>()),
    );
    expect(failed.closeCalls, 1);

    await client.connect(socketUri, 'test-token');
    expect(retry.sent, hasLength(1));
  });

  test('transport error is terminal before listeners are notified', () async {
    final transport = FakeControlTransport();
    final client = clientFor([transport]);
    addTearDown(client.dispose);
    final errors = <Object>[];
    final eventsSubscription = client.events.listen(
      (_) {},
      onError: (Object error) {
        errors.add(error);
        expect(
          () => client.sendVoiceState(enabled: true, muted: false),
          throwsStateError,
        );
      },
    );
    addTearDown(eventsSubscription.cancel);
    await client.connect(socketUri, 'test-token');

    transport.emitError(StateError('socket failed'));
    await transport.emitDone();
    await Future<void>.delayed(Duration.zero);

    expect(errors, hasLength(1));
    expect(transport.closeCalls, 1);
  });

  test('error followed by done emits only one terminal error', () async {
    final transport = FakeControlTransport();
    final client = clientFor([transport]);
    addTearDown(client.dispose);
    final errors = <Object>[];
    final eventsSubscription = client.events.listen(
      (_) {},
      onError: errors.add,
    );
    addTearDown(eventsSubscription.cancel);
    await client.connect(socketUri, 'test-token');

    transport.emitError(StateError('socket failed'));
    await transport.emitDone();
    await Future<void>.delayed(Duration.zero);

    expect(errors, hasLength(1));
  });

  test('terminal cleanup failures do not escape as unhandled errors', () async {
    final transport = FakeControlTransport(
      closeError: StateError('close failed'),
    );
    final client = clientFor([transport]);
    addTearDown(client.dispose);
    final errors = <Object>[];
    final eventsSubscription = client.events.listen(
      (_) {},
      onError: errors.add,
    );
    addTearDown(eventsSubscription.cancel);
    await client.connect(socketUri, 'test-token');

    transport.emitError(StateError('socket failed'));
    await Future<void>.delayed(Duration.zero);

    expect(errors, hasLength(1));
    expect(transport.closeCalls, 1);
  });

  test(
    'concurrent close callers await one cleanup and reconnect works',
    () async {
      final closeGate = Completer<void>();
      final first = FakeControlTransport(closeGate: closeGate);
      final retry = FakeControlTransport();
      final client = clientFor([first, retry]);
      addTearDown(client.dispose);
      await client.connect(socketUri, 'test-token');

      final firstClose = client.close();
      final secondClose = client.close();
      var secondCompleted = false;
      unawaited(secondClose.then((_) => secondCompleted = true));
      await Future<void>.delayed(Duration.zero);

      expect(first.closeCalls, 1);
      expect(secondCompleted, isFalse);

      closeGate.complete();
      await Future.wait([firstClose, secondClose]);
      await client.connect(socketUri, 'test-token');
      expect(retry.sent, hasLength(1));
    },
  );

  test(
    'close clears ownership and still closes transport if cancel fails',
    () async {
      final failed = FakeControlTransport(
        cancelError: StateError('cancel failed'),
      );
      final retry = FakeControlTransport();
      final client = clientFor([failed, retry]);
      addTearDown(client.dispose);
      await client.connect(socketUri, 'test-token');

      await expectLater(client.close(), throwsA(isA<StateError>()));
      expect(failed.closeCalls, 1);

      await client.connect(socketUri, 'test-token');
      expect(retry.sent, hasLength(1));
    },
  );

  test('close clears ownership when transport close throws', () async {
    final failed = FakeControlTransport(closeError: StateError('close failed'));
    final retry = FakeControlTransport();
    final client = clientFor([failed, retry]);
    addTearDown(client.dispose);
    await client.connect(socketUri, 'test-token');

    await expectLater(client.close(), throwsA(isA<StateError>()));

    await client.connect(socketUri, 'test-token');
    expect(retry.sent, hasLength(1));
  });

  test(
    'dispose closes the event stream even when transport close throws',
    () async {
      final transport = FakeControlTransport(
        closeError: StateError('close failed'),
      );
      final client = clientFor([transport]);
      await client.connect(socketUri, 'test-token');

      await expectLater(client.dispose(), throwsA(isA<StateError>()));
      await expectLater(client.events, emitsDone);
    },
  );
}

class FixedUuid extends Uuid {
  const FixedUuid();

  static const value = '123e4567-e89b-42d3-a456-426614174000';

  @override
  String v4({Map<String, dynamic>? options, dynamic config}) => value;
}

class FakeControlTransport implements ControlTransport {
  FakeControlTransport({
    this.readyError,
    this.readyGate,
    this.sendError,
    this.closeError,
    this.cancelError,
    this.closeGate,
  }) : _messages = StreamController<Object?>(
         sync: true,
         onCancel: cancelError == null
             ? null
             : () => Future<void>.error(cancelError),
       );

  final Object? readyError;
  final Completer<void>? readyGate;
  final Object? sendError;
  final Object? closeError;
  final Object? cancelError;
  final Completer<void>? closeGate;
  final StreamController<Object?> _messages;
  final List<String> sent = [];
  int closeCalls = 0;

  @override
  Future<void> get ready {
    final error = readyError;
    if (error != null) return Future<void>.error(error);
    return readyGate?.future ?? Future<void>.value();
  }

  @override
  Stream<Object?> get messages => _messages.stream;

  @override
  void send(String message) {
    final error = sendError;
    if (error != null) throw error;
    sent.add(message);
  }

  void emitError(Object error) => _messages.addError(error);
  Future<void> emitDone() => _messages.close();

  @override
  Future<void> close([int? code, String? reason]) async {
    closeCalls += 1;
    final gate = closeGate;
    if (gate != null) await gate.future;
    final error = closeError;
    if (error != null) throw error;
  }
}
