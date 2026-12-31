/**
 * Pauses work for a machine that is asleep or offline. Every failed attempt
 * doubles the pause up to `maxMs`; the first success ends it. The caller makes
 * one cheap probe when the pause is over instead of a full refresh.
 */
export const HOST_RETRY_MIN_MS = 4_000;
export const HOST_RETRY_MAX_MS = 30_000;

export function isHostUnavailable(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /host is not connected|timed out waiting for command result|HTTP 50[24]/i.test(text);
}

export class HostGate {
  private failures = 0;
  private until = 0;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** The machine did not answer last time: probe it before doing real work. */
  get down(): boolean {
    return this.failures > 0;
  }

  /** Still inside the pause: do nothing for this machine. */
  get paused(): boolean {
    return this.down && this.now() < this.until;
  }

  /** True only for the first failure in a row, so an offline machine is logged once. */
  fail(): boolean {
    this.failures += 1;
    this.until = this.now() + Math.min(HOST_RETRY_MAX_MS, HOST_RETRY_MIN_MS * 2 ** Math.min(this.failures - 1, 10));
    return this.failures === 1;
  }

  reset(): void {
    this.failures = 0;
    this.until = 0;
  }
}
