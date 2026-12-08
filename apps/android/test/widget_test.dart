import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/app.dart';
import 'package:watch_together/src/controller/watch_controller.dart';
import 'package:watch_together/src/ui/join_screen.dart';
import 'package:watch_together/src/ui/watch_screen.dart';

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
