/** Prevent overlapping large archives and restore/rotation races within the
 * current WebView. Reject a competing user operation instead of retaining
 * passwords or queued hundreds-of-megabyte snapshots in memory. */
export class BackupOperationGate {
  private flight: Promise<unknown> | null = null;
  private closed = false;

  run<T>(work: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Account deletion in progress"));
    if (this.flight) return Promise.reject(new Error("Another backup operation is running"));
    const task = Promise.resolve().then(() => {
      if (this.closed) throw new Error("Account deletion in progress");
      return work();
    });
    this.flight = task;
    void task.finally(() => {
      if (this.flight === task) this.flight = null;
    }).catch(() => undefined);
    return task;
  }

  /** Let an admitted operation finish; never close DB while restore commits.
   * A stalled operation aborts deletion, rather than allowing concurrent wipe. */
  async closeAndWait(timeoutMs = 30_000): Promise<void> {
    this.closed = true;
    const flight = this.flight;
    if (!flight) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        flight.then(() => undefined, () => undefined),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Backup operation still running; account deletion paused")), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
export const backupOperationGate = new BackupOperationGate();
