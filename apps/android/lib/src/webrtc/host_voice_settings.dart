import '../../models/voice_state.dart';

class HostVoiceSettings {
  VoiceState state = const VoiceState.initial();
  double selectedVolume = 1.0;

  double get effectiveVolume =>
      state.enabled && !state.muted ? selectedVolume : 0.0;

  void applyState(VoiceState value) {
    state = value;
  }

  void selectVolume(num value) {
    selectedVolume = clampVoiceVolume(value);
  }

  void reset() {
    state = const VoiceState.initial();
    selectedVolume = 1.0;
  }
}
