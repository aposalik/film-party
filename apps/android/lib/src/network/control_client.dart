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
  Future<void>? _closeFuture;
  Future<void>? _disposeFuture;
  bool _closed = false;
  bool _disposed = false;

  Stream<ServerEvent> get events => _events.stream;

  Future<void> connect(Uri socketUri, String token) async {
    if (_disposed) {
      throw StateError('Control client is disposed');
    }
    if (_transport != null || _closeFuture != null) {
      throw StateError('Control client is already connected');
    }

    _closed = false;
    final transport = _transportFactory(socketUri);
    _transport = transport;
    try {
      await transport.ready;
      if (_disposed || !identical(_transport, transport)) {
        throw StateError('Control connection was cancelled');
      }
      _subscription = transport.messages.listen(
        (raw) {
          if (_disposed ||
              !identical(_transport, transport) ||
              _events.isClosed) {
            return;
          }
          try {
            _events.add(decodeServerEvent(raw));
          } catch (error, stack) {
            _events.addError(error, stack);
          }
        },
        onError: (Object error, StackTrace stack) {
          _terminateTransport(transport, error, stack);
        },
        onDone: () {
          _terminateTransport(transport, const ControlDisconnectedException());
        },
        cancelOnError: false,
      );
      _send('session.authenticate', {'token': token});
    } catch (error, stack) {
      final subscription = identical(_transport, transport)
          ? _subscription
          : null;
      if (identical(_transport, transport)) {
        _transport = null;
        _subscription = null;
        _closed = true;
        await _startCleanup(subscription, transport, swallowErrors: true);
      }
      Error.throwWithStackTrace(error, stack);
    }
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
    if (_disposed || transport == null || _closed) {
      throw StateError('Control socket is not connected');
    }
    transport.send(
      jsonEncode(clientEnvelope(type, payload, _uuid.v4(), _now())),
    );
  }

  void _terminateTransport(
    ControlTransport transport,
    Object error, [
    StackTrace? stack,
  ]) {
    if (!identical(_transport, transport)) return;

    final subscription = _subscription;
    _transport = null;
    _subscription = null;
    _closed = true;

    if (!_events.isClosed) {
      if (stack == null) {
        _events.addError(error);
      } else {
        _events.addError(error, stack);
      }
    }
    unawaited(_startCleanup(subscription, transport, swallowErrors: true));
  }

  Future<void> close() {
    final inFlight = _closeFuture;
    if (inFlight != null) return inFlight;

    _closed = true;
    final subscription = _subscription;
    final transport = _transport;
    _subscription = null;
    _transport = null;
    return _startCleanup(subscription, transport);
  }

  Future<void> _startCleanup(
    StreamSubscription<Object?>? subscription,
    ControlTransport? transport, {
    bool swallowErrors = false,
  }) {
    final inFlight = _closeFuture;
    if (inFlight != null) return inFlight;

    late final Future<void> operation;
    operation = _cleanup(subscription, transport, swallowErrors: swallowErrors)
        .whenComplete(() {
          if (identical(_closeFuture, operation)) _closeFuture = null;
        });
    _closeFuture = operation;
    return operation;
  }

  Future<void> _cleanup(
    StreamSubscription<Object?>? subscription,
    ControlTransport? transport, {
    bool swallowErrors = false,
  }) async {
    Object? firstError;
    StackTrace? firstStack;

    try {
      await subscription?.cancel();
    } catch (error, stack) {
      firstError = error;
      firstStack = stack;
    } finally {
      try {
        await transport?.close(1000, 'Client closed');
      } catch (error, stack) {
        firstError ??= error;
        firstStack ??= stack;
      }
    }

    if (!swallowErrors && firstError != null) {
      Error.throwWithStackTrace(firstError, firstStack!);
    }
  }

  Future<void> dispose() {
    final inFlight = _disposeFuture;
    if (inFlight != null) return inFlight;

    _disposed = true;
    final operation = _disposeOwnedResources();
    _disposeFuture = operation;
    return operation;
  }

  Future<void> _disposeOwnedResources() async {
    try {
      await close();
    } finally {
      if (!_events.isClosed) await _events.close();
    }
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
