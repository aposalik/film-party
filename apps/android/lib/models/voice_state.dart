enum VoicePhase { off, requesting, live, muted, denied, unavailable }

class VoiceState {
  const VoiceState({required this.phase});

  const VoiceState.initial() : phase = VoicePhase.off;

  factory VoiceState.fromWire({required bool enabled, required bool muted}) {
    if (!enabled) return const VoiceState.initial();
    return VoiceState(phase: muted ? VoicePhase.muted : VoicePhase.live);
  }

  final VoicePhase phase;

  bool get enabled => phase == VoicePhase.live || phase == VoicePhase.muted;
  bool get muted => phase == VoicePhase.muted;
}

double clampVoiceVolume(num value) {
  final volume = value.toDouble();
  if (!volume.isFinite) return 1.0;
  return volume.clamp(0.0, 1.0).toDouble();
}
