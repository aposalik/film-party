# Milestone 1 Control Plane Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Güvenli iki kişilik odalar, versioned protocol contract'ları, WebSocket signaling/chat ve host-authoritative playback komut akışını çalışan bir TypeScript backend olarak teslim etmek.

**Architecture:** npm workspaces içinde `protocol` paketi ile Fastify backend ayrılır. HTTP oda lifecycle'ını, WebSocket ise authentication sonrasında signaling/chat/playback event'lerini taşır; oda verisi MVP'de TTL kontrollü memory store'da tutulur.

**Tech Stack:** Node.js 22 (engine floor `>=22.12.0`), TypeScript 7.0.2, Fastify 5.12.8, `@fastify/websocket` 11.3.7, Zod 4.6.7, Vitest 5.1.2, `ws` 8.23.1, npm workspaces.

---

## Scope boundary

Bu plan yalnızca ilk dikey dilimi uygular. Chrome capture, WebRTC media track'leri, TURN credential üretimi, Swift host ve Flutter uygulaması sonraki planlardadır. Bu dilimin sonunda iki test WebSocket client'ı oda kurabilir, signaling mesajı relay edebilir, chat yapabilir ve viewer komutunun host-authoritative state'e dönüşmesini doğrulayabilir.

## File map

```text
watch-together/
├── package.json                         # workspace scripts and pinned toolchain
├── tsconfig.base.json                   # shared strict TypeScript options
├── packages/protocol/
│   ├── package.json
│   ├── tsconfig.json
│   ├── tsconfig.test.json
│   ├── src/index.ts                     # public exports
│   ├── src/room.ts                      # room/playback schemas and types
│   ├── src/messages.ts                  # client/server wire-message schemas
│   └── test/messages.test.ts            # protocol contract tests
└── apps/backend/
    ├── package.json
    ├── tsconfig.json
    ├── tsconfig.test.json
    ├── src/app.ts                       # Fastify composition root
    ├── src/server.ts                    # process entrypoint
    ├── src/config.ts                    # validated runtime config
    ├── src/security/token-service.ts    # random token issue/hash/verify
    ├── src/rooms/room-types.ts          # backend room record
    ├── src/rooms/room-store.ts          # store interface
    ├── src/rooms/in-memory-room-store.ts
    ├── src/rooms/room-service.ts        # room lifecycle and state rules
    ├── src/routes/room-routes.ts        # create/join/delete HTTP routes
    ├── src/realtime/connection-registry.ts
    ├── src/realtime/room-socket.ts      # auth, relay, presence, playback flow
    ├── test/helpers/test-app.ts
    ├── test/room-service.test.ts
    ├── test/room-routes.test.ts
    ├── test/room-socket.test.ts
    └── test/control-plane.e2e.test.ts
```

## Task 1: Bootstrap the TypeScript workspace

**Files:**
- Create: `package.json`
- Create: `tsconfig.base.json`
- Create: `packages/protocol/package.json`
- Create: `packages/protocol/tsconfig.json`
- Create: `packages/protocol/tsconfig.test.json`
- Create: `apps/backend/package.json`
- Create: `apps/backend/tsconfig.json`
- Create: `apps/backend/tsconfig.test.json`
- Modify: `.gitignore`

- [ ] **Step 1: Create the root workspace configuration**

```json
{
  "name": "watch-together",
  "private": true,
  "type": "module",
  "workspaces": ["apps/*", "packages/*"],
  "engines": { "node": ">=22.12.0" },
  "scripts": {
    "build": "npm run build -w @watch-together/protocol && npm run build -w @watch-together/backend",
    "typecheck": "npm run typecheck -w @watch-together/protocol && npm run build -w @watch-together/protocol && npm run typecheck -w @watch-together/backend",
    "test": "npm run build -w @watch-together/protocol && npm run test -w @watch-together/protocol && npm run test -w @watch-together/backend",
    "dev:backend": "npm run build -w @watch-together/protocol && npm run dev -w @watch-together/backend"
  },
  "devDependencies": {
    "@types/node": "22.20.7",
    "@types/ws": "8.18.2",
    "tsx": "4.23.15",
    "typescript": "7.0.2",
    "vitest": "5.1.2"
  }
}
```

```json
// tsconfig.base.json
{
  "compilerOptions": {
    "target": "ES2024",
    "lib": ["ES2024"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "declaration": true,
    "sourceMap": true,
    "skipLibCheck": true
  }
}
```

- [ ] **Step 2: Create workspace package manifests**

```json
// packages/protocol/package.json
{
  "name": "@watch-together/protocol",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "dist/index.js",
  "types": "dist/index.d.ts",
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "typecheck": "tsc -p tsconfig.test.json",
    "test": "vitest run"
  },
  "dependencies": { "zod": "4.6.7" }
}
```

```json
// apps/backend/package.json
{
  "name": "@watch-together/backend",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "typecheck": "tsc -p tsconfig.test.json",
    "test": "vitest run",
    "dev": "tsx watch src/server.ts",
    "start": "node dist/server.js"
  },
  "dependencies": {
    "@fastify/websocket": "11.3.7",
    "@watch-together/protocol": "*",
    "fastify": "5.12.8",
    "ws": "8.23.1",
    "zod": "4.6.7"
  }
}
```

```json
// packages/protocol/tsconfig.json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist", "types": [] },
  "include": ["src/**/*.ts"]
}
```

```json
// apps/backend/tsconfig.json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "rootDir": "src", "outDir": "dist", "types": ["node"] },
  "include": ["src/**/*.ts"]
}
```

```json
// packages/protocol/tsconfig.test.json and apps/backend/tsconfig.test.json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "rootDir": ".",
    "noEmit": true,
    "declaration": false
  },
  "include": ["src/**/*.ts", "test/**/*.ts"]
}
```

- [ ] **Step 3: Extend `.gitignore`**

```gitignore
coverage/
*.tsbuildinfo
npm-debug.log*
```

- [ ] **Step 4: Install and verify the workspace graph**

Run:

```bash
npm install
npm ls --workspaces --depth=0
```

Expected: both workspaces are listed; npm exits `0` and creates `package-lock.json`.

- [ ] **Step 5: Commit the bootstrap**

```bash
git add package.json package-lock.json tsconfig.base.json packages apps .gitignore
git commit -m "chore: bootstrap control plane workspace"
```

## Task 2: Define versioned protocol contracts

**Files:**
- Create: `packages/protocol/src/room.ts`
- Create: `packages/protocol/src/messages.ts`
- Create: `packages/protocol/src/index.ts`
- Test: `packages/protocol/test/messages.test.ts`

- [ ] **Step 1: Write failing contract tests**

```ts
// packages/protocol/test/messages.test.ts
import { describe, expect, it } from 'vitest';
import { ClientMessageSchema, PlaybackStateSchema } from '../src/index.js';

const base = {
  protocolVersion: 1 as const,
  eventId: '7b8ed8af-a283-4ab8-b99b-fd813982f230',
  sentAt: '2026-12-01T00:00:00.000Z',
};

describe('protocol contracts', () => {
  it('accepts a valid viewer pause command', () => {
    const parsed = ClientMessageSchema.parse({
      ...base,
      type: 'playback.command',
      payload: {
        commandId: 'a93ef828-a27d-4d8c-bb7d-0bf57d801b44',
        baseRevision: 4,
        action: 'pause',
      },
    });
    expect(parsed.type).toBe('playback.command');
  });

  it('rejects seek without a target position', () => {
    expect(() => ClientMessageSchema.parse({
      ...base,
      type: 'playback.command',
      payload: {
        commandId: 'a93ef828-a27d-4d8c-bb7d-0bf57d801b44',
        baseRevision: 4,
        action: 'seek',
      },
    })).toThrow();
  });

  it('rejects negative playback positions', () => {
    expect(() => PlaybackStateSchema.parse({
      revision: 1,
      status: 'paused',
      sourceKind: 'chrome-tab',
      positionMs: -1,
      durationMs: 120_000,
      updatedAt: base.sentAt,
    })).toThrow();
  });
});
```

Add regression and boundary coverage for:

- raw chat input longer than 1,000 characters before trimming, whitespace-only chat, and the exact 1,000/1,001 boundaries in both directions;
- nonempty/max-1,000,000 SDP on client and server offer/answer messages;
- max-256 nullable `sdpMid`, candidate length 1..16,384, and nullable nonnegative integer line indexes in both ICE directions;
- protocol error code length 1..64 and message length 1..4,096, including exact-max, max+1, empty, and unknown-field cases;
- unknown top-level and nested fields on strict messages;
- TypeScript-checked `PlaybackCommand` invariants using `satisfies`, `expectTypeOf`, and `@ts-expect-error`: seek requires a target while play/pause reject it.

- [ ] **Step 2: Run the tests and confirm the expected failure**

Run: `npm test -w @watch-together/protocol`

Expected: FAIL because `src/index.ts` and exported schemas do not exist.

- [ ] **Step 3: Implement room and playback schemas**

```ts
// packages/protocol/src/room.ts
import { z } from 'zod';

export const ActorRoleSchema = z.enum(['host', 'viewer']);
export const RoomPhaseSchema = z.enum([
  'created', 'paired', 'negotiating', 'ready',
  'playing', 'paused', 'seeking', 'reconnecting', 'ended',
]);
export const SourceKindSchema = z.enum(['chrome-tab', 'local-file']);

export const PlaybackStateSchema = z.object({
  revision: z.number().int().nonnegative(),
  status: z.enum(['idle', 'playing', 'paused', 'seeking', 'ended']),
  sourceKind: SourceKindSchema.nullable(),
  positionMs: z.number().int().nonnegative(),
  durationMs: z.number().int().positive().nullable(),
  updatedAt: z.iso.datetime(),
}).strict();

const playbackCommandShape = {
  commandId: z.uuid(),
  baseRevision: z.number().int().nonnegative(),
};

export const PlaybackCommandSchema = z.discriminatedUnion('action', [
  z.object({ ...playbackCommandShape, action: z.literal('play') }).strict(),
  z.object({ ...playbackCommandShape, action: z.literal('pause') }).strict(),
  z.object({
    ...playbackCommandShape,
    action: z.literal('seek'),
    targetPositionMs: z.number().int().nonnegative(),
  }).strict(),
]);

export type ActorRole = z.infer<typeof ActorRoleSchema>;
export type PlaybackState = z.infer<typeof PlaybackStateSchema>;
export type PlaybackCommand = z.infer<typeof PlaybackCommandSchema>;
```

- [ ] **Step 4: Implement client/server message schemas and exports**

```ts
// packages/protocol/src/messages.ts
import { z } from 'zod';
import { ActorRoleSchema, PlaybackCommandSchema, PlaybackStateSchema } from './room.js';

const Base = {
  protocolVersion: z.literal(1),
  eventId: z.uuid(),
  sentAt: z.iso.datetime(),
};
const message = <T extends string, S extends z.ZodType>(type: T, payload: S) =>
  z.object({ ...Base, type: z.literal(type), payload }).strict();

export const SdpSchema = z.string().min(1).max(1_000_000);
export const SdpMidSchema = z.string().max(256).nullable();
export const ProtocolErrorCodeSchema = z.string().min(1).max(64);
export const ProtocolErrorMessageSchema = z.string().min(1).max(4_096);
export const ChatTextSchema = z
  .string()
  .max(1_000)
  .transform((text) => text.trim())
  .pipe(z.string().min(1).max(1_000));

const IceCandidateSchema = z.object({
  candidate: z.string().min(1).max(16_384),
  sdpMid: SdpMidSchema,
  sdpMLineIndex: z.number().int().nonnegative().nullable(),
}).strict();

export const ClientMessageSchema = z.discriminatedUnion('type', [
  message('session.authenticate', z.object({ token: z.string().min(32).max(256) }).strict()),
  message('presence.ready', z.object({ ready: z.boolean() }).strict()),
  message('signal.offer', z.object({ sdp: SdpSchema }).strict()),
  message('signal.answer', z.object({ sdp: SdpSchema }).strict()),
  message('signal.ice', IceCandidateSchema),
  message('playback.command', PlaybackCommandSchema),
  message('playback.state', PlaybackStateSchema),
  message('chat.send', z.object({ text: ChatTextSchema }).strict()),
]);

export const ServerMessageSchema = z.discriminatedUnion('type', [
  message('session.authenticated', z.object({ actorId: z.uuid(), role: ActorRoleSchema }).strict()),
  message('presence.snapshot', z.object({ hostConnected: z.boolean(), viewerConnected: z.boolean() }).strict()),
  message('signal.offer', z.object({ from: ActorRoleSchema, sdp: SdpSchema }).strict()),
  message('signal.answer', z.object({ from: ActorRoleSchema, sdp: SdpSchema }).strict()),
  message('signal.ice', z.object({ from: ActorRoleSchema, ...IceCandidateSchema.shape }).strict()),
  message('playback.command', z.object({ from: ActorRoleSchema, command: PlaybackCommandSchema }).strict()),
  message('playback.state', PlaybackStateSchema),
  message('chat.message', z.object({ messageId: z.uuid(), from: ActorRoleSchema, text: ChatTextSchema, createdAt: z.iso.datetime() }).strict()),
  message('room.ended', z.object({ reason: z.enum(['host-ended', 'expired', 'server-restart']) }).strict()),
  message('error.protocol', z.object({
    code: ProtocolErrorCodeSchema,
    message: ProtocolErrorMessageSchema,
    currentState: PlaybackStateSchema.optional(),
  }).strict()),
]);

export type ClientMessage = z.infer<typeof ClientMessageSchema>;
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
```

```ts
// packages/protocol/src/index.ts
export * from './messages.js';
export * from './room.js';
```

- [ ] **Step 5: Run tests, typecheck, and commit**

```bash
npm test -w @watch-together/protocol
npm run typecheck -w @watch-together/protocol
npm run build -w @watch-together/protocol
git add packages/protocol
git commit -m "feat(protocol): define control plane contracts"
```

Expected: all protocol regression/boundary tests PASS; TypeScript exits `0`.

## Task 3: Implement secure room lifecycle domain

**Files:**
- Create: `apps/backend/src/security/token-service.ts`
- Create: `apps/backend/src/rooms/room-errors.ts`
- Create: `apps/backend/src/rooms/room-types.ts`
- Create: `apps/backend/src/rooms/room-store.ts`
- Create: `apps/backend/src/rooms/in-memory-room-store.ts`
- Create: `apps/backend/src/rooms/room-service.ts`
- Test: `apps/backend/test/room-service.test.ts`

- [x] **Step 1: Write failing security and room-service tests**

Cover token entropy/hash/matching, including malformed expected hashes returning `false` rather than throwing. Assert creation, hash-only persistence, invite expiry and invalid/replay outcomes, authentication, command idempotency, strict host revisions, active-room requirements, and each sweep rule. Domain failures must be asserted through `RoomDomainError.code`, never by parsing generic error messages. Use explicitly typed, action-specific command builders with `satisfies PlaybackCommand`; do not construct protocol unions through `Partial<PlaybackCommand>`, `any`, or broad casts.

The one-time invite test must include actual contention:

```ts
const results = await Promise.allSettled([
  service.joinRoom(created.roomId, created.viewerInviteToken),
  service.joinRoom(created.roomId, created.viewerInviteToken),
]);
expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
  { reason: { code: 'INVITE_CONSUMED' } },
]);
```

Add store-contention tests for both mutable playback paths:

```ts
const commandResults = await Promise.all([
  service.acceptViewerCommand(created.roomId, sameCommand),
  service.acceptViewerCommand(created.roomId, sameCommand),
]);
expect(commandResults.filter((result) => result.accepted)).toHaveLength(1);
expect(commandResults.filter((result) => !result.accepted)).toMatchObject([
  { reason: 'DUPLICATE' },
]);

const stateResults = await Promise.allSettled([
  service.applyHostState(created.roomId, playingAtRevisionOne),
  service.applyHostState(created.roomId, pausedAtRevisionOne),
]);
expect(stateResults.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
expect(stateResults.filter((result) => result.status === 'rejected')).toMatchObject([
  { reason: { code: 'INVALID_REVISION' } },
]);
```

Also accept 1,001 unique valid command IDs and assert that the insertion-ordered set retains exactly the newest 1,000: the oldest is absent and the newest remains.

- [x] **Step 2: Run the focused test and verify the expected failure**

Run: `npm test -w @watch-together/backend -- room-service.test.ts`

Expected: FAIL because the room-domain modules do not exist.

- [x] **Step 3: Implement hardened token handling and typed domain errors**

```ts
// apps/backend/src/security/token-service.ts
export class TokenService {
  issue(): { plaintext: string; hash: string }; // 32 random bytes, base64url
  hash(plaintext: string): string;              // SHA-256 hex
  matches(plaintext: string, expectedHash: string): boolean;
  // Validate expectedHash as exactly 64 hex chars before fixed-length
  // timingSafeEqual; malformed input returns false.
}
```

```ts
// apps/backend/src/rooms/room-errors.ts
export type RoomDomainErrorCode =
  | 'ROOM_NOT_FOUND'
  | 'INVITE_CONSUMED'
  | 'INVITE_EXPIRED'
  | 'INVALID_INVITE'
  | 'UNAUTHORIZED'
  | 'INVALID_REVISION';

export class RoomDomainError extends Error {
  readonly code: RoomDomainErrorCode;
  // Messages are fixed, bounded, and contain no credentials or internals.
}
```

`RoomRecord` stores `hostTokenHash`, nullable `viewerTokenHash`, and nullable `inviteTokenHash` only. It must never store plaintext host, viewer, or invite credentials. The record also owns actor IDs, invite/reconnect expiry timestamps, authoritative `latestPlayback`, `seenCommandIds`, creation time, and nullable end time.

- [x] **Step 4: Add atomic room-mutation store ports**

```ts
// apps/backend/src/rooms/room-store.ts
export interface ConsumeInviteInput {
  roomId: string;
  candidateInviteHash: string;
  nowMs: number;
  viewerActorId: string;
  viewerTokenHash: string;
}

export type ConsumeInviteResult =
  | { status: 'consumed'; record: RoomRecord }
  | { status: 'not-found' }
  | { status: 'already-consumed' }
  | { status: 'expired' }
  | { status: 'invalid' };

export const MAX_SEEN_COMMAND_IDS = 1_000;

export type AcceptViewerCommandResult =
  | { status: 'accepted' }
  | { status: 'not-found' }
  | { status: 'duplicate'; state: PlaybackState }
  | { status: 'stale'; state: PlaybackState };

export type ApplyHostStateResult =
  | { status: 'applied'; state: PlaybackState }
  | { status: 'not-found' }
  | { status: 'invalid-revision' };

export interface RoomStore {
  get(roomId: string): Promise<RoomRecord | undefined>;
  save(room: RoomRecord): Promise<void>;
  delete(roomId: string): Promise<boolean>;
  consumeInvite(input: ConsumeInviteInput): Promise<ConsumeInviteResult>;
  acceptViewerCommand(roomId: string, command: PlaybackCommand): Promise<AcceptViewerCommandResult>;
  applyHostState(roomId: string, state: PlaybackState): Promise<ApplyHostStateResult>;
  sweep(nowMs: number): Promise<number>;
}
```

`RoomService` must delegate invite consumption, viewer-command acceptance, and host-state revision application to these store operations. None may be implemented as service-level get/check/save. A future Redis store must preserve each contract with a transaction, Lua script, or compare-and-set operation.

Each `InMemoryRoomStore` atomic operation performs lookup, ended-room handling, validation, and mutation synchronously before any `await` boundary. Invite consumption compares validated fixed-length SHA-256 hashes with `timingSafeEqual` and stores no plaintext token. Viewer-command acceptance checks duplicate and base revision, inserts the command ID, evicts the oldest ID above `MAX_SEEN_COMMAND_IDS`, and persists in the same synchronous turn. Host-state application checks exactly `current + 1` and writes the cloned state in the same turn.

- [x] **Step 5: Implement room service and lifecycle rules**

- Create UUID room and host actor IDs, 256-bit host/invite credentials, a ten-minute invite, and revision-zero idle playback state.
- Return the invite only in `${base}/join/${roomId}#token=${invite}` plus its ISO expiry; persist hashes only.
- Map `ConsumeInviteResult` variants to stable typed domain error codes.
- Authenticate to `{ actorId, role }`; missing/ended rooms use `ROOM_NOT_FOUND`, bad credentials use `UNAUTHORIZED`.
- Keep duplicate/stale viewer commands as a returned discriminated union with `DUPLICATE` or `STALE_REVISION` and current state. Atomic accepted commands remember their ID, keeping only the newest 1,000 IDs. Idempotency is guaranteed within that retained window.
- Atomically accept host state only at exactly `current.revision + 1`; otherwise throw `RoomDomainError('INVALID_REVISION')`.
- Sweep unused expired invites, reconnect-expired active rooms, and ended rooms after fifteen minutes while retaining unexpired active records.

- [x] **Step 6: Verify and commit**

```bash
npm test -w @watch-together/backend -- room-service.test.ts
npm run typecheck -w @watch-together/backend
npm run build -w @watch-together/backend
npm run build -w @watch-together/protocol
npm test -w @watch-together/protocol
npm test -w @watch-together/backend
git diff --check
git diff --name-status f4cfb46..HEAD
git add apps/backend/src apps/backend/test/room-service.test.ts docs/superpowers/plans/2026-12-01-milestone-1-control-plane.md
git commit -m "feat(backend): add secure room lifecycle"
```

Expected: focused and regression tests pass, test-aware typecheck proves union narrowing, backend build succeeds without introducing a server entrypoint, each concurrent invite/command/state mutation has exactly one winner, command-ID retention is capped at the newest 1,000, and persisted room records contain no returned plaintext credentials.

## Task 4: Expose room lifecycle over HTTP

**Files:**
- Create: `apps/backend/src/config.ts`
- Create: `apps/backend/src/routes/room-routes.ts`
- Create: `apps/backend/src/app.ts`
- Create: `apps/backend/src/server.ts`
- Modify: `apps/backend/src/rooms/room-service.ts`
- Create: `apps/backend/test/helpers/test-app.ts`
- Test: `apps/backend/test/room-routes.test.ts`
- Test: `apps/backend/test/room-service.test.ts`

- [ ] **Step 1: Write failing config and HTTP route tests**

Cover configuration defaults, string port coercion, invalid ports, URL canonicalization, and rejection of non-HTTP(S), credential-bearing, query-delimited (including empty `?`), fragment-delimited (including empty `#`), or malformed public URLs. Cover root and path-prefix invite URLs with and without trailing slashes, ensuring `/join` is never placed inside query/fragment data. Cover room creation, one-time join, every join error status, strict request validation, response credential boundaries, and a deterministic injected clock. Inject a failing store whose secret-bearing error must produce a generic 500 response and secret-free logs; capture production-style logs to prove query strings are stripped while method/path remain; verify Fastify 4xx parser errors retain their status with a safe body. Exercise both an unmatched path and an unsupported method with query-string secrets, requiring a fixed `{ code: 'NOT_FOUND' }` response and secret-free logs, while confirming normal domain error mappings remain unchanged. Parse injected response bodies with local strict Zod schemas instead of unchecked assumptions.

```ts
const CreatedRoomResponseSchema = z.object({
  roomId: z.uuid(),
  hostToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  inviteUrl: z.url(),
  inviteExpiresAt: z.iso.datetime(),
}).strict();

it('maps invite replay to a stable 409 response', async () => {
  const app = await appForTest();
  const room = await createRoom(app);
  const payload = { roomId: room.roomId, inviteToken: inviteTokenFrom(room.inviteUrl) };
  expect((await app.inject({ method: 'POST', url: '/v1/rooms/join', payload })).statusCode).toBe(200);
  const replay = await app.inject({ method: 'POST', url: '/v1/rooms/join', payload });
  expect(replay.statusCode).toBe(409);
  expect(replay.json()).toEqual({ code: 'INVITE_CONSUMED' });
});
```

- [ ] **Step 2: Run and verify the TDD failure**

Run: `npm test -w @watch-together/backend -- room-routes.test.ts`

Expected: FAIL with a missing `src/config.js`/composition-root module before any Task 4 production code exists.

- [ ] **Step 3: Implement validated runtime configuration and URL-based invite construction**

```ts
// apps/backend/src/config.ts
const PublicBaseUrlSchema = z.url().superRefine((value, context) => {
  if (!URL.canParse(value)) return;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) context.addIssue({ code: 'custom', message: 'PUBLIC_BASE_URL must use http or https' });
  if (url.username !== '' || url.password !== '') context.addIssue({ code: 'custom', message: 'PUBLIC_BASE_URL must not contain credentials' });
  if (value.includes('?')) context.addIssue({ code: 'custom', message: 'PUBLIC_BASE_URL must not contain a query delimiter' });
  if (value.includes('#')) context.addIssue({ code: 'custom', message: 'PUBLIC_BASE_URL must not contain a fragment delimiter' });
}).transform((value) => new URL(value).toString());

export const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  HOST: z.string().trim().min(1).max(255).default('127.0.0.1'),
  PUBLIC_BASE_URL: PublicBaseUrlSchema.prefault('http://localhost:3000'),
});
export type AppConfig = z.infer<typeof ConfigSchema>;
```

```ts
// apps/backend/src/rooms/room-service.ts
const inviteUrl = new URL(publicBaseUrl);
const basePath = inviteUrl.pathname.replace(/\/+$/, '');
inviteUrl.pathname = `${basePath}/join/${roomId}`;
inviteUrl.search = '';
inviteUrl.hash = `token=${invite.plaintext}`;
```

Do not make the config object strict because it parses `process.env`, which contains unrelated keys. Detect raw delimiters before URL normalization because `URL.search`/`URL.hash` are empty for bare `?`/`#`. Preserve intentional path prefixes while constructing the join pathname with URL semantics.

- [ ] **Step 4: Implement the dependency-injected composition root**

```ts
// apps/backend/src/app.ts
export interface BuildAppDependencies {
  store?: RoomStore;
  tokens?: TokenService;
  now?: () => Date;
  logger?: false;
  loggerStream?: LogStream; // narrow test-only capture seam; production config is fixed
}

const PRODUCTION_LOGGER = {
  redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'req.body'], censor: '[REDACTED]' },
  serializers: {
    req(request) {
      const queryStart = request.url.indexOf('?');
      return { method: request.method, url: queryStart === -1 ? request.url : request.url.slice(0, queryStart) };
    },
  },
};

export function buildApp(config: AppConfig, dependencies: BuildAppDependencies = {}): FastifyInstance {
  const logger = dependencies.logger === false
    ? false
    : dependencies.loggerStream
      ? { ...PRODUCTION_LOGGER, stream: dependencies.loggerStream }
      : PRODUCTION_LOGGER;
  const app = Fastify({ logger });
  const rooms = new RoomService(
    dependencies.store ?? new InMemoryRoomStore(),
    dependencies.tokens ?? new TokenService(),
    dependencies.now ?? (() => new Date()),
  );

  app.setErrorHandler((error, request, reply) => {
    const statusCode = error.statusCode;
    if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ code: 'INVALID_REQUEST' });
    }
    request.log.error({ errorName: 'UnexpectedError', requestId: request.id }, 'request failed');
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  });
  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ code: 'NOT_FOUND' });
  });

  app.register(websocket); // registration only; Task 5 owns all socket routes and handlers
  app.register(roomRoutes, { roomService: rooms, publicBaseUrl: config.PUBLIC_BASE_URL });
  return app;
}
```

Redacting the entire request body protects `inviteToken` recursively; authorization and cookies are also redacted. The request serializer preserves method/path diagnostics but strips query strings before any request log is emitted. Never log unknown error messages/stacks or returned host/viewer credentials/invite URLs explicitly. Preserve Fastify-generated 4xx status codes with a generic `INVALID_REQUEST` body; return only `INTERNAL_ERROR` for unexpected 5xx failures. Fastify's default not-found response reflects the request target and bypasses `setErrorHandler`, so override it with a fixed `404 { code: 'NOT_FOUND' }` body for unmatched paths and unsupported methods.

- [ ] **Step 5: Implement strict room routes and deterministic error translation**

```ts
const JoinRoomBodySchema = z.object({
  roomId: z.uuid(),
  inviteToken: z.string().min(32).max(256).regex(/^[A-Za-z0-9_-]+$/),
}).strict();

const JOIN_ERROR_STATUS = {
  ROOM_NOT_FOUND: 404,
  INVALID_INVITE: 401,
  INVITE_CONSUMED: 409,
  INVITE_EXPIRED: 410,
} as const;

app.post('/v1/rooms', async (_request, reply) => {
  const created = await roomService.createRoom(publicBaseUrl);
  reply.code(201);
  return {
    roomId: created.roomId,
    hostToken: created.hostToken,
    inviteUrl: created.inviteUrl,
    inviteExpiresAt: created.inviteExpiresAt,
  }; // intentionally omit viewerInviteToken; the fragment URL is the invitation
});

app.post('/v1/rooms/join', async (request, reply) => {
  const parsed = JoinRoomBodySchema.safeParse(request.body);
  if (!parsed.success) return reply.code(400).send({ code: 'INVALID_REQUEST' });
  try {
    return await roomService.joinRoom(parsed.data.roomId, parsed.data.inviteToken);
  } catch (error) {
    if (!(error instanceof RoomDomainError)) throw error;
    switch (error.code) {
      case 'ROOM_NOT_FOUND':
      case 'INVALID_INVITE':
      case 'INVITE_CONSUMED':
      case 'INVITE_EXPIRED':
        return reply.code(JOIN_ERROR_STATUS[error.code]).send({ code: error.code });
      case 'UNAUTHORIZED':
      case 'INVALID_REVISION':
        throw error;
    }
  }
});
```

Map only errors that `joinRoom` owns. Unexpected errors and unexpected domain codes must reach Fastify's 500 path rather than being mislabeled as invite failures.

- [ ] **Step 6: Add the deterministic test helper and server entrypoint**

```ts
// apps/backend/test/helpers/test-app.ts
export async function createTestApp(options: TestAppOptions = {}) {
  const config = ConfigSchema.parse({ PORT: 3000, HOST: '127.0.0.1', PUBLIC_BASE_URL: 'https://watch.example', ...options.config });
  const app = buildApp(config, { logger: false, now: options.now ?? (() => TEST_NOW) });
  await app.ready();
  return app;
}

// apps/backend/src/server.ts
const config = ConfigSchema.parse(process.env);
const app = buildApp(config);
await app.listen({ host: config.HOST, port: config.PORT });
```

Do not add custom shutdown or cleanup behavior; Task 7 owns lifecycle cleanup.

- [ ] **Step 7: Run all gates, inspect scope, and commit**

```bash
npm test -w @watch-together/backend -- room-routes.test.ts
npm test -w @watch-together/backend
npm run typecheck -w @watch-together/backend
npm run build -w @watch-together/backend
npm test -w @watch-together/protocol
git diff --check
git diff --stat
git commit -m "fix(backend): sanitize not-found responses"
```

Expected: create returns `201` without a duplicate `viewerInviteToken`; join returns `200` once; replay `409`; expired `410`; wrong invite `401`; unknown room `404`; invalid/extra input `400`. Unsafe base URLs are rejected before canonicalization, safe path prefixes produce correct invite paths, unknown failures return a secret-free generic `500`, Fastify parser failures retain safe 4xx statuses, unmatched paths/unsupported methods return fixed non-reflective `404` bodies, and production-style logs contain no raw query/body/authorization/cookie secrets. Existing room-domain tests stay green. Scope contains no socket route, signaling, chat, delete-room endpoint, health endpoint, cleanup timer, or Flutter/Swift code.


## Task 5: Authenticate WebSockets and publish presence

**Scope:** Authenticate-first room sessions and connection presence only. Signaling, chat,
and playback messages remain disabled until Task 6.

**Files:**

- Create `apps/backend/src/realtime/connection-registry.ts`
- Create `apps/backend/src/realtime/room-socket.ts`
- Create `apps/backend/test/room-socket.test.ts`
- Modify `apps/backend/src/app.ts`
- Modify `apps/backend/test/helpers/test-app.ts`

### Step 1: Start with a failing socket test

Create a room, open `/v1/rooms/:roomId/socket` without a query string, send a valid
`session.authenticate` envelope as the first frame, and assert that every received event
parses through `ServerMessageSchema`. Run:

```bash
npm test -w @watch-together/backend -- room-socket.test.ts
```

Before registering the route, record the expected `Unexpected server response: 404` failure.

### Step 2: Add atomic connection ownership

Implement one shared `ConnectionRegistry` with synchronous role ownership:

```ts
claim(roomId: string, role: ActorRole, socket: WebSocket): boolean
release(roomId: string, role: ActorRole, socket: WebSocket): boolean
get(roomId: string, role: ActorRole): WebSocket | undefined
snapshot(roomId: string): PresenceSnapshot
send(socket: WebSocket, message: ServerMessage): boolean
broadcast(roomId: string, message: ServerMessage): number
```

`claim` rejects an existing `OPEN` or `CONNECTING` owner, but may replace a terminal socket.
`release` succeeds only for the exact registered socket and removes empty room maps. Presence
reflects active host/viewer ownership. `send` accepts only `OPEN` sockets and refuses outbound
work when `bufferedAmount` exceeds the documented 1 MiB cap, closing with 1013 rather than
allowing an unbounded queue.

### Step 3: Register the bounded authenticate-first route

Register `@fastify/websocket` before the socket route with a finite payload limit of about
1.1 MB. Construct one `RoomService` and one `ConnectionRegistry` per app, shared by all HTTP
and WebSocket routes. Keep production defaults secure while allowing tests to inject the
clock, registry, logger stream, and a shorter authentication timeout.

For `/v1/rooms/:roomId/socket`:

1. Reject every query string with close code 4400; never read credentials from query or headers.
2. Start a five-second, unref'ed authentication timer (shorter only through test injection).
3. Before enqueueing, measure `Buffer`, `ArrayBuffer`, and fragmented `Buffer[]` frames and
   enforce both a 16-frame pending cap and a 2.2 MB aggregate pending-byte cap. Increment
   counters before enqueue and decrement them in `finally`; overflow closes generically with
   1013 and is never enqueued.
4. Parse JSON and validate every accepted frame with `ClientMessageSchema`.
5. Before authentication, require `session.authenticate` as the first valid message.
6. Map both unknown rooms and invalid credentials to the same generic 4403 close.
7. Atomically claim the authenticated role; reject duplicates with 4409 without replacing the
   current owner. Re-check terminal state and `OPEN` after awaited authentication before claim.
8. Clear the timer, send a schema-validated `session.authenticated`, then broadcast a validated
   `presence.snapshot`.
9. Return `error.protocol` with `MESSAGE_NOT_ENABLED` for valid Task 6 messages. Repeated auth
   receives a generic protocol error and cannot change identity.
10. On malformed JSON/schema, send one generic validated protocol error when writable, then
    close 4400 without parser, Zod, token, or role-secret detail.
11. Serialize/catch async message work so listener failures cannot become unhandled rejections.
12. Use one idempotent terminal/disposed path for timeout, protocol/auth/duplicate/query/queue
    overflow/internal-error closes, socket close, and socket error. It clears the timer,
    exact-releases ownership once, closes safely, ignores new frames, and makes queued callbacks
    drain without application work after the in-flight await returns.

Create every outbound envelope through one helper that adds protocol version 1, a UUID event
ID, and the injected clock's ISO timestamp, then calls `ServerMessageSchema.parse` before send.
Keep close reasons and logs generic and credential-free.

### Step 4: Cover security, concurrency, cleanup, and bounds

Add deterministic tests for:

- host authentication and the initial `true/false` snapshot;
- viewer authentication and `true/true` presence for both participants;
- viewer disconnect, host update, and empty registry cleanup after both disconnect;
- identical 4403 code/reason for invalid tokens and unknown rooms;
- non-auth first message (4401), malformed/schema-invalid frames (generic error + 4400), and
  injected authentication timeout (4401);
- rejection of query credentials (4400) with the credential absent from captured logs;
- duplicate host and viewer rejection (4409) without replacing the original;
- exact-socket release semantics, including stale release protection;
- `MESSAGE_NOT_ENABLED` without relay and repeated auth without identity mutation;
- oversized inbound payload closure and outbound backpressure refusal/1013 closure;
- blocked authentication followed by a frame-count flood: generic 1013 overflow, bounded queue,
  registry cleanup, and only the in-flight store call after gate release;
- aggregate pending-byte overflow using individually valid-size WebSocket frames;
- byte accounting for `Buffer`, `ArrayBuffer`, and fragmented `Buffer[]` payloads;
- idempotent close/error disposal with exactly-once identity-safe release;
- validation of every observed outbound event with `ServerMessageSchema`;
- complete client, app, and timer cleanup without fixed sleeps or hanging handles.

Task 6 routing remains disabled: do not add signaling relay, chat persistence, or playback
routing in this task.

### Step 5: Verify and commit

```bash
npm test -w @watch-together/backend -- room-socket.test.ts
npm test -w @watch-together/backend
npm run typecheck -w @watch-together/backend
npm run build -w @watch-together/backend
npm test -w @watch-together/protocol
git diff --check
git commit -m "fix(backend): bound socket message queues"
```

## Task 6: Relay signaling/chat and enforce authoritative playback

**Files:**
- Modify: `apps/backend/src/app.ts`
- Create: `apps/backend/src/realtime/realtime-guard.ts`
- Modify: `apps/backend/src/realtime/room-socket.ts`
- Modify: `apps/backend/src/rooms/room-types.ts`
- Modify: `apps/backend/src/rooms/room-store.ts`
- Modify: `apps/backend/src/rooms/in-memory-room-store.ts`
- Modify: `apps/backend/src/rooms/room-service.ts`
- Modify: `apps/backend/test/helpers/test-app.ts`
- Create: `apps/backend/test/realtime-guard.test.ts`
- Modify: `apps/backend/test/room-service.test.ts`
- Modify: `apps/backend/test/room-socket.test.ts`
- Create: `apps/backend/test/control-plane.e2e.test.ts`

- [x] **Step 1: Write and observe the failing two-client E2E test**

Create/join a room, authenticate host and viewer, and cover this complete exchange:

1. Viewer offer reaches only the host; host answer reaches only the viewer.
2. ICE relays in both directions with the sender role added by the server.
3. Host and viewer chat messages reach both participants, including the sender.
4. A viewer playback command reaches only the host.
5. A valid host revision-1 state reaches both participants.

The in-file message queue must key buffered messages and waiters by server message type, parse every inbound frame with `ServerMessageSchema`, use explicit timeout cleanup, and remove listeners during disposal. Build every outbound frame with `ClientMessageSchema`; close sockets and the Fastify app in `finally`.

Run:

```bash
npm test -w @watch-together/backend -- control-plane.e2e.test.ts
```

Expected red result before routing: authentication succeeds, the viewer receives Task 5's `MESSAGE_NOT_ENABLED`, and the host-side wait times out awaiting `signal.offer`.

- [x] **Step 2: Add atomic, bounded chat storage**

`RoomRecord` owns `chat: ChatRecord[]`, where each record contains a UUID `messageId`, `ActorRole` sender, protocol-validated text, and ISO server timestamp. Initialize it to `[]` in `createRoom()`.

Keep append and newest-100 retention in a store primitive rather than a service read/modify/save:

```ts
export interface AppendChatInput extends ChatRecord {
  roomId: string;
}

export type AppendChatResult =
  | { status: 'appended'; message: ChatRecord }
  | { status: 'not-found' };

interface RoomStore {
  appendChat(input: AppendChatInput): Promise<AppendChatResult>;
}
```

The in-memory implementation performs lookup, ended-room rejection, clone, append, retention, and persistence synchronously before its promise resolves. This operation is intentionally compatible with future Redis transaction/Lua/CAS semantics. `cloneRecord()` deep-clones the chat array and every record for `get`, `save`, and atomic results so storage cannot be mutated by reference.

`RoomService.appendChat(roomId, from, text)` creates the UUID and timestamp, delegates to `RoomStore.appendChat`, and maps missing or ended rooms to `ROOM_NOT_FOUND`. Tests cover 101-to-100 retention, exact already-trimmed text, concurrent host/viewer appends without loss, and clone isolation.

- [x] **Step 3: Route signaling and chat safely**

Use an exhaustive discriminated switch over authenticated `ClientMessage` variants. Never use `any` or a broad union cast.

- Relay `signal.offer`, `signal.answer`, and `signal.ice` only to the opposite role with server-added `from`; never echo or broadcast.
- If the peer is absent, not `OPEN`, or `ConnectionRegistry.send()` fails, return generic `PEER_UNAVAILABLE` without SDP/candidate data.
- For `chat.send`, atomically append first, then broadcast the schema-validated `chat.message` to both connected roles, including the sender acknowledgement.
- Map room disappearance to a generic `ROOM_NOT_FOUND` protocol error and keep the authenticated socket open for a client-directed reconnect; unexpected exceptions remain on the existing generic `SocketHandlerError`/1011 path.
- Keep `presence.ready` disabled with `MESSAGE_NOT_ENABLED`; repeated authentication remains `INVALID_MESSAGE`.

All outbound messages continue through `serverEvent()`, so `ServerMessageSchema` validates every relay and error. Existing inbound queue count/byte limits, authentication timeout, terminal disposal, identity-safe release, `maxPayload`, and outbound backpressure remain unchanged.

- [x] **Step 4: Enforce viewer-command and host-state authority**

For `playback.command`:

1. Reject host senders with `ROLE_FORBIDDEN` before storage or relay.
2. Require an `OPEN` host before atomic command acceptance. If absent, return `HOST_UNAVAILABLE` with authoritative state when available and leave the command ID unconsumed.
3. Return `DUPLICATE` or `STALE_REVISION` with the atomic result's `currentState`; do not relay rejected commands.
4. Relay accepted commands only to the host with `from: 'viewer'`.
5. Recheck host availability and send success after the await. If relay fails, return `HOST_UNAVAILABLE`. The accepted command ID remains consumed, so the viewer must issue a new command after reconnect rather than retrying that ID.

For `playback.state`:

1. Reject viewer senders with `ROLE_FORBIDDEN` before mutation or broadcast.
2. Atomically accept only the exact next revision.
3. Broadcast accepted authoritative state to both roles.
4. Extend the atomic invalid-revision result to include the current state, then return `INVALID_REVISION` with `currentState` without a racy second read or broadcast.

Tests cover forbidden roles and unchanged domain state, duplicate/stale command rejection without host relay, same/skipped host revisions without broadcast, pre-acceptance host absence and same-ID retry after reconnect, and post-acceptance relay failure with consumed-ID behavior.

- [x] **Step 5: Add shared realtime admission and sustained token buckets**

Create one `RealtimeGuard` in `buildApp()` and inject it into `roomSocketRoutes`. Connection admission synchronously tracks upgraded sockets globally and by Fastify's direct `request.ip` without enabling `trustProxy`. Defaults admit at most 1,000 global and 32 per IP; identity-safe, idempotent release runs on every accepted socket disposal path.

Before JSON parsing or promise-queue enqueue, coherently check/debit per-socket, shared per-room, and global message/raw-byte token buckets. Refill from an injected millisecond clock; never retain unbounded timestamp histories. A failed multi-scope check consumes no scope's tokens. Room state is capped at the global connection bound, rejects new room state at capacity, and is removed when the last associated socket disconnects; socket state remains in `WeakMap`s.

Production defaults intentionally allow a maximum-size SDP plus control/ICE headroom:

- Per socket: 256 frames / 6.5 MiB burst, refilling 64 frames / 1.5 MiB per second.
- Per room: 384 frames / 10 MiB burst across host and viewer.
- Global: 4,096 frames / 128 MiB burst across rooms.
- Signaling: 128 messages / 4.5 MiB burst per socket, allowing at least 64 ICE candidates plus SDP.
- Chat: 20-message burst with 2 messages per second refill.
- Playback: 60-message burst with 10 messages per second refill.

Authenticated limit rejection best-effort sends schema-validated `RATE_LIMITED`, then closes generically with 4408. Pre-authentication rejection closes without response amplification. Existing 16-frame/2.2-MiB pending queue, finite WebSocket `maxPayload`, and outbound backpressure remain independent protections.

Tests inject low limits and a mutable clock to prove sequential post-drain limiting, refill, per-room aggregation, global cross-room enforcement, per-IP/global admission and reusable release, all type-specific buckets, default ICE headroom, coherent debit, and bounded cleanup. Relay-negative tests spy on the shared `ConnectionRegistry` and filter exact message types/targets after the handler response, eliminating event-loop timing assumptions. The E2E queue uses ordered `presence.ready` barriers before asserting that signaling and viewer commands were delivered exclusively to their intended peer.

- [x] **Step 6: Verify Task 6 without starting Task 7**

```bash
npm test -w @watch-together/backend -- control-plane.e2e.test.ts
npm test -w @watch-together/backend
npm run typecheck -w @watch-together/backend
npm run build -w @watch-together/backend
npm test -w @watch-together/protocol
git diff --check
```

Inspect the diff for absence of room DELETE routes, health endpoints, sweep intervals, retention schedulers, deployment code, and client implementation. Commit only Task 6 as:

```bash
git commit -m "fix(backend): rate limit realtime relays"
```

## Task 7: Add lifecycle cleanup, health endpoint, and operator documentation

**Files:**
- Modify: `apps/backend/src/app.ts`
- Modify: `apps/backend/src/routes/room-routes.ts`
- Modify: `apps/backend/src/rooms/room-service.ts`
- Modify: `apps/backend/src/realtime/connection-registry.ts`
- Modify: `apps/backend/src/realtime/room-socket.ts`
- Create: `apps/backend/test/lifecycle.test.ts`
- Create: `docs/control-plane-development.md`
- Create: `.env.example`

- [ ] **Step 1: Write failing lifecycle tests**

```ts
// apps/backend/test/lifecycle.test.ts
import { expect, it } from 'vitest';
import { buildTestApp } from './helpers/test-app.js';
import { InMemoryRoomStore } from '../src/rooms/in-memory-room-store.js';

it('returns health without exposing room data', async () => {
  const app = await buildTestApp();
  const response = await app.inject({ method: 'GET', url: '/health' });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: 'ok', protocolVersion: 1 });
  await app.close();
});

it('allows only the host to end a room', async () => {
  const app = await buildTestApp();
  const created = (await app.inject({ method: 'POST', url: '/v1/rooms' })).json();
  const inviteToken = created.inviteUrl.split('#token=')[1];
  const viewer = (await app.inject({
    method: 'POST', url: '/v1/rooms/join', payload: { roomId: created.roomId, inviteToken },
  })).json();

  expect((await app.inject({ method: 'DELETE', url: `/v1/rooms/${created.roomId}` })).statusCode).toBe(401);
  expect((await app.inject({
    method: 'DELETE', url: `/v1/rooms/${created.roomId}`,
    headers: { authorization: `Bearer ${viewer.viewerToken}` },
  })).statusCode).toBe(403);
  expect((await app.inject({
    method: 'DELETE', url: `/v1/rooms/${created.roomId}`,
    headers: { authorization: `Bearer ${created.hostToken}` },
  })).statusCode).toBe(204);
  await app.close();
});

it('deletes ended room data after the retention window', async () => {
  const store = new InMemoryRoomStore();
  store.rooms.set('ended-room', {
    id: 'ended-room', hostActorId: crypto.randomUUID(), viewerActorId: null,
    hostTokenHash: 'a'.repeat(64), viewerTokenHash: null, inviteTokenHash: null,
    inviteExpiresAtMs: 0, reconnectExpiresAtMs: null,
    latestPlayback: { revision: 0, status: 'idle', sourceKind: null, positionMs: 0, durationMs: null, updatedAt: '2026-12-01T00:00:00.000Z' },
    seenCommandIds: new Set(), chat: [], createdAtMs: 0,
    endedAtMs: new Date('2026-12-01T00:00:00.000Z').getTime(),
  });
  await store.sweep(new Date('2026-12-01T00:16:00.000Z').getTime());
  expect(store.rooms.size).toBe(0);
});
```

- [ ] **Step 2: Implement health and controlled cleanup**

Add lifecycle methods to the domain and registry:

```ts
// RoomService
async endRoom(roomId: string) {
  const room = await this.requireRoom(roomId);
  room.endedAtMs = this.now().getTime();
  await this.store.save(room);
}
```

```ts
// ConnectionRegistry
closeRoom(roomId: string, message: ServerMessage) {
  const room = this.sockets.get(roomId);
  if (!room) return;
  for (const socket of room.values()) {
    this.send(socket, message);
    socket.close(1000, 'room ended');
  }
  this.sockets.delete(roomId);
}
```

Change `registerRoomRoutes()` to accept `registry`, then add the exact delete route:

```ts
app.delete('/v1/rooms/:roomId', async (request, reply) => {
  const { roomId } = z.object({ roomId: z.string().uuid() }).parse(request.params);
  const authorization = request.headers.authorization;
  if (!authorization?.startsWith('Bearer ')) return reply.code(401).send({ code: 'UNAUTHORIZED' });

  try {
    const actor = await rooms.authenticate(roomId, authorization.slice('Bearer '.length));
    if (actor.role !== 'host') return reply.code(403).send({ code: 'HOST_REQUIRED' });
    await rooms.endRoom(roomId);
    registry.closeRoom(roomId, serverEvent('room.ended', { reason: 'host-ended' }));
    return reply.code(204).send();
  } catch {
    return reply.code(401).send({ code: 'UNAUTHORIZED' });
  }
});
```

Export `serverEvent` from `room-socket.ts`, pass the shared `ConnectionRegistry` into both route registrars, and add health plus controlled cleanup in `buildApp()`:

```ts
app.get('/health', async () => ({ status: 'ok', protocolVersion: 1 }));
const sweepTimer = setInterval(() => void store.sweep(Date.now()), 60_000);
sweepTimer.unref();
app.addHook('onClose', async () => clearInterval(sweepTimer));
```

- [ ] **Step 3: Document local operation**

```dotenv
# .env.example
HOST=127.0.0.1
PORT=3000
PUBLIC_BASE_URL=http://localhost:3000
```

Create the documentation with this complete content:

````markdown
# Control Plane Development

Milestone 1 implements room lifecycle, authentication, signaling relay, chat, and authoritative playback events. It does not capture or transport movie/voice media.

## Run locally

```bash
cp .env.example .env
npm install
npm test
npm run typecheck
npm run build
npm run dev:backend
```

The server listens on `http://127.0.0.1:3000` by default.

## Create and join a room

```bash
curl -X POST http://127.0.0.1:3000/v1/rooms
curl -X POST http://127.0.0.1:3000/v1/rooms/join \
  -H 'content-type: application/json' \
  -d '{"roomId":"00000000-0000-4000-8000-000000000000","inviteToken":"example-token-not-valid-000000000000000000000"}'
```

The values above are intentionally invalid examples. Never commit or paste a real host, viewer, or invite token into documentation or logs.
````

- [ ] **Step 4: Run the full quality gate**

```bash
npm test
npm run typecheck
npm run build
git diff --check
```

Expected: all workspace tests PASS, both TypeScript projects compile, and Git reports no whitespace errors.

- [ ] **Step 5: Commit the completed vertical slice**

```bash
git add apps/backend .env.example docs/control-plane-development.md
git commit -m "docs: finish control plane milestone"
git status --short --branch
```

Expected: branch is clean.

## Final acceptance checklist

- [ ] Invite token is 256-bit random, stored only as SHA-256, and consumed once.
- [ ] Invite URL uses a fragment; normal HTTP access logs never receive the token.
- [ ] WebSocket token is sent only in the first WSS message, never in URL/query.
- [ ] Room accepts exactly one host and one viewer role.
- [ ] Invalid, stale, duplicate, and wrong-role messages produce typed protocol errors.
- [ ] Signaling relays only to the other role in the same room.
- [ ] Chat is capped at 100 messages and removed after room retention expiry.
- [ ] Viewer command is forwarded to host; only host can publish authoritative playback state.
- [ ] Every wire message validates against protocol v1 Zod schemas.
- [ ] `npm test`, `npm run typecheck`, `npm run build`, and `git diff --check` pass.
