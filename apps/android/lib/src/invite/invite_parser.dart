class InviteParseException implements Exception {
  const InviteParseException(this.message);
  final String message;
  @override
  String toString() => message;
}

class InviteDetails {
  const InviteDetails({
    required this.backend,
    required this.roomId,
    required this.inviteToken,
  });
  final Uri backend;
  final String roomId;
  final String inviteToken;

  InviteDetails copyWith({Uri? backend}) => InviteDetails(
    backend: backend ?? this.backend,
    roomId: roomId,
    inviteToken: inviteToken,
  );
}

class InviteParser {
  static final RegExp _uuid = RegExp(
    r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$',
  );

  static InviteDetails parse(
    String input, {
    bool rewriteEmulatorLocalhost = false,
  }) {
    final uri = Uri.tryParse(input.trim());
    if (uri == null) {
      throw const InviteParseException('Davet bağlantısı geçersiz.');
    }
    final token = uri.fragment.isEmpty
        ? null
        : Uri.splitQueryString(uri.fragment)['token'];
    if (token == null || token.length < 32) {
      throw const InviteParseException('Davet anahtarı eksik veya geçersiz.');
    }

    late Uri backend;
    late String roomId;
    if (uri.scheme == 'watchtogether') {
      if (uri.host != 'join') {
        throw const InviteParseException('Desteklenmeyen uygulama bağlantısı.');
      }
      final backendValue = uri.queryParameters['backend'];
      roomId = uri.queryParameters['room'] ?? '';
      backend = backendValue == null
          ? Uri()
          : (Uri.tryParse(backendValue) ?? Uri());
    } else if ((uri.scheme == 'http' || uri.scheme == 'https') &&
        uri.host.isNotEmpty) {
      final segments = uri.pathSegments;
      final joinIndex = segments.lastIndexOf('join');
      if (joinIndex < 0 || joinIndex + 1 != segments.length - 1) {
        throw const InviteParseException(
          'Bağlantı /join/<oda> biçiminde olmalı.',
        );
      }
      roomId = segments.last;
      backend = uri.replace(
        pathSegments: segments.sublist(0, joinIndex),
        query: null,
        fragment: null,
      );
    } else {
      throw const InviteParseException(
        'Yalnızca http(s) veya watchtogether bağlantıları desteklenir.',
      );
    }

    if (!_uuid.hasMatch(roomId)) {
      throw const InviteParseException('Oda kimliği geçersiz.');
    }
    if ((backend.scheme != 'http' && backend.scheme != 'https') ||
        backend.host.isEmpty) {
      throw const InviteParseException('Backend adresi geçersiz.');
    }
    backend = _withoutTrailingSlash(backend);
    if (rewriteEmulatorLocalhost &&
        (backend.host == 'localhost' || backend.host == '127.0.0.1')) {
      backend = backend.replace(host: '10.0.2.2');
    }
    return InviteDetails(
      backend: backend,
      roomId: roomId.toLowerCase(),
      inviteToken: token,
    );
  }

  static Uri parseBackend(
    String input, {
    bool rewriteEmulatorLocalhost = false,
  }) {
    var uri = Uri.tryParse(input.trim());
    if (uri == null ||
        (uri.scheme != 'http' && uri.scheme != 'https') ||
        uri.host.isEmpty) {
      throw const InviteParseException('Backend adresi geçersiz.');
    }
    uri = _withoutTrailingSlash(uri.replace(query: null, fragment: null));
    if (rewriteEmulatorLocalhost &&
        (uri.host == 'localhost' || uri.host == '127.0.0.1')) {
      uri = uri.replace(host: '10.0.2.2');
    }
    return uri;
  }

  static Uri _withoutTrailingSlash(Uri uri) {
    final path = uri.path == '/'
        ? ''
        : uri.path.replaceFirst(RegExp(r'/+$'), '');
    return uri.replace(path: path);
  }
}
