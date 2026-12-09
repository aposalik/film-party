import 'dart:convert';

import '../../models/voice_state.dart';

enum ActorRole { host, viewer }

enum PlaybackStatus { idle, playing, paused, seeking, ended }

enum SourceKind { chromeTab, localFile }

class ProtocolException implements Exception {
  const ProtocolException(this.message);
  final String message;
  @override
  String toString() => 'ProtocolException: $message';
}

class PlaybackState {
  const PlaybackState({
    required this.revision,
    required this.status,
    required this.sourceKind,
    required this.positionMs,
    required this.durationMs,
    required this.updatedAt,
  });

  factory PlaybackState.fromJson(Map<String, dynamic> json) => PlaybackState(
    revision: _int(json, 'revision'),
    status: PlaybackStatus.values.byName(_string(json, 'status')),
    sourceKind: switch (json['sourceKind']) {
      null => null,
      'chrome-tab' => SourceKind.chromeTab,
      'local-file' => SourceKind.localFile,
      _ => throw const ProtocolException('Invalid sourceKind'),
    },
    positionMs: _int(json, 'positionMs'),
    durationMs: json['durationMs'] == null ? null : _int(json, 'durationMs'),
    updatedAt: DateTime.parse(_string(json, 'updatedAt')),
  );

  final int revision;
  final PlaybackStatus status;
  final SourceKind? sourceKind;
  final int positionMs;
  final int? durationMs;
  final DateTime updatedAt;

  Duration get projectedPosition {
    if (status != PlaybackStatus.playing) {
      return Duration(milliseconds: positionMs);
    }
    final elapsed = DateTime.now()
        .toUtc()
        .difference(updatedAt.toUtc())
        .inMilliseconds;
    final value = positionMs + (elapsed < 0 ? 0 : elapsed);
    return Duration(
      milliseconds: durationMs == null ? value : value.clamp(0, durationMs!),
    );
  }
}

class PlaybackCommand {
  const PlaybackCommand({
    required this.commandId,
    required this.baseRevision,
    required this.action,
    this.targetPositionMs,
  });
  final String commandId;
  final int baseRevision;
  final String action;
  final int? targetPositionMs;

  Map<String, dynamic> toJson() => {
    'commandId': commandId,
    'baseRevision': baseRevision,
    'action': action,
    if (targetPositionMs != null) 'targetPositionMs': targetPositionMs,
  };
}

class IcePayload {
  const IcePayload({
    required this.candidate,
    this.sdpMid,
    this.sdpMLineIndex,
    this.from,
  });
  factory IcePayload.fromJson(Map<String, dynamic> json) => IcePayload(
    candidate: _string(json, 'candidate'),
    sdpMid: json['sdpMid'] as String?,
    sdpMLineIndex: json['sdpMLineIndex'] as int?,
    from: json['from'] == null
        ? null
        : ActorRole.values.byName(_string(json, 'from')),
  );
  final String candidate;
  final String? sdpMid;
  final int? sdpMLineIndex;
  final ActorRole? from;

  Map<String, dynamic> toJson() => {
    'candidate': candidate,
    'sdpMid': sdpMid,
    'sdpMLineIndex': sdpMLineIndex,
  };
}

sealed class ServerEvent {
  const ServerEvent(this.eventId, this.sentAt);
  final String eventId;
  final DateTime sentAt;
}

class SessionAuthenticated extends ServerEvent {
  const SessionAuthenticated(
    super.eventId,
    super.sentAt,
    this.actorId,
    this.role,
  );
  final String actorId;
  final ActorRole role;
}

class PresenceSnapshot extends ServerEvent {
  const PresenceSnapshot(
    super.eventId,
    super.sentAt,
    this.hostConnected,
    this.viewerConnected,
  );
  final bool hostConnected;
  final bool viewerConnected;
}

class SignalOffer extends ServerEvent {
  const SignalOffer(super.eventId, super.sentAt, this.from, this.sdp);
  final ActorRole from;
  final String sdp;
}

class SignalAnswer extends ServerEvent {
  const SignalAnswer(super.eventId, super.sentAt, this.from, this.sdp);
  final ActorRole from;
  final String sdp;
}

class SignalIce extends ServerEvent {
  const SignalIce(super.eventId, super.sentAt, this.ice);
  final IcePayload ice;
}

class PlaybackStateEvent extends ServerEvent {
  const PlaybackStateEvent(super.eventId, super.sentAt, this.state);
  final PlaybackState state;
}

class PlaybackCommandEvent extends ServerEvent {
  const PlaybackCommandEvent(
    super.eventId,
    super.sentAt,
    this.from,
    this.command,
  );
  final ActorRole from;
  final Map<String, dynamic> command;
}

class VoiceStateEvent extends ServerEvent {
  const VoiceStateEvent(
    super.eventId,
    super.sentAt, {
    required this.from,
    required this.state,
  });

  final ActorRole from;
  final VoiceState state;
}

class ChatMessage extends ServerEvent {
  const ChatMessage(
    super.eventId,
    super.sentAt, {
    required this.messageId,
    required this.from,
    required this.text,
    required this.createdAt,
  });
  final String messageId;
  final ActorRole from;
  final String text;
  final DateTime createdAt;
}

class RoomEnded extends ServerEvent {
  const RoomEnded(super.eventId, super.sentAt, this.reason);
  final String reason;
}

class ProtocolErrorEvent extends ServerEvent {
  const ProtocolErrorEvent(
    super.eventId,
    super.sentAt, {
    required this.code,
    required this.message,
    this.currentState,
  });
  final String code;
  final String message;
  final PlaybackState? currentState;
}

ServerEvent decodeServerEvent(Object? raw) {
  final root = raw is String ? jsonDecode(raw) : raw;
  if (root is! Map<String, dynamic> || root['protocolVersion'] != 1) {
    throw const ProtocolException('Invalid protocol envelope');
  }
  final type = _string(root, 'type');
  if (type == 'voice.state') return _decodeVoiceStateEvent(root);

  final id = _string(root, 'eventId');
  final sentAt = DateTime.parse(_string(root, 'sentAt'));
  final payload = _map(root, 'payload');
  return switch (type) {
    'session.authenticated' => SessionAuthenticated(
      id,
      sentAt,
      _string(payload, 'actorId'),
      ActorRole.values.byName(_string(payload, 'role')),
    ),
    'presence.snapshot' => PresenceSnapshot(
      id,
      sentAt,
      _bool(payload, 'hostConnected'),
      _bool(payload, 'viewerConnected'),
    ),
    'signal.offer' => SignalOffer(
      id,
      sentAt,
      ActorRole.values.byName(_string(payload, 'from')),
      _string(payload, 'sdp'),
    ),
    'signal.answer' => SignalAnswer(
      id,
      sentAt,
      ActorRole.values.byName(_string(payload, 'from')),
      _string(payload, 'sdp'),
    ),
    'signal.ice' => SignalIce(id, sentAt, IcePayload.fromJson(payload)),
    'playback.state' => PlaybackStateEvent(
      id,
      sentAt,
      PlaybackState.fromJson(payload),
    ),
    'playback.command' => PlaybackCommandEvent(
      id,
      sentAt,
      ActorRole.values.byName(_string(payload, 'from')),
      _map(payload, 'command'),
    ),
    'chat.message' => ChatMessage(
      id,
      sentAt,
      messageId: _string(payload, 'messageId'),
      from: ActorRole.values.byName(_string(payload, 'from')),
      text: _string(payload, 'text'),
      createdAt: DateTime.parse(_string(payload, 'createdAt')),
    ),
    'room.ended' => RoomEnded(id, sentAt, _string(payload, 'reason')),
    'error.protocol' => ProtocolErrorEvent(
      id,
      sentAt,
      code: _string(payload, 'code'),
      message: _string(payload, 'message'),
      currentState: payload['currentState'] == null
          ? null
          : PlaybackState.fromJson(
              Map<String, dynamic>.from(payload['currentState'] as Map),
            ),
    ),
    _ => throw ProtocolException('Unknown event type: $type'),
  };
}

VoiceStateEvent _decodeVoiceStateEvent(Map<String, dynamic> root) {
  if (!_hasExactKeys(root, const {
    'protocolVersion',
    'eventId',
    'sentAt',
    'type',
    'payload',
  })) {
    throw const ProtocolException('Invalid voice.state envelope');
  }

  final eventId = _parseVoiceEventId(_string(root, 'eventId'));
  final sentAt = _parseVoiceSentAt(_string(root, 'sentAt'));
  final payload = _map(root, 'payload');
  if (!_hasExactKeys(payload, const {'from', 'enabled', 'muted'})) {
    throw const ProtocolException('Invalid voice.state payload');
  }

  final from = switch (payload['from']) {
    'host' => ActorRole.host,
    'viewer' => ActorRole.viewer,
    _ => throw const ProtocolException('Invalid voice.state sender'),
  };
  final enabled = _bool(payload, 'enabled');
  final muted = _bool(payload, 'muted');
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

final RegExp _sharedUuid = RegExp(
  r'^(?:'
  r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-'
  r'[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}'
  r'|00000000-0000-0000-0000-000000000000'
  r'|ffffffff-ffff-ffff-ffff-ffffffffffff)$',
);

String _parseVoiceEventId(String value) {
  if (!_sharedUuid.hasMatch(value)) {
    throw const ProtocolException('Invalid voice.state eventId');
  }
  return value;
}

final RegExp _voiceUtcDateTime = RegExp(
  r'^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$',
);

DateTime _parseVoiceSentAt(String value) {
  final match = _voiceUtcDateTime.firstMatch(value);
  if (match == null) {
    throw const ProtocolException('Invalid voice.state sentAt');
  }

  final year = int.parse(match.group(1)!);
  final month = int.parse(match.group(2)!);
  final day = int.parse(match.group(3)!);
  if (month < 1 || month > 12 || day < 1 || day > _daysInMonth(year, month)) {
    throw const ProtocolException('Invalid voice.state sentAt');
  }

  return DateTime.parse(value);
}

int _daysInMonth(int year, int month) => switch (month) {
  2 => _isLeapYear(year) ? 29 : 28,
  4 || 6 || 9 || 11 => 30,
  _ => 31,
};

bool _isLeapYear(int year) =>
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);

bool _hasExactKeys(Map<String, dynamic> value, Set<String> expected) =>
    value.length == expected.length && value.keys.every(expected.contains);

Map<String, dynamic> clientEnvelope(
  String type,
  Map<String, dynamic> payload,
  String eventId,
  DateTime now,
) => {
  'protocolVersion': 1,
  'eventId': eventId,
  'sentAt': now.toUtc().toIso8601String(),
  'type': type,
  'payload': payload,
};

Map<String, dynamic> _map(Map<String, dynamic> json, String key) {
  final value = json[key];
  if (value is Map<String, dynamic>) return value;
  if (value is Map) {
    try {
      return Map<String, dynamic>.from(value);
    } on Object {
      throw ProtocolException('Invalid $key');
    }
  }
  throw ProtocolException('Invalid $key');
}

String _string(Map<String, dynamic> json, String key) {
  final value = json[key];
  if (value is String) return value;
  throw ProtocolException('Invalid $key');
}

int _int(Map<String, dynamic> json, String key) {
  final value = json[key];
  if (value is int) return value;
  throw ProtocolException('Invalid $key');
}

bool _bool(Map<String, dynamic> json, String key) {
  final value = json[key];
  if (value is bool) return value;
  throw ProtocolException('Invalid $key');
}
