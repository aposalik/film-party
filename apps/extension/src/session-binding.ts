export function matchesSessionNonce(actual: unknown, expected: string): actual is string {
  return typeof actual === 'string' && actual === expected;
}
