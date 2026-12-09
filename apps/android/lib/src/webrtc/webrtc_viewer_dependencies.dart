import 'package:flutter_webrtc/flutter_webrtc.dart';

typedef ViewerPeerFactory = Future<RTCPeerConnection> Function(
  Map<String, dynamic> configuration,
  Map<String, dynamic> constraints,
);

typedef TrackVolumeSetter = Future<void> Function(
  double volume,
  MediaStreamTrack track,
);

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
