import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/src/invite/invite_parser.dart';

void main() {
  const room = '123e4567-e89b-42d3-a456-426614174000';
  const token = 'abcdefghijklmnopqrstuvwxyzABCDEF1234567890_-';

  test('parses normal backend invite and preserves base path', () {
    final invite = InviteParser.parse(
      'https://example.com/api/join/$room#token=$token',
    );
    expect(invite.backend.toString(), 'https://example.com/api');
    expect(invite.roomId, room);
    expect(invite.inviteToken, token);
  });

  test('parses custom scheme invite', () {
    final invite = InviteParser.parse(
      'watchtogether://join?backend=https%3A%2F%2Fexample.com%3A8443&room=$room#token=$token',
    );
    expect(invite.backend.toString(), 'https://example.com:8443');
    expect(invite.roomId, room);
  });

  test('rewrites localhost only when requested', () {
    final rewritten = InviteParser.parse(
      'http://127.0.0.1:3000/join/$room#token=$token',
      rewriteEmulatorLocalhost: true,
    );
    expect(rewritten.backend.host, '10.0.2.2');

    final unchanged = InviteParser.parse(
      'http://localhost:3000/join/$room#token=$token',
    );
    expect(unchanged.backend.host, 'localhost');
  });

  test('rejects missing token and invalid room', () {
    expect(
      () => InviteParser.parse('https://example.com/join/$room'),
      throwsA(isA<InviteParseException>()),
    );
    expect(
      () => InviteParser.parse('https://example.com/join/nope#token=$token'),
      throwsA(isA<InviteParseException>()),
    );
  });
}
