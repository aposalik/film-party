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
  late WatchController controller;

  setUp(() {
    api = _FakeRoomApi();
    control = _FakeControlClient();
    viewer = _FakeViewer();
    controller = WatchController(
      api: api,
      control: control,
      viewer: viewer,
      enableWakelock: () async {},
      disableWakelock: () async {},
    );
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

  test(
    'host volume clamps, keeps latest value and sends no protocol event',
    () async {
      await _join(controller, control);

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
      control.add(_voice(ActorRole.host, VoicePhase.muted));
      await controller.setHostVoiceVolume(.4);
      viewer.emitFailure();
      await _flush();

      await controller.leave();

      expect(controller.localVoiceState.phase, VoicePhase.off);
      expect(controller.hostVoiceState.phase, VoicePhase.off);
      expect(controller.selectedHostVoiceVolume, 1.0);
      expect(controller.voiceActionPending, isFalse);
      expect(controller.voiceError, isNull);
    },
  );
}

final _now = DateTime(2026, 12, 10);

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
  @override
  Future<JoinedRoom> join(
    Uri backend,
    String roomId,
    String inviteToken,
  ) async => JoinedRoom(
    roomId: roomId,
    viewerToken: 'viewer-token',
    actorId: 'viewer',
  );

  @override
  Future<List<IceServerConfig>> turnCredentials(
    Uri backend,
    String roomId,
    String viewerToken,
  ) async => const [];

  @override
  void close() {}
}

class _FakeControlClient extends ControlClient {
  final StreamController<ServerEvent> _events =
      StreamController<ServerEvent>.broadcast(sync: true);
  final List<({bool enabled, bool muted})> voiceSends = [];

  @override
  Stream<ServerEvent> get events => _events.stream;

  void add(ServerEvent event) => _events.add(event);

  @override
  Future<void> connect(Uri socketUri, String token) async {}

  @override
  void sendVoiceState({required bool enabled, required bool muted}) {
    voiceSends.add((enabled: enabled, muted: muted));
  }

  @override
  Future<void> close() async {}

  @override
  Future<void> dispose() async => _events.close();
}

class _FakeViewer extends WebRtcViewer {
  final StreamController<VoiceState> _local =
      StreamController<VoiceState>.broadcast(sync: true);
  final StreamController<VoiceState> _host =
      StreamController<VoiceState>.broadcast(sync: true);
  final StreamController<double> _volumes = StreamController<double>.broadcast(
    sync: true,
  );
  final StreamController<void> _failures = StreamController<void>.broadcast(
    sync: true,
  );
  final List<VoiceState> appliedHostStates = [];
  final List<double> volumeRequests = [];
  VoicePhase enableResult = VoicePhase.live;
  Completer<void>? enableGate;
  int enableCalls = 0;

  bool get hasVoiceListeners =>
      _local.hasListener ||
      _host.hasListener ||
      _volumes.hasListener ||
      _failures.hasListener;

  @override
  Stream<VoiceState> get localVoiceStates => _local.stream;
  @override
  Stream<VoiceState> get hostVoiceStates => _host.stream;
  @override
  Stream<double> get hostVoiceVolumes => _volumes.stream;
  @override
  Stream<void> get stateFailures => _failures.stream;

  @override
  Future<void> initialize(List<IceServerConfig> turnServers) async {}

  @override
  Future<void> enableMicrophone() async {
    enableCalls += 1;
    _local.add(const VoiceState(phase: VoicePhase.requesting));
    await enableGate?.future;
    _local.add(VoiceState(phase: enableResult));
    if (enableResult == VoicePhase.denied ||
        enableResult == VoicePhase.unavailable) {
      _failures.add(null);
    }
  }

  @override
  Future<void> setMicrophoneMuted(bool muted) async {
    _local.add(VoiceState(phase: muted ? VoicePhase.muted : VoicePhase.live));
  }

  @override
  Future<void> disableMicrophone() async {
    _local.add(const VoiceState.initial());
  }

  @override
  Future<void> applyHostVoiceState(VoiceState state) async {
    appliedHostStates.add(state);
    _host.add(state);
  }

  @override
  Future<void> setHostVoiceVolume(num volume) async {
    final value = clampVoiceVolume(volume);
    volumeRequests.add(value);
    _volumes.add(value);
  }

  void emitLocal(VoicePhase phase) => _local.add(VoiceState(phase: phase));
  void emitFailure() => _failures.add(null);

  @override
  Future<void> resetSession() async {}

  @override
  Future<void> dispose() async {
    await Future.wait([
      _local.close(),
      _host.close(),
      _volumes.close(),
      _failures.close(),
    ]);
  }
}
