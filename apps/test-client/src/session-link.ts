export interface ViewerBootstrap {
  roomId: string;
  inviteToken: string;
}

const ROOM_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

export function readViewerBootstrap(url: URL): ViewerBootstrap | null {
  if (url.searchParams.get('role') !== 'viewer') return null;
  const roomId = url.searchParams.get('room') ?? '';
  const fragment = new URLSearchParams(url.hash.slice(1));
  const inviteToken = fragment.get('token') ?? '';
  if (!ROOM_ID_PATTERN.test(roomId) || !TOKEN_PATTERN.test(inviteToken)) return null;
  return { roomId, inviteToken };
}

export function buildViewerHarnessUrl(currentUrl: URL, inviteUrl: string): string {
  const invite = new URL(inviteUrl);
  const segments = invite.pathname.split('/').filter(Boolean);
  const roomId = segments.at(-1) ?? '';
  const fragment = new URLSearchParams(invite.hash.slice(1));
  const inviteToken = fragment.get('token') ?? '';
  if (!ROOM_ID_PATTERN.test(roomId) || !TOKEN_PATTERN.test(inviteToken)) {
    throw new Error('Invite URL is missing a valid room or token');
  }

  const viewer = new URL('/test-client', currentUrl.origin);
  const portalAccess = currentUrl.searchParams.get('openclaw_portal');
  if (portalAccess) viewer.searchParams.set('openclaw_portal', portalAccess);
  viewer.searchParams.set('role', 'viewer');
  viewer.searchParams.set('room', roomId);
  viewer.hash = new URLSearchParams({ token: inviteToken }).toString();
  return viewer.toString();
}

export function scrubCredentialFragment(url: URL): string {
  const safe = new URL(url);
  safe.hash = '';
  return `${safe.pathname}${safe.search}`;
}
