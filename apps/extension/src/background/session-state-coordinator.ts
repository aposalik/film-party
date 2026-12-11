import type { SessionState } from '../types.js';

export interface SessionStatePersistence {
  read(): Promise<SessionState | null>;
  write(session: SessionState): Promise<void>;
  remove(): Promise<void>;
}

export interface SessionGeneration {
  readonly generation: number;
  readonly roomId: string;
}

export interface SessionInvalidation {
  readonly generation: number;
}

type Notify = () => void | Promise<void>;

export class SerializedOperations {
  private tail: Promise<void> = Promise.resolve();

  run<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export class SessionStateCoordinator {
  private generation = 0;
  private roomId: string | null = null;
  private tail: Promise<void> = Promise.resolve();
  private hydrated = false;
  private hydrationAttempt: Promise<void> | null = null;

  constructor(
    private readonly persistence: SessionStatePersistence,
    private readonly notify: Notify = () => undefined,
  ) {}

  get currentGeneration(): number {
    return this.generation;
  }

  ensureHydrated(): Promise<void> {
    if (this.hydrated) return Promise.resolve();
    if (this.hydrationAttempt) return this.hydrationAttempt;

    const attempt = this.enqueue(async () => {
      const session = await this.persistence.read();
      if (this.generation === 0 && this.roomId === null && session) {
        this.roomId = session.roomId;
      }
      this.hydrated = true;
    });
    this.hydrationAttempt = attempt;
    const clearAttempt = () => {
      if (this.hydrationAttempt === attempt) this.hydrationAttempt = null;
    };
    void attempt.then(clearAttempt, clearAttempt);
    return attempt;
  }

  hydrate(): Promise<void> {
    return this.ensureHydrated();
  }

  begin(roomId: string): SessionGeneration {
    this.generation += 1;
    this.roomId = roomId;
    return { generation: this.generation, roomId };
  }

  capture(expectedGeneration = this.generation): SessionGeneration | null {
    if (this.generation !== expectedGeneration || this.roomId === null) return null;
    return { generation: this.generation, roomId: this.roomId };
  }

  isCurrent(token: SessionGeneration): boolean {
    return this.generation === token.generation && this.roomId === token.roomId;
  }

  writeInitial(token: SessionGeneration, session: SessionState): Promise<boolean> {
    return this.enqueue(async () => {
      if (!this.isCurrent(token) || session.roomId !== token.roomId) return false;
      await this.persistence.write(session);
      if (!this.isCurrent(token)) return false;
      await this.notify();
      return true;
    });
  }

  merge(
    token: SessionGeneration,
    update: (current: SessionState) => SessionState,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      if (!this.isCurrent(token)) return false;
      const current = await this.persistence.read();
      if (!this.isCurrent(token) || current?.roomId !== token.roomId) return false;
      const next = update(current);
      if (next.roomId !== token.roomId) return false;
      await this.persistence.write(next);
      if (!this.isCurrent(token)) return false;
      await this.notify();
      return true;
    });
  }

  mergeMatching(
    token: SessionGeneration,
    sessionNonce: string,
    update: (current: SessionState) => SessionState,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      if (!this.isCurrent(token)) return false;
      const current = await this.persistence.read();
      if (
        !this.isCurrent(token) ||
        current?.roomId !== token.roomId ||
        current.sessionNonce !== sessionNonce
      ) {
        return false;
      }
      const next = update(current);
      if (next.roomId !== token.roomId || next.sessionNonce !== sessionNonce) return false;
      await this.persistence.write(next);
      if (!this.isCurrent(token)) return false;
      await this.notify();
      return true;
    });
  }

  read(token: SessionGeneration): Promise<SessionState | null> {
    return this.enqueue(async () => {
      if (!this.isCurrent(token)) return null;
      const current = await this.persistence.read();
      if (!this.isCurrent(token) || current?.roomId !== token.roomId) return null;
      return current;
    });
  }

  readMatching(
    token: SessionGeneration,
    sessionNonce: string,
  ): Promise<SessionState | null> {
    return this.enqueue(async () => {
      if (!this.isCurrent(token)) return null;
      const current = await this.persistence.read();
      if (
        !this.isCurrent(token) ||
        current?.roomId !== token.roomId ||
        current.sessionNonce !== sessionNonce
      ) {
        return null;
      }
      return current;
    });
  }

  readLatest(): Promise<SessionState | null> {
    return this.enqueue(() => this.persistence.read());
  }

  invalidate(expected?: SessionGeneration): SessionInvalidation | null {
    if (expected && !this.isCurrent(expected)) return null;
    this.generation += 1;
    this.roomId = null;
    return { generation: this.generation };
  }

  removeInvalidated(invalidation: SessionInvalidation): Promise<boolean> {
    return this.enqueue(async () => {
      if (this.generation !== invalidation.generation || this.roomId !== null) return false;
      await this.persistence.remove();
      if (this.generation !== invalidation.generation || this.roomId !== null) return false;
      await this.notify();
      return true;
    });
  }

  private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
