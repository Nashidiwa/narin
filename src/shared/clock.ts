import { ValidationError } from "./errors.ts";

export interface Clock {
  nowMs(): number;
  nowIsoUtc(): string;
}

export class SystemClock implements Clock {
  nowMs(): number {
    return Date.now();
  }

  nowIsoUtc(): string {
    return new Date(this.nowMs()).toISOString();
  }
}

export class TestClock implements Clock {
  #nowMs: number;

  constructor(initialMs: number = 1_700_000_000_000) {
    if (!Number.isFinite(initialMs) || initialMs < 0) {
      throw new ValidationError(`Invalid TestClock initialMs: ${String(initialMs)}`);
    }
    this.#nowMs = Math.trunc(initialMs);
  }

  nowMs(): number {
    return this.#nowMs;
  }

  nowIsoUtc(): string {
    return new Date(this.#nowMs).toISOString();
  }

  advanceBy(ms: number): number {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new ValidationError(`TestClock.advanceBy requires a non-negative finite number, got: ${String(ms)}`);
    }
    this.#nowMs += Math.trunc(ms);
    return this.#nowMs;
  }

  setNowMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new ValidationError(`TestClock.setNowMs requires a non-negative finite number, got: ${String(ms)}`);
    }
    this.#nowMs = Math.trunc(ms);
  }
}
