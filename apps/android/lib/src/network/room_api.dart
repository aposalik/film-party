import 'dart:convert';
import 'dart:io';

class RoomApiException implements Exception {
  const RoomApiException(this.code, this.statusCode);
  final String code;
  final int statusCode;
  @override
  String toString() => 'RoomApiException($code, $statusCode)';
}

class JoinedRoom {
  const JoinedRoom({
    required this.roomId,
    required this.viewerToken,
    required this.actorId,
  });
  final String roomId;
  final String viewerToken;
  final String actorId;
}

class IceServerConfig {
  const IceServerConfig({required this.urls, this.username, this.credential});
  final List<String> urls;
  final String? username;
  final String? credential;

  Map<String, dynamic> toWebRtc() => {
    'urls': urls.length == 1 ? urls.single : urls,
    if (username != null) 'username': username,
    if (credential != null) 'credential': credential,
  };
}

class RoomApi {
  RoomApi({HttpClient? client}) : _client = client ?? HttpClient();
  final HttpClient _client;

  Future<JoinedRoom> join(
    Uri backend,
    String roomId,
    String inviteToken,
  ) async {
    final json = await _post(
      _endpoint(backend, '/v1/rooms/join'),
      body: {'roomId': roomId, 'inviteToken': inviteToken},
    );
    return JoinedRoom(
      roomId: json['roomId'] as String,
      viewerToken: json['viewerToken'] as String,
      actorId: json['actorId'] as String,
    );
  }

  Future<List<IceServerConfig>> turnCredentials(
    Uri backend,
    String roomId,
    String viewerToken,
  ) async {
    try {
      final json = await _post(
        _endpoint(backend, '/v1/rooms/$roomId/turn-credentials'),
        bearerToken: viewerToken,
      );
      final servers = json['iceServers'];
      if (servers is! List) return const [];
      return servers
          .map((raw) {
            final value = Map<String, dynamic>.from(raw as Map);
            final rawUrls = value['urls'];
            final urls = rawUrls is String
                ? [rawUrls]
                : List<String>.from(rawUrls as List);
            return IceServerConfig(
              urls: urls,
              username: value['username'] as String?,
              credential: value['credential'] as String?,
            );
          })
          .toList(growable: false);
    } on RoomApiException catch (error) {
      if (error.statusCode == HttpStatus.notFound) return const [];
      rethrow;
    }
  }

  static Uri socketUri(Uri backend, String roomId) => _endpoint(
    backend,
    '/v1/rooms/$roomId/socket',
  ).replace(scheme: backend.scheme == 'https' ? 'wss' : 'ws');

  Future<Map<String, dynamic>> _post(
    Uri uri, {
    Map<String, dynamic>? body,
    String? bearerToken,
  }) async {
    final request = await _client.postUrl(uri);
    request.headers.contentType = ContentType.json;
    request.headers.set(HttpHeaders.acceptHeader, 'application/json');
    if (bearerToken != null) {
      request.headers.set(
        HttpHeaders.authorizationHeader,
        'Bearer $bearerToken',
      );
    }
    request.write(jsonEncode(body ?? const <String, dynamic>{}));
    final response = await request.close();
    final responseBody = await utf8.decoder.bind(response).join();
    Map<String, dynamic> decoded = const {};
    if (responseBody.isNotEmpty) {
      final value = jsonDecode(responseBody);
      if (value is Map) decoded = Map<String, dynamic>.from(value);
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw RoomApiException(
        decoded['code'] as String? ?? 'HTTP_ERROR',
        response.statusCode,
      );
    }
    return decoded;
  }

  static Uri _endpoint(Uri backend, String suffix) {
    final base = backend.path.replaceFirst(RegExp(r'/+$'), '');
    return backend.replace(path: '$base$suffix', query: null, fragment: null);
  }

  void close() => _client.close(force: true);
}
