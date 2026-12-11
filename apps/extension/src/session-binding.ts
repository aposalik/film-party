export function matchesSessionNonce(actual: unknown, expected: string): actual is string {
  return typeof actual === 'string' && actual === expected;
}

export async function dispatchSessionBoundControl(
  messageNonce: unknown,
  readCurrentSession: () => Promise<{ sessionNonce: string } | null>,
  hasOffscreenDocument: () => Promise<boolean>,
  send: () => Promise<{ ok?: unknown } | undefined>,
): Promise<boolean> {
  if (typeof messageNonce !== 'string') return false;
  const session = await readCurrentSession();
  if (!session || !matchesSessionNonce(session.sessionNonce, messageNonce)) return false;
  if (!(await hasOffscreenDocument())) return false;
  try {
    return (await send())?.ok === true;
  } catch {
    return false;
  }
}
