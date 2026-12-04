import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export interface IssuedToken {
  plaintext: string;
  hash: string;
}

const SHA_256_HEX_PATTERN = /^[a-f0-9]{64}$/;

export class TokenService {
  issue(): IssuedToken {
    const plaintext = randomBytes(32).toString('base64url');
    return { plaintext, hash: this.hash(plaintext) };
  }

  hash(plaintext: string): string {
    return createHash('sha256').update(plaintext, 'utf8').digest('hex');
  }

  matches(plaintext: string, expectedHash: string): boolean {
    if (!SHA_256_HEX_PATTERN.test(expectedHash)) return false;

    const actual = Buffer.from(this.hash(plaintext), 'hex');
    const expected = Buffer.from(expectedHash, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
}
