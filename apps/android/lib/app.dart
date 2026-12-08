import 'package:flutter/material.dart';

import 'src/controller/watch_controller.dart';
import 'src/invite/invite_parser.dart';
import 'src/ui/join_screen.dart';
import 'src/ui/opening_splash.dart';
import 'src/ui/watch_screen.dart';

class WatchTogetherApp extends StatefulWidget {
  const WatchTogetherApp({
    super.key,
    this.controller,
    this.initialInvite,
    this.showIntro = true,
  });

  final WatchController? controller;
  final String? initialInvite;
  final bool showIntro;

  @override
  State<WatchTogetherApp> createState() => _WatchTogetherAppState();
}

class _WatchTogetherAppState extends State<WatchTogetherApp> {
  late final WatchController _controller =
      widget.controller ?? WatchController();
  late String? _incomingInvite = widget.initialInvite;
  late bool _showingIntro = widget.showIntro;

  @override
  void initState() {
    super.initState();
    _controller.addListener(_refresh);
  }

  void _refresh() => mounted ? setState(() {}) : null;

  Future<void> _joinInvite(InviteDetails invite) async {
    if (mounted) setState(() => _incomingInvite = null);
    await _controller.join(invite);
  }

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
        seedColor: const Color(0xff7c9cff),
        brightness: Brightness.dark,
        surface: const Color(0xff10141f),
      ),
      scaffoldBackgroundColor: const Color(0xff07090e),
      appBarTheme: const AppBarTheme(
        backgroundColor: Color(0xff0b0e17),
        surfaceTintColor: Colors.transparent,
        elevation: 0,
      ),
      cardTheme: CardThemeData(
        color: const Color(0xff10141f),
        elevation: 0,
        margin: EdgeInsets.zero,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(24),
          side: BorderSide(color: Colors.white.withValues(alpha: 0.08)),
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: const Color(0xff0b0e17),
        contentPadding: const EdgeInsets.symmetric(
          horizontal: 16,
          vertical: 16,
        ),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(14),
          borderSide: BorderSide(color: Colors.white.withValues(alpha: 0.12)),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(14),
          borderSide: BorderSide(color: Colors.white.withValues(alpha: 0.12)),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(14),
          borderSide: const BorderSide(color: Color(0xff7c9cff), width: 1.5),
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 52),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(14),
          ),
        ),
      ),
      useMaterial3: true,
    ),
    // Android VIEW intents recreate the Flutter entrypoint, so the credential
    // route is parsed once and retained only in memory.
    initialRoute: '/',
    onGenerateRoute: (settings) {
      final invite = settings.name;
      if (invite != null && invite.startsWith('watchtogether://')) {
        return MaterialPageRoute<void>(
          settings: settings,
          builder: (_) =>
              JoinScreen(initialInvite: invite, onJoin: _joinInvite),
        );
      }
      return null;
    },
    home: AnimatedSwitcher(
      duration: const Duration(milliseconds: 420),
      switchInCurve: Curves.easeOutCubic,
      switchOutCurve: Curves.easeInCubic,
      child: _showingIntro
          ? OpeningSplash(
              key: const ValueKey('intro'),
              onFinished: () {
                if (mounted) setState(() => _showingIntro = false);
              },
            )
          : KeyedSubtree(key: ValueKey(_phaseKey()), child: _home()),
    ),
  );

  String _phaseKey() {
    if (_incomingInvite != null) return 'incoming';
    return switch (_controller.phase) {
      WatchPhase.idle || WatchPhase.joining => 'join',
      WatchPhase.connecting || WatchPhase.watching => 'watch',
      WatchPhase.error => 'error',
      WatchPhase.ended => 'ended',
    };
  }

  Widget _home() {
    final incomingInvite = _incomingInvite;
    if (incomingInvite != null) {
      return JoinScreen(initialInvite: incomingInvite, onJoin: _joinInvite);
    }
    return switch (_controller.phase) {
      WatchPhase.idle || WatchPhase.joining => JoinScreen(
        busy: _controller.phase == WatchPhase.joining,
        onJoin: _joinInvite,
      ),
      WatchPhase.connecting ||
      WatchPhase.watching => WatchScreen(controller: _controller),
      WatchPhase.error => _TerminalScreen(
        icon: Icons.wifi_off_rounded,
        accent: const Color(0xfffb7185),
        title: 'Bağlantı kurulamadı',
        message:
            _controller.errorMessage ??
            'Beklenmeyen bir bağlantı hatası oluştu.',
        primaryLabel: 'Yeniden dene',
        onPrimary: _controller.retry,
        onBack: _controller.leave,
      ),
      WatchPhase.ended => _TerminalScreen(
        icon: Icons.stop_circle_outlined,
        accent: const Color(0xff7c9cff),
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
}

class _TerminalScreen extends StatelessWidget {
  const _TerminalScreen({
    required this.icon,
    required this.accent,
    required this.title,
    required this.message,
    required this.onBack,
    this.primaryLabel,
    this.onPrimary,
  });

  final IconData icon;
  final Color accent;
  final String title;
  final String message;
  final String? primaryLabel;
  final VoidCallback? onPrimary;
  final VoidCallback onBack;

  @override
  Widget build(BuildContext context) => Scaffold(
    body: Container(
      decoration: BoxDecoration(
        gradient: RadialGradient(
          center: const Alignment(0, -0.35),
          radius: 1.0,
          colors: [accent.withValues(alpha: 0.14), const Color(0xff07090e)],
        ),
      ),
      child: SafeArea(
        child: Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 440),
              child: Card(
                child: Padding(
                  padding: const EdgeInsets.all(28),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Center(
                        child: Container(
                          width: 72,
                          height: 72,
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: accent.withValues(alpha: 0.14),
                            border: Border.all(
                              color: accent.withValues(alpha: 0.3),
                            ),
                          ),
                          child: Icon(icon, size: 36, color: accent),
                        ),
                      ),
                      const SizedBox(height: 20),
                      Text(
                        title,
                        style: Theme.of(context).textTheme.headlineSmall
                            ?.copyWith(fontWeight: FontWeight.w700),
                        textAlign: TextAlign.center,
                      ),
                      const SizedBox(height: 10),
                      Text(
                        message,
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          color: Colors.white.withValues(alpha: 0.72),
                          height: 1.4,
                        ),
                      ),
                      const SizedBox(height: 24),
                      if (onPrimary != null) ...[
                        FilledButton.icon(
                          onPressed: onPrimary,
                          icon: const Icon(Icons.refresh_rounded),
                          label: Text(primaryLabel!),
                        ),
                        const SizedBox(height: 10),
                      ],
                      OutlinedButton(
                        onPressed: onBack,
                        style: OutlinedButton.styleFrom(
                          minimumSize: const Size(0, 48),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(14),
                          ),
                        ),
                        child: const Text('Davet ekranına dön'),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}
