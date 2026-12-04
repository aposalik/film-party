import 'package:flutter/material.dart';

import 'src/controller/watch_controller.dart';
import 'src/ui/join_screen.dart';
import 'src/ui/watch_screen.dart';

class WatchTogetherApp extends StatefulWidget {
  const WatchTogetherApp({super.key, this.controller, this.initialInvite});
  final WatchController? controller;
  final String? initialInvite;

  @override
  State<WatchTogetherApp> createState() => _WatchTogetherAppState();
}

class _WatchTogetherAppState extends State<WatchTogetherApp> {
  late final WatchController _controller =
      widget.controller ?? WatchController();

  @override
  void initState() {
    super.initState();
    _controller.addListener(_refresh);
  }

  void _refresh() => mounted ? setState(() {}) : null;

  @override
  void dispose() {
    _controller.removeListener(_refresh);
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'Watch Together',
    debugShowCheckedModeBanner: false,
    themeMode: ThemeMode.dark,
    darkTheme: ThemeData(
      brightness: Brightness.dark,
      colorScheme: ColorScheme.fromSeed(
        seedColor: const Color(0xff6688ff),
        brightness: Brightness.dark,
      ),
      scaffoldBackgroundColor: const Color(0xff090b10),
      cardTheme: const CardThemeData(
        color: Color(0xff151922),
        elevation: 0,
        margin: EdgeInsets.zero,
      ),
      inputDecorationTheme: const InputDecorationTheme(
        border: OutlineInputBorder(),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(minimumSize: const Size(0, 52)),
      ),
      useMaterial3: true,
    ),
    home: _home(),
  );

  Widget _home() => switch (_controller.phase) {
    WatchPhase.idle || WatchPhase.joining => JoinScreen(
      initialInvite: widget.initialInvite,
      busy: _controller.phase == WatchPhase.joining,
      onJoin: _controller.join,
    ),
    WatchPhase.connecting ||
    WatchPhase.watching => WatchScreen(controller: _controller),
    WatchPhase.error => _TerminalScreen(
      icon: Icons.wifi_off_rounded,
      title: 'Bağlantı kurulamadı',
      message:
          _controller.errorMessage ?? 'Beklenmeyen bir bağlantı hatası oluştu.',
      primaryLabel: 'Yeniden dene',
      onPrimary: _controller.retry,
      onBack: _controller.leave,
    ),
    WatchPhase.ended => _TerminalScreen(
      icon: Icons.stop_circle_outlined,
      title: 'Oturum sona erdi',
      message: switch (_controller.roomEndReason) {
        'host-ended' => 'Sunucu izleme oturumunu sonlandırdı.',
        'expired' => 'Oturumun süresi doldu.',
        'server-restart' => 'Sunucu yeniden başlatıldı.',
        _ => 'İzleme oturumu sona erdi.',
      },
      onBack: _controller.leave,
    ),
  };
}

class _TerminalScreen extends StatelessWidget {
  const _TerminalScreen({
    required this.icon,
    required this.title,
    required this.message,
    required this.onBack,
    this.primaryLabel,
    this.onPrimary,
  });
  final IconData icon;
  final String title;
  final String message;
  final String? primaryLabel;
  final VoidCallback? onPrimary;
  final VoidCallback onBack;

  @override
  Widget build(BuildContext context) => Scaffold(
    body: SafeArea(
      child: Center(
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 460),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  icon,
                  size: 64,
                  color: Theme.of(context).colorScheme.primary,
                ),
                const SizedBox(height: 20),
                Text(
                  title,
                  style: Theme.of(context).textTheme.headlineSmall,
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 10),
                Text(message, textAlign: TextAlign.center),
                const SizedBox(height: 24),
                if (onPrimary != null)
                  FilledButton(
                    onPressed: onPrimary,
                    child: Text(primaryLabel!),
                  ),
                TextButton(
                  onPressed: onBack,
                  child: const Text('Davet ekranına dön'),
                ),
              ],
            ),
          ),
        ),
      ),
    ),
  );
}
