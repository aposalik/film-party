import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';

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

  @override
  void initState() {
    super.initState();
    _clock = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted &&
          widget.controller.playback?.status == PlaybackStatus.playing) {
        setState(() {});
      }
    });
  }

  Future<void> _toggleFullscreen() async {
    _fullscreen = !_fullscreen;
    await SystemChrome.setEnabledSystemUIMode(
      _fullscreen ? SystemUiMode.immersiveSticky : SystemUiMode.edgeToEdge,
    );
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _clock?.cancel();
    _chat.dispose();
    SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    return Scaffold(
      key: _scaffoldKey,
      backgroundColor: Colors.black,
      appBar: _fullscreen
          ? null
          : AppBar(
              title: const Text('Watch Together'),
              actions: [
                _StatusBadge(
                  label: controller.connectionState,
                  icon: Icons.link,
                ),
                const SizedBox(width: 6),
                _StatusBadge(
                  label: 'ICE ${controller.iceState}',
                  icon: Icons.network_check,
                ),
                IconButton(
                  tooltip: 'Sohbet',
                  onPressed: () => _scaffoldKey.currentState?.openEndDrawer(),
                  icon: const Icon(Icons.chat_bubble_outline),
                ),
              ],
            ),
      endDrawer: _ChatPanel(controller: controller, textController: _chat),
      body: OrientationBuilder(
        builder: (context, orientation) {
          final video = _VideoPane(
            controller: controller,
            onFullscreen: _toggleFullscreen,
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
    required this.fullscreen,
    required this.renderVideo,
  });
  final WatchController controller;
  final VoidCallback onFullscreen;
  final bool fullscreen;
  final bool renderVideo;

  @override
  Widget build(BuildContext context) => Stack(
    fit: StackFit.expand,
    children: [
      ColoredBox(
        color: Colors.black,
        child: renderVideo
            ? RTCVideoView(
                controller.viewer.renderer,
                objectFit: RTCVideoViewObjectFit.RTCVideoViewObjectFitContain,
              )
            : const Center(child: Icon(Icons.movie_outlined)),
      ),
      if (controller.phase == WatchPhase.connecting)
        const Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              CircularProgressIndicator(),
              SizedBox(height: 12),
              Text('Film akışı bekleniyor…'),
            ],
          ),
        ),
      if (!controller.hostConnected && controller.phase == WatchPhase.watching)
        const Align(
          alignment: Alignment.topCenter,
          child: Padding(
            padding: EdgeInsets.all(12),
            child: Chip(
              avatar: Icon(Icons.hourglass_top, size: 18),
              label: Text('Sunucu bekleniyor'),
            ),
          ),
        ),
      Positioned(
        right: 8,
        bottom: 8,
        child: IconButton.filledTonal(
          tooltip: fullscreen ? 'Tam ekrandan çık' : 'Tam ekran',
          onPressed: onFullscreen,
          icon: Icon(fullscreen ? Icons.fullscreen_exit : Icons.fullscreen),
        ),
      ),
    ],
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
    return Material(
      color: const Color(0xff11141b),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(20, 16, 20, 24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              children: [
                Text(_format(position)),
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
                ),
              ],
            ),
            Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                IconButton(
                  onPressed: controller.canControl
                      ? () => controller.seek(
                          position - const Duration(seconds: 10),
                        )
                      : null,
                  icon: const Icon(Icons.replay_10),
                ),
                const SizedBox(width: 12),
                FilledButton.tonalIcon(
                  key: const Key('playPauseButton'),
                  onPressed: controller.canControl
                      ? controller.playPause
                      : null,
                  icon: Icon(
                    state?.status == PlaybackStatus.playing
                        ? Icons.pause_rounded
                        : Icons.play_arrow_rounded,
                  ),
                  label: Text(
                    state?.status == PlaybackStatus.playing
                        ? 'Duraklat'
                        : 'Oynat',
                  ),
                ),
                const SizedBox(width: 12),
                IconButton(
                  onPressed: controller.canControl
                      ? () => controller.seek(
                          position + const Duration(seconds: 10),
                        )
                      : null,
                  icon: const Icon(Icons.forward_10),
                ),
              ],
            ),
            if (controller.errorMessage != null)
              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: Text(
                  controller.errorMessage!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ),
          ],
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

class _ChatPanel extends StatelessWidget {
  const _ChatPanel({required this.controller, required this.textController});
  final WatchController controller;
  final TextEditingController textController;

  @override
  Widget build(BuildContext context) => Drawer(
    child: SafeArea(
      child: Column(
        children: [
          const ListTile(
            leading: Icon(Icons.forum_outlined),
            title: Text('Sohbet'),
          ),
          const Divider(height: 1),
          Expanded(
            child: controller.chat.isEmpty
                ? const Center(child: Text('Henüz mesaj yok.'))
                : ListView.builder(
                    padding: const EdgeInsets.all(12),
                    itemCount: controller.chat.length,
                    itemBuilder: (context, index) {
                      final message = controller.chat[index];
                      return ListTile(
                        dense: true,
                        title: Text(
                          message.from == ActorRole.host ? 'Sunucu' : 'Sen',
                        ),
                        subtitle: Text(message.text),
                      );
                    },
                  ),
          ),
          Padding(
            padding: const EdgeInsets.all(12),
            child: Row(
              children: [
                Expanded(
                  child: TextField(
                    key: const Key('chatField'),
                    controller: textController,
                    maxLength: 1000,
                    decoration: const InputDecoration(
                      hintText: 'Mesaj…',
                      counterText: '',
                    ),
                  ),
                ),
                IconButton(
                  onPressed: () {
                    controller.sendChat(textController.text);
                    textController.clear();
                  },
                  icon: const Icon(Icons.send_rounded),
                ),
              ],
            ),
          ),
        ],
      ),
    ),
  );
}

class _StatusBadge extends StatelessWidget {
  const _StatusBadge({required this.label, required this.icon});
  final String label;
  final IconData icon;
  @override
  Widget build(BuildContext context) => Chip(
    visualDensity: VisualDensity.compact,
    avatar: Icon(icon, size: 16),
    label: Text(label, style: const TextStyle(fontSize: 11)),
  );
}
