/** A shutdown may not erase data while an earlier transport startup is
 * still recovering the encrypted inbox or opening the native service. */
export async function waitForTransportTasks(
  tasks: readonly Promise<unknown>[], timeoutMs = 30_000,
): Promise<void> {
  if (!tasks.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(tasks).then(() => undefined),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Transport still busy; shutdown paused")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class TransportStartup {
  private revision = 0;
  private flight: Promise<string> | null = null;

  run(work: (active: () => boolean) => Promise<string>): Promise<string> {
    if (this.flight) return this.flight;
    const revision = ++this.revision;
    const active = () => this.revision === revision;
    const task = Promise.resolve().then(() => {
      if (!active()) throw new Error("Tor startup cancelled");
      return work(active);
    }).then(result => {
      if (!active()) throw new Error("Tor startup cancelled");
      return result;
    });
    this.flight = task;
    void task.finally(() => {
      if (this.flight === task) this.flight = null;
    }).catch(() => undefined);
    return task;
  }

  cancel(): void { this.revision++; }
  waitForIdle(timeoutMs = 30_000): Promise<void> {
    return waitForTransportTasks(this.flight ? [this.flight] : [], timeoutMs);
  }
}

/** Lightweight revocation of asynchronous connection observations. A native
 * response begun before stop must not restore a stale online indicator. */
export class TransportObservationEpoch {
  private revision = 0;
  capture(): () => boolean {
    const revision = this.revision;
    return () => revision === this.revision;
  }
  invalidate(): void { this.revision++; }
}
