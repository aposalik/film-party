import 'dart:async';

import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/models/voice_state.dart';
import 'package:watch_together/src/webrtc/webrtc_viewer.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _FakePeer peer;
  late _FakeRenderer renderer;
  late _VolumeRecorder volume;
  late WebRtcViewer viewer;

  setUp(() {
    peer = _FakePeer();
    renderer = _FakeRenderer();
    volume = _VolumeRecorder();
    viewer = WebRtcViewer(
      peerFactory: (_, _) async => peer,
      rendererBinding: renderer,
      setTrackVolume: volume.call,
    );
  });

  tearDown(() async {
    await viewer.dispose();
  });

  test(
    'reserves the four Unified Plan m-lines in deterministic order',
    () async {
      expect(viewer.hostVoiceState.phase, VoicePhase.off);
      expect(viewer.selectedHostVoiceVolume, 1.0);
      expect(viewer.effectiveHostVoiceVolume, 0.0);

      await viewer.initialize(const []);

      expect(peer.transceiverRequests, const [
        (RTCRtpMediaType.RTCRtpMediaTypeVideo, TransceiverDirection.RecvOnly),
        (RTCRtpMediaType.RTCRtpMediaTypeAudio, TransceiverDirection.RecvOnly),
        (RTCRtpMediaType.RTCRtpMediaTypeAudio, TransceiverDirection.RecvOnly),
        (RTCRtpMediaType.RTCRtpMediaTypeAudio, TransceiverDirection.SendOnly),
      ]);
      expect(viewer.movieVideoTransceiver?.transceiverId, 'transceiver-1');
      expect(viewer.movieAudioTransceiver?.transceiverId, 'transceiver-2');
      expect(viewer.hostVoiceTransceiver?.transceiverId, 'transceiver-3');
      expect(viewer.viewerVoiceTransceiver?.transceiverId, 'transceiver-4');
      expect(viewer.viewerVoiceSender, same(peer.addedTransceivers[3].sender));
    },
  );

  test(
    'captures only on explicit enable using reserved viewer sender',
    () async {
      await viewer.dispose();
      var captureCount = 0;
      final microphone = _FakeTrack('audio');
      viewer = WebRtcViewer(
        peerFactory: (_, _) async => peer,
        rendererBinding: renderer,
        setTrackVolume: volume.call,
        getUserMedia: (constraints) async {
          captureCount += 1;
          return _FakeStream('microphone', tracks: [microphone]);
        },
      );

      await viewer.initialize(const []);
      await viewer.acceptOffer('offer');
      expect(captureCount, 0);
      expect(viewer.localVoiceState.phase, VoicePhase.off);

      await viewer.enableMicrophone();

      expect(captureCount, 1);
      expect(viewer.localVoiceState.phase, VoicePhase.live);
      for (final transceiver in peer.addedTransceivers.take(3)) {
        expect((transceiver.sender as _FakeSender).replacements, isEmpty);
      }
      expect((peer.addedTransceivers[3].sender as _FakeSender).replacements, [
        microphone,
      ]);

      await viewer.disableMicrophone();
      expect((peer.addedTransceivers[3].sender as _FakeSender).replacements, [
        microphone,
        null,
      ]);
      expect(viewer.localVoiceState.phase, VoicePhase.off);
    },
  );

  test('routes only exact movie video and host voice transceivers', () async {
    await viewer.initialize(const []);
    final movieVideo = _FakeTrack('video');
    final movieAudio = _FakeTrack('audio');
    final hostVoice = _FakeTrack('audio');
    final unrelatedAudio = _FakeTrack('audio');
    final movieStream = _FakeStream('movie');

    await peer.emitTrack(
      track: movieVideo,
      stream: movieStream,
      transceiver: peer.addedTransceivers[0],
    );
    await peer.emitTrack(
      track: movieAudio,
      transceiver: peer.addedTransceivers[1],
    );
    await peer.emitTrack(
      track: unrelatedAudio,
      transceiverIdentity: 'not-reserved',
      receiverIdentity: peer.addedTransceivers[2].receiver.receiverId,
    );
    await peer.emitTrack(
      track: hostVoice,
      transceiver: peer.addedTransceivers[2],
    );

    expect(renderer.stream, same(movieStream));
    expect(viewer.hostVoiceTrack, same(hostVoice));
    expect(volume.forTrack(movieVideo), isEmpty);
    expect(volume.forTrack(movieAudio), isEmpty);
    expect(volume.forTrack(unrelatedAudio), isEmpty);
    expect(volume.forTrack(hostVoice), [0.0]);
  });

  test(
    'uses receiver identity only when track event lacks transceiver identity',
    () async {
      await viewer.initialize(const []);
      final voice = _FakeTrack('audio');

      await peer.emitTrack(
        track: voice,
        receiverIdentity: peer.addedTransceivers[2].receiver.receiverId,
      );

      expect(viewer.hostVoiceTrack, same(voice));
      expect(volume.forTrack(voice), [0.0]);
    },
  );

  test(
    'stores state and selected volume before the host track arrives',
    () async {
      await viewer.initialize(const []);
      await viewer.applyHostVoiceState(
        VoiceState.fromWire(enabled: true, muted: false),
      );
      await viewer.setHostVoiceVolume(0.4);
      final voice = _FakeTrack('audio');

      await peer.emitTrack(
        track: voice,
        transceiver: peer.addedTransceivers[2],
      );

      expect(viewer.hostVoiceState.phase, VoicePhase.live);
      expect(viewer.selectedHostVoiceVolume, 0.4);
      expect(viewer.effectiveHostVoiceVolume, 0.4);
      expect(volume.forTrack(voice), [0.4]);
    },
  );

  test('mute and off apply zero while preserving the chosen volume', () async {
    await viewer.initialize(const []);
    final voice = _FakeTrack('audio');
    await peer.emitTrack(track: voice, transceiver: peer.addedTransceivers[2]);

    await viewer.setHostVoiceVolume(0.35);
    await viewer.applyHostVoiceState(
      VoiceState.fromWire(enabled: true, muted: false),
    );
    await viewer.applyHostVoiceState(
      VoiceState.fromWire(enabled: true, muted: true),
    );
    expect(viewer.selectedHostVoiceVolume, 0.35);
    expect(viewer.effectiveHostVoiceVolume, 0.0);

    await viewer.applyHostVoiceState(const VoiceState.initial());
    expect(viewer.selectedHostVoiceVolume, 0.35);
    expect(viewer.effectiveHostVoiceVolume, 0.0);

    await viewer.applyHostVoiceState(
      VoiceState.fromWire(enabled: true, muted: false),
    );
    expect(viewer.effectiveHostVoiceVolume, 0.35);
    expect(volume.forTrack(voice), [0.0, 0.0, 0.35, 0.0, 0.0, 0.35]);
  });

  test('clamps finite volume and normalizes non-finite volume', () async {
    await viewer.setHostVoiceVolume(-1);
    expect(viewer.selectedHostVoiceVolume, 0.0);
    await viewer.setHostVoiceVolume(2);
    expect(viewer.selectedHostVoiceVolume, 1.0);
    await viewer.setHostVoiceVolume(double.nan);
    expect(viewer.selectedHostVoiceVolume, 1.0);
    await viewer.setHostVoiceVolume(double.infinity);
    expect(viewer.selectedHostVoiceVolume, 1.0);
  });

  test(
    'replacement and reset silence only reserved host voice tracks',
    () async {
      await viewer.initialize(const []);
      await viewer.applyHostVoiceState(
        VoiceState.fromWire(enabled: true, muted: false),
      );
      await viewer.setHostVoiceVolume(0.6);
      final movieAudio = _FakeTrack('audio');
      final oldVoice = _FakeTrack('audio');
      final newVoice = _FakeTrack('audio');

      await peer.emitTrack(
        track: movieAudio,
        transceiver: peer.addedTransceivers[1],
      );
      await peer.emitTrack(
        track: oldVoice,
        transceiver: peer.addedTransceivers[2],
      );
      await peer.emitTrack(
        track: newVoice,
        transceiver: peer.addedTransceivers[2],
      );
      await viewer.resetSession();

      expect(volume.forTrack(movieAudio), isEmpty);
      expect(volume.forTrack(oldVoice), [0.6, 0.0]);
      expect(volume.forTrack(newVoice), [0.6, 0.0]);
      expect(oldVoice.onEnded, isNull);
      expect(newVoice.onEnded, isNull);
      expect(viewer.hostVoiceTrack, isNull);
      expect(viewer.hostVoiceState.phase, VoicePhase.off);
      expect(viewer.selectedHostVoiceVolume, 1.0);
      expect(viewer.movieVideoTransceiver, isNull);
      expect(viewer.viewerVoiceSender, isNull);
      expect(peer.closed, isTrue);
      expect(peer.disposed, isTrue);
    },
  );

  test('serializes rapid remote volume writes and reset silence', () async {
    await viewer.dispose();
    final deferredVolume = _DeferredVolumeRecorder();
    viewer = WebRtcViewer(
      peerFactory: (_, _) async => peer,
      rendererBinding: renderer,
      setTrackVolume: deferredVolume.call,
    );
    await viewer.initialize(const []);
    final voice = _FakeTrack('audio');

    final arrival = peer.emitTrack(
      track: voice,
      transceiver: peer.addedTransceivers[2],
    );
    await _flushMicrotasks();
    expect(deferredVolume.values, [0.0]);
    deferredVolume.completeNext();
    await arrival;

    final live = viewer.applyHostVoiceState(
      VoiceState.fromWire(enabled: true, muted: false),
    );
    await _flushMicrotasks();
    final selected = viewer.setHostVoiceVolume(0.4);
    final reset = viewer.resetSession();
    await _flushMicrotasks();

    expect(deferredVolume.values, [0.0, 1.0]);
    expect(deferredVolume.maxActive, 1);
    expect(peer.closed, isFalse);

    deferredVolume.completeNext();
    await _flushMicrotasks();
    expect(deferredVolume.values, [0.0, 1.0, 0.4]);
    deferredVolume.completeNext();
    await _flushMicrotasks();
    expect(deferredVolume.values, [0.0, 1.0, 0.4, 0.0]);
    expect(peer.closed, isFalse);

    deferredVolume.completeNext();
    await Future.wait([live, selected, reset]);

    expect(deferredVolume.maxActive, 1);
    expect(peer.closed, isTrue);
    expect(viewer.hostVoiceState.phase, VoicePhase.off);
  });

  test(
    'reset waits for stale replacement silence without restoring new track',
    () async {
      await viewer.dispose();
      final deferredVolume = _DeferredVolumeRecorder();
      viewer = WebRtcViewer(
        peerFactory: (_, _) async => peer,
        rendererBinding: renderer,
        setTrackVolume: deferredVolume.call,
      );
      await viewer.initialize(const []);
      final oldVoice = _FakeTrack('audio');
      final newVoice = _FakeTrack('audio');
      final states = <VoiceState>[];
      final subscription = viewer.hostVoiceStates.listen(states.add);

      final arrival = peer.emitTrack(
        track: oldVoice,
        transceiver: peer.addedTransceivers[2],
      );
      await _flushMicrotasks();
      deferredVolume.completeNext();
      await arrival;
      final live = viewer.applyHostVoiceState(
        VoiceState.fromWire(enabled: true, muted: false),
      );
      await _flushMicrotasks();
      deferredVolume.completeNext();
      await live;
      states.clear();

      final replacement = peer.emitTrack(
        track: newVoice,
        transceiver: peer.addedTransceivers[2],
      );
      await _flushMicrotasks();
      expect(deferredVolume.valuesForTrack(oldVoice), [0.0, 1.0, 0.0]);

      var resetSettled = false;
      final reset = viewer.resetSession().then((_) => resetSettled = true);
      await _flushMicrotasks();
      expect(resetSettled, isFalse);

      deferredVolume.completeNext();
      await _flushMicrotasks();
      expect(deferredVolume.valuesForTrack(newVoice), [0.0]);
      expect(viewer.hostVoiceTrack, isNull);
      expect(newVoice.onEnded, isNull);
      expect(resetSettled, isFalse);

      deferredVolume.completeNext();
      await _flushMicrotasks();
      expect(deferredVolume.valuesForTrack(oldVoice), [0.0, 1.0, 0.0, 0.0]);
      expect(resetSettled, isFalse);

      deferredVolume.completeNext();
      await Future.wait([replacement, reset]);

      expect(viewer.hostVoiceTrack, isNull);
      expect(viewer.hostVoiceState.phase, VoicePhase.off);
      expect(states.map((state) => state.phase).toList(), [VoicePhase.off]);
      expect(peer.closed, isTrue);
      await subscription.cancel();
    },
  );

  test('volume plugin failure becomes generic unavailable state', () async {
    volume.fail = true;
    final failures = <void>[];
    final subscription = viewer.stateFailures.listen(failures.add);
    await viewer.initialize(const []);
    final voice = _FakeTrack('audio');

    await peer.emitTrack(track: voice, transceiver: peer.addedTransceivers[2]);
    await _flushMicrotasks();

    expect(viewer.hostVoiceState.phase, VoicePhase.unavailable);
    expect(failures, hasLength(1));
    await subscription.cancel();
  });
}

class _FakePeer extends RTCPeerConnection {
  final transceiverRequests = <(RTCRtpMediaType, TransceiverDirection)>[];
  final addedTransceivers = <_FakeTransceiver>[];
  bool closed = false;
  bool disposed = false;

  @override
  Future<RTCRtpTransceiver> addTransceiver({
    MediaStreamTrack? track,
    RTCRtpMediaType? kind,
    RTCRtpTransceiverInit? init,
  }) async {
    transceiverRequests.add((kind!, init!.direction!));
    final number = addedTransceivers.length + 1;
    final value = _FakeTransceiver(
      transceiverId: 'transceiver-$number',
      receiver: _FakeReceiver('receiver-$number'),
      sender: _FakeSender('sender-$number'),
    );
    addedTransceivers.add(value);
    return value;
  }

  Future<void> emitTrack({
    required MediaStreamTrack track,
    MediaStream? stream,
    _FakeTransceiver? transceiver,
    String? transceiverIdentity,
    String? receiverIdentity,
  }) async {
    final eventTransceiver = transceiverIdentity == null
        ? transceiver
        : _FakeTransceiver(
            transceiverId: transceiverIdentity,
            receiver: _FakeReceiver(receiverIdentity ?? ''),
            sender: _FakeSender('event-sender'),
          );
    final eventReceiver = transceiver != null
        ? transceiver.receiver
        : receiverIdentity == null
        ? null
        : _FakeReceiver(receiverIdentity);
    final result = onTrack?.call(
      RTCTrackEvent(
        track: track,
        streams: stream == null ? const [] : [stream],
        transceiver: eventTransceiver,
        receiver: eventReceiver,
      ),
    );
    if (result is Future<void>) await result;
  }

  @override
  Future<void> addCandidate(RTCIceCandidate candidate) async {}

  @override
  Future<RTCSessionDescription> createAnswer([
    Map<String, dynamic>? constraints,
  ]) async => RTCSessionDescription('answer', 'answer');

  @override
  Future<void> setLocalDescription(RTCSessionDescription description) async {}

  @override
  Future<void> setRemoteDescription(RTCSessionDescription description) async {}

  @override
  Future<void> close() async {
    closed = true;
  }

  @override
  Future<void> dispose() async {
    disposed = true;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeTransceiver implements RTCRtpTransceiver {
  _FakeTransceiver({
    required this.transceiverId,
    required this.receiver,
    required this.sender,
  });

  @override
  final String transceiverId;
  @override
  final RTCRtpReceiver receiver;
  @override
  final RTCRtpSender sender;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeReceiver implements RTCRtpReceiver {
  _FakeReceiver(this.receiverId);

  @override
  final String receiverId;

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeRenderer implements ViewerRendererBinding {
  @override
  final RTCVideoRenderer view = RTCVideoRenderer();
  MediaStream? stream;
  bool initialized = false;
  bool disposed = false;

  @override
  Future<void> initialize() async {
    initialized = true;
  }

  @override
  void setStream(MediaStream? value) {
    stream = value;
  }

  @override
  Future<void> dispose() async {
    disposed = true;
  }
}

Future<void> _flushMicrotasks() async {
  for (var index = 0; index < 8; index += 1) {
    await Future<void>.value();
  }
}

class _DeferredVolumeRecorder {
  final values = <double>[];
  final tracks = <MediaStreamTrack>[];
  final _pending = <Completer<void>>[];
  int active = 0;
  int maxActive = 0;

  Future<void> call(double value, MediaStreamTrack track) async {
    values.add(value);
    tracks.add(track);
    active += 1;
    if (active > maxActive) maxActive = active;
    final pending = Completer<void>();
    _pending.add(pending);
    await pending.future;
    active -= 1;
  }

  void completeNext() {
    _pending.firstWhere((value) => !value.isCompleted).complete();
  }

  List<double> valuesForTrack(MediaStreamTrack track) => [
    for (var index = 0; index < values.length; index += 1)
      if (identical(tracks[index], track)) values[index],
  ];
}

class _VolumeRecorder {
  final calls = <(double, MediaStreamTrack)>[];
  bool fail = false;

  Future<void> call(double value, MediaStreamTrack track) async {
    if (fail) throw StateError('raw plugin detail');
    calls.add((value, track));
  }

  List<double> forTrack(MediaStreamTrack track) => calls
      .where((call) => identical(call.$2, track))
      .map((call) => call.$1)
      .toList();
}

class _FakeSender implements RTCRtpSender {
  _FakeSender(this.senderId);

  @override
  final String senderId;
  final replacements = <MediaStreamTrack?>[];

  @override
  Future<void> replaceTrack(MediaStreamTrack? track) async {
    replacements.add(track);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeTrack implements MediaStreamTrack {
  _FakeTrack(this.kind);

  @override
  final String kind;
  @override
  StreamTrackCallback? onEnded;
  bool _enabled = true;
  int stopCount = 0;

  @override
  bool get enabled => _enabled;

  @override
  set enabled(bool value) {
    _enabled = value;
  }

  @override
  Future<void> stop() async {
    stopCount += 1;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _FakeStream extends MediaStream {
  _FakeStream(String id, {this.tracks = const []}) : super(id, 'remote');

  final List<MediaStreamTrack> tracks;

  @override
  List<MediaStreamTrack> getTracks() => tracks;

  @override
  List<MediaStreamTrack> getAudioTracks() =>
      tracks.where((track) => track.kind == 'audio').toList();

  @override
  List<MediaStreamTrack> getVideoTracks() =>
      tracks.where((track) => track.kind == 'video').toList();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
