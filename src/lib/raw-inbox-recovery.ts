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
  async run(active: () => boolean): Promise<void> {
    if (!active()) return;
    const keys = await this.io.keys(this.after, 16);
    if (!active()) return;
    for (const id of keys) {
      if (!active()) return;
      try { await this.io.process(id, active); }
      catch { if (active()) this.io.report(); }
      if (!active()) return;
      this.after = id;
    }
    // A new earlier key or a failed row will be visited on the next sweep.
    if (keys.length < 16 && active()) this.after = undefined;
  }
}
