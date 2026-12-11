import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/models/voice_state.dart';
import 'package:watch_together/src/controller/watch_controller.dart';
import 'package:watch_together/src/invite/invite_parser.dart';
import 'package:watch_together/src/network/control_client.dart';
import 'package:watch_together/src/network/room_api.dart';
import 'package:watch_together/src/protocol/protocol.dart';
import 'package:watch_together/src/webrtc/webrtc_viewer.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _FakeRoomApi api;
  late _FakeControlClient control;
  late _FakeViewer viewer;
  late _FakeWakelock wakelock;
  late WatchController controller;
  late List<String> cleanupOrder;

  setUp(() {
    api = _FakeRoomApi();
    cleanupOrder = [];
    control = _FakeControlClient(cleanupOrder);
    viewer = _FakeViewer(cleanupOrder);
    wakelock = _FakeWakelock();
    controller = _makeController(api, control, viewer, wakelock);
  });

  tearDown(() async {
    controller.dispose();
    await Future<void>.delayed(Duration.zero);
  });

  test('session starts voice off and never captures automatically', () async {
    await _join(controller, control);

    expect(controller.localVoiceState.phase, VoicePhase.off);
    expect(controller.hostVoiceState.phase, VoicePhase.off);
    expect(controller.selectedHostVoiceVolume, 1.0);
    expect(viewer.enableCalls, 0);
  });

  test('accepts only host voice events and disconnect silences host', () async {
    await _join(controller, control);
    control.add(_voice(ActorRole.viewer, VoicePhase.live));
    await _flush();
    expect(controller.hostVoiceState.phase, VoicePhase.off);

    control.add(PresenceSnapshot('connected', _now, true, true));
    control.add(_voice(ActorRole.host, VoicePhase.live));
    await _flush();
    expect(controller.hostVoiceState.phase, VoicePhase.live);
    expect(viewer.appliedHostStates.last.phase, VoicePhase.live);
    expect(control.voiceSends, isEmpty);

    control.add(PresenceSnapshot('p', _now, false, true));
    await _flush();
    expect(controller.hostVoiceState.phase, VoicePhase.off);
    expect(viewer.appliedHostStates.last.phase, VoicePhase.off);
  });

  test('enable mute unmute and disable publish exact final states', () async {
    await _join(controller, control);

    await controller.enableMicrophone();
    await controller.muteMicrophone();
    await controller.unmuteMicrophone();
    await controller.disableMicrophone();

    expect(control.voiceSends, [
      (enabled: true, muted: false),
      (enabled: true, muted: true),
      (enabled: true, muted: false),
      (enabled: false, muted: false),
    ]);
    expect(controller.localVoiceState.phase, VoicePhase.off);
  });

  test('live microphone republishes once after host reconnect', () async {
    await _join(controller, control);
    control.add(PresenceSnapshot('connected', _now, true, true));
    await controller.enableMicrophone();

    control.add(PresenceSnapshot('disconnected', _now, false, true));
    control.add(PresenceSnapshot('reconnected', _now, true, true));
    control.add(PresenceSnapshot('still-connected', _now, true, true));
    await _flush();

    expect(control.voiceSends, [
      (enabled: true, muted: false),
      (enabled: true, muted: false),
    ]);
  });

  test('muted microphone republishes once after host reconnect', () async {
    await _join(controller, control);
    control.add(PresenceSnapshot('connected', _now, true, true));
    await controller.enableMicrophone();
    await controller.muteMicrophone();

    control.add(PresenceSnapshot('disconnected', _now, false, true));
    control.add(PresenceSnapshot('reconnected', _now, true, true));
    await _flush();

    expect(control.voiceSends, [
      (enabled: true, muted: false),
      (enabled: true, muted: true),
      (enabled: true, muted: true),
    ]);
  });

  test(
    'peer unavailable invalidates voice publication until reconnect',
    () async {
      await _join(controller, control);
      control.add(PresenceSnapshot('connected', _now, true, true));
      await controller.enableMicrophone();

      control.add(
        ProtocolErrorEvent(
          'peer-unavailable',
          _now,
          code: 'PEER_UNAVAILABLE',
          message: 'host unavailable',
        ),
      );
      control.add(PresenceSnapshot('reconnected', _now, true, true));
      await _flush();

      expect(control.voiceSends, [
        (enabled: true, muted: false),
        (enabled: true, muted: false),
      ]);
    },
  );

  test('stale session reconnect cannot republish microphone state', () async {
    await _join(controller, control);
    control.add(PresenceSnapshot('connected', _now, true, true));
    await controller.enableMicrophone();
    final reset = Completer<void>();
    viewer.resetGates.add(reset);

    final leaving = controller.leave();
    await _flush();
    control.add(PresenceSnapshot('stale-reconnect', _now, true, true));
    await _flush();

    expect(control.voiceSends, [(enabled: true, muted: false)]);
    reset.complete();
    await leaving;
  });

  test('denial is local, generic, retryable and not a watch error', () async {
    viewer.enableResult = VoicePhase.denied;
    await _join(controller, control);

    await controller.enableMicrophone();

    expect(controller.phase, WatchPhase.watching);
    expect(controller.localVoiceState.phase, VoicePhase.denied);
    expect(controller.voiceError, 'Mikrofon kullanılamadı. Tekrar deneyin.');
    expect(control.voiceSends, isEmpty);
  });

  test(
    'track end sends off once and duplicate states are suppressed',
    () async {
      await _join(controller, control);
      await controller.enableMicrophone();
      viewer.emitLocal(VoicePhase.live);
      viewer.emitLocal(VoicePhase.unavailable);
      viewer.emitLocal(VoicePhase.unavailable);
      await _flush();

      expect(control.voiceSends, [
        (enabled: true, muted: false),
        (enabled: false, muted: false),
      ]);
    },
  );

  test('disable cancels requesting enable and suppresses stale live', () async {
    final gate = Completer<void>();
    viewer.enableGate = gate;
    await _join(controller, control);

    final enabling = controller.enableMicrophone();
    await _flush();
    expect(controller.localVoiceState.phase, VoicePhase.requesting);

    await controller.disableMicrophone();
    expect(controller.localVoiceState.phase, VoicePhase.off);
    gate.complete();
    await enabling;

    expect(controller.localVoiceState.phase, VoicePhase.off);
    expect(control.voiceSends, isEmpty);
  });

  test('disable keeps live privacy state until teardown succeeds', () async {
    final gate = Completer<void>();
    viewer.disableGates.add(gate);
    await _join(controller, control);
    await controller.enableMicrophone();

    final disabling = controller.disableMicrophone();
    await _flush();

    expect(controller.localVoiceState.phase, VoicePhase.live);
    expect(controller.voiceActionPending, isTrue);
    expect(control.voiceSends, [(enabled: true, muted: false)]);

    gate.complete();
    await disabling;

    expect(controller.localVoiceState.phase, VoicePhase.off);
    expect(controller.voiceActionPending, isFalse);
    expect(control.voiceSends, [
      (enabled: true, muted: false),
      (enabled: false, muted: false),
    ]);
  });

  test(
    'failed disable stays active without publishing off and retries',
    () async {
      viewer.disableFailures = 1;
      await _join(controller, control);
      await controller.enableMicrophone();

      await controller.disableMicrophone();

      expect(controller.localVoiceState.phase, VoicePhase.live);
      expect(controller.voiceActionPending, isFalse);
      expect(controller.voiceError, 'Mikrofon kullanılamadı. Tekrar deneyin.');
      expect(control.voiceSends, [(enabled: true, muted: false)]);

      await controller.disableMicrophone();

      expect(viewer.disableCalls, 2);
      expect(controller.localVoiceState.phase, VoicePhase.off);
      expect(control.voiceSends.last, (enabled: false, muted: false));
    },
  );

  test(
    'leave cancels subscriptions and stale completion cannot publish',
    () async {
      final gate = Completer<void>();
      viewer.enableGate = gate;
      await _join(controller, control);
      final enabling = controller.enableMicrophone();
      await _flush();

      await controller.leave();
      gate.complete();
      await enabling;
      viewer.emitLocal(VoicePhase.live);
      viewer.emitFailure();
      await _flush();

      expect(control.voiceSends, isEmpty);
      expect(viewer.hasVoiceListeners, isFalse);
      expect(controller.localVoiceState.phase, VoicePhase.off);
      expect(controller.voiceError, isNull);
    },
  );

  test('local host mute is viewer-only and preserves remote truth', () async {
    await _join(controller, control);
    control.add(PresenceSnapshot('connected', _now, true, true));
    control.add(_voice(ActorRole.host, VoicePhase.live));
    await _flush();

    await controller.toggleHostVoiceMuted();
    expect(controller.hostVoiceLocallyMuted, isTrue);
    expect(controller.hostVoiceState.phase, VoicePhase.muted);
    expect(viewer.appliedHostStates.last.phase, VoicePhase.muted);
    expect(control.voiceSends, isEmpty);

    await controller.toggleHostVoiceMuted();
    expect(controller.hostVoiceLocallyMuted, isFalse);
    expect(controller.hostVoiceState.phase, VoicePhase.live);
    expect(control.voiceSends, isEmpty);
  });

  test(
    'remote host off disables controls and preserves selected volume',
    () async {
      await _join(controller, control);
      control.add(PresenceSnapshot('connected', _now, true, true));
      control.add(_voice(ActorRole.host, VoicePhase.live));
      await _flush();
      await controller.setHostVoiceVolume(.4);
      expect(controller.canControlHostVoice, isTrue);

      viewer.emitHost(VoicePhase.unavailable);
      await _flush();
      expect(controller.canControlHostVoice, isFalse);
      expect(controller.hostVoiceState.phase, VoicePhase.unavailable);

      control.add(_voice(ActorRole.host, VoicePhase.off));
      await _flush();
      expect(controller.canControlHostVoice, isFalse);
      expect(controller.hostVoiceState.phase, VoicePhase.off);
      expect(controller.selectedHostVoiceVolume, .4);
      await controller.setHostVoiceVolume(.9);
      expect(controller.selectedHostVoiceVolume, .4);
    },
  );

  test('paused playback does not disable host voice controls', () async {
    await _join(controller, control);
    control.add(PresenceSnapshot('connected', _now, true, true));
    control.add(
      PlaybackStateEvent(
        'paused',
        _now,
        PlaybackState(
          revision: 8,
          status: PlaybackStatus.paused,
          sourceKind: SourceKind.chromeTab,
          positionMs: 2000,
          durationMs: 10000,
          updatedAt: _now,
        ),
      ),
    );
    control.add(_voice(ActorRole.host, VoicePhase.live));
    await _flush();

    expect(controller.canControlHostVoice, isTrue);
    await controller.toggleHostVoiceMuted();
    expect(controller.hostVoiceState.phase, VoicePhase.muted);
  });

  test(
    'host volume clamps, keeps latest value and sends no protocol event',
    () async {
      await _join(controller, control);
      control.add(PresenceSnapshot('connected', _now, true, true));
      control.add(_voice(ActorRole.host, VoicePhase.live));
      await _flush();

      await Future.wait([
        controller.setHostVoiceVolume(-1),
        controller.setHostVoiceVolume(.35),
        controller.setHostVoiceVolume(2),
      ]);

      expect(controller.selectedHostVoiceVolume, 1.0);
      expect(viewer.volumeRequests.last, 1.0);
      expect(control.voiceSends, isEmpty);
    },
  );

  test(
    'cleanup resets every voice field before a replacement session',
    () async {
      await _join(controller, control);
      await controller.enableMicrophone();
      control.add(PresenceSnapshot('connected', _now, true, true));
      control.add(_voice(ActorRole.host, VoicePhase.live));
      await _flush();
      await controller.toggleHostVoiceMuted();
      await controller.setHostVoiceVolume(.4);
      viewer.emitFailure();
      await _flush();

      await controller.leave();

      expect(controller.localVoiceState.phase, VoicePhase.off);
      expect(controller.hostVoiceState.phase, VoicePhase.off);
      expect(controller.selectedHostVoiceVolume, 1.0);
      expect(controller.hostVoiceLocallyMuted, isFalse);
      expect(controller.voiceActionPending, isFalse);
      expect(controller.voiceError, isNull);
    },
  );

  test('leave keeps privacy state until media reset settles', () async {
    await _join(controller, control);
    await controller.enableMicrophone();
    final reset = Completer<void>();
    viewer.resetGates.add(reset);
    cleanupOrder.clear();

    final leaving = controller.leave();
    await _flush();

    expect(controller.localVoiceState.phase, VoicePhase.live);
    expect(control.voiceSends, [(enabled: true, muted: false)]);
    expect(cleanupOrder, ['viewer.reset:start']);

    reset.complete();
    await leaving;

    expect(controller.localVoiceState.phase, VoicePhase.off);
    expect(control.voiceSends, [
      (enabled: true, muted: false),
      (enabled: false, muted: false),
    ]);
    expect(cleanupOrder, [
      'viewer.reset:start',
      'viewer.reset:settled',
      'voice:off',
      'control.close',
    ]);
  });

  test('room end keeps privacy state until media reset settles', () async {
    await _join(controller, control);
    await controller.enableMicrophone();
    final reset = Completer<void>();
    viewer.resetGates.add(reset);
    cleanupOrder.clear();

    control.add(RoomEnded('ended', _now, 'host-left'));
    await _flush();

    expect(controller.phase, WatchPhase.ended);
    expect(controller.localVoiceState.phase, VoicePhase.live);
    expect(control.voiceSends, [(enabled: true, muted: false)]);
    expect(cleanupOrder, ['viewer.reset:start']);

    reset.complete();
    await _flush();
    await _flush();

    expect(controller.localVoiceState.phase, VoicePhase.off);
    expect(control.voiceSends.last, (enabled: false, muted: false));
    expect(cleanupOrder, [
      'viewer.reset:start',
      'viewer.reset:settled',
      'voice:off',
      'control.close',
    ]);
  });

  test('retry waits for privacy cleanup before replacement connect', () async {
    await _join(controller, control);
    await controller.enableMicrophone();
    final reset = Completer<void>();
    viewer.resetGates.add(reset);
    cleanupOrder.clear();
    final connectsBeforeRetry = control.connectTokens.length;

    final retrying = controller.retry();
    await _flush();

    expect(controller.localVoiceState.phase, VoicePhase.live);
    expect(control.voiceSends, [(enabled: true, muted: false)]);
    expect(control.connectTokens, hasLength(connectsBeforeRetry));
    expect(cleanupOrder, ['viewer.reset:start']);

    reset.complete();
    await retrying;

    expect(controller.localVoiceState.phase, VoicePhase.off);
    expect(control.connectTokens, hasLength(connectsBeforeRetry + 1));
    expect(control.voiceSends.last, (enabled: false, muted: false));
    expect(cleanupOrder.take(4), [
      'viewer.reset:start',
      'viewer.reset:settled',
      'voice:off',
      'control.close',
    ]);
  });

  test('deferred wakelock disable reconciles to replacement owner', () async {
    await _join(controller, control);
    expect(wakelock.enabled, isTrue);
    final disable = Completer<void>();
    wakelock.disableGates.add(disable);

    final leaving = controller.leave();
    final replacement = controller.join(_invite('replacement'));
    await _flush();
    disable.complete();
    await leaving;
    await replacement;

    expect(wakelock.enabled, isTrue);
    expect(wakelock.enableCalls, 2);
  });

  test('leave disables wakelock and repeated cleanup is idempotent', () async {
    await _join(controller, control);
    expect(wakelock.enabled, isTrue);

    await controller.leave();
    await controller.leave();

    expect(wakelock.enabled, isFalse);
    expect(wakelock.disableCalls, 1);
  });

  test('stale deferred join cannot overwrite a replacement session', () async {
    final oldJoin = Completer<JoinedRoom>();
    final newJoin = Completer<JoinedRoom>();
    api.joinGates.addAll([oldJoin, newJoin]);

    final first = controller.join(_invite('old'));
    await _flush();
    await controller.leave();
    final second = controller.join(_invite('new'));
    await _flush();
    newJoin.complete(_joined('new-token'));
    await second;
    control.add(
      SessionAuthenticated('new-auth', _now, 'viewer', ActorRole.viewer),
    );
    oldJoin.completeError(const RoomApiException('ROOM_NOT_FOUND', 404));
    await first;
    await _flush();

    expect(controller.phase, WatchPhase.watching);
    expect(controller.errorMessage, isNull);
    expect(control.connectTokens, ['new-token']);
  });

  test(
    'stale TURN and initialize completions install no session side effects',
    () async {
      final oldTurn = Completer<List<IceServerConfig>>();
      final newTurn = Completer<List<IceServerConfig>>();
      api.turnGates.addAll([oldTurn, newTurn]);

      final first = controller.join(_invite('old'));
      await _flush();
      await controller.leave();
      final second = controller.join(_invite('new'));
      await _flush();
      newTurn.complete(const []);
      await second;
      oldTurn.complete(const []);
      await first;

      expect(viewer.initializeCalls, 1);
      expect(control.connectTokens, ['viewer-token']);
    },
  );

  test(
    'stale initialize completion cannot connect or install callbacks',
    () async {
      final oldInitialize = Completer<void>();
      final newInitialize = Completer<void>();
      viewer.initializeGates.addAll([oldInitialize, newInitialize]);

      final first = controller.join(_invite('old'));
      await _flush();
      await controller.leave();
      final second = controller.join(_invite('new'));
      await _flush();
      newInitialize.complete();
      await second;
      oldInitialize.complete();
      await first;

      expect(control.connectTokens, ['viewer-token']);
      expect(viewer.hasVoiceListeners, isTrue);
    },
  );

  test('retry owns a fresh attempt and stale connect cannot fail it', () async {
    final oldConnect = Completer<void>();
    final retryConnect = Completer<void>();
    control.connectGates.addAll([oldConnect, retryConnect]);

    final first = controller.join(_invite('old'));
    await _flush();
    final retrying = controller.retry();
    await _flush();
    retryConnect.complete();
    await retrying;
    control.add(
      SessionAuthenticated('retry-auth', _now, 'viewer', ActorRole.viewer),
    );
    oldConnect.completeError(StateError('stale connect'));
    await first;
    await _flush();

    expect(controller.phase, WatchPhase.watching);
    expect(controller.errorMessage, isNull);
  });

  test('room end invalidates an in-flight connect before its catch', () async {
    final connect = Completer<void>();
    control.connectGates.add(connect);
    final joining = controller.join(_invite('old'));
    await _flush();

    control.add(RoomEnded('ended', _now, 'host-left'));
    await _flush();
    connect.completeError(StateError('stale connect'));
    await joining;
    await _flush();

    expect(controller.phase, WatchPhase.ended);
    expect(controller.errorMessage, isNull);
  });

  test(
    'control failure invalidates attempt before connect completes',
    () async {
      final connect = Completer<void>();
      control.connectGates.add(connect);
      final joining = controller.join(_invite('old'));
      await _flush();

      control.addError(StateError('socket failed'));
      await _flush();
      connect.completeError(StateError('stale connect'));
      await joining;
      await _flush();

      expect(controller.phase, WatchPhase.error);
      expect(
        controller.errorMessage,
        'Kontrol bağlantısı kesildi. Yeniden deneyin.',
      );
    },
  );

  test(
    'dispose invalidates a deferred join and suppresses its catch',
    () async {
      final joinGate = Completer<JoinedRoom>();
      api.joinGates.add(joinGate);
      final joining = controller.join(_invite('old'));
      await _flush();

      controller.dispose();
      joinGate.completeError(const RoomApiException('ROOM_NOT_FOUND', 404));
      await joining;
      await _flush();

      expect(control.connectTokens, isEmpty);
      expect(wakelock.enableCalls, 0);
      controller = _makeController(
        api,
        control = _FakeControlClient(),
        viewer = _FakeViewer(),
        wakelock = _FakeWakelock(),
      );
    },
  );

  test('stale connect failure cannot fail authenticated replacement', () async {
    final oldConnect = Completer<void>();
    final newConnect = Completer<void>();
    control.connectGates.addAll([oldConnect, newConnect]);

    final first = controller.join(_invite('old'));
    await _flush();
    await controller.leave();
    final second = controller.join(_invite('new'));
    await _flush();
    newConnect.complete();
    await second;
    control.add(
      SessionAuthenticated('new-auth', _now, 'viewer', ActorRole.viewer),
    );
    oldConnect.completeError(StateError('stale connect'));
    await first;
    await _flush();

    expect(controller.phase, WatchPhase.watching);
    expect(controller.errorMessage, isNull);
  });

  test(
    'stale wakelock completion is disabled and cannot mutate replacement',
    () async {
      final oldWake = Completer<void>();
      wakelock.enableGates.add(oldWake);

      final first = controller.join(_invite('old'));
      await _flush();
      final leaving = controller.leave();
      final second = controller.join(_invite('new'));
      await _flush();
      oldWake.complete();
      await leaving;
      await first;
      await second;
      control.add(
        SessionAuthenticated('new-auth', _now, 'viewer', ActorRole.viewer),
      );
      await _flush();

      expect(controller.phase, WatchPhase.watching);
      expect(wakelock.enabled, isTrue);
      expect(wakelock.disableCalls, 1);
      expect(wakelock.enableCalls, 2);
    },
  );

  test('old enable epoch cannot block or publish into a new session', () async {
    final oldEnable = Completer<void>();
    final newEnable = Completer<void>();
    viewer.enableGates.addAll([oldEnable, newEnable]);
    await _join(controller, control);
    final staleAction = controller.enableMicrophone();
    await _flush();

    await controller.leave();
    await _join(controller, control);
    final currentAction = controller.enableMicrophone();
    await _flush();
    expect(viewer.enableCalls, 2);
    newEnable.complete();
    await currentAction;
    oldEnable.complete();
    await staleAction;
    await _flush();

    expect(controller.localVoiceState.phase, VoicePhase.live);
    expect(controller.voiceActionPending, isFalse);
    expect(control.voiceSends, [(enabled: true, muted: false)]);
  });

  test('enable disable enable mute settles latest owned intent', () async {
    final oldEnable = Completer<void>();
    final newEnable = Completer<void>();
    viewer.enableGates.addAll([oldEnable, newEnable]);
    await _join(controller, control);

    final first = controller.enableMicrophone();
    await _flush();
    await controller.disableMicrophone();
    final second = controller.enableMicrophone();
    await _flush();
    oldEnable.complete();
    await first;
    newEnable.complete();
    await second;
    await controller.muteMicrophone();

    expect(controller.localVoiceState.phase, VoicePhase.muted);
    expect(control.voiceSends, [
      (enabled: true, muted: false),
      (enabled: true, muted: true),
    ]);
  });

  test('rapid mute disable unmute cannot publish a stale mute', () async {
    final mute = Completer<void>();
    viewer.muteGates.add(mute);
    await _join(controller, control);
    await controller.enableMicrophone();

    final muting = controller.muteMicrophone();
    await _flush();
    await controller.disableMicrophone();
    await controller.unmuteMicrophone();
    mute.complete();
    await muting;
    await _flush();

    expect(controller.localVoiceState.phase, VoicePhase.off);
    expect(control.voiceSends, [
      (enabled: true, muted: false),
      (enabled: false, muted: false),
    ]);
  });

  test(
    'disconnect wins over deferred host apply and late events are ignored',
    () async {
      final liveApply = Completer<void>();
      viewer.hostApplyGates.add(liveApply);
      await _join(controller, control);
      control.add(PresenceSnapshot('connected', _now, true, true));
      control.add(_voice(ActorRole.host, VoicePhase.live));
      await _flush();

      control.add(PresenceSnapshot('disconnected', _now, false, true));
      control.add(_voice(ActorRole.host, VoicePhase.muted));
      await _flush();
      liveApply.complete();
      await _flush();

      expect(controller.hostVoiceState.phase, VoicePhase.off);
      expect(viewer.appliedHostStates.last.phase, VoicePhase.off);
      control.add(PresenceSnapshot('reconnected', _now, true, true));
      await _flush();
      expect(controller.hostVoiceState.phase, VoicePhase.off);
    },
  );

  test('host voice apply failure is generic and never fatal', () async {
    viewer.failHostApply = true;
    await _join(controller, control);
    control.add(PresenceSnapshot('connected', _now, true, true));
    control.add(_voice(ActorRole.host, VoicePhase.live));
    await _flush();

    expect(controller.phase, WatchPhase.watching);
    expect(controller.voiceError, 'Ses kanalı kullanılamadı. Tekrar deneyin.');
    expect(controller.errorMessage, isNull);
  });

  test('typed local and host failures use distinct safe messages', () async {
    await _join(controller, control);

    viewer.emitFailure(WebRtcStateFailureSource.localMicrophone);
    await _flush();
    expect(controller.voiceError, 'Mikrofon kullanılamadı. Tekrar deneyin.');

    viewer.emitFailure(WebRtcStateFailureSource.hostVoicePlayback);
    await _flush();
    expect(controller.voiceError, 'Sunucu sesi kullanılamadı. Tekrar deneyin.');
  });

  test(
    'older failed host volume request cannot overwrite newer success',
    () async {
      final oldRequest = Completer<void>();
      viewer.volumeGates.add(oldRequest);
      await _join(controller, control);
      control.add(PresenceSnapshot('connected', _now, true, true));
      control.add(_voice(ActorRole.host, VoicePhase.live));
      await _flush();

      final old = controller.setHostVoiceVolume(.2);
      final latest = controller.setHostVoiceVolume(.8);
      await _flush();
      oldRequest.completeError(StateError('raw volume failure'));
      await Future.wait([old, latest]);

      expect(controller.selectedHostVoiceVolume, .8);
      expect(controller.voiceError, isNull);
    },
  );

  test(
    'cleanup failure does not block later steps or replacement join',
    () async {
      await _join(controller, control);
      control.failEventCancel = true;
      viewer.failConnectionCancel = true;
      viewer.failIceCancel = true;
      viewer.failLocalCancel = true;
      viewer.failHostCancel = true;
      viewer.failVolumeCancel = true;
      viewer.failFailureCancel = true;
      viewer.failReset = true;
      control.failClose = true;
      wakelock.failDisable = true;

      final unhandled = <Object>[];
      await runZonedGuarded(() async {
        await controller.leave();
      }, (error, _) => unhandled.add(error));

      expect(viewer.resetCalls, 2);
      expect(control.closeCalls, 2);
      expect(wakelock.disableCalls, 1);
      expect(control.eventCancelCalls, 1);
      expect(viewer.connectionCancelCalls, 1);
      expect(viewer.iceCancelCalls, 1);
      expect(viewer.localCancelCalls, 1);
      expect(viewer.hostCancelCalls, 1);
      expect(viewer.volumeCancelCalls, 1);
      expect(viewer.failureCancelCalls, 1);
      expect(unhandled, isEmpty);

      control.failEventCancel = false;
      viewer.failConnectionCancel = false;
      viewer.failIceCancel = false;
      viewer.failLocalCancel = false;
      viewer.failHostCancel = false;
      viewer.failVolumeCancel = false;
      viewer.failFailureCancel = false;
      viewer.failReset = false;
      control.failClose = false;
      wakelock.failDisable = false;
      await _join(controller, control);
      expect(controller.phase, WatchPhase.watching);
    },
  );

  test('unawaited dispose attempts every step without zone errors', () async {
    await _join(controller, control);
    control.failDispose = true;
    viewer.failDispose = true;
    api.failClose = true;
    final unhandled = <Object>[];

    runZonedGuarded(controller.dispose, (error, _) => unhandled.add(error));
    await _flush();
    await _flush();

    expect(control.disposeCalls, 1);
    expect(viewer.disposeCalls, 1);
    expect(api.closeCalls, 1);
    expect(unhandled, isEmpty);

    controller = _makeController(
      api = _FakeRoomApi(),
      control = _FakeControlClient(),
      viewer = _FakeViewer(),
      wakelock = _FakeWakelock(),
    );
  });

  test('playback and chat remain intact while voice state changes', () async {
    await _join(controller, control);
    control.add(PresenceSnapshot('connected', _now, true, true));
    control.add(PlaybackStateEvent('playback', _now, _playback()));
    control.add(
      ChatMessage(
        'chat-event',
        _now,
        messageId: 'message',
        from: ActorRole.host,
        text: 'Merhaba',
        createdAt: _now,
      ),
    );
    control.add(_voice(ActorRole.host, VoicePhase.live));
    await controller.enableMicrophone();
    await _flush();

    expect(controller.playback?.revision, 7);
    expect(controller.chat.single.text, 'Merhaba');
    expect(controller.canControl, isTrue);
    expect(controller.hostVoiceState.phase, VoicePhase.live);
    expect(controller.localVoiceState.phase, VoicePhase.live);
  });
}

final _now = DateTime(2026, 12, 10);

WatchController _makeController(
  _FakeRoomApi api,
  _FakeControlClient control,
  _FakeViewer viewer,
  _FakeWakelock wakelock,
) => WatchController(
  api: api,
  control: control,
  viewer: viewer,
  enableWakelock: wakelock.enable,
  disableWakelock: wakelock.disable,
);

InviteDetails _invite(String token) => InviteDetails(
  backend: Uri.parse('https://example.test'),
  roomId: '123e4567-e89b-42d3-a456-426614174000',
  inviteToken: token,
);

JoinedRoom _joined(String token) => JoinedRoom(
  roomId: '123e4567-e89b-42d3-a456-426614174000',
  viewerToken: token,
  actorId: 'viewer',
);

PlaybackState _playback() => PlaybackState(
  revision: 7,
  status: PlaybackStatus.playing,
  sourceKind: SourceKind.chromeTab,
  positionMs: 1000,
  durationMs: 10000,
  updatedAt: _now,
);

VoiceStateEvent _voice(ActorRole from, VoicePhase phase) => VoiceStateEvent(
  'voice-${phase.name}',
  _now,
  from: from,
  state: VoiceState(phase: phase),
);

Future<void> _join(
  WatchController controller,
  _FakeControlClient control,
) async {
  await controller.join(
    InviteDetails(
      backend: Uri.parse('https://example.test'),
      roomId: '123e4567-e89b-42d3-a456-426614174000',
      inviteToken: 'invite',
    ),
  );
  control.add(SessionAuthenticated('auth', _now, 'viewer', ActorRole.viewer));
  await _flush();
}

Future<void> _flush() => Future<void>.delayed(Duration.zero);

class _FakeRoomApi extends RoomApi {
  final List<Completer<JoinedRoom>> joinGates = [];
  final List<Completer<List<IceServerConfig>>> turnGates = [];
  bool failClose = false;
  int closeCalls = 0;

  @override
  Future<JoinedRoom> join(
    Uri backend,
    String roomId,
    String inviteToken,
  ) async {
    if (joinGates.isNotEmpty) return joinGates.removeAt(0).future;
    return JoinedRoom(
      roomId: roomId,
      viewerToken: 'viewer-token',
      actorId: 'viewer',
    );
  }

  @override
  Future<List<IceServerConfig>> turnCredentials(
    Uri backend,
    String roomId,
    String viewerToken,
  ) async {
    if (turnGates.isNotEmpty) return turnGates.removeAt(0).future;
    return const [];
  }

  @override
  void close() {
    closeCalls += 1;
    if (failClose) throw StateError('raw api close failure');
  }
}

class _FakeControlClient extends ControlClient {
  _FakeControlClient([List<String>? lifecycle])
    : lifecycle = lifecycle ?? <String>[];

  final List<String> lifecycle;
  final StreamController<ServerEvent> _events =
      StreamController<ServerEvent>.broadcast(sync: true);
  final List<({bool enabled, bool muted})> voiceSends = [];
  final List<Completer<void>> connectGates = [];
  final List<String> connectTokens = [];
  bool failClose = false;
  bool failDispose = false;
  bool failEventCancel = false;
  int closeCalls = 0;
  int disposeCalls = 0;
  int eventCancelCalls = 0;

  @override
  Stream<ServerEvent> get events => _CancelFailingStream(
    _events.stream,
    onCancel: () => eventCancelCalls += 1,
    shouldFail: () => failEventCancel,
  );

  void add(ServerEvent event) => _events.add(event);
  void addError(Object error) => _events.addError(error);

  @override
  Future<void> connect(Uri socketUri, String token) async {
    connectTokens.add(token);
    if (connectGates.isNotEmpty) await connectGates.removeAt(0).future;
  }

  @override
  void sendVoiceState({required bool enabled, required bool muted}) {
    voiceSends.add((enabled: enabled, muted: muted));
    if (!enabled) lifecycle.add('voice:off');
  }

  @override
  Future<void> close() async {
    closeCalls += 1;
    lifecycle.add('control.close');
    if (failClose) throw StateError('raw close failure');
  }

  @override
  Future<void> dispose() async {
    disposeCalls += 1;
    await _events.close();
    if (failDispose) throw StateError('raw control dispose failure');
  }
}

class _FakeViewer extends WebRtcViewer {
  _FakeViewer([List<String>? lifecycle]) : lifecycle = lifecycle ?? <String>[];

  final List<String> lifecycle;
  final StreamController<String> _connections = StreamController.broadcast(
    sync: true,
  );
  final StreamController<String> _ices = StreamController.broadcast(sync: true);
  final StreamController<VoiceState> _local = StreamController.broadcast(
    sync: true,
  );
  final StreamController<VoiceState> _host = StreamController.broadcast(
    sync: true,
  );
  final StreamController<double> _volumes = StreamController.broadcast(
    sync: true,
  );
  final StreamController<WebRtcStateFailureSource> _failures =
      StreamController.broadcast(sync: true);
  final List<VoiceState> appliedHostStates = [];
  final List<double> volumeRequests = [];
  final List<Completer<void>> initializeGates = [];
  final List<Completer<void>> enableGates = [];
  final List<Completer<void>> muteGates = [];
  final List<Completer<void>> hostApplyGates = [];
  final List<Completer<void>> disableGates = [];
  final List<Completer<void>> volumeGates = [];
  final List<Completer<void>> resetGates = [];
  VoicePhase enableResult = VoicePhase.live;
  Completer<void>? enableGate;
  int enableCalls = 0;
  int initializeCalls = 0;
  int disableCalls = 0;
  int disableFailures = 0;
  int resetCalls = 0;
  int disposeCalls = 0;
  int connectionCancelCalls = 0;
  int iceCancelCalls = 0;
  int localCancelCalls = 0;
  int hostCancelCalls = 0;
  int volumeCancelCalls = 0;
  int failureCancelCalls = 0;
  int _mediaGeneration = 0;
  bool failHostApply = false;
  bool failReset = false;
  bool failDispose = false;
  bool failConnectionCancel = false;
  bool failIceCancel = false;
  bool failLocalCancel = false;
  bool failHostCancel = false;
  bool failVolumeCancel = false;
  bool failFailureCancel = false;

  bool get hasVoiceListeners =>
      _local.hasListener ||
      _host.hasListener ||
      _volumes.hasListener ||
      _failures.hasListener;

  @override
  Stream<String> get connectionStates => _CancelFailingStream(
    _connections.stream,
    onCancel: () => connectionCancelCalls += 1,
    shouldFail: () => failConnectionCancel,
  );
  @override
  Stream<String> get iceStates => _CancelFailingStream(
    _ices.stream,
    onCancel: () => iceCancelCalls += 1,
    shouldFail: () => failIceCancel,
  );
  @override
  Stream<VoiceState> get localVoiceStates => _CancelFailingStream(
    _local.stream,
    onCancel: () => localCancelCalls += 1,
    shouldFail: () => failLocalCancel,
  );
  @override
  Stream<VoiceState> get hostVoiceStates => _CancelFailingStream(
    _host.stream,
    onCancel: () => hostCancelCalls += 1,
    shouldFail: () => failHostCancel,
  );
  @override
  Stream<double> get hostVoiceVolumes => _CancelFailingStream(
    _volumes.stream,
    onCancel: () => volumeCancelCalls += 1,
    shouldFail: () => failVolumeCancel,
  );
  @override
  Stream<WebRtcStateFailureSource> get stateFailures => _CancelFailingStream(
    _failures.stream,
    onCancel: () => failureCancelCalls += 1,
    shouldFail: () => failFailureCancel,
  );

  @override
  Future<void> initialize(List<IceServerConfig> turnServers) async {
    initializeCalls += 1;
    if (initializeGates.isNotEmpty) await initializeGates.removeAt(0).future;
  }

  @override
  Future<void> enableMicrophone() async {
    enableCalls += 1;
    final generation = _mediaGeneration;
    _local.add(const VoiceState(phase: VoicePhase.requesting));
    if (enableGates.isNotEmpty) {
      await enableGates.removeAt(0).future;
    } else {
      await enableGate?.future;
    }
    if (generation != _mediaGeneration) return;
    _local.add(VoiceState(phase: enableResult));
    if (enableResult == VoicePhase.denied ||
        enableResult == VoicePhase.unavailable) {
      _failures.add(WebRtcStateFailureSource.localMicrophone);
    }
  }

  @override
  Future<void> setMicrophoneMuted(bool muted) async {
    final generation = _mediaGeneration;
    if (muteGates.isNotEmpty) await muteGates.removeAt(0).future;
    if (generation != _mediaGeneration) return;
    _local.add(VoiceState(phase: muted ? VoicePhase.muted : VoicePhase.live));
  }

  @override
  Future<void> disableMicrophone() async {
    disableCalls += 1;
    if (disableGates.isNotEmpty) await disableGates.removeAt(0).future;
    if (disableFailures > 0) {
      disableFailures -= 1;
      throw StateError('raw disable failure');
    }
    _mediaGeneration += 1;
    _local.add(const VoiceState.initial());
  }

  @override
  Future<void> applyHostVoiceState(VoiceState state) async {
    appliedHostStates.add(state);
    if (hostApplyGates.isNotEmpty) await hostApplyGates.removeAt(0).future;
    if (failHostApply) throw StateError('host voice failed');
    _host.add(state);
  }

  @override
  Future<void> setHostVoiceVolume(num volume) async {
    final value = clampVoiceVolume(volume);
    volumeRequests.add(value);
    _volumes.add(value);
    if (volumeGates.isNotEmpty) await volumeGates.removeAt(0).future;
  }

  void emitLocal(VoicePhase phase) => _local.add(VoiceState(phase: phase));
  void emitHost(VoicePhase phase) => _host.add(VoiceState(phase: phase));
  void emitFailure([
    WebRtcStateFailureSource source = WebRtcStateFailureSource.localMicrophone,
  ]) => _failures.add(source);

  @override
  Future<void> resetSession() async {
    resetCalls += 1;
    lifecycle.add('viewer.reset:start');
    if (resetGates.isNotEmpty) await resetGates.removeAt(0).future;
    _mediaGeneration += 1;
    lifecycle.add('viewer.reset:settled');
    if (failReset) throw StateError('raw reset failure');
  }

  @override
  Future<void> dispose() async {
    disposeCalls += 1;
    await Future.wait([
      _connections.close(),
      _ices.close(),
      _local.close(),
      _host.close(),
      _volumes.close(),
      _failures.close(),
    ]);
    if (failDispose) throw StateError('raw viewer dispose failure');
  }
}

class _CancelFailingStream<T> extends Stream<T> {
  const _CancelFailingStream(
    this.source, {
    required this.onCancel,
    required this.shouldFail,
  });

  final Stream<T> source;
  final void Function() onCancel;
  final bool Function() shouldFail;

  @override
  StreamSubscription<T> listen(
    void Function(T event)? onData, {
    Function? onError,
    void Function()? onDone,
    bool? cancelOnError,
  }) => _CancelFailingSubscription(
    source.listen(
      onData,
      onError: onError,
      onDone: onDone,
      cancelOnError: cancelOnError,
    ),
    onCancel: onCancel,
    shouldFail: shouldFail,
  );
}

class _CancelFailingSubscription<T> implements StreamSubscription<T> {
  const _CancelFailingSubscription(
    this.delegate, {
    required this.onCancel,
    required this.shouldFail,
  });

  final StreamSubscription<T> delegate;
  final void Function() onCancel;
  final bool Function() shouldFail;

  @override
  Future<void> cancel() async {
    onCancel();
    await delegate.cancel();
    if (shouldFail()) throw StateError('raw subscription cancel failure');
  }

  @override
  void onData(void Function(T data)? handleData) => delegate.onData(handleData);
  @override
  void onError(Function? handleError) => delegate.onError(handleError);
  @override
  void onDone(void Function()? handleDone) => delegate.onDone(handleDone);
  @override
  void pause([Future<void>? resumeSignal]) => delegate.pause(resumeSignal);
  @override
  void resume() => delegate.resume();
  @override
  bool get isPaused => delegate.isPaused;
  @override
  Future<E> asFuture<E>([E? futureValue]) => delegate.asFuture(futureValue);
}

class _FakeWakelock {
  final List<Completer<void>> enableGates = [];
  final List<Completer<void>> disableGates = [];
  int enableCalls = 0;
  int disableCalls = 0;
  bool enabled = false;
  bool failDisable = false;

  Future<void> enable() async {
    enableCalls += 1;
    if (enableGates.isNotEmpty) await enableGates.removeAt(0).future;
    enabled = true;
  }

  Future<void> disable() async {
    disableCalls += 1;
    if (disableGates.isNotEmpty) await disableGates.removeAt(0).future;
    if (failDisable) throw StateError('raw wakelock failure');
    enabled = false;
  }
}
