import 'dart:async';

import 'package:flutter/material.dart';

class OpeningSplash extends StatefulWidget {
  const OpeningSplash({
    super.key,
    required this.onFinished,
    this.duration = const Duration(milliseconds: 1900),
  });

  final VoidCallback onFinished;
  final Duration duration;

  @override
  State<OpeningSplash> createState() => _OpeningSplashState();
}

class _OpeningSplashState extends State<OpeningSplash>
    with TickerProviderStateMixin {
  late final AnimationController _introController = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1200),
  )..forward();

  late final AnimationController _pulseController = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1600),
  )..repeat();

  late final Animation<double> _emblemScale = CurvedAnimation(
    parent: _introController,
    curve: const Interval(0.0, 0.65, curve: Curves.easeOutBack),
  );

  late final Animation<double> _emblemFade = CurvedAnimation(
    parent: _introController,
    curve: const Interval(0.0, 0.45, curve: Curves.easeOut),
  );

  late final Animation<double> _textFade = CurvedAnimation(
    parent: _introController,
    curve: const Interval(0.32, 0.82, curve: Curves.easeOut),
  );

  late final Animation<Offset> _textSlide =
      Tween<Offset>(begin: const Offset(0, 0.25), end: Offset.zero).animate(
        CurvedAnimation(
          parent: _introController,
          curve: const Interval(0.32, 0.85, curve: Curves.easeOutCubic),
        ),
      );

  late final Animation<double> _barProgress = CurvedAnimation(
    parent: _introController,
    curve: const Interval(0.45, 1.0, curve: Curves.easeInOutCubic),
  );

  Timer? _finishTimer;
  bool _completed = false;

  @override
  void initState() {
    super.initState();
    _finishTimer = Timer(widget.duration, _complete);
  }

  void _complete() {
    if (_completed || !mounted) return;
    _completed = true;
    widget.onFinished();
  }

  @override
  void dispose() {
    _finishTimer?.cancel();
    _introController.dispose();
    _pulseController.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      key: const Key('openingSplash'),
      onTap: _complete,
      behavior: HitTestBehavior.opaque,
      child: Scaffold(
        backgroundColor: const Color(0xff07090e),
        body: Stack(
          fit: StackFit.expand,
          children: [
            // Ambient cinema spotlight
            AnimatedBuilder(
              animation: _introController,
              builder: (context, _) {
                final glowOpacity = 0.28 * _emblemFade.value;
                return DecoratedBox(
                  decoration: BoxDecoration(
                    gradient: RadialGradient(
                      center: const Alignment(0, -0.12),
                      radius: 0.95,
                      colors: [
                        const Color(0xff6366f1).withValues(alpha: glowOpacity),
                        const Color(0xff8b5cf6)
                            .withValues(alpha: glowOpacity * 0.45),
                        const Color(0xff07090e),
                      ],
                      stops: const [0.0, 0.42, 1.0],
                    ),
                  ),
                );
              },
            ),
            Center(
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 32),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    SizedBox(
                      width: 148,
                      height: 148,
                      child: Stack(
                        alignment: Alignment.center,
                        children: [
                          // Expanding pulse rings
                          AnimatedBuilder(
                            animation: _pulseController,
                            builder: (context, _) {
                              final t = _pulseController.value;
                              final scale = 0.72 + (t * 0.58);
                              final opacity =
                                  (1.0 - t) * 0.35 * _emblemFade.value;
                              return Transform.scale(
                                scale: scale,
                                child: Container(
                                  width: 112,
                                  height: 112,
                                  decoration: BoxDecoration(
                                    shape: BoxShape.circle,
                                    border: Border.all(
                                      color: const Color(0xff7c9cff)
                                          .withValues(alpha: opacity),
                                      width: 2,
                                    ),
                                  ),
                                ),
                              );
                            },
                          ),
                          ScaleTransition(
                            scale: _emblemScale,
                            child: FadeTransition(
                              opacity: _emblemFade,
                              child: Container(
                                width: 92,
                                height: 92,
                                decoration: BoxDecoration(
                                  borderRadius: BorderRadius.circular(28),
                                  gradient: const LinearGradient(
                                    begin: Alignment.topLeft,
                                    end: Alignment.bottomRight,
                                    colors: [
                                      Color(0xff7c9cff),
                                      Color(0xff6366f1),
                                      Color(0xff8b5cf6),
                                    ],
                                  ),
                                  boxShadow: [
                                    BoxShadow(
                                      color: const Color(0xff6366f1)
                                          .withValues(alpha: 0.45),
                                      blurRadius: 32,
                                      spreadRadius: 2,
                                    ),
                                  ],
                                ),
                                child: const Icon(
                                  Icons.play_arrow_rounded,
                                  size: 52,
                                  color: Colors.white,
                                ),
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 20),
                    SlideTransition(
                      position: _textSlide,
                      child: FadeTransition(
                        opacity: _textFade,
                        child: Column(
                          children: [
                            const Text(
                              'Watch Together',
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                fontSize: 30,
                                fontWeight: FontWeight.w700,
                                letterSpacing: -0.5,
                                color: Colors.white,
                              ),
                            ),
                            const SizedBox(height: 8),
                            Text(
                              'Aynı anda izle, anlık paylaş',
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                fontSize: 14,
                                letterSpacing: 0.2,
                                color: Colors.white.withValues(alpha: 0.65),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(height: 28),
                    FadeTransition(
                      opacity: _textFade,
                      child: SizedBox(
                        width: 120,
                        height: 3,
                        child: ClipRRect(
                          borderRadius: BorderRadius.circular(999),
                          child: AnimatedBuilder(
                            animation: _barProgress,
                            builder: (context, _) => LinearProgressIndicator(
                              value: _barProgress.value,
                              backgroundColor: Colors.white.withValues(
                                alpha: 0.1,
                              ),
                              valueColor: const AlwaysStoppedAnimation<Color>(
                                Color(0xff7c9cff),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
