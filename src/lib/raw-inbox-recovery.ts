/** Recovery cursor for the existing encrypted Dexie inbox. No new store,
 * ACK authority or message copy. A failed row remains durable for the
 * next sweep; a healthy later row can advance without a process restart. */
export class RawInboxRecovery {
  private after: string | undefined;
  private generation=0;
  constructor(private readonly io: {
    keys(after: string | undefined, limit: number): Promise<string[]>;
    process(id: string, active: () => boolean): Promise<void>;
    report(): void;
  }) {}
  reset(): void { this.generation++;this.after = undefined; }
  async run(active: () => boolean): Promise<boolean> {
    const generation=this.generation;
    const current=()=>active()&&generation===this.generation;
    if (!current()) return false;
    const after=this.after;
    const keys = await this.io.keys(after, 16);
    if (!current()) return false;
    // Cursor authority belongs to this recovery generation, never a late
    // read from before a stop/reset. Reject non-advancing pages without
    // touching any durable row.
    if(keys.length>16||keys.some((id,i)=>typeof id!=="string"||
      (i>0?id<=keys[i-1]:after!==undefined&&id<=after)))
      throw new Error("Invalid encrypted inbox recovery page");
    let progressed=0;
    for (const id of keys) {
      if (!current()) return false;
      try { await this.io.process(id, current); progressed++; }
      catch { if (current()) this.io.report(); }
      if (!current()) return false;
      this.after = id;
    }
    // A new earlier key or a failed row will be visited on the next sweep.
    if (keys.length < 16 && current()) this.after = undefined;
    return current()&&keys.length===16&&progressed>0;
  }
}
