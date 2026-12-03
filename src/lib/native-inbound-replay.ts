/** Native inbox replay is single-flight and owned by the current transport
 * generation. Stop invalidates an outstanding page, not just its timer.
 * Native removal is authorized only after the application commit resolves. */
export interface NativeInboundEntry { id: string; frame: string }
export interface NativeInboundReplayIO {
  pending(offset: number): Promise<{ entries: NativeInboundEntry[] }>;
  commit(frame: string): Promise<unknown>;
  acknowledge(id: string): Promise<void>;
  reportFailure(): void;
}

export class NativeInboundReplay {
  private enabled = false;
  private generation = 0;
  private offset = 0;
  private flight: Promise<void> | null = null;
  private wakeGeneration: number | null = null;
  constructor(private readonly io: NativeInboundReplayIO) {}

  start(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.generation++;
    this.offset = 0;
  }

  stop(): void {
    this.enabled = false;
    this.wakeGeneration = null;
    this.generation++;
    this.offset = 0;
  }

  /** Wait for a previously started commit before removing its database.
   * Reject a stuck bridge instead of allowing destructive work to race it. */
  async waitForIdle(timeoutMs = 30_000): Promise<void> {
    const flight = this.flight;
    if (!flight) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        flight.catch(() => undefined),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Native inbox is still processing; account deletion paused")), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Native arrival/foreground events are not lost behind an existing flight. */
  wake(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (this.flight) this.wakeGeneration = this.generation;
    return this.run();
  }

  run(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (this.flight) return this.flight;
    const generation = this.generation;
    const drainGeneration = async (revision: number): Promise<void> => {
      const active = () => this.enabled && this.generation === revision;
      if (!active()) return;
      if (this.wakeGeneration === revision) this.wakeGeneration = null;
      await this.drain(active);
    };
    const task = Promise.resolve().then(async () => {
      // A fresh explicit wake after stop/start may follow the invalidated
      // pass, but never overlap it or revive its old generation. Keep both
      // passes inside the tracked flight used by account deletion.
      let firstFailed = false;
      let firstError: unknown;
      try { await drainGeneration(generation); }
      catch (error) { firstFailed = true; firstError = error; }
      if (this.enabled && this.wakeGeneration === this.generation) {
        // A bridge read can fail just as a new arrival or a new transport
        // generation requests replay. Do not lose that wake on rejection.
        if (firstFailed && this.generation === generation) this.io.reportFailure();
        await drainGeneration(this.generation);
      } else if (firstFailed) {
        throw firstError;
      }
    });
    this.flight = task;
    void task.finally(() => { if (this.flight === task) this.flight = null; }).catch(() => undefined);
    return task;
  }

  private async drain(active: () => boolean): Promise<void> {
      let stalledPages = 0;
      for (let batch = 0; batch < 32 && active(); batch++) {
        const { entries } = await this.io.pending(this.offset);
        if (!active()) break;
        if (!Array.isArray(entries) || entries.length > 8)
          throw new Error("Invalid native inbox page");
        if (!entries.length) { this.offset = 0; break; }
        let progressed = 0;
        let failed = 0;
        for (const entry of entries) {
          if (!active()) return;
          try {
            if (!entry || typeof entry.id !== "string" || !/^[a-f0-9]{64}$/.test(entry.id) ||
                typeof entry.frame !== "string" || !entry.frame)
              throw new Error("Invalid native inbox entry");
            await this.io.commit(entry.frame);
            // If stopped during the commit, retain the native copy. It can
            // be replayed idempotently after restart, or cleared by a wipe.
            if (!active()) return;
            await this.io.acknowledge(entry.id);
            if (!active()) return;
            progressed++;
          } catch {
            if (!active()) return;
            failed++;
            this.io.reportFailure();
          }
        }
        if (!active()) return;
        // Successfully acknowledged rows shift toward the front. Failed
        // rows stay before the offset; they are revisited on the next scan.
        this.offset += failed;
        if (entries.length < 8 || this.offset >= 4096) { this.offset = 0; break; }
        // Cross several failed pages in one wake, without unbounded scans
        // during a global storage failure. The next poll resumes the offset.
        stalledPages = progressed ? 0 : stalledPages + 1;
        if (stalledPages >= 4) break;
      }
  }
}
