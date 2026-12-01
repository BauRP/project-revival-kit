/** Track only maintenance work admitted through this gate. Account deletion
 * closes admission permanently for the current WebView before awaiting it. */
export class LocalMaintenanceGate {
  private closed = false;
  private flights = new Map<string, Promise<void>>();

  run(key: string, task: () => Promise<unknown>): Promise<void> {
    if (this.closed) return Promise.resolve();
    const existing = this.flights.get(key);
    if (existing) return existing;
    const work = Promise.resolve().then(async () => {
      if (!this.closed) await task();
    });
    this.flights.set(key, work);
    const finish = () => {
      if (this.flights.get(key) === work) this.flights.delete(key);
    };
    void work.then(finish, finish);
    return work;
  }

  async closeAndWait(timeoutMs = 30_000): Promise<void> {
    this.closed = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.flights.values()]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Local maintenance did not stop; account deletion aborted")), timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  get isClosed(): boolean { return this.closed; }
}
