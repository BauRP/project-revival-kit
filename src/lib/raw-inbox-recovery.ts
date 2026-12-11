/** Recovery cursor for the existing encrypted Dexie inbox. No new store,
 * ACK authority or message copy. A failed row remains durable for the
 * next sweep; a healthy later row can advance without a process restart. */
export class RawInboxRecovery {
  private after: string | undefined;
  constructor(private readonly io: {
    keys(after: string | undefined, limit: number): Promise<string[]>;
    process(id: string, active: () => boolean): Promise<void>;
    report(): void;
  }) {}
  reset(): void { this.after = undefined; }
  async run(active: () => boolean): Promise<boolean> {
    if (!active()) return false;
    const keys = await this.io.keys(this.after, 16);
    if (!active()) return false;
    let progressed=0;
    for (const id of keys) {
      if (!active()) return false;
      try { await this.io.process(id, active); progressed++; }
      catch { if (active()) this.io.report(); }
      if (!active()) return false;
      this.after = id;
    }
    // A new earlier key or a failed row will be visited on the next sweep.
    if (keys.length < 16 && active()) this.after = undefined;
    return active()&&keys.length===16&&progressed>0;
  }
}
