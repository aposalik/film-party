import 'dart:async';

import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/models/voice_state.dart';
import 'package:watch_together/src/protocol/protocol.dart';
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

  test('reset cancels a delayed provisional peer factory', () async {
    await viewer.dispose();
    final factory = Completer<RTCPeerConnection>();
    final stalePeer = _FakePeer();
    viewer = WebRtcViewer(
      peerFactory: (_, _) => factory.future,
      rendererBinding: renderer,
      setTrackVolume: volume.call,
    );

    final initializing = viewer.initialize(const []);
    await _flushMicrotasks();
    final resetting = viewer.resetSession();
    factory.complete(stalePeer);
    await Future.wait([initializing, resetting]);

    expect(stalePeer.closed, isTrue);
    expect(stalePeer.disposed, isTrue);
    expect(viewer.viewerVoiceSender, isNull);
    expect(viewer.hostVoiceTransceiver, isNull);
  });

  test('reset reports delayed factory cleanup failures', () async {
    await viewer.dispose();
    final factory = Completer<RTCPeerConnection>();
    final stalePeer = _FakePeer()
      ..failClose = true
      ..failDispose = true;
    viewer = WebRtcViewer(
      peerFactory: (_, _) => factory.future,
      rendererBinding: renderer,
      setTrackVolume: volume.call,
    );

    final initializing = viewer.initialize(const []);
    final initializeExpectation = expectLater(initializing, throwsStateError);
    await _flushMicrotasks();
    final resetting = viewer.resetSession();
    final resetExpectation = expectLater(resetting, throwsStateError);
    factory.complete(stalePeer);
    await Future.wait([initializeExpectation, resetExpectation]);

    expect(stalePeer.closeCount, 1);
    expect(stalePeer.disposeCount, 1);
    expect(viewer.viewerVoiceSender, isNull);
  });

  test('dispose cancels a delayed provisional peer factory', () async {
    await viewer.dispose();
    final factory = Completer<RTCPeerConnection>();
    final stalePeer = _FakePeer();
    viewer = WebRtcViewer(
      peerFactory: (_, _) => factory.future,
      rendererBinding: renderer,
      setTrackVolume: volume.call,
    );

    final initializing = viewer.initialize(const []);
    await _flushMicrotasks();
    final disposing = viewer.dispose();
    factory.complete(stalePeer);
    await Future.wait([initializing, disposing]);

    expect(stalePeer.closed, isTrue);
    expect(stalePeer.disposed, isTrue);
    expect(viewer.viewerVoiceSender, isNull);
  });

  test('a later initialize supersedes a delayed initialize', () async {
    await viewer.dispose();
    final firstFactory = Completer<RTCPeerConnection>();
    final secondFactory = Completer<RTCPeerConnection>();
    final firstPeer = _FakePeer();
    final secondPeer = _FakePeer();
    var factoryCalls = 0;
    viewer = WebRtcViewer(
      peerFactory: (_, _) {
        factoryCalls += 1;
        return factoryCalls == 1 ? firstFactory.future : secondFactory.future;
      },
      rendererBinding: renderer,
      setTrackVolume: volume.call,
    );

    final firstInitialize = viewer.initialize(const []);
    await _flushMicrotasks();
    final secondInitialize = viewer.initialize(const []);
    firstFactory.complete(firstPeer);
    await _flushMicrotasks();
    expect(factoryCalls, 2);
    secondFactory.complete(secondPeer);
    await Future.wait([firstInitialize, secondInitialize]);

    expect(firstPeer.closed, isTrue);
    expect(firstPeer.disposed, isTrue);
    expect(
      viewer.viewerVoiceSender,
      same(secondPeer.addedTransceivers[3].sender),
    );
  });

  test('reset cancels initialize waiting on a transceiver', () async {
    await viewer.dispose();
    final provisionalPeer = _FakePeer();
    final firstAdd = Completer<void>();
    provisionalPeer.addGates[1] = firstAdd;
    viewer = WebRtcViewer(
      peerFactory: (_, _) async => provisionalPeer,
      rendererBinding: renderer,
      setTrackVolume: volume.call,
    );

    final initializing = viewer.initialize(const []);
    await _flushMicrotasks();
    final resetting = viewer.resetSession();
    firstAdd.complete();
    await Future.wait([initializing, resetting]);

    expect(provisionalPeer.closed, isTrue);
    expect(provisionalPeer.disposed, isTrue);
    expect(viewer.movieVideoTransceiver, isNull);
  });

  test('reset reports delayed transceiver cleanup failures', () async {
    await viewer.dispose();
    final provisionalPeer = _FakePeer()
      ..failClose = true
      ..failDispose = true;
    final firstAdd = Completer<void>();
    provisionalPeer.addGates[1] = firstAdd;
    viewer = WebRtcViewer(
      peerFactory: (_, _) async => provisionalPeer,
      rendererBinding: renderer,
      setTrackVolume: volume.call,
    );

    final initializing = viewer.initialize(const []);
    final initializeExpectation = expectLater(initializing, throwsStateError);
    await _flushMicrotasks();
    final resetting = viewer.resetSession();
    final resetExpectation = expectLater(resetting, throwsStateError);
    firstAdd.complete();
    await Future.wait([initializeExpectation, resetExpectation]);

    expect(provisionalPeer.closeCount, 1);
    expect(provisionalPeer.disposeCount, 1);
    expect(viewer.movieVideoTransceiver, isNull);
  });

  test('partial transceiver failure cleans the provisional peer', () async {
    await viewer.dispose();
    final provisionalPeer = _FakePeer()..failAddAt = 3;
    viewer = WebRtcViewer(
      peerFactory: (_, _) async => provisionalPeer,
      rendererBinding: renderer,
      setTrackVolume: volume.call,
    );

    await expectLater(viewer.initialize(const []), throwsStateError);

    expect(provisionalPeer.closed, isTrue);
    expect(provisionalPeer.disposed, isTrue);
    expect(viewer.movieVideoTransceiver, isNull);
    expect(viewer.viewerVoiceSender, isNull);
  });

  test('close failure still disposes peer and clears ownership', () async {
    await viewer.dispose();
    final failingPeer = _FakePeer()..failClose = true;
    viewer = WebRtcViewer(
      peerFactory: (_, _) async => failingPeer,
      rendererBinding: renderer,
      setTrackVolume: volume.call,
    );
    await viewer.initialize(const []);
    renderer.failSetStream = true;

    await expectLater(viewer.resetSession(), throwsStateError);

    expect(failingPeer.closeCount, 1);
    expect(failingPeer.disposeCount, 1);
    expect(viewer.viewerVoiceSender, isNull);
    expect(viewer.hostVoiceTrack, isNull);
    expect(failingPeer.onIceCandidate, isNull);
    expect(failingPeer.onTrack, isNull);
    expect(failingPeer.onConnectionState, isNull);
    expect(failingPeer.onIceConnectionState, isNull);
    renderer.failSetStream = false;
  });

  test('renderer dispose failure happens after peer cleanup', () async {
    final secondaryPeer = _FakePeer();
    final secondaryRenderer = _FakeRenderer()..failDispose = true;
    final secondaryViewer = WebRtcViewer(
      peerFactory: (_, _) async => secondaryPeer,
      rendererBinding: secondaryRenderer,
      setTrackVolume: volume.call,
    );
    await secondaryViewer.initialize(const []);

    await expectLater(secondaryViewer.dispose(), throwsStateError);

    expect(secondaryPeer.closed, isTrue);
    expect(secondaryPeer.disposed, isTrue);
    expect(secondaryRenderer.disposed, isTrue);
    expect(secondaryViewer.viewerVoiceSender, isNull);
  });

  test('saved peer callbacks publish nothing after dispose', () async {
    await viewer.initialize(const []);
    final localIce = <Object>[];
    final connections = <String>[];
    final iceStates = <String>[];
    viewer.onLocalIce = localIce.add;
    final connectionSubscription = viewer.connectionStates.listen(
      connections.add,
    );
    final iceSubscription = viewer.iceStates.listen(iceStates.add);
    final iceCallback = peer.onIceCandidate;
    final trackCallback = peer.onTrack;
    final connectionCallback = peer.onConnectionState;
    final iceStateCallback = peer.onIceConnectionState;
    final hostTransceiver = peer.addedTransceivers[2];

    await viewer.dispose();
    iceCallback?.call(RTCIceCandidate('candidate', '0', 0));
    connectionCallback?.call(
      RTCPeerConnectionState.RTCPeerConnectionStateConnected,
    );
    iceStateCallback?.call(
      RTCIceConnectionState.RTCIceConnectionStateConnected,
    );
    final trackResult = trackCallback?.call(
      RTCTrackEvent(
        track: _FakeTrack('audio'),
        streams: const [],
        transceiver: hostTransceiver,
        receiver: hostTransceiver.receiver,
      ),
    );
    if (trackResult is Future<void>) await trackResult;
    await _flushMicrotasks();

    expect(localIce, isEmpty);
    expect(connections, isEmpty);
    expect(iceStates, isEmpty);
    expect(viewer.hostVoiceTrack, isNull);
    await connectionSubscription.cancel();
    await iceSubscription.cancel();
  });

  test(
    'renderer routing failure is handled without an unhandled future',
    () async {
      await viewer.initialize(const []);
      renderer.failSetStream = true;
      final failures = <WebRtcStateFailureSource>[];
      final unhandled = <Object>[];
      final subscription = viewer.stateFailures.listen(failures.add);
      final event = RTCTrackEvent(
        track: _FakeTrack('video'),
        streams: [_FakeStream('movie')],
        transceiver: peer.addedTransceivers[0],
        receiver: peer.addedTransceivers[0].receiver,
      );

      runZonedGuarded(() => peer.onTrack?.call(event), (error, _) {
        unhandled.add(error);
      });
      await _flushMicrotasks();

      expect(unhandled, isEmpty);
      expect(failures, [WebRtcStateFailureSource.routing]);
      await subscription.cancel();
      renderer.failSetStream = false;
    },
  );

  test('reset invalidates every deferred answer stage', () async {
    for (final stage in _AnswerStage.values) {
      await viewer.dispose();
      final stalePeer = _FakePeer();
      final gate = Completer<void>();
      stalePeer.gateAnswerStage(stage, gate);
      viewer = WebRtcViewer(
        peerFactory: (_, _) async => stalePeer,
        rendererBinding: renderer,
        setTrackVolume: volume.call,
      );
      await viewer.initialize(const []);

      final answer = viewer.acceptOffer('offer');
      await _flushMicrotasks();
      final reset = viewer.resetSession();
      await reset;
      gate.complete();

      await expectLater(answer, throwsStateError, reason: stage.name);
    }
  });

  test('dispose invalidates deferred candidate application', () async {
    await viewer.initialize(const []);
    await viewer.acceptOffer('offer');
    final gate = Completer<void>();
    peer.candidateGates.add(gate);

    final adding = viewer.addRemoteIce(
      const IcePayload(candidate: 'old', sdpMid: '0', sdpMLineIndex: 0),
    );
    await _flushMicrotasks();
    final disposing = viewer.dispose();
    await disposing;
    gate.complete();

    await expectLater(adding, throwsStateError);
  });

  test('stale signaling cannot consume new-session ICE', () async {
    await viewer.dispose();
    final oldPeer = _FakePeer();
    final newPeer = _FakePeer();
    final remoteGate = Completer<void>();
    oldPeer.setRemoteGate = remoteGate;
    var factories = 0;
    viewer = WebRtcViewer(
      peerFactory: (_, _) async => factories++ == 0 ? oldPeer : newPeer,
      rendererBinding: renderer,
      setTrackVolume: volume.call,
    );
    await viewer.initialize(const []);

    final staleAnswer = viewer.acceptOffer('old-offer');
    final staleIce = viewer.addRemoteIce(
      const IcePayload(candidate: 'old-ice', sdpMid: '0', sdpMLineIndex: 0),
    );
    await _flushMicrotasks();
    await viewer.resetSession();
    await viewer.initialize(const []);
    final newIce = viewer.addRemoteIce(
      const IcePayload(candidate: 'new-ice', sdpMid: '0', sdpMLineIndex: 0),
    );
    final newAnswer = viewer.acceptOffer('new-offer');
    remoteGate.complete();

    await expectLater(staleAnswer, throwsStateError);
    await expectLater(staleIce, throwsStateError);
    await newIce;
    expect(await newAnswer, 'answer');
    expect(oldPeer.candidateValues, isEmpty);
    expect(newPeer.candidateValues, ['new-ice']);
  });

  test('signaling operations preserve invocation order', () async {
    await viewer.initialize(const []);
    final remoteGate = Completer<void>();
    peer.setRemoteGate = remoteGate;

    final answer = viewer.acceptOffer('offer');
    final candidate = viewer.addRemoteIce(
      const IcePayload(candidate: 'after-offer', sdpMid: '0', sdpMLineIndex: 0),
    );
    await _flushMicrotasks();
    expect(peer.signalingCalls, ['setRemote:offer']);

    remoteGate.complete();
    expect(await answer, 'answer');
    await candidate;
    expect(peer.signalingCalls, [
      'setRemote:offer',
      'createAnswer',
      'setLocal:answer',
      'addCandidate:after-offer',
    ]);
  });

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
        setMicrophoneMute: (muted, track) async {
          track.enabled = !muted;
        },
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

  test(
    'reset settles after immediate capture stop with hung voice barriers',
    () async {
      await viewer.dispose();
      final microphone = _FakeTrack('audio');
      final stream = _FakeStream('microphone', tracks: [microphone]);
      final hungMute = Completer<void>();
      viewer = WebRtcViewer(
        peerFactory: (_, _) async => peer,
        rendererBinding: renderer,
        setTrackVolume: volume.call,
        localVoiceCleanupTimeout: const Duration(milliseconds: 20),
        getUserMedia: (_) async => stream,
        setMicrophoneMute: (muted, track) =>
            muted ? hungMute.future : Future<void>.value(),
      );

      await viewer.initialize(const []);
      await viewer.enableMicrophone();
      final sender = peer.addedTransceivers[3].sender as _FakeSender;
      final hungClear = Completer<void>();
      sender.onReplace = (track) =>
          track == null ? hungClear.future : Future<void>.value();
      unawaited(viewer.setMicrophoneMuted(true));
      await _flushMicrotasks();

      final resetting = viewer.resetSession();
      await _flushMicrotasks();

      expect(microphone.stopCount, 1);
      expect(stream.disposeCount, 1);
      await resetting.timeout(const Duration(milliseconds: 200));
      expect(viewer.localVoiceState.phase, VoicePhase.off);
      expect(peer.closed, isTrue);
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

  test('superseded and old-track volume failures publish nothing', () async {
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
    final failures = <WebRtcStateFailureSource>[];
    final failureSubscription = viewer.stateFailures.listen(failures.add);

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
    final latestVolume = viewer.setHostVoiceVolume(0.4);
    deferredVolume.failNext();
    await _flushMicrotasks();
    deferredVolume.completeNext();
    await Future.wait([live, latestVolume]);
    await _flushMicrotasks();

    expect(failures, isEmpty);
    expect(viewer.hostVoiceState.phase, VoicePhase.live);
    expect(viewer.selectedHostVoiceVolume, 0.4);

    final replacement = peer.emitTrack(
      track: newVoice,
      transceiver: peer.addedTransceivers[2],
    );
    await _flushMicrotasks();
    deferredVolume.failNext();
    await _flushMicrotasks();
    deferredVolume.completeNext();
    await replacement;
    await _flushMicrotasks();

    expect(failures, isEmpty);
    expect(viewer.hostVoiceTrack, same(newVoice));
    expect(viewer.hostVoiceState.phase, VoicePhase.live);
    expect(deferredVolume.valuesForTrack(newVoice).last, 0.4);
    await failureSubscription.cancel();

    final disposing = viewer.dispose();
    await _flushMicrotasks();
    deferredVolume.completeNext();
    await disposing;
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
    final failures = <WebRtcStateFailureSource>[];
    final subscription = viewer.stateFailures.listen(failures.add);
    await viewer.initialize(const []);
    final voice = _FakeTrack('audio');

    await peer.emitTrack(track: voice, transceiver: peer.addedTransceivers[2]);
    await _flushMicrotasks();

    expect(viewer.hostVoiceState.phase, VoicePhase.unavailable);
    expect(failures, [WebRtcStateFailureSource.hostVoicePlayback]);
    await subscription.cancel();
  });
}

enum _AnswerStage { setRemote, createAnswer, setLocal }

class _FakePeer extends RTCPeerConnection {
  final transceiverRequests = <(RTCRtpMediaType, TransceiverDirection)>[];
  final addedTransceivers = <_FakeTransceiver>[];
  final addGates = <int, Completer<void>>{};
  int? failAddAt;
  bool failClose = false;
  bool failDispose = false;
  bool closed = false;
  bool disposed = false;
  int closeCount = 0;
  int disposeCount = 0;
  Completer<void>? setRemoteGate;
  Completer<void>? createAnswerGate;
  Completer<void>? setLocalGate;
  final candidateGates = <Completer<void>>[];
  final candidateValues = <String>[];
  final signalingCalls = <String>[];

  void gateAnswerStage(_AnswerStage stage, Completer<void> gate) {
    switch (stage) {
      case _AnswerStage.setRemote:
        setRemoteGate = gate;
      case _AnswerStage.createAnswer:
        createAnswerGate = gate;
      case _AnswerStage.setLocal:
        setLocalGate = gate;
    }
  }

  @override
  Future<RTCRtpTransceiver> addTransceiver({
    MediaStreamTrack? track,
    RTCRtpMediaType? kind,
    RTCRtpTransceiverInit? init,
  }) async {
    transceiverRequests.add((kind!, init!.direction!));
    final number = transceiverRequests.length;
    final gate = addGates[number];
    if (gate != null) await gate.future;
    if (failAddAt == number) throw StateError('raw add failure');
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
    await _flushMicrotasks();
  }

  @override
  Future<void> addCandidate(RTCIceCandidate candidate) async {
    signalingCalls.add('addCandidate:${candidate.candidate}');
    candidateValues.add(candidate.candidate ?? '');
    if (candidateGates.isNotEmpty) await candidateGates.removeAt(0).future;
  }

  @override
  Future<RTCSessionDescription> createAnswer([
    Map<String, dynamic>? constraints,
  ]) async {
    signalingCalls.add('createAnswer');
    final gate = createAnswerGate;
    if (gate != null) await gate.future;
    return RTCSessionDescription('answer', 'answer');
  }

  @override
  Future<void> setLocalDescription(RTCSessionDescription description) async {
    signalingCalls.add('setLocal:${description.sdp}');
    final gate = setLocalGate;
    if (gate != null) await gate.future;
  }

  @override
  Future<void> setRemoteDescription(RTCSessionDescription description) async {
    signalingCalls.add('setRemote:${description.sdp}');
    final gate = setRemoteGate;
    if (gate != null) await gate.future;
  }

  @override
  Future<void> close() async {
    closeCount += 1;
    closed = true;
    if (failClose) throw StateError('raw close failure');
  }

  @override
  Future<void> dispose() async {
    disposeCount += 1;
    disposed = true;
    if (failDispose) throw StateError('raw dispose failure');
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
  bool failSetStream = false;
  bool failDispose = false;

  @override
  Future<void> initialize() async {
    initialized = true;
  }

  @override
  void setStream(MediaStream? value) {
    stream = value;
    if (failSetStream) throw StateError('raw renderer stream failure');
  }

  @override
  Future<void> dispose() async {
    disposed = true;
    if (failDispose) throw StateError('raw renderer dispose failure');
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

  void failNext() {
    _pending
        .firstWhere((value) => !value.isCompleted)
        .completeError(StateError('raw volume failure'));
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
  Future<void> Function(MediaStreamTrack? track)? onReplace;

  @override
  Future<void> replaceTrack(MediaStreamTrack? track) async {
    replacements.add(track);
    await onReplace?.call(track);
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
  int disposeCount = 0;

  @override
  List<MediaStreamTrack> getTracks() => tracks;

  @override
  List<MediaStreamTrack> getAudioTracks() =>
      tracks.where((track) => track.kind == 'audio').toList();

  @override
  List<MediaStreamTrack> getVideoTracks() =>
      tracks.where((track) => track.kind == 'video').toList();

  @override
  Future<void> dispose() async {
    disposeCount += 1;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
