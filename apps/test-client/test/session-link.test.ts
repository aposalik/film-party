import { describe, expect, it } from 'vitest';
import {
  buildViewerHarnessUrl,
  readViewerBootstrap,
  scrubCredentialFragment,
} from '../src/session-link.js';

const ROOM_ID = '123e4567-e89b-42d3-a456-426614174000';
const TOKEN = 'a'.repeat(43);

describe('viewer session links', () => {
  it('moves a backend invite into a same-origin test-client fragment', () => {
    const result = new URL(
      buildViewerHarnessUrl(
        new URL('http://localhost:3000/test-client'),
        `https://watch.example/join/${ROOM_ID}#token=${TOKEN}`,
      ),
    );

    expect(result.origin).toBe('http://localhost:3000');
    expect(result.pathname).toBe('/test-client');
    expect(result.searchParams.get('role')).toBe('viewer');
    expect(result.searchParams.get('room')).toBe(ROOM_ID);
    expect(result.searchParams.has('token')).toBe(false);
    expect(new URLSearchParams(result.hash.slice(1)).get('token')).toBe(TOKEN);
  });

  it('preserves a Control UI portal access query while keeping the room token in the fragment', () => {
    const result = new URL(
      buildViewerHarnessUrl(
        new URL('http://127.0.0.1:56010/test-client?openclaw_portal=portal-access'),
        `http://localhost:3000/join/${ROOM_ID}#token=${TOKEN}`,
      ),
    );

    expect(result.searchParams.get('openclaw_portal')).toBe('portal-access');
    expect(result.searchParams.has('token')).toBe(false);
    expect(new URLSearchParams(result.hash.slice(1)).get('token')).toBe(TOKEN);
  });

  it('reads a valid viewer bootstrap and scrubs only the credential fragment', () => {
    const url = new URL(
      `http://localhost:3000/test-client?role=viewer&room=${ROOM_ID}#token=${TOKEN}`,
    );

    expect(readViewerBootstrap(url)).toEqual({ roomId: ROOM_ID, inviteToken: TOKEN });
    expect(scrubCredentialFragment(url)).toBe(
      `/test-client?role=viewer&room=${ROOM_ID}`,
    );
  });

  it('rejects malformed rooms, short credentials, and non-viewer roles', () => {
    expect(readViewerBootstrap(new URL(`http://localhost/test-client?role=host&room=${ROOM_ID}#token=${TOKEN}`))).toBeNull();
    expect(readViewerBootstrap(new URL(`http://localhost/test-client?role=viewer&room=nope#token=${TOKEN}`))).toBeNull();
    expect(readViewerBootstrap(new URL(`http://localhost/test-client?role=viewer&room=${ROOM_ID}#token=short`))).toBeNull();
    expect(() => buildViewerHarnessUrl(new URL('http://localhost'), 'https://watch.example/nope#token=short')).toThrow(/valid room or token/);
  });
});
