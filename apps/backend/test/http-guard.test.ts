import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HTTP_GUARD_CONFIG,
  HttpGuard,
  type HttpGuardConfig,
} from '../src/http/http-guard.js';

function config(overrides: Partial<HttpGuardConfig> = {}): HttpGuardConfig {
  return {
    ...DEFAULT_HTTP_GUARD_CONFIG,
    maxIpEntries: 4,
    perIp: {
      create: { capacity: 2, refillPerSecond: 1 },
      join: { capacity: 3, refillPerSecond: 1 },
      delete: { capacity: 3, refillPerSecond: 1 },
    },
    global: {
      create: { capacity: 4, refillPerSecond: 1 },
      join: { capacity: 6, refillPerSecond: 1 },
      delete: { capacity: 6, refillPerSecond: 1 },
    },
    ...overrides,
  };
}

describe('HttpGuard', () => {
  it('limits sustained room creation per IP without affecting other actions', () => {
    const guard = new HttpGuard({ config: config(), nowMs: () => 0 });

    expect(guard.allow('192.0.2.1', 'create')).toBe(true);
    expect(guard.allow('192.0.2.1', 'create')).toBe(true);
    expect(guard.allow('192.0.2.1', 'create')).toBe(false);
    expect(guard.allow('192.0.2.1', 'join')).toBe(true);
    expect(guard.allow('192.0.2.1', 'delete')).toBe(true);
  });

  it('refills action buckets from the injected monotonic clock', () => {
    let nowMs = 0;
    const guard = new HttpGuard({ config: config(), nowMs: () => nowMs });

    expect(guard.allow('192.0.2.2', 'create')).toBe(true);
    expect(guard.allow('192.0.2.2', 'create')).toBe(true);
    expect(guard.allow('192.0.2.2', 'create')).toBe(false);
    nowMs = 999;
    expect(guard.allow('192.0.2.2', 'create')).toBe(false);
    nowMs = 1_000;
    expect(guard.allow('192.0.2.2', 'create')).toBe(true);
  });

  it('enforces a global create budget across many source IPs', () => {
    const guard = new HttpGuard({ config: config(), nowMs: () => 0 });

    for (let index = 0; index < 4; index += 1) {
      expect(guard.allow(`198.51.100.${index}`, 'create')).toBe(true);
    }
    expect(guard.allow('203.0.113.99', 'create')).toBe(false);
    expect(guard.allow('203.0.113.99', 'join')).toBe(true);
  });

  it('keeps the per-IP state map bounded and evicts least-recently-used entries', () => {
    const guard = new HttpGuard({
      config: config({ maxIpEntries: 2 }),
      nowMs: () => 0,
    });

    expect(guard.allow('ip-a', 'create')).toBe(true);
    expect(guard.allow('ip-a', 'create')).toBe(true);
    expect(guard.allow('ip-b', 'join')).toBe(true);
    expect(guard.allow('ip-b', 'join')).toBe(true); // touch ip-b as most recent
    expect(guard.allow('ip-c', 'join')).toBe(true); // evicts ip-a
    expect(guard.stats().ipEntries).toBe(2);
    expect(guard.allow('ip-a', 'create')).toBe(true); // fresh state after LRU eviction
    expect(guard.stats().ipEntries).toBe(2);
  });

  it('owns an immutable copy of caller configuration after validation', () => {
    const supplied = config({
      perIp: {
        create: { capacity: 1, refillPerSecond: 0 },
        join: { capacity: 3, refillPerSecond: 1 },
        delete: { capacity: 3, refillPerSecond: 1 },
      },
    });
    const guard = new HttpGuard({ config: supplied, nowMs: () => 0 });

    supplied.perIp.create.capacity = 1_000;
    supplied.perIp.create.refillPerSecond = 1_000;

    expect(guard.allow('192.0.2.50', 'create')).toBe(true);
    expect(guard.allow('192.0.2.50', 'create')).toBe(false);
    expect(Object.isFrozen(DEFAULT_HTTP_GUARD_CONFIG)).toBe(true);
    expect(Object.isFrozen(DEFAULT_HTTP_GUARD_CONFIG.perIp.create)).toBe(true);
  });

  it('validates unsafe bucket and map configuration', () => {
    expect(
      () =>
        new HttpGuard({
          config: config({ maxIpEntries: 0 }),
        }),
    ).toThrow(/maxIpEntries/);

    expect(
      () =>
        new HttpGuard({
          config: config({
            perIp: {
              create: { capacity: 0, refillPerSecond: 1 },
              join: { capacity: 1, refillPerSecond: 1 },
              delete: { capacity: 1, refillPerSecond: 1 },
            },
          }),
        }),
    ).toThrow(/capacity/);
  });
});
