import 'package:flutter/material.dart';

import '../../models/voice_state.dart';
import '../controller/watch_controller.dart';

class VoiceControls extends StatelessWidget {
  const VoiceControls({super.key, required this.controller});

  final WatchController controller;

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: controller,
    builder: (context, _) => _build(context),
  );

  Widget _build(BuildContext context) {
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
    final micSemantics = pending
        ? 'Mikrofon izni bekleniyor'
        : '${primary.$1}. Mikrofon ${voicePhaseLabel(local.phase)}';
    final canControlHost = controller.canControlHostVoice;
    final hostLocallyMuted = controller.hostVoiceLocallyMuted;
    final hostStatus =
        hostLocallyMuted &&
            controller.remoteHostVoiceState.phase == VoicePhase.live
        ? 'Yerelde sessiz'
        : voicePhaseLabel(controller.hostVoiceState.phase);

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
                label: voicePhaseLabel(local.phase),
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
                  enabled: active && !pending,
                  label: micSemantics,
                  child: ExcludeSemantics(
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
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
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
                width: 72,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text(
                      'Sunucu',
                      style: TextStyle(fontSize: 11, color: Color(0xff94a3b8)),
                    ),
                    Text(
                      hostStatus,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ),
              ),
              Semantics(
                button: true,
                enabled: canControlHost,
                label: hostLocallyMuted
                    ? 'Sunucu sesini aç'
                    : 'Sunucu sesini sessize al',
                child: ExcludeSemantics(
                  child: Tooltip(
                    message: hostLocallyMuted
                        ? 'Sunucu sesini aç'
                        : 'Sunucu sesini sessize al',
                    child: IconButton(
                      key: const Key('hostVoiceMuteButton'),
                      constraints: const BoxConstraints.tightFor(
                        width: 48,
                        height: 48,
                      ),
                      onPressed: canControlHost
                          ? controller.toggleHostVoiceMuted
                          : null,
                      icon: Icon(
                        hostLocallyMuted
                            ? Icons.volume_off_rounded
                            : Icons.volume_up_rounded,
                        size: 20,
                      ),
                    ),
                  ),
                ),
              ),
              Expanded(
                child: Semantics(
                  enabled: canControlHost,
                  label: 'Sunucu ses düzeyi',
                  value:
                      '${(controller.selectedHostVoiceVolume * 100).round()}%',
                  child: Slider(
                    key: const Key('hostVoiceVolume'),
                    value: controller.selectedHostVoiceVolume,
                    onChanged: canControlHost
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

String voicePhaseLabel(VoicePhase phase) => switch (phase) {
  VoicePhase.off => 'Kapalı',
  VoicePhase.requesting => 'İzin bekleniyor',
  VoicePhase.live => 'Açık',
  VoicePhase.muted => 'Sessiz',
  VoicePhase.denied => 'İzin reddedildi',
  VoicePhase.unavailable => 'Kullanılamıyor',
};
