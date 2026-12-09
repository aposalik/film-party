import { describe, expect, it } from 'vitest';
import { matchesSessionNonce } from '../src/session-binding.js';

describe('session nonce binding', () => {
  it('rejects an old or missing nonce after session replacement', () => {
    const currentNonce = 'nonce-new';

    expect(matchesSessionNonce('nonce-old', currentNonce)).toBe(false);
    expect(matchesSessionNonce(undefined, currentNonce)).toBe(false);
    expect(matchesSessionNonce(null, currentNonce)).toBe(false);
  });

  it('accepts the current session nonce', () => {
    expect(matchesSessionNonce('nonce-current', 'nonce-current')).toBe(true);
  });
});
