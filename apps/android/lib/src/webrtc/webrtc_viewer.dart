import 'dart:async';

import 'package:flutter_webrtc/flutter_webrtc.dart';

import '../network/room_api.dart';
import '../protocol/protocol.dart';

class WebRtcViewer {
  WebRtcViewer();

  final RTCVideoRenderer renderer = RTCVideoRenderer();
  final StreamController<String> _connectionStates =
      StreamController.broadcast();
  final StreamController<String> _iceStates = StreamController.broadcast();
  RTCPeerConnection? _peer;
  void Function(IcePayload ice)? onLocalIce;
  final List<RTCIceCandidate> _pendingRemoteIce = [];
  bool _remoteDescriptionSet = false;
  bool _rendererInitialized = false;

  Stream<String> get connectionStates => _connectionStates.stream;
  Stream<String> get iceStates => _iceStates.stream;

  Future<void> initialize(List<IceServerConfig> turnServers) async {
    await resetSession();
    if (!_rendererInitialized) {
      await renderer.initialize();
      _rendererInitialized = true;
    }
    final iceServers = <Map<String, dynamic>>[
      const {'urls': 'stun:stun.l.google.com:19302'},
      ...turnServers.map((server) => server.toWebRtc()),
    ];
    final peer = await createPeerConnection(
      {'iceServers': iceServers, 'sdpSemantics': 'unified-plan'},
      {'mandatory': <String, dynamic>{}, 'optional': <Map<String, dynamic>>[]},
    );
    _peer = peer;
    await peer.addTransceiver(
      kind: RTCRtpMediaType.RTCRtpMediaTypeVideo,
      init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
    );
    await peer.addTransceiver(
      kind: RTCRtpMediaType.RTCRtpMediaTypeAudio,
      init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
    );
    peer.onIceCandidate = (candidate) {
      final value = candidate.candidate;
      if (value == null || value.isEmpty) return;
      onLocalIce?.call(
        IcePayload(
          candidate: value,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
        ),
      );
    };
    peer.onTrack = (event) {
      if (event.track.kind == 'video' && event.streams.isNotEmpty) {
        renderer.srcObject = event.streams.first;
      }
    };
    peer.onConnectionState = (state) => _connectionStates.add(state.name);
    peer.onIceConnectionState = (state) => _iceStates.add(state.name);
  }

  Future<String> acceptOffer(String sdp) async {
    final peer = _requirePeer();
    await peer.setRemoteDescription(RTCSessionDescription(sdp, 'offer'));
    _remoteDescriptionSet = true;
    for (final candidate in _pendingRemoteIce) {
      await peer.addCandidate(candidate);
    }
    _pendingRemoteIce.clear();
    final answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    final answerSdp = answer.sdp;
    if (answerSdp == null || answerSdp.isEmpty) {
      throw StateError('WebRTC answer SDP is empty');
    }
    return answerSdp;
  }

  Future<void> addRemoteIce(IcePayload ice) async {
    final candidate = RTCIceCandidate(
      ice.candidate,
      ice.sdpMid,
      ice.sdpMLineIndex,
    );
    if (!_remoteDescriptionSet) {
      _pendingRemoteIce.add(candidate);
      return;
    }
    await _requirePeer().addCandidate(candidate);
  }

  RTCPeerConnection _requirePeer() {
    final peer = _peer;
    if (peer == null) throw StateError('WebRTC viewer is not initialized');
    return peer;
  }

  Future<void> resetSession() async {
    onLocalIce = null;
    _pendingRemoteIce.clear();
    _remoteDescriptionSet = false;
    if (_rendererInitialized) renderer.srcObject = null;
    final peer = _peer;
    _peer = null;
    if (peer != null) {
      await peer.close();
      await peer.dispose();
    }
  }

  Future<void> dispose() async {
    await resetSession();
    if (_rendererInitialized) await renderer.dispose();
    _rendererInitialized = false;
    await _connectionStates.close();
    await _iceStates.close();
  }
}
