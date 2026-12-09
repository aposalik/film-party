import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/models/voice_state.dart';

void main() {
  group('VoiceState', () {
    test('starts off with voice disabled and unmuted', () {
      const state = VoiceState.initial();

      expect(state.phase, VoicePhase.off);
      expect(state.enabled, isFalse);
      expect(state.muted, isFalse);
    });

    test('normalizes every disabled wire state to off and unmuted', () {
      for (final wireMuted in [false, true]) {
        final state = VoiceState.fromWire(enabled: false, muted: wireMuted);

        expect(state.phase, VoicePhase.off);
        expect(state.enabled, isFalse);
        expect(state.muted, isFalse);
      }
    });

    test('maps enabled unmuted wire state to live', () {
      final state = VoiceState.fromWire(enabled: true, muted: false);

      expect(state.phase, VoicePhase.live);
      expect(state.enabled, isTrue);
      expect(state.muted, isFalse);
    });

    test('maps enabled muted wire state to muted', () {
      final state = VoiceState.fromWire(enabled: true, muted: true);

      expect(state.phase, VoicePhase.muted);
      expect(state.enabled, isTrue);
      expect(state.muted, isTrue);
    });
  });

  group('clampVoiceVolume', () {
    test('clamps finite values and always returns a double', () {
      expect(clampVoiceVolume(-1), 0.0);
      expect(clampVoiceVolume(0), 0.0);
      expect(clampVoiceVolume(0.35), 0.35);
      expect(clampVoiceVolume(1), 1.0);
      expect(clampVoiceVolume(2), 1.0);
      expect(clampVoiceVolume(1), isA<double>());
    });

    test('uses safe full volume for non-finite values', () {
      expect(clampVoiceVolume(double.nan), 1.0);
      expect(clampVoiceVolume(double.infinity), 1.0);
      expect(clampVoiceVolume(double.negativeInfinity), 1.0);
    });
  });
}
