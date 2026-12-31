/**
 * Collects "a thread went idle" events into one pass over the waiting copies.
 * Events that arrive while a pass runs start one more pass after it, so none is lost.
 * `null` means every project (the scheduled check, or an event without a project).
 */
export class LandSweep {
  private projects = new Set<string>();
  private all = false;
  private reason = '';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly run: (projects: ReadonlySet<string> | null, reason: string) => Promise<void>;
  private readonly delayMs: number;

  constructor(run: (projects: ReadonlySet<string> | null, reason: string) => Promise<void>, delayMs = 3_000) {
    this.run = run;
    this.delayMs = delayMs;
  }

  request(reason: string, projectId: string | null | undefined): void {
    if (this.stopped) return;
    this.reason = reason;
    if (projectId) this.projects.add(projectId); else this.all = true;
    if (this.timer || this.running) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.delayMs);
    this.timer.unref?.();
  }

  /** Runs what was requested now; waits for the pass that is already running. */
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    while (this.running) await this.running;
    if (this.stopped || (!this.all && this.projects.size === 0)) return;
    const projects = this.all ? null : this.projects;
    this.projects = new Set();
    this.all = false;
    this.running = this.run(projects, this.reason).catch(() => undefined).finally(() => {
      this.running = null;
      if (this.all || this.projects.size) this.request(this.reason, this.all ? null : [...this.projects][0]);
    });
    await this.running;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
