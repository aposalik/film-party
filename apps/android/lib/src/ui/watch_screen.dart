import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';

import '../../models/voice_state.dart';
import '../controller/watch_controller.dart';
import '../protocol/protocol.dart';

class WatchScreen extends StatefulWidget {
  const WatchScreen({
    super.key,
    required this.controller,
    this.renderVideo = true,
  });

  final WatchController controller;
  final bool renderVideo;

  @override
  State<WatchScreen> createState() => _WatchScreenState();
}

class _WatchScreenState extends State<WatchScreen> {
  final TextEditingController _chat = TextEditingController();
  final GlobalKey<ScaffoldState> _scaffoldKey = GlobalKey<ScaffoldState>();
  Timer? _clock;
  bool _fullscreen = false;
  bool _showFullscreenOverlay = true;
  int _lastSeenChatCount = 0;

  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_refresh);
    _lastSeenChatCount = widget.controller.chat.length;
    _clock = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted &&
          widget.controller.playback?.status == PlaybackStatus.playing) {
        setState(() {});
      }
    });
  }

  void _refresh() {
    if (mounted) setState(() {});
  }

  Future<void> _toggleFullscreen() async {
    if (!mounted) return;
    setState(() {
      _fullscreen = !_fullscreen;
      _showFullscreenOverlay = true;
    });
    try {
      await SystemChrome.setEnabledSystemUIMode(
        _fullscreen ? SystemUiMode.immersiveSticky : SystemUiMode.edgeToEdge,
      );
    } catch (_) {
      // System UI may be detached in widget tests or during shutdown.
    }
  }

  void _openChatDrawer() {
    setState(() {
      _lastSeenChatCount = widget.controller.chat.length;
    });
    _scaffoldKey.currentState?.openEndDrawer();
  }

  @override
  void dispose() {
    widget.controller.removeListener(_refresh);
    _clock?.cancel();
    _chat.dispose();
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final drawerOpen = _scaffoldKey.currentState?.isEndDrawerOpen ?? false;
    if (drawerOpen) {
      _lastSeenChatCount = controller.chat.length;
    }
    final unreadCount = (controller.chat.length - _lastSeenChatCount).clamp(
      0,
      99,
    );
    return Scaffold(
      key: _scaffoldKey,
      backgroundColor: Colors.black,
      appBar: _fullscreen
          ? null
          : AppBar(
              titleSpacing: 16,
              title: LayoutBuilder(
                builder: (context, constraints) => Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: 8,
                      height: 8,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: controller.phase == WatchPhase.watching
                            ? const Color(0xff34d399)
                            : const Color(0xfffbbf24),
                      ),
                    ),
                    if (constraints.maxWidth >= 180) ...[
                      const SizedBox(width: 10),
                      const Text(
                        'Watch Together',
                        key: Key('watchHeaderTitle'),
                        style: TextStyle(
                          fontSize: 17,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              actions: [
                _StatusBadge(
                  label: 'Peer ${_shortState(controller.connectionState)}',
                  color: _stateColor(controller.connectionState),
                ),
                const SizedBox(width: 6),
                _StatusBadge(
                  label: 'ICE ${_shortState(controller.iceState)}',
                  color: _stateColor(controller.iceState),
                ),
                const SizedBox(width: 4),
                IconButton(
                  tooltip: 'Sohbet',
                  onPressed: _openChatDrawer,
                  icon: Badge(
                    isLabelVisible: unreadCount > 0,
                    label: Text('$unreadCount'),
                    child: const Icon(Icons.chat_bubble_outline_rounded),
                  ),
                ),
                const SizedBox(width: 4),
              ],
            ),
      endDrawer: _ChatPanel(controller: controller, textController: _chat),
      body: OrientationBuilder(
        builder: (context, orientation) {
          final video = _VideoPane(
            controller: controller,
            onFullscreen: _toggleFullscreen,
            onToggleOverlay: _fullscreen
                ? () => setState(
                    () => _showFullscreenOverlay = !_showFullscreenOverlay,
                  )
                : null,
            showOverlay: !_fullscreen || _showFullscreenOverlay,
            fullscreen: _fullscreen,
            renderVideo: widget.renderVideo,
          );
          final controls = _Controls(controller: controller);
          if (_fullscreen) return video;
          if (orientation == Orientation.landscape) {
            return Row(
              children: [
                Expanded(flex: 3, child: video),
                SizedBox(width: 360, child: controls),
              ],
            );
          }
          return Column(
            children: [
              Expanded(child: video),
              controls,
            ],
          );
        },
      ),
    );
  }
}

class _VideoPane extends StatelessWidget {
  const _VideoPane({
    required this.controller,
    required this.onFullscreen,
    required this.showOverlay,
    required this.fullscreen,
    required this.renderVideo,
    this.onToggleOverlay,
  });

  final WatchController controller;
  final VoidCallback onFullscreen;
  final VoidCallback? onToggleOverlay;
  final bool showOverlay;
  final bool fullscreen;
  final bool renderVideo;

  @override
  Widget build(BuildContext context) => GestureDetector(
    onTap: onToggleOverlay,
    behavior: HitTestBehavior.opaque,
    child: Stack(
      fit: StackFit.expand,
      children: [
        ColoredBox(
          color: Colors.black,
          child: renderVideo
              ? RTCVideoView(
                  controller.viewer.renderer,
                  objectFit: RTCVideoViewObjectFit.RTCVideoViewObjectFitContain,
                )
              : Center(
                  child: Icon(
                    Icons.movie_outlined,
                    size: 48,
                    color: Colors.white.withValues(alpha: 0.25),
                  ),
                ),
        ),
        if (controller.phase == WatchPhase.connecting)
          Center(
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 20),
              decoration: BoxDecoration(
                color: const Color(0xff10141f).withValues(alpha: 0.88),
                borderRadius: BorderRadius.circular(20),
                border: Border.all(color: Colors.white.withValues(alpha: 0.08)),
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const SizedBox(
                    width: 32,
                    height: 32,
                    child: CircularProgressIndicator(
                      strokeWidth: 2.5,
                      color: Color(0xff7c9cff),
                    ),
                  ),
                  const SizedBox(height: 14),
                  Text(
                    'Film akışı bekleniyor…',
                    style: TextStyle(
                      color: Colors.white.withValues(alpha: 0.9),
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                ],
              ),
            ),
          ),
        if (!controller.hostConnected &&
            controller.phase == WatchPhase.watching)
          Align(
            alignment: Alignment.topCenter,
            child: Padding(
              padding: const EdgeInsets.all(14),
              child: Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 14,
                  vertical: 8,
                ),
                decoration: BoxDecoration(
                  color: const Color(0xff10141f).withValues(alpha: 0.9),
                  borderRadius: BorderRadius.circular(999),
                  border: Border.all(
                    color: const Color(0xfffbbf24).withValues(alpha: 0.4),
                  ),
                ),
                child: const Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      Icons.hourglass_top_rounded,
                      size: 16,
                      color: Color(0xfffbbf24),
                    ),
                    SizedBox(width: 8),
                    Text(
                      'Sunucu bekleniyor',
                      style: TextStyle(
                        fontSize: 12.5,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        if (fullscreen &&
            (controller.localVoiceState.phase == VoicePhase.live ||
                controller.localVoiceState.phase == VoicePhase.muted))
          Positioned(
            left: 12,
            bottom: 12,
            child: Semantics(
              liveRegion: true,
              label: controller.localVoiceState.phase == VoicePhase.live
                  ? 'Mikrofon açık'
                  : 'Mikrofon sessiz',
              child: Container(
                key: const Key('fullscreenMicIndicator'),
                padding: const EdgeInsets.symmetric(
                  horizontal: 10,
                  vertical: 7,
                ),
                decoration: BoxDecoration(
                  color: const Color(0xff10141f).withValues(alpha: 0.88),
                  borderRadius: BorderRadius.circular(999),
                  border: Border.all(
                    color: const Color(0xff7c9cff).withValues(alpha: 0.35),
                  ),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      controller.localVoiceState.phase == VoicePhase.live
                          ? Icons.mic_rounded
                          : Icons.mic_off_rounded,
                      size: 16,
                      color: controller.localVoiceState.phase == VoicePhase.live
                          ? const Color(0xff34d399)
                          : const Color(0xfffbbf24),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      controller.localVoiceState.phase == VoicePhase.live
                          ? 'Mikrofon açık'
                          : 'Mikrofon sessiz',
                      style: const TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        AnimatedOpacity(
          opacity: showOverlay ? 1.0 : 0.0,
          duration: const Duration(milliseconds: 200),
          child: IgnorePointer(
            ignoring: !showOverlay,
            child: Align(
              alignment: Alignment.bottomRight,
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: IconButton.filledTonal(
                  tooltip: fullscreen ? 'Tam ekrandan çık' : 'Tam ekran',
                  style: IconButton.styleFrom(
                    backgroundColor: const Color(0xff10141f)
                        .withValues(alpha: 0.8),
                  ),
                  onPressed: onFullscreen,
                  icon: Icon(
                    fullscreen
                        ? Icons.fullscreen_exit_rounded
                        : Icons.fullscreen_rounded,
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    ),
  );
}

class _Controls extends StatelessWidget {
  const _Controls({required this.controller});
  final WatchController controller;

  @override
  Widget build(BuildContext context) {
    final state = controller.playback;
    final position = state?.projectedPosition ?? Duration.zero;
    final durationMs = state?.durationMs;
    final max = (durationMs ?? 1).toDouble();
    final value = position.inMilliseconds.clamp(0, durationMs ?? 0).toDouble();
    final isPlaying = state?.status == PlaybackStatus.playing;

    return Container(
      decoration: BoxDecoration(
        color: const Color(0xff0e121b),
        border: Border(
          top: BorderSide(color: Colors.white.withValues(alpha: 0.07)),
        ),
      ),
      child: SafeArea(
        top: false,
        child: SingleChildScrollView(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  children: [
                    Text(
                      _format(position),
                      style: const TextStyle(
                        fontSize: 12.5,
                        fontFeatures: [FontFeature.tabularFigures()],
                      ),
                    ),
                    Expanded(
                      child: Slider(
                        key: const Key('timeline'),
                        value: value.clamp(0, max),
                        max: max,
                        onChanged: controller.canControl && durationMs != null
                            ? (_) {}
                            : null,
                        onChangeEnd: controller.canControl && durationMs != null
                            ? (next) => controller.seek(
                                Duration(milliseconds: next.round()),
                              )
                            : null,
                      ),
                    ),
                    Text(
                      durationMs == null
                          ? '--:--'
                          : _format(Duration(milliseconds: durationMs)),
                      style: TextStyle(
                        fontSize: 12.5,
                        color: Colors.white.withValues(alpha: 0.7),
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ],
                ),
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    IconButton(
                      tooltip: '10 saniye geri',
                      onPressed: controller.canControl
                          ? () => controller.seek(
                              position - const Duration(seconds: 10),
                            )
                          : null,
                      icon: const Icon(Icons.replay_10_rounded, size: 26),
                    ),
                    const SizedBox(width: 12),
                    FilledButton.tonalIcon(
                      key: const Key('playPauseButton'),
                      style: FilledButton.styleFrom(
                        minimumSize: const Size(0, 48),
                        padding: const EdgeInsets.symmetric(horizontal: 20),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(999),
                        ),
                      ),
                      onPressed: controller.canControl
                          ? controller.playPause
                          : null,
                      icon: Icon(
                        isPlaying
                            ? Icons.pause_rounded
                            : Icons.play_arrow_rounded,
                        size: 24,
                      ),
                      label: Text(
                        isPlaying ? 'Duraklat' : 'Oynat',
                        style: const TextStyle(fontWeight: FontWeight.w600),
                      ),
                    ),
                    const SizedBox(width: 12),
                    IconButton(
                      tooltip: '10 saniye ileri',
                      onPressed: controller.canControl
                          ? () => controller.seek(
                              position + const Duration(seconds: 10),
                            )
                          : null,
                      icon: const Icon(Icons.forward_10_rounded, size: 26),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                _VoiceControls(controller: controller),
                if (controller.errorMessage != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(
                      controller.errorMessage!,
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        color: Theme.of(context).colorScheme.error,
                        fontSize: 12.5,
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  static String _format(Duration value) {
    final total = value.inSeconds < 0 ? 0 : value.inSeconds;
    final hours = total ~/ 3600;
    final minutes = (total % 3600) ~/ 60;
    final seconds = total % 60;
    return hours > 0
        ? '$hours:${minutes.toString().padLeft(2, '0')}:${seconds.toString().padLeft(2, '0')}'
        : '$minutes:${seconds.toString().padLeft(2, '0')}';
  }
}

class _VoiceControls extends StatelessWidget {
  const _VoiceControls({required this.controller});
  final WatchController controller;

  @override
  Widget build(BuildContext context) {
    final local = controller.localVoiceState;
    final active = controller.phase == WatchPhase.watching;
    final pending =
        controller.voiceActionPending || local.phase == VoicePhase.requesting;
    final canDisable =
        active &&
        (local.phase == VoicePhase.live ||
            local.phase == VoicePhase.muted ||
            local.phase == VoicePhase.requesting);
    final primary = switch (local.phase) {
      VoicePhase.live => ('Sessize al', Icons.mic_off_rounded),
      VoicePhase.muted => ('Sesi aç', Icons.mic_rounded),
      _ => ('Mikrofonu aç', Icons.mic_none_rounded),
    };

    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: const Color(0xff111722),
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: Colors.white.withValues(alpha: 0.08)),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              const Icon(
                Icons.graphic_eq_rounded,
                size: 18,
                color: Color(0xff7c9cff),
              ),
              const SizedBox(width: 8),
              const Expanded(
                child: Text(
                  'SES KANALI',
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                    letterSpacing: 1.2,
                    color: Color(0xff94a3b8),
                  ),
                ),
              ),
              _VoiceChip(
                label: _voiceLabel(local.phase),
                active: local.phase == VoicePhase.live,
              ),
            ],
          ),
          const SizedBox(height: 10),
          Row(
            children: [
              Expanded(
                child: Semantics(
                  button: true,
                  label: '${primary.$1}. Mikrofon ${_voiceLabel(local.phase)}',
                  child: Tooltip(
                    message: primary.$1,
                    child: FilledButton.icon(
                      key: const Key('voiceMicButton'),
                      style: FilledButton.styleFrom(
                        minimumSize: const Size(0, 48),
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                      ),
                      onPressed: !active || pending
                          ? null
                          : switch (local.phase) {
                              VoicePhase.live => controller.muteMicrophone,
                              VoicePhase.muted => controller.unmuteMicrophone,
                              _ => controller.enableMicrophone,
                            },
                      icon: pending
                          ? const SizedBox.square(
                              dimension: 18,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : Icon(primary.$2, size: 20),
                      label: Text(
                        local.phase == VoicePhase.requesting
                            ? 'İzin bekleniyor'
                            : primary.$1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ),
                ),
              ),
              if (canDisable) ...[
                const SizedBox(width: 8),
                Tooltip(
                  message: 'Mikrofonu tamamen kapat',
                  child: IconButton.outlined(
                    key: const Key('voiceDisableButton'),
                    constraints: const BoxConstraints.tightFor(
                      width: 48,
                      height: 48,
                    ),
                    onPressed: controller.disableMicrophone,
                    icon: const Icon(
                      Icons.power_settings_new_rounded,
                      size: 20,
                    ),
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(height: 8),
          Row(
            children: [
              const Icon(Icons.campaign_outlined, size: 20),
              const SizedBox(width: 8),
              SizedBox(
                width: 58,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text(
                      'Sunucu',
                      style: TextStyle(fontSize: 11, color: Color(0xff94a3b8)),
                    ),
                    Text(
                      _voiceLabel(controller.hostVoiceState.phase),
                      style: const TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ),
              ),
              Expanded(
                child: Semantics(
                  label: 'Sunucu ses düzeyi',
                  value:
                      '${(controller.selectedHostVoiceVolume * 100).round()}%',
                  child: Slider(
                    key: const Key('hostVoiceVolume'),
                    value: controller.selectedHostVoiceVolume,
                    onChanged: active
                        ? (value) => controller.setHostVoiceVolume(value)
                        : null,
                  ),
                ),
              ),
            ],
          ),
          if (controller.voiceError != null)
            Align(
              alignment: Alignment.centerLeft,
              child: Text(
                controller.voiceError!,
                key: const Key('voiceError'),
                style: TextStyle(
                  color: Theme.of(context).colorScheme.error,
                  fontSize: 12,
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _VoiceChip extends StatelessWidget {
  const _VoiceChip({required this.label, required this.active});
  final String label;
  final bool active;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
    decoration: BoxDecoration(
      color: (active ? const Color(0xff34d399) : const Color(0xff64748b))
          .withValues(alpha: 0.14),
      borderRadius: BorderRadius.circular(999),
      border: Border.all(
        color: (active ? const Color(0xff34d399) : const Color(0xff64748b))
            .withValues(alpha: 0.35),
      ),
    ),
    child: Text(
      label,
      style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600),
    ),
  );
}

String _voiceLabel(VoicePhase phase) => switch (phase) {
  VoicePhase.off => 'Kapalı',
  VoicePhase.requesting => 'İzin bekleniyor',
  VoicePhase.live => 'Açık',
  VoicePhase.muted => 'Sessiz',
  VoicePhase.denied => 'İzin reddedildi',
  VoicePhase.unavailable => 'Kullanılamıyor',
};

class _ChatPanel extends StatelessWidget {
  const _ChatPanel({required this.controller, required this.textController});
  final WatchController controller;
  final TextEditingController textController;

  void _send() {
    final text = textController.text.trim();
    if (text.isEmpty) return;
    controller.sendChat(text);
    textController.clear();
  }

  @override
  Widget build(BuildContext context) => Drawer(
    backgroundColor: const Color(0xff0b0e17),
    child: SafeArea(
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
            child: Row(
              children: [
                const Icon(
                  Icons.forum_outlined,
                  size: 20,
                  color: Color(0xff7c9cff),
                ),
                const SizedBox(width: 10),
                const Text(
                  'Sohbet',
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
                ),
                const Spacer(),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 3,
                  ),
                  decoration: BoxDecoration(
                    color: Colors.white.withValues(alpha: 0.08),
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    '${controller.chat.length}',
                    style: const TextStyle(fontSize: 11.5),
                  ),
                ),
              ],
            ),
          ),
          Divider(height: 1, color: Colors.white.withValues(alpha: 0.08)),
          Expanded(
            child: controller.chat.isEmpty
                ? Center(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          Icons.chat_bubble_outline_rounded,
                          size: 36,
                          color: Colors.white.withValues(alpha: 0.2),
                        ),
                        const SizedBox(height: 10),
                        Text(
                          'Henüz mesaj yok.',
                          style: TextStyle(
                            color: Colors.white.withValues(alpha: 0.55),
                          ),
                        ),
                      ],
                    ),
                  )
                : ListView.separated(
                    padding: const EdgeInsets.all(12),
                    itemCount: controller.chat.length,
                    separatorBuilder: (_, _) => const SizedBox(height: 8),
                    itemBuilder: (context, index) {
                      final message = controller.chat[index];
                      final isHost = message.from == ActorRole.host;
                      return Align(
                        alignment: isHost
                            ? Alignment.centerLeft
                            : Alignment.centerRight,
                        child: ConstrainedBox(
                          constraints: const BoxConstraints(maxWidth: 230),
                          child: Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 9,
                            ),
                            decoration: BoxDecoration(
                              color: isHost
                                  ? const Color(0xff171c2b)
                                  : const Color(0xff6366f1)
                                        .withValues(alpha: 0.25),
                              borderRadius: BorderRadius.only(
                                topLeft: const Radius.circular(14),
                                topRight: const Radius.circular(14),
                                bottomLeft: Radius.circular(isHost ? 4 : 14),
                                bottomRight: Radius.circular(isHost ? 14 : 4),
                              ),
                              border: Border.all(
                                color: isHost
                                    ? Colors.white.withValues(alpha: 0.07)
                                    : const Color(0xff7c9cff)
                                          .withValues(alpha: 0.35),
                              ),
                            ),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  isHost ? 'Sunucu' : 'Sen',
                                  style: TextStyle(
                                    fontSize: 10.5,
                                    fontWeight: FontWeight.w600,
                                    color: isHost
                                        ? const Color(0xff94a3b8)
                                        : const Color(0xffa5b4fc),
                                  ),
                                ),
                                const SizedBox(height: 3),
                                Text(
                                  message.text,
                                  style: const TextStyle(fontSize: 13.5),
                                ),
                              ],
                            ),
                          ),
                        ),
                      );
                    },
                  ),
          ),
          Divider(height: 1, color: Colors.white.withValues(alpha: 0.08)),
          Padding(
            padding: const EdgeInsets.all(12),
            child: Row(
              children: [
                Expanded(
                  child: TextField(
                    key: const Key('chatField'),
                    controller: textController,
                    maxLength: 1000,
                    textInputAction: TextInputAction.send,
                    onSubmitted: (_) => _send(),
                    decoration: InputDecoration(
                      hintText: 'Mesaj yaz…',
                      counterText: '',
                      contentPadding: const EdgeInsets.symmetric(
                        horizontal: 14,
                        vertical: 10,
                      ),
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(999),
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                IconButton.filled(
                  onPressed: _send,
                  icon: const Icon(Icons.send_rounded, size: 18),
                ),
              ],
            ),
          ),
        ],
      ),
    ),
  );
}

String _shortState(String value) => value
    .replaceFirst('RTCPeerConnectionState', '')
    .replaceFirst('RTCIceConnectionState', '');

Color _stateColor(String value) {
  final lower = value.toLowerCase();
  if (lower.contains('connected') || lower.contains('completed')) {
    return const Color(0xff34d399);
  }
  if (lower.contains('failed') ||
      lower.contains('closed') ||
      lower.contains('disconnected')) {
    return const Color(0xfffb7185);
  }
  return const Color(0xfffbbf24);
}

class _StatusBadge extends StatelessWidget {
  const _StatusBadge({required this.label, required this.color});
  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
    decoration: BoxDecoration(
      color: Colors.white.withValues(alpha: 0.06),
      borderRadius: BorderRadius.circular(999),
      border: Border.all(color: Colors.white.withValues(alpha: 0.08)),
    ),
    child: Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          width: 6,
          height: 6,
          decoration: BoxDecoration(shape: BoxShape.circle, color: color),
        ),
        const SizedBox(width: 5),
        Text(
          label,
          style: const TextStyle(fontSize: 10.5, fontWeight: FontWeight.w500),
        ),
      ],
    ),
  );
}
