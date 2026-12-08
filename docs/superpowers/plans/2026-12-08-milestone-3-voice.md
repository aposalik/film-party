# Milestone 3 Bidirectional Voice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add explicit-opt-in, bidirectional microphone voice between the Chrome tab host and Android viewer without coupling voice lifecycle to movie playback.

**Architecture:** Reuse the existing Unified Plan `RTCPeerConnection` and reserve separate Opus transceivers for host voice and viewer voice in the initial host offer. Keep movie and voice tracks in deterministic MediaStreams, attach microphones later with `replaceTrack`, and relay only bounded `voice.state` metadata through the control plane.

**Tech Stack:** TypeScript, Zod, Fastify, WebSocket, Chrome Manifest V3 offscreen documents, WebRTC, Flutter/Dart, `flutter_webrtc`, Vitest, Flutter tests, Android emulator and real-device E2E.

---

## File map

### Protocol and backend

- Modify `packages/protocol/src/messages.ts` — define bounded client/server `voice.state` envelopes.
- Modify `packages/protocol/test/messages.test.ts` — schema/type coverage.
- Modify `apps/backend/src/realtime/realtime-guard.ts` — dedicated low-rate voice-state bucket.
- Modify `apps/backend/src/realtime/room-socket.ts` — authenticated opposite-peer relay.
- Modify `apps/backend/test/realtime-guard.test.ts` — voice toggle rate-limit coverage.
- Modify `apps/backend/test/room-socket.test.ts` — role stamping, relay, unavailable-peer, and anti-spoof tests.

### Chrome extension

- Create `apps/extension/src/offscreen/voice-session.ts` — host mic sender, viewer voice receiver, gain graph, and voice state lifecycle.
- Create `apps/extension/test/voice-session.test.ts` — dependency-injected sender/track/audio tests.
- Modify `apps/extension/src/offscreen/offscreen.ts` — reserve voice transceivers and connect `VoiceSession`.
- Modify `apps/extension/src/types.ts` — popup/offscreen voice command and status messages.
- Modify `apps/extension/src/protocol.ts` — parse `voice.state` server events.
- Modify `apps/extension/src/background/service-worker.ts` — route popup voice commands/status.
- Modify `apps/extension/src/popup/popup.html` — host mic and viewer voice controls.
- Modify `apps/extension/src/popup/popup.ts` — opt-in mic UX and independent remote volume.
- Modify `apps/extension/test/protocol.test.ts` — server event allowlist coverage.

### Android

- Create `apps/android/lib/src/voice/voice_state.dart` — immutable voice status/value model and reducer helpers.
- Create `apps/android/lib/src/ui/voice_controls.dart` — focused local/remote voice UI.
- Create `apps/android/test/voice_state_test.dart` — pure state tests.
- Modify `apps/android/android/app/src/main/AndroidManifest.xml` — declare `RECORD_AUDIO`.
- Modify `apps/android/lib/src/protocol/protocol.dart` — decode peer `voice.state`.
- Modify `apps/android/lib/src/network/control_client.dart` — send local voice state.
- Modify `apps/android/lib/src/webrtc/webrtc_viewer.dart` — reserve/identify voice transceivers, acquire mic on demand, replace/mute/stop track, and control remote track volume.
- Modify `apps/android/lib/src/controller/watch_controller.dart` — coordinate local/remote voice state without changing movie phase.
- Modify `apps/android/lib/src/ui/watch_screen.dart` — compose `VoiceControls` and fullscreen mic indicator.
- Modify `apps/android/test/protocol_test.dart` — voice event decode coverage.
- Modify `apps/android/test/widget_test.dart` — default-off, live, muted, denied, and remote volume UI.

### Documentation and E2E

- Modify `apps/android/README.md` — microphone permission and voice validation.
- Modify `docs/control-plane-development.md` — `voice.state` contract and relay behavior.
- Create `docs/milestone-3-voice-validation.md` — direct/TURN acceptance matrix and evidence template.

---

### Task 1: Add bounded voice-state protocol contracts

**Files:**
- Modify: `packages/protocol/src/messages.ts`
- Modify: `packages/protocol/test/messages.test.ts`

- [ ] **Step 1: Write failing client/server schema tests**

Add these cases to `packages/protocol/test/messages.test.ts`:

```ts
it('parses a client voice.state message', () => {
  const message = {
    ...base,
    type: 'voice.state' as const,
    payload: { enabled: true, muted: false },
  };
  expect(ClientMessageSchema.parse(message)).toEqual(message);
});

it('rejects extra client voice.state fields', () => {
  expect(() =>
    ClientMessageSchema.parse({
      ...base,
      type: 'voice.state',
      payload: { enabled: true, muted: false, deviceLabel: 'Built-in Microphone' },
    }),
  ).toThrow();
});

it('rejects muted=true when voice is disabled', () => {
  expect(() =>
    ClientMessageSchema.parse({
      ...base,
      type: 'voice.state',
      payload: { enabled: false, muted: true },
    }),
  ).toThrow();
});

it('parses a role-stamped server voice.state message', () => {
  const message = {
    ...base,
    type: 'voice.state' as const,
    payload: { from: 'host' as const, enabled: true, muted: true },
  };
  expect(ServerMessageSchema.parse(message)).toEqual(message);
});
```

- [ ] **Step 2: Run the protocol test and confirm the red state**

Run:

```bash
npm run test -w @watch-together/protocol -- --run test/messages.test.ts
```

Expected: FAIL because `voice.state` is not in either discriminated union.

- [ ] **Step 3: Define one reusable strict voice-state payload schema**

Add before `clientMessages` in `packages/protocol/src/messages.ts`:

```ts
const voiceStateShape = {
  enabled: z.boolean(),
  muted: z.boolean(),
};

function rejectMutedDisabledState(
  state: { enabled: boolean; muted: boolean },
  context: z.RefinementCtx,
): void {
  if (!state.enabled && state.muted) {
    context.addIssue({
      code: 'custom',
      path: ['muted'],
      message: 'Disabled voice cannot be muted',
    });
  }
}

export const VoiceStateSchema = z
  .object(voiceStateShape)
  .strict()
  .superRefine(rejectMutedDisabledState);

export type VoiceState = z.infer<typeof VoiceStateSchema>;
```

Add the client variant to `clientMessages`:

```ts
z
  .object({
    ...envelopeShape,
    type: z.literal('voice.state'),
    payload: VoiceStateSchema,
  })
  .strict(),
```

Add the server variant to `serverMessages`, retaining the same enabled/muted invariant:

```ts
z
  .object({
    ...envelopeShape,
    type: z.literal('voice.state'),
    payload: z
      .object({ from: ActorRoleSchema, ...voiceStateShape })
      .strict()
      .superRefine(rejectMutedDisabledState),
  })
  .strict(),
```

- [ ] **Step 4: Run protocol tests and typecheck**

Run:

```bash
npm run test -w @watch-together/protocol
npm run typecheck -w @watch-together/protocol
```

Expected: all protocol tests PASS and TypeScript reports no errors.

- [ ] **Step 5: Commit the protocol contract**

```bash
git add packages/protocol/src/messages.ts packages/protocol/test/messages.test.ts
git commit -m "feat(protocol): define voice state events"
```

---

### Task 2: Relay voice state safely through the backend

**Files:**
- Modify: `apps/backend/src/realtime/realtime-guard.ts`
- Modify: `apps/backend/src/realtime/room-socket.ts`
- Modify: `apps/backend/test/realtime-guard.test.ts`
- Modify: `apps/backend/test/room-socket.test.ts`

- [ ] **Step 1: Write failing socket relay tests**

Use the existing `appForTest`, `createRoom`, `joinRoom`, `connect`, `authenticate`, `clientMessage`, and `nextServerMessages` helpers in `apps/backend/test/room-socket.test.ts`.

Add a test with this assertion flow:

```ts
it('stamps and relays voice.state only to the opposite role', async () => {
  const app = await appForTest();
  const room = await createRoom(app);
  const viewer = await joinRoom(app, room);
  const hostSocket = await connect(app, room.roomId);
  const viewerSocket = await connect(app, room.roomId);
  await authenticate(hostSocket, room.hostToken);
  await authenticate(viewerSocket, viewer.viewerToken);

  const received = nextServerMessages(viewerSocket);
  hostSocket.send(
    JSON.stringify(clientMessage('voice.state', { enabled: true, muted: false })),
  );

  await expect(received).resolves.toMatchObject([
    {
      type: 'voice.state',
      payload: { from: 'host', enabled: true, muted: false },
    },
  ]);
});
```

Add a second test that authenticates only one side, sends `voice.state`, and expects `error.protocol` with `code: 'PEER_UNAVAILABLE'`.

Add a third test that sends a raw payload containing `from: 'viewer'` and expects the socket to close with code `4400`, proving clients cannot spoof role.

- [ ] **Step 2: Write a failing dedicated rate-limit test**

Extend the test config helper in `apps/backend/test/realtime-guard.test.ts` with:

```ts
voicePerSocket: {
  messages: { capacity: 4, refillPerSecond: 1 },
  bytes: { capacity: 4_096, refillPerSecond: 1_024 },
},
```

Add a test that consumes four `voice.state` messages and expects the fifth to be rejected until the fake clock advances one second.

- [ ] **Step 3: Run backend tests and confirm failures**

Run:

```bash
npm run test -w @watch-together/backend -- --run test/room-socket.test.ts test/realtime-guard.test.ts
```

Expected: FAIL because `voice.state` is not handled and `voicePerSocket` does not exist.

- [ ] **Step 4: Add the voice bucket to `RealtimeGuard`**

Extend `RealtimeGuardConfig`:

```ts
voicePerSocket: TokenBucketLimit;
```

Extend `SocketRateState`:

```ts
voice: DualTokenBucket;
```

Use this default:

```ts
voicePerSocket: {
  messages: { capacity: 12, refillPerSecond: 2 },
  bytes: { capacity: 32 * 1024, refillPerSecond: 4 * 1024 },
},
```

Clone, freeze, validate, and instantiate the new bucket in the same places as `chatPerSocket`. Extend `#bucketForType`:

```ts
case 'voice.state':
  return state.voice;
```

- [ ] **Step 5: Relay role-stamped state in `room-socket.ts`**

Add this exhaustive switch case before `chat.send`:

```ts
case 'voice.state': {
  const peer = options.registry.get(roomId, oppositeRole(actor.role));
  const sent =
    peer?.readyState === WebSocket.OPEN &&
    options.registry.send(
      peer,
      serverEvent(
        {
          type: 'voice.state',
          payload: { from: actor.role, ...parsed.data.payload },
        },
        options.now,
      ),
    );
  if (!sent) sendProtocolError('PEER_UNAVAILABLE');
  return;
}
```

- [ ] **Step 6: Run backend tests and the root typecheck**

Run:

```bash
npm run test -w @watch-together/backend
npm run typecheck
```

Expected:  backend suite PASS; root typecheck PASS.

- [ ] **Step 7: Commit backend relay and limits**

```bash
git add apps/backend/src/realtime apps/backend/test/realtime-guard.test.ts apps/backend/test/room-socket.test.ts
git commit -m "feat(backend): relay bounded voice state"
```

---

### Task 3: Build the Chrome offscreen voice engine

**Files:**
- Create: `apps/extension/src/offscreen/voice-session.ts`
- Create: `apps/extension/test/voice-session.test.ts`
- Modify: `apps/extension/src/types.ts`

- [ ] **Step 1: Define popup/offscreen voice messages**

Add these types to `apps/extension/src/types.ts`:

```ts
export type VoicePhase =
  | 'off'
  | 'requesting'
  | 'live'
  | 'muted'
  | 'denied'
  | 'unavailable';

export interface SetHostVoiceMessage {
  type: 'SET_HOST_VOICE';
  action: 'enable' | 'mute' | 'unmute' | 'disable';
}

export interface SetViewerVoiceVolumeMessage {
  type: 'SET_VIEWER_VOICE_VOLUME';
  volume: number;
}

export interface VoiceStatusMessage {
  type: 'VOICE_STATUS';
  localPhase: VoicePhase;
  remoteEnabled: boolean;
  remoteMuted: boolean;
  remoteVolume: number;
  error?: string;
}
```

Extend `OffscreenMessage` with `SetHostVoiceMessage | SetViewerVoiceVolumeMessage`, extend `FromOffscreenMessage` with `VoiceStatusMessage`, and add `lastVoice?: VoiceStatusMessage` to `SessionState`.

- [ ] **Step 2: Write failing `VoiceSession` tests with injected media dependencies**

Create `apps/extension/test/voice-session.test.ts`. Use small fakes implementing only `RTCRtpSender.replaceTrack`, `MediaStreamTrack.stop`, and `AudioParam.value`. Cover:

```ts
it('does not request microphone during construction', () => {
  expect(getUserMedia).not.toHaveBeenCalled();
});

it('enables host voice only after enableHostMicrophone', async () => {
  await voice.enableHostMicrophone();
  expect(getUserMedia).toHaveBeenCalledWith({
    video: false,
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  expect(sender.replaceTrack).toHaveBeenCalledWith(track);
  expect(states.at(-1)).toMatchObject({ localPhase: 'live' });
});

it('disables and stops the host microphone', async () => {
  await voice.enableHostMicrophone();
  await voice.disableHostMicrophone();
  expect(sender.replaceTrack).toHaveBeenLastCalledWith(null);
  expect(track.stop).toHaveBeenCalledOnce();
  expect(states.at(-1)).toMatchObject({ localPhase: 'off' });
});
```

Also cover mute/unmute, permission rejection to `denied`, track `ended` to `unavailable`, clamped remote volume `0..1`, and idempotent dispose.

- [ ] **Step 3: Run the extension test and confirm the red state**

Run:

```bash
npm run test -w @watch-together/extension -- --run test/voice-session.test.ts
```

Expected: FAIL because `VoiceSession` does not exist.

- [ ] **Step 4: Implement `VoiceSession` with explicit dependencies**

Create `apps/extension/src/offscreen/voice-session.ts` with this public boundary:

```ts
import type { VoiceState } from '@watch-together/protocol';
import type { VoicePhase, VoiceStatusMessage } from '../types.js';

export interface VoiceSessionDependencies {
  hostSender: RTCRtpSender;
  getUserMedia: typeof navigator.mediaDevices.getUserMedia;
  createAudioContext: () => AudioContext;
  onLocalState: (state: VoiceState) => void;
  onStatus: (status: VoiceStatusMessage) => void;
}

export class VoiceSession {
  constructor(dependencies: VoiceSessionDependencies);
  get localPhase(): VoicePhase;
  attachRemoteTrack(track: MediaStreamTrack, stream: MediaStream): void;
  applyRemoteState(state: VoiceState): void;
  enableHostMicrophone(): Promise<void>;
  setHostMuted(muted: boolean): Promise<void>;
  disableHostMicrophone(): Promise<void>;
  setRemoteVolume(volume: number): void;
  dispose(): Promise<void>;
}
```

Implementation rules:

- `enableHostMicrophone()` sets `requesting`, calls `getUserMedia` exactly once, keeps only the first audio track, installs `ended`, calls `replaceTrack(track)`, then publishes `{ enabled: true, muted: false }`.
- `setHostMuted()` changes `track.enabled` and publishes the matching state without stopping the track.
- `disableHostMicrophone()` calls `replaceTrack(null)` before stopping every local stream track.
- `attachRemoteTrack()` creates one `MediaStreamSource → GainNode → destination` graph and replaces/cleans any previous graph.
- `setRemoteVolume()` clamps non-finite or out-of-range values to `0..1`.
- `dispose()` clears sender track, local tracks, remote nodes, and the audio context without throwing when called twice.

- [ ] **Step 5: Run extension tests and typecheck**

Run:

```bash
npm run test -w @watch-together/extension
npm run typecheck -w @watch-together/extension
```

Expected: PASS.

- [ ] **Step 6: Commit the isolated voice engine**

```bash
git add apps/extension/src/offscreen/voice-session.ts apps/extension/src/types.ts apps/extension/test/voice-session.test.ts
git commit -m "feat(extension): add isolated voice session engine"
```

---

### Task 4: Integrate voice transceivers and controls into the extension

**Files:**
- Modify: `apps/extension/src/offscreen/offscreen.ts`
- Modify: `apps/extension/src/protocol.ts`
- Modify: `apps/extension/src/background/service-worker.ts`
- Modify: `apps/extension/src/popup/popup.html`
- Modify: `apps/extension/src/popup/popup.ts`
- Modify: `apps/extension/test/protocol.test.ts`

- [ ] **Step 1: Write failing protocol allowlist and popup state tests**

Add to `apps/extension/test/protocol.test.ts` a server envelope with:

```ts
{
  protocolVersion: 1,
  eventId: '7b8ed8af-a283-4ab8-b99b-fd813982f230',
  sentAt: '2026-12-08T00:00:00.000Z',
  type: 'voice.state',
  payload: { from: 'viewer', enabled: true, muted: false },
}
```

Assert `parseServerMessage(JSON.stringify(message))` returns it.

- [ ] **Step 2: Run the extension tests and confirm failure**

Run:

```bash
npm run test -w @watch-together/extension
```

Expected: FAIL because `voice.state` is absent from `SERVER_MESSAGE_TYPES`.

- [ ] **Step 3: Reserve deterministic voice transceivers in `createPeer`**

Refactor `Session` to store:

```ts
voice: VoiceSession;
hostVoiceTransceiver: RTCRtpTransceiver;
viewerVoiceTransceiver: RTCRtpTransceiver;
```

After adding movie tracks, create trackless voice transceivers in this order:

```ts
const hostVoiceTransceiver = pc.addTransceiver('audio', { direction: 'sendonly' });
const viewerVoiceTransceiver = pc.addTransceiver('audio', { direction: 'recvonly' });
preferCodecs(hostVoiceTransceiver, 'audio');
preferCodecs(viewerVoiceTransceiver, 'audio');
```

Instantiate `VoiceSession` with `hostVoiceTransceiver.sender`. Add `pc.ontrack` handling that accepts only the receiver associated with `viewerVoiceTransceiver` and passes the remote track/stream to `voice.attachRemoteTrack`.

When replacing the peer, dispose the old `VoiceSession`, recreate both voice transceivers, and reset local voice to `off`.

- [ ] **Step 4: Send and receive explicit voice state**

Add `'voice.state'` to `SERVER_MESSAGE_TYPES` in `apps/extension/src/protocol.ts`.

In `handleServerMessage`, add:

```ts
case 'voice.state':
  if (message.payload.from === 'viewer') {
    session.voice.applyRemoteState(message.payload);
  }
  return;
```

Pass this callback into `VoiceSession`:

```ts
onLocalState: (state) => {
  sendClient(session, 'voice.state', state);
},
```

On `presence.snapshot` changing viewer to connected, send the current local state after authentication so a reconnecting peer receives an accurate indicator.

- [ ] **Step 5: Route voice commands through the service worker**

In `handleOffscreenMessage`, persist `VOICE_STATUS` as `lastVoice` without storing track/device identifiers.

Accept popup messages:

```ts
if (typed.type === 'SET_HOST_VOICE' || typed.type === 'SET_VIEWER_VOICE_VOLUME') {
  sendToOffscreen(message as OffscreenMessage)
    .then(() => sendResponse({ ok: true }))
    .catch(() => sendResponse({ ok: false }));
  return true;
}
```

- [ ] **Step 6: Add popup controls**

Add under the connection status in `popup.html`:

```html
<section id="voice-controls" hidden>
  <p id="voice-status" class="status">Microphone off.</p>
  <button id="btn-mic" type="button">ENABLE MICROPHONE</button>
  <button id="btn-mute" type="button" hidden>MUTE MICROPHONE</button>
  <label for="viewer-volume">ANDROID VOICE VOLUME</label>
  <input id="viewer-volume" type="range" min="0" max="1" step="0.05" value="1" />
</section>
```

In `popup.ts`, render `SessionState.lastVoice`, send `SET_HOST_VOICE` from click handlers, and send numeric `SET_VIEWER_VOICE_VOLUME` on range input. Disable duplicate clicks while `localPhase === 'requesting'`. Never enable the mic from `loadSession()`.

- [ ] **Step 7: Build and test the extension**

Run:

```bash
npm run test -w @watch-together/extension
npm run typecheck -w @watch-together/extension
npm run build -w @watch-together/extension
```

Expected: PASS and `apps/extension/dist/` contains the updated popup/offscreen assets.

- [ ] **Step 8: Commit extension integration**

```bash
git add apps/extension/src apps/extension/test
git commit -m "feat(extension): connect host and viewer voice tracks"
```

---

### Task 5: Add Android voice models and protocol integration

**Files:**
- Create: `apps/android/lib/src/voice/voice_state.dart`
- Create: `apps/android/test/voice_state_test.dart`
- Modify: `apps/android/lib/src/protocol/protocol.dart`
- Modify: `apps/android/lib/src/network/control_client.dart`
- Modify: `apps/android/test/protocol_test.dart`

- [ ] **Step 1: Write failing immutable state tests**

Create `apps/android/test/voice_state_test.dart`:

```dart
import 'package:flutter_test/flutter_test.dart';
import 'package:watch_together/src/voice/voice_state.dart';

void main() {
  test('voice starts off and permission-free', () {
    const state = VoiceState.initial();
    expect(state.phase, VoicePhase.off);
    expect(state.enabled, isFalse);
    expect(state.muted, isFalse);
  });

  test('disabled remote state normalizes muted to false', () {
    final state = VoiceState.fromWire(enabled: false, muted: true);
    expect(state.phase, VoicePhase.off);
    expect(state.enabled, isFalse);
    expect(state.muted, isFalse);
  });

  test('volume clamps to the supported range', () {
    expect(clampVoiceVolume(-1), 0);
    expect(clampVoiceVolume(0.35), 0.35);
    expect(clampVoiceVolume(2), 1);
  });
}
```

Add protocol tests that decode:

```dart
final event = decodeServerEvent(jsonEncode({
  'protocolVersion': 1,
  'eventId': '7b8ed8af-a283-4ab8-b99b-fd813982f230',
  'sentAt': '2026-12-08T00:00:00.000Z',
  'type': 'voice.state',
  'payload': {'from': 'host', 'enabled': true, 'muted': false},
}));
expect(event, isA<VoiceStateEvent>());
```

- [ ] **Step 2: Run Flutter tests and confirm the red state**

Run:

```bash
cd apps/android
flutter test test/voice_state_test.dart test/protocol_test.dart
```

Expected: FAIL because voice model/event types do not exist. If the OpenClaw proxy blocks Flutter's local WebSocket test harness, record the HTTP 502 blocker and continue with `flutter analyze --no-pub`; do not disable TLS or bypass the proxy.

- [ ] **Step 3: Implement the focused voice value model**

Create `apps/android/lib/src/voice/voice_state.dart`:

```dart
enum VoicePhase { off, requesting, live, muted, denied, unavailable }

class VoiceState {
  const VoiceState({
    required this.phase,
    this.errorMessage,
  });

  const VoiceState.initial() : phase = VoicePhase.off, errorMessage = null;

  factory VoiceState.fromWire({required bool enabled, required bool muted}) {
    if (!enabled) return const VoiceState.initial();
    return VoiceState(phase: muted ? VoicePhase.muted : VoicePhase.live);
  }

  final VoicePhase phase;
  final String? errorMessage;

  bool get enabled => phase == VoicePhase.live || phase == VoicePhase.muted;
  bool get muted => phase == VoicePhase.muted;
}

double clampVoiceVolume(num value) =>
    value.toDouble().clamp(0.0, 1.0).toDouble();
```

- [ ] **Step 4: Decode and send voice state**

Add `VoiceStateEvent extends ServerEvent` in `protocol.dart` with `ActorRole from`, `bool enabled`, and `bool muted`. Add the `voice.state` decode branch using `_bool` and `ActorRole.values.byName`.

Add to `ControlClient`:

```dart
void sendVoiceState({required bool enabled, required bool muted}) =>
    _send('voice.state', {'enabled': enabled, 'muted': muted});
```

- [ ] **Step 5: Run Dart formatting, analysis, and focused tests**

Run:

```bash
cd apps/android
dart format lib/src/voice/voice_state.dart lib/src/protocol/protocol.dart lib/src/network/control_client.dart test/voice_state_test.dart test/protocol_test.dart
flutter analyze --no-pub
flutter test test/voice_state_test.dart test/protocol_test.dart
```

Expected: analysis PASS; focused tests PASS unless the known proxy blocker occurs before assertions.

- [ ] **Step 6: Commit Android voice contracts**

```bash
git add apps/android/lib/src/voice apps/android/lib/src/protocol/protocol.dart apps/android/lib/src/network/control_client.dart apps/android/test
git commit -m "feat(android): model voice state and protocol events"
```

---

### Task 6: Implement Android microphone and remote voice media

**Files:**
- Modify: `apps/android/android/app/src/main/AndroidManifest.xml`
- Modify: `apps/android/lib/src/webrtc/webrtc_viewer.dart`
- Modify: `apps/android/lib/src/controller/watch_controller.dart`
- Modify: `apps/android/test/voice_state_test.dart`

- [ ] **Step 1: Add failing controller tests through a fake viewer boundary**

Extract a minimal interface implemented by `WebRtcViewer`:

```dart
abstract interface class VoiceMediaController {
  Future<void> enableLocalVoice();
  Future<void> setLocalVoiceMuted(bool muted);
  Future<void> disableLocalVoice();
  Future<void> setRemoteVoiceVolume(double volume);
}
```

Add fake-backed tests proving:

- controller starts with `VoiceState.initial()` and does not call `enableLocalVoice` during join;
- enable success sends `{ enabled: true, muted: false }`;
- mute sends `{ enabled: true, muted: true }`;
- permission exception sets `VoicePhase.denied` without changing `WatchPhase.watching`;
- disable sends `{ enabled: false, muted: false }` and stops local media;
- `VoiceStateEvent` from host updates only remote voice state.

- [ ] **Step 2: Run focused tests and confirm failure**

Run:

```bash
cd apps/android
flutter test test/voice_state_test.dart
```

Expected: FAIL because the controller/media APIs do not exist, or the known proxy blocker occurs before assertions.

- [ ] **Step 3: Declare Android microphone permission**

Add to `AndroidManifest.xml` beside network permissions:

```xml
<uses-permission android:name="android.permission.RECORD_AUDIO" />
```

Do not add camera, Bluetooth, background microphone, or foreground-service permissions in this milestone.

- [ ] **Step 4: Reserve and identify voice transceivers in `WebRtcViewer`**

Store:

```dart
RTCRtpTransceiver? _hostVoiceReceiver;
RTCRtpTransceiver? _viewerVoiceSender;
MediaStream? _localVoiceStream;
MediaStreamTrack? _localVoiceTrack;
MediaStreamTrack? _remoteHostVoiceTrack;
```

When accepting the host offer, identify transceivers from the deterministic host m-line order: movie video, movie audio, host voice, viewer voice. Set the viewer voice transceiver direction to `TransceiverDirection.SendOnly` before creating the answer, leaving its sender track null.

In `onTrack`, keep movie video on the renderer, keep movie audio separate, and assign the host voice track only when the event receiver matches `_hostVoiceReceiver.receiver`. Do not classify voice by `kind == 'audio'` alone.

- [ ] **Step 5: Implement explicit microphone actions**

Use the plugin's built-in runtime permission request through `getUserMedia`:

```dart
final stream = await navigator.mediaDevices.getUserMedia({
  'video': false,
  'audio': {
    'echoCancellation': true,
    'noiseSuppression': true,
    'autoGainControl': true,
  },
});
```

`enableLocalVoice()` keeps the first audio track and calls:

```dart
await _viewerVoiceSender!.sender.replaceTrack(track);
```

`setLocalVoiceMuted(bool muted)` changes `track.enabled = !muted`.

`disableLocalVoice()` first calls `replaceTrack(null)`, then stops every local voice stream track and disposes the stream. `resetSession()` must call the same cleanup before closing the peer.

Set remote voice volume with:

```dart
await Helper.setVolume(clampVoiceVolume(volume), _remoteHostVoiceTrack!);
```

- [ ] **Step 6: Keep controller voice failures independent from movie phase**

Add controller methods:

```dart
Future<void> enableMicrophone();
Future<void> setMicrophoneMuted(bool muted);
Future<void> disableMicrophone();
Future<void> setHostVoiceVolume(double volume);
```

Map getUserMedia permission rejection to `VoicePhase.denied`; map missing sender/device/track-ended to `VoicePhase.unavailable`. Do not call `_fail()` for voice-only errors. On full `_cleanupSession`, reset both voice states to `off` and volume to `1.0`.

Handle `VoiceStateEvent` only when `event.from == ActorRole.host`.

- [ ] **Step 7: Format, analyze, and run focused tests**

Run:

```bash
cd apps/android
dart format lib/src/webrtc/webrtc_viewer.dart lib/src/controller/watch_controller.dart test/voice_state_test.dart
flutter analyze --no-pub
flutter test test/voice_state_test.dart
```

Expected: analysis PASS; tests PASS unless blocked by the documented proxy issue.

- [ ] **Step 8: Commit Android media behavior**

```bash
git add apps/android/android/app/src/main/AndroidManifest.xml apps/android/lib/src/webrtc/webrtc_viewer.dart apps/android/lib/src/controller/watch_controller.dart apps/android/test/voice_state_test.dart
git commit -m "feat(android): add opt-in viewer microphone media"
```

---

### Task 7: Add Android voice controls and accessibility states

**Files:**
- Create: `apps/android/lib/src/ui/voice_controls.dart`
- Modify: `apps/android/lib/src/ui/watch_screen.dart`
- Modify: `apps/android/test/widget_test.dart`

- [ ] **Step 1: Write failing widget tests**

Add tests with a fake controller/media boundary that assert:

```dart
expect(find.byKey(const Key('enableMicrophoneButton')), findsOneWidget);
expect(find.byKey(const Key('muteMicrophoneButton')), findsNothing);
expect(find.text('Mikrofon kapalı'), findsOneWidget);
```

After a live state update:

```dart
expect(find.byKey(const Key('muteMicrophoneButton')), findsOneWidget);
expect(find.text('Mikrofon açık'), findsOneWidget);
```

After a denied state:

```dart
expect(find.text('Mikrofon izni reddedildi'), findsOneWidget);
expect(find.byKey(const Key('enableMicrophoneButton')), findsOneWidget);
```

Also assert host voice volume uses key `hostVoiceVolume`, clamps `0..1`, and remains available while movie playback is paused.

- [ ] **Step 2: Run widget tests and confirm failure**

Run:

```bash
cd apps/android
flutter test test/widget_test.dart
```

Expected: FAIL because voice controls are absent, or the known proxy blocker occurs before assertions.

- [ ] **Step 3: Create a focused `VoiceControls` widget**

Create `voice_controls.dart` with this public API:

```dart
class VoiceControls extends StatelessWidget {
  const VoiceControls({
    super.key,
    required this.localState,
    required this.remoteState,
    required this.remoteVolume,
    required this.onEnable,
    required this.onMuteChanged,
    required this.onDisable,
    required this.onRemoteVolumeChanged,
  });

  final VoiceState localState;
  final VoiceState remoteState;
  final double remoteVolume;
  final Future<void> Function() onEnable;
  final Future<void> Function(bool muted) onMuteChanged;
  final Future<void> Function() onDisable;
  final ValueChanged<double> onRemoteVolumeChanged;
}
```

Render:

- an enable button only for `off`, `denied`, and `unavailable`;
- a disabled progress button for `requesting`;
- mute/unmute plus disable buttons for `live` and `muted`;
- a host voice mute/volume slider enabled only when remote voice is enabled;
- semantic labels that state whether the local mic is live or muted.

- [ ] **Step 4: Compose controls without enlarging `watch_screen.dart` further**

Import and place `VoiceControls` below playback controls in portrait and inside the landscape control pane. In fullscreen, overlay a compact local mic icon:

```dart
Icon(
  controller.localVoiceState.muted
      ? Icons.mic_off_rounded
      : Icons.mic_rounded,
  key: const Key('fullscreenMicrophoneState'),
)
```

Show it only when local voice is enabled. It must not reveal device labels.

- [ ] **Step 5: Run format, analysis, and widget tests**

Run:

```bash
cd apps/android
dart format lib/src/ui/voice_controls.dart lib/src/ui/watch_screen.dart test/widget_test.dart
flutter analyze --no-pub
flutter test test/widget_test.dart
```

Expected: analysis PASS; widget tests PASS unless the proxy blocks the test harness before assertions.

- [ ] **Step 6: Commit Android voice UI**

```bash
git add apps/android/lib/src/ui/voice_controls.dart apps/android/lib/src/ui/watch_screen.dart apps/android/test/widget_test.dart
git commit -m "feat(android): add independent voice controls"
```

---

### Task 8: Update documentation and run the static verification gate

**Files:**
- Modify: `apps/android/README.md`
- Modify: `docs/control-plane-development.md`
- Create: `docs/milestone-3-voice-validation.md`

- [ ] **Step 1: Document permission and protocol behavior**

In `apps/android/README.md`, document:

- microphone is off until the in-session button is tapped;
- Android runtime permission is requested by `flutter_webrtc` at that moment;
- denial leaves movie playback active;
- leaving the room stops the local audio track.

In `docs/control-plane-development.md`, add the exact envelopes:

```json
{
  "type": "voice.state",
  "payload": { "enabled": true, "muted": false }
}
```

```json
{
  "type": "voice.state",
  "payload": { "from": "viewer", "enabled": true, "muted": false }
}
```

State that the backend stamps `from`, does not persist this event, and never handles media.

- [ ] **Step 2: Create the acceptance evidence template**

Create `docs/milestone-3-voice-validation.md` with checkboxes for:

- direct ICE both voice directions;
- forced TURN both voice directions;
- mic default-off/no prompt;
- independent mute and remote volume;
- permission denied movie-only continuation;
- mic track-ended movie-only continuation;
- movie pause while voice continues;
- room end releases both microphones;
- credential/SDP-free logs and UI hierarchy;
- evidence file path, date, device, Chrome version, Android version, selected candidate pair.

- [ ] **Step 3: Run the complete static gate**

Run from repository root:

```bash
npm test
npm run typecheck
npm run build
cd apps/android
flutter analyze --no-pub
flutter test
cd ../..
git diff --check
```

Expected:

- protocol, extension, backend, and test-client suites PASS;
- TypeScript typecheck/build PASS;
- Flutter analysis PASS;
- Flutter tests PASS unless the already-documented proxy returns HTTP 502 before assertions;
- no whitespace errors.

- [ ] **Step 4: Commit docs and static verification notes**

```bash
git add apps/android/README.md docs/control-plane-development.md docs/milestone-3-voice-validation.md
git commit -m "docs: add milestone 3 voice validation guide"
```

---

### Task 9: Run direct and forced-TURN cross-device acceptance

**Files:**
- Modify: `docs/milestone-3-voice-validation.md`
- Write ignored evidence under: `_progress/milestone-3-voice/`

- [ ] **Step 1: Build production artifacts**

Run:

```bash
npm run build
cd apps/android
flutter build apk --release --target-platform android-arm64 --no-pub
cd ../..
```

Expected: extension `dist/` is refreshed and release APK is produced without build errors.

- [ ] **Step 2: Verify privacy before enabling microphones**

Start backend, load the unpacked extension, install the release APK, and join one room. Record evidence that:

- no microphone permission prompt appears during room create/join;
- Chrome and Android mic indicators are absent;
- both local voice states display `off`;
- movie video/audio reaches Android.

- [ ] **Step 3: Verify direct ICE bidirectional voice**

Enable host mic, then viewer mic through explicit UI actions. Confirm:

- Android receives host speech on `wt-host-voice`;
- Chrome receives viewer speech on `wt-viewer-voice`;
- each mute affects only its own voice track;
- movie audio volume is unchanged by host voice volume;
- pausing the movie leaves both voice paths live.

Capture Peer/ICE state, selected candidate pair type, screenshots, and credential-safe logs under `_progress/milestone-3-voice/direct/`.

- [ ] **Step 4: Verify forced TURN**

Repeat with the existing forced-TURN test configuration. Confirm the selected candidate pair is relay-based and repeat both voice directions, mute, volume, and movie-pause checks. Save evidence under `_progress/milestone-3-voice/turn/`.

- [ ] **Step 5: Verify failure isolation**

Run these cases independently:

1. deny Android microphone permission;
2. deny/revoke Chrome microphone permission;
3. stop one local mic track from platform controls;
4. leave and rejoin the room;
5. end the room from host.

For each case, confirm movie behavior matches the spec, remote state updates, and all mic indicators/tracks close after leave/end.

- [ ] **Step 6: Complete the validation document**

Fill every checkbox and evidence path in `docs/milestone-3-voice-validation.md`. Do not include invite/session tokens, SDP, TURN credentials, or device labels in committed evidence.

- [ ] **Step 7: Commit acceptance results**

```bash
git add docs/milestone-3-voice-validation.md
git commit -m "test: validate bidirectional voice media"
```

---

### Task 10: Final review and merge handoff

**Files:**
- Review all files changed since `810db7b`.

- [ ] **Step 1: Verify spec coverage**

Map each requirement in `docs/superpowers/specs/2026-12-08-milestone-3-voice-design.md` to Tasks 1–9. Confirm there is evidence for default-off privacy, separate tracks, independent controls, direct/TURN, failure isolation, and cleanup.

- [ ] **Step 2: Run the final gate from a clean worktree**

```bash
npm test
npm run typecheck
npm run build
cd apps/android
flutter analyze --no-pub
flutter test
cd ../..
git diff --check
git status --short --branch
```

Expected: all available gates PASS and the worktree is clean. If Flutter tests are proxy-blocked before assertions, include the exact HTTP 502 evidence in the handoff without weakening TLS.

- [ ] **Step 3: Review commits and forbidden scope**

```bash
git log --oneline 810db7b..HEAD
git grep -n -E 'camera|RECORD_VIDEO|FOREGROUND_SERVICE_MICROPHONE' -- apps/android apps/extension
```

Expected: no camera/video-call implementation and no background microphone permission were introduced.

- [ ] **Step 4: Prepare merge handoff**

Report:

- commit range;
- tests/builds executed;
- direct and TURN evidence paths;
- release APK checksum;
- known proxy limitation if still present;
- explicit confirmation that no credential, SDP, TURN secret, or microphone device label was committed.

Do not merge or push until the user approves the finished branch.
