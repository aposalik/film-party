import 'package:flutter_webrtc/flutter_webrtc.dart';

typedef ViewerPeerFactory = Future<RTCPeerConnection> Function(
  Map<String, dynamic> configuration,
  Map<String, dynamic> constraints,
);

typedef TrackVolumeSetter = Future<void> Function(
  double volume,
  MediaStreamTrack track,
);

typedef UserMediaGetter = Future<MediaStream> Function(
  Map<String, dynamic> constraints,
);

typedef MicrophoneMuteSetter = Future<void> Function(
  bool muted,
  MediaStreamTrack track,
);

typedef PermissionFailureClassifier = bool Function(Object error);

abstract interface class ViewerRendererBinding {
  RTCVideoRenderer get view;
  Future<void> initialize();
  void setStream(MediaStream? stream);
  Future<void> dispose();
}

Future<RTCPeerConnection> createPluginViewerPeer(
  Map<String, dynamic> configuration,
  Map<String, dynamic> constraints,
) => createPeerConnection(configuration, constraints);

Future<MediaStream> getPluginUserMedia(Map<String, dynamic> constraints) =>
    navigator.mediaDevices.getUserMedia(constraints);

Future<void> setPluginMicrophoneMute(bool muted, MediaStreamTrack track) =>
    Helper.setMicrophoneMute(muted, track);

bool isPluginPermissionFailure(Object error) {
  final value = error.toString().toLowerCase();
  return value.contains('notallowed') ||
      value.contains('permission') ||
      value.contains('security') ||
      value.contains('denied');
}

class PluginViewerRenderer implements ViewerRendererBinding {
  PluginViewerRenderer() : view = RTCVideoRenderer();

  @override
  final RTCVideoRenderer view;

  @override
  Future<void> initialize() => view.initialize();

  @override
  void setStream(MediaStream? stream) {
    view.srcObject = stream;
  }

  @override
  Future<void> dispose() => view.dispose();
}
