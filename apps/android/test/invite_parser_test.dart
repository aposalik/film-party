import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/src/invite/invite_parser.dart';

void main() {
  const room = '123e4567-e89b-42d3-a456-426614174000';
  const token = 'abcdefghijklmnopqrstuvwxyzABCDEF1234567890_-';

  test(
    'strips the invite fragment from the backend and preserves base path',
    () {
      final invite = InviteParser.parse(
        'https://example.com/api/join/$room?source=test#token=$token',
      );
      expect(invite.backend.toString(), 'https://example.com/api');
      expect(invite.backend.hasFragment, isFalse);
      expect(invite.backend.toString(), isNot(contains(token)));
      expect(invite.roomId, room);
      expect(invite.inviteToken, token);
    },
  );

  test('parses custom scheme invite', () {
    final invite = InviteParser.parse(
      'watchtogether://join?backend=https%3A%2F%2Fexample.com%3A8443&room=$room#token=$token',
    );
    expect(invite.backend.toString(), 'https://example.com:8443');
    expect(invite.roomId, room);
  });

  test('strips an encoded fragment from a custom-scheme backend', () {
    const backendSecret = 'encoded-backend-fragment-secret';
    final invite = InviteParser.parse(
      'watchtogether://join?backend=https%3A%2F%2Fexample.com%3A8443%2Fapi%23token%3D$backendSecret&room=$room#token=$token',
    );

    expect(invite.backend.scheme, 'https');
    expect(invite.backend.host, 'example.com');
    expect(invite.backend.port, 8443);
    expect(invite.backend.path, '/api');
    expect(invite.backend.hasFragment, isFalse);
    expect(invite.backend.toString(), isNot(contains(backendSecret)));
  });

  test('rewrites localhost only when requested without retaining secrets', () {
    final rewritten = InviteParser.parse(
      'http://127.0.0.1:3000/join/$room#token=$token',
      rewriteEmulatorLocalhost: true,
    );
    expect(rewritten.backend.toString(), 'http://10.0.2.2:3000');
    expect(rewritten.backend.toString(), isNot(contains(token)));

    final unchanged = InviteParser.parse(
      'http://localhost:3000/join/$room#token=$token',
    );
    expect(unchanged.backend.toString(), 'http://localhost:3000');
  });

  test('sanitizes a manually entered backend before localhost rewrite', () {
    final backend = InviteParser.parseBackend(
      'http://localhost:3000/api/?debug=true#token=$token',
      rewriteEmulatorLocalhost: true,
    );

    expect(backend.toString(), 'http://10.0.2.2:3000/api');
    expect(backend.toString(), isNot(contains(token)));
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
