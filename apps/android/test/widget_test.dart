import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/app.dart';
import 'package:watch_together/models/voice_state.dart';
import 'package:watch_together/src/controller/watch_controller.dart';
import 'package:watch_together/src/invite/invite_parser.dart';
import 'package:watch_together/src/network/control_client.dart';
import 'package:watch_together/src/network/room_api.dart';
import 'package:watch_together/src/protocol/protocol.dart';
import 'package:watch_together/src/ui/join_screen.dart';
import 'package:watch_together/src/ui/voice_controls.dart';
import 'package:watch_together/src/ui/watch_screen.dart';
import 'package:watch_together/src/webrtc/webrtc_viewer.dart';

void main() {
  testWidgets('join UI derives backend and validates invite', (tester) async {
    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData.dark(useMaterial3: true),
        home: JoinScreen(onJoin: (_) async {}),
      ),
    );

    expect(find.text('Watch Together'), findsOneWidget);
    await tester.enterText(
      find.byKey(const Key('inviteField')),
      'not-an-invite',
    );
    await tester.tap(find.byKey(const Key('joinButton')));
    await tester.pump();
    expect(find.byKey(const Key('joinError')), findsOneWidget);

    const room = '123e4567-e89b-42d3-a456-426614174000';
    const token = 'abcdefghijklmnopqrstuvwxyzABCDEF1234567890_-';
    await tester.enterText(
      find.byKey(const Key('inviteField')),
      'http://localhost:3000/join/$room#token=$token',
    );
    await tester.pump();
    expect(find.widgetWithText(TextField, 'Backend adresi'), findsOneWidget);
    expect(
      tester
          .widget<TextField>(find.byKey(const Key('inviteField')))
          .controller!
          .text,
      isNot(contains('token=')),
    );
    expect(
      (tester
          .widget<TextField>(find.byKey(const Key('backendField')))
          .controller!
          .text),
      'http://10.0.2.2:3000',
    );
  });

  testWidgets('player shell exposes video controls and timeline', (
    tester,
  ) async {
    final controller = WatchController();
    controller.phase = WatchPhase.connecting;
    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData.dark(useMaterial3: true),
        home: WatchScreen(controller: controller, renderVideo: false),
      ),
    );

    expect(find.byKey(const Key('timeline')), findsOneWidget);
    expect(find.byKey(const Key('playPauseButton')), findsOneWidget);
    expect(
      tester.widget<Slider>(find.byKey(const Key('hostVoiceVolume'))).onChanged,
      isNull,
    );
    expect(find.text('Film akışı bekleniyor…'), findsOneWidget);

    await tester.pumpWidget(const SizedBox.shrink());
    controller.dispose();
  });

  testWidgets('player header stays compact on phone widths', (tester) async {
    await tester.binding.setSurfaceSize(const Size(411, 914));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final controller = WatchController();
    controller.phase = WatchPhase.connecting;

    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData.dark(useMaterial3: true),
        home: WatchScreen(controller: controller, renderVideo: false),
      ),
    );

    expect(find.byKey(const Key('watchHeaderTitle')), findsNothing);
    expect(find.textContaining('Peer '), findsOneWidget);
    expect(find.textContaining('ICE '), findsOneWidget);

    await tester.pumpWidget(const SizedBox.shrink());
    controller.dispose();
  });

  testWidgets('voice controls are compact, explicit and never auto capture', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(411, 914));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final harness = await _VoiceHarness.create();

    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData.dark(useMaterial3: true),
        home: WatchScreen(controller: harness.controller, renderVideo: false),
      ),
    );
    expect(find.text('Kapalı'), findsWidgets);
    expect(find.byKey(const Key('voiceMicButton')), findsOneWidget);
    expect(find.byKey(const Key('voiceDisableButton')), findsNothing);
    expect(find.byKey(const Key('hostVoiceVolume')), findsOneWidget);
    expect(harness.viewer.enableCalls, 0);
    expect(tester.takeException(), isNull);

    harness.viewer.emitLocal(VoicePhase.denied);
    await tester.pump();
    expect(find.text('İzin reddedildi'), findsOneWidget);
    expect(find.byKey(const Key('voiceError')), findsOneWidget);
    harness.viewer.emitLocal(VoicePhase.unavailable);
    await tester.pump();
    expect(find.text('Kullanılamıyor'), findsOneWidget);
    await harness.controller.enableMicrophone();
    await harness.controller.muteMicrophone();
    await tester.pump();
    expect(find.text('Sessiz'), findsWidgets);
    await harness.controller.disableMicrophone();

    harness.control.add(
      VoiceStateEvent(
        'host-muted',
        _testNow,
        from: ActorRole.host,
        state: const VoiceState(phase: VoicePhase.muted),
      ),
    );
    harness.viewer.emitVolume(.42);
    await tester.pump();
    expect(find.text('Sessiz'), findsWidgets);
    expect(
      tester.widget<Slider>(find.byKey(const Key('hostVoiceVolume'))).value,
      .42,
    );

    harness.control.add(
      VoiceStateEvent(
        'host-off',
        _testNow,
        from: ActorRole.host,
        state: const VoiceState.initial(),
      ),
    );
    await tester.pump();
    expect(
      tester.widget<Slider>(find.byKey(const Key('hostVoiceVolume'))).value,
      .42,
    );
    expect(tester.takeException(), isNull);
    await harness.dispose(tester);
  });

  testWidgets('public voice controls expose host availability and semantics', (
    tester,
  ) async {
    final semantics = tester.ensureSemantics();
    final harness = await _VoiceHarness.create();

    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData.dark(useMaterial3: true),
        home: Scaffold(body: VoiceControls(controller: harness.controller)),
      ),
    );

    expect(
      find.bySemanticsLabel('Mikrofonu aç. Mikrofon Kapalı'),
      findsOneWidget,
    );
    expect(find.bySemanticsLabel('Sunucu sesini sessize al'), findsOneWidget);
    expect(find.bySemanticsLabel('Sunucu ses düzeyi'), findsOneWidget);
    expect(
      tester.widget<Slider>(find.byKey(const Key('hostVoiceVolume'))).onChanged,
      isNull,
    );
    expect(
      tester
          .widget<IconButton>(find.byKey(const Key('hostVoiceMuteButton')))
          .onPressed,
      isNull,
    );

    harness.control.add(
      PlaybackStateEvent(
        'paused',
        _testNow,
        PlaybackState(
          revision: 3,
          status: PlaybackStatus.paused,
          sourceKind: SourceKind.chromeTab,
          positionMs: 1000,
          durationMs: 10000,
          updatedAt: _testNow,
        ),
      ),
    );
    harness.control.add(
      VoiceStateEvent(
        'host-live',
        _testNow,
        from: ActorRole.host,
        state: const VoiceState(phase: VoicePhase.live),
      ),
    );
    await tester.pump();

    expect(
      tester.widget<Slider>(find.byKey(const Key('hostVoiceVolume'))).onChanged,
      isNotNull,
    );
    expect(
      tester
          .widget<IconButton>(find.byKey(const Key('hostVoiceMuteButton')))
          .onPressed,
      isNotNull,
    );
    await tester.tap(find.byKey(const Key('hostVoiceMuteButton')));
    await tester.pump();
    expect(find.text('Yerelde sessiz'), findsOneWidget);
    expect(find.bySemanticsLabel('Sunucu sesini aç'), findsOneWidget);

    harness.control.add(
      VoiceStateEvent(
        'host-muted',
        _testNow,
        from: ActorRole.host,
        state: const VoiceState(phase: VoicePhase.muted),
      ),
    );
    await tester.pump();
    expect(find.text('Sessiz'), findsOneWidget);
    expect(tester.takeException(), isNull);
    await harness.dispose(tester);
    semantics.dispose();
  });

  testWidgets('watch screen replaces controller listener without leaks', (
    tester,
  ) async {
    final oldController = _TrackingController();
    final newController = _TrackingController();

    await tester.pumpWidget(
      MaterialApp(
        home: WatchScreen(controller: oldController, renderVideo: false),
      ),
    );
    expect(oldController.listenerCount, 2);

    await tester.pumpWidget(
      MaterialApp(
        home: WatchScreen(controller: newController, renderVideo: false),
      ),
    );
    expect(oldController.listenerCount, 0);
    expect(newController.listenerCount, 2);

    oldController.emit();
    await tester.pump();
    expect(tester.takeException(), isNull);

    await tester.pumpWidget(const SizedBox.shrink());
    expect(newController.listenerCount, 0);
    newController.emit();
    await tester.pump();
    expect(tester.takeException(), isNull);

    oldController.dispose();
    newController.dispose();
  });

  testWidgets('requesting voice disables actions without landscape overflow', (
    tester,
  ) async {
    final semantics = tester.ensureSemantics();
    await tester.binding.setSurfaceSize(const Size(800, 360));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final harness = await _VoiceHarness.create();
    harness.viewer.enableGate = Completer<void>();

    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData.dark(useMaterial3: true),
        home: WatchScreen(controller: harness.controller, renderVideo: false),
      ),
    );
    await tester.tap(find.byKey(const Key('voiceMicButton')));
    await tester.pump();

    expect(find.text('İzin bekleniyor'), findsWidgets);
    expect(find.bySemanticsLabel('Mikrofon izni bekleniyor'), findsOneWidget);
    final micButton = tester.widget<FilledButton>(
      find.byKey(const Key('voiceMicButton')),
    );
    expect(micButton.onPressed, isNull);
    expect(find.byKey(const Key('voiceDisableButton')), findsOneWidget);
    expect(find.byType(CircularProgressIndicator), findsOneWidget);
    expect(tester.takeException(), isNull);

    harness.viewer.enableGate!.complete();
    await tester.pumpAndSettle();
    expect(find.text('Açık'), findsWidgets);
    expect(tester.takeException(), isNull);
    await harness.dispose(tester);
    semantics.dispose();
  });

  testWidgets('fullscreen mic privacy indicator survives hidden overlay', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(800, 360));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final harness = await _VoiceHarness.create();
    await harness.controller.enableMicrophone();
    expect(harness.controller.localVoiceState.phase, VoicePhase.live);

    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData.dark(useMaterial3: true),
        home: WatchScreen(controller: harness.controller, renderVideo: false),
      ),
    );
    tester
        .widget<IconButton>(
          find.ancestor(
            of: find.byIcon(Icons.fullscreen_rounded),
            matching: find.byType(IconButton),
          ),
        )
        .onPressed!();
    await tester.pumpAndSettle();
    expect(find.byIcon(Icons.fullscreen_exit_rounded), findsOneWidget);
    expect(find.byKey(const Key('fullscreenMicIndicator')), findsOneWidget);
    expect(find.text('Mikrofon açık'), findsOneWidget);

    await tester.tapAt(const Offset(100, 100));
    await tester.pump(const Duration(milliseconds: 250));
    expect(find.byKey(const Key('fullscreenMicIndicator')), findsOneWidget);
    await harness.controller.muteMicrophone();
    await tester.pump();
    expect(find.text('Mikrofon sessiz'), findsOneWidget);
    expect(tester.takeException(), isNull);

    await harness.controller.disableMicrophone();
    await tester.pump();
    expect(find.byKey(const Key('fullscreenMicIndicator')), findsNothing);
    await harness.dispose(tester);
  });

  testWidgets('opening splash animates and transitions to join screen', (
    tester,
  ) async {
    final controller = WatchController();
    await tester.pumpWidget(WatchTogetherApp(controller: controller));

    expect(find.byKey(const Key('openingSplash')), findsOneWidget);
    expect(find.text('Watch Together'), findsOneWidget);

    await tester.pump(const Duration(seconds: 2));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('openingSplash')), findsNothing);
    expect(find.byKey(const Key('inviteField')), findsOneWidget);

    await tester.pumpWidget(const SizedBox.shrink());
  });
}

final _testNow = DateTime(2026, 12, 10);

class _VoiceHarness {
  _VoiceHarness(this.controller, this.control, this.viewer);

  final WatchController controller;
  final _WidgetControl control;
  final _WidgetViewer viewer;

  static Future<_VoiceHarness> create() async {
    final control = _WidgetControl();
    final viewer = _WidgetViewer();
    final controller = WatchController(
      api: _WidgetApi(),
      control: control,
      viewer: viewer,
      enableWakelock: () async {},
      disableWakelock: () async {},
    );
    await controller.join(
      InviteDetails(
        backend: Uri.parse('https://example.test'),
        roomId: '123e4567-e89b-42d3-a456-426614174000',
        inviteToken: 'invite',
      ),
    );
    control.add(
      SessionAuthenticated('auth', _testNow, 'viewer', ActorRole.viewer),
    );
    control.add(PresenceSnapshot('presence', _testNow, true, true));
    return _VoiceHarness(controller, control, viewer);
  }

  Future<void> dispose(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox.shrink());
    controller.dispose();
  }
}

class _WidgetApi extends RoomApi {
  @override
  Future<JoinedRoom> join(
    Uri backend,
    String roomId,
    String inviteToken,
  ) async =>
      JoinedRoom(roomId: roomId, viewerToken: 'token', actorId: 'viewer');
  @override
  Future<List<IceServerConfig>> turnCredentials(
    Uri backend,
    String roomId,
    String viewerToken,
  ) async => const [];
  @override
  void close() {}
}

class _WidgetControl extends ControlClient {
  final StreamController<ServerEvent> _controller =
      StreamController<ServerEvent>.broadcast(sync: true);
  @override
  Stream<ServerEvent> get events => _controller.stream;
  void add(ServerEvent event) => _controller.add(event);
  @override
  Future<void> connect(Uri socketUri, String token) async {}
  @override
  void sendVoiceState({required bool enabled, required bool muted}) {}
  @override
  Future<void> close() async {}
  @override
  Future<void> dispose() => _controller.close();
}

class _WidgetViewer extends WebRtcViewer {
  final StreamController<VoiceState> _local =
      StreamController<VoiceState>.broadcast(sync: true);
  final StreamController<VoiceState> _host =
      StreamController<VoiceState>.broadcast(sync: true);
  final StreamController<double> _volume = StreamController<double>.broadcast(
    sync: true,
  );
  int enableCalls = 0;
  Completer<void>? enableGate;

  @override
  Stream<VoiceState> get localVoiceStates => _local.stream;
  @override
  Stream<VoiceState> get hostVoiceStates => _host.stream;
  @override
  Stream<double> get hostVoiceVolumes => _volume.stream;
  @override
  Future<void> initialize(List<IceServerConfig> turnServers) async {}
  @override
  Future<void> enableMicrophone() async {
    enableCalls += 1;
    _local.add(const VoiceState(phase: VoicePhase.requesting));
    await enableGate?.future;
    _local.add(const VoiceState(phase: VoicePhase.live));
  }

  @override
  Future<void> setMicrophoneMuted(bool muted) async =>
      _local.add(VoiceState(phase: muted ? VoicePhase.muted : VoicePhase.live));
  @override
  Future<void> disableMicrophone() async =>
      _local.add(const VoiceState.initial());
  @override
  Future<void> applyHostVoiceState(VoiceState state) async => _host.add(state);
  @override
  Future<void> setHostVoiceVolume(num value) async =>
      _volume.add(clampVoiceVolume(value));
  void emitLocal(VoicePhase phase) => _local.add(VoiceState(phase: phase));
  void emitHost(VoicePhase phase) => _host.add(VoiceState(phase: phase));
  void emitVolume(double value) => _volume.add(value);
  @override
  Future<void> resetSession() async {}
  @override
  Future<void> dispose() async {
    await Future.wait([_local.close(), _host.close(), _volume.close()]);
  }
}

class _TrackingController extends WatchController {
  _TrackingController() : super(enableWakelock: _noop, disableWakelock: _noop);

  int listenerCount = 0;

  @override
  void addListener(VoidCallback listener) {
    listenerCount += 1;
    super.addListener(listener);
  }

  @override
  void removeListener(VoidCallback listener) {
    listenerCount -= 1;
    super.removeListener(listener);
  }

  void emit() => notifyListeners();
}

Future<void> _noop() async {}
