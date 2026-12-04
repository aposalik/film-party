export type HttpLifecycleAction = 'create' | 'join' | 'delete';

export interface HttpTokenBucketLimit {
  capacity: number;
  refillPerSecond: number;
}

export interface HttpGuardConfig {
  maxIpEntries: number;
  perIp: Record<HttpLifecycleAction, HttpTokenBucketLimit>;
  global: Record<HttpLifecycleAction, HttpTokenBucketLimit>;
}

function cloneLimit(limit: HttpTokenBucketLimit): HttpTokenBucketLimit {
  return { capacity: limit.capacity, refillPerSecond: limit.refillPerSecond };
}

function cloneConfig(config: HttpGuardConfig): HttpGuardConfig {
  return {
    maxIpEntries: config.maxIpEntries,
    perIp: {
      create: cloneLimit(config.perIp.create),
      join: cloneLimit(config.perIp.join),
      delete: cloneLimit(config.perIp.delete),
    },
    global: {
      create: cloneLimit(config.global.create),
      join: cloneLimit(config.global.join),
      delete: cloneLimit(config.global.delete),
    },
  };
}

function deepFreezeConfig(config: HttpGuardConfig): HttpGuardConfig {
  for (const scope of [config.perIp, config.global]) {
    Object.freeze(scope.create);
    Object.freeze(scope.join);
    Object.freeze(scope.delete);
    Object.freeze(scope);
  }
  return Object.freeze(config);
}

export const DEFAULT_HTTP_GUARD_CONFIG: HttpGuardConfig = deepFreezeConfig({
  maxIpEntries: 10_000,
  perIp: {
    create: { capacity: 20, refillPerSecond: 0.2 },
    join: { capacity: 60, refillPerSecond: 1 },
    delete: { capacity: 30, refillPerSecond: 0.5 },
  },
  global: {
    create: { capacity: 2_000, refillPerSecond: 20 },
    join: { capacity: 6_000, refillPerSecond: 100 },
    delete: { capacity: 3_000, refillPerSecond: 50 },
  },
});

interface HttpGuardOptions {
  config?: HttpGuardConfig;
  nowMs?: () => number;
}

class TokenBucket {
  readonly #capacity: number;
  readonly #refillPerSecond: number;
  #tokens: number;
  #lastRefillMs: number;

  constructor(limit: HttpTokenBucketLimit, nowMs: number) {
    this.#capacity = limit.capacity;
    this.#refillPerSecond = limit.refillPerSecond;
    this.#tokens = this.#capacity;
    this.#lastRefillMs = nowMs;
  }

  canConsume(nowMs: number): boolean {
    this.#refill(nowMs);
    return this.#tokens >= 1;
  }

  consume(): void {
    this.#tokens -= 1;
  }

  #refill(nowMs: number): void {
    const elapsedMs = Math.max(0, nowMs - this.#lastRefillMs);
    if (elapsedMs === 0) return;
    this.#lastRefillMs = nowMs;
    this.#tokens = Math.min(
      this.#capacity,
      this.#tokens + (elapsedMs / 1_000) * this.#refillPerSecond,
    );
  }
}

type ActionBuckets = Record<HttpLifecycleAction, TokenBucket>;

function validateLimit(limit: HttpTokenBucketLimit, name: string): void {
  if (!Number.isFinite(limit.capacity) || limit.capacity <= 0) {
    throw new Error(`${name} capacity must be finite and positive`);
  }
  if (!Number.isFinite(limit.refillPerSecond) || limit.refillPerSecond < 0) {
    throw new Error(`${name} refillPerSecond must be finite and non-negative`);
  }
}

function createBuckets(
  limits: Record<HttpLifecycleAction, HttpTokenBucketLimit>,
  nowMs: number,
): ActionBuckets {
  return {
    create: new TokenBucket(limits.create, nowMs),
    join: new TokenBucket(limits.join, nowMs),
    delete: new TokenBucket(limits.delete, nowMs),
  };
}

export class HttpGuard {
  readonly #config: HttpGuardConfig;
  readonly #nowMs: () => number;
  readonly #global: ActionBuckets;
  readonly #ips = new Map<string, ActionBuckets>();

  constructor(options: HttpGuardOptions = {}) {
    this.#config = cloneConfig(options.config ?? DEFAULT_HTTP_GUARD_CONFIG);
    this.#nowMs = options.nowMs ?? Date.now;
    if (!Number.isInteger(this.#config.maxIpEntries) || this.#config.maxIpEntries <= 0) {
      throw new Error('maxIpEntries must be a positive integer');
    }
    for (const scope of ['perIp', 'global'] as const) {
      for (const action of ['create', 'join', 'delete'] as const) {
        validateLimit(this.#config[scope][action], `${scope}.${action}`);
      }
    }
    this.#global = createBuckets(this.#config.global, this.#nowMs());
  }

  allow(ip: string, action: HttpLifecycleAction): boolean {
    const nowMs = this.#nowMs();
    const ipBuckets = this.#getOrCreateIp(ip, nowMs);
    const globalBucket = this.#global[action];
    const ipBucket = ipBuckets[action];
    if (!globalBucket.canConsume(nowMs) || !ipBucket.canConsume(nowMs)) return false;
    globalBucket.consume();
    ipBucket.consume();
    return true;
  }

  stats(): { ipEntries: number } {
    return { ipEntries: this.#ips.size };
  }

  #getOrCreateIp(ip: string, nowMs: number): ActionBuckets {
    const existing = this.#ips.get(ip);
    if (existing) {
      // Map insertion order is the LRU order. Touch on every attempted action.
      this.#ips.delete(ip);
      this.#ips.set(ip, existing);
      return existing;
    }

    if (this.#ips.size >= this.#config.maxIpEntries) {
      const oldest = this.#ips.keys().next();
      if (!oldest.done) this.#ips.delete(oldest.value);
    }
    const created = createBuckets(this.#config.perIp, nowMs);
    this.#ips.set(ip, created);
    return created;
  }
}
