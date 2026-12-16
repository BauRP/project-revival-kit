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
  private flightGeneration = -1;
  private pendingRead:Promise<{entries:NativeInboundEntry[]}>|null=null;
  private wakeGeneration: number | null = null;
  private continuation:ReturnType<typeof setTimeout>|undefined;
  constructor(private readonly io: NativeInboundReplayIO) {}

  start(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.generation++;
    this.offset = 0;
    // Starting alone does not authorize replay. A new poll or explicit
    // arrival must request work for this generation.
  }

  stop(): void {
    this.enabled = false;
    this.cancelContinuation();
    this.wakeGeneration = null;
    this.generation++;
    this.offset = 0;
  }

  private cancelContinuation():void{
    if(this.continuation!==undefined)clearTimeout(this.continuation);
    this.continuation=undefined;
  }
  private continueSoon():void{
    if(!this.enabled||this.continuation!==undefined)return;
    const revision=this.generation;
    this.continuation=setTimeout(()=>{
      this.continuation=undefined;
      if(this.enabled&&revision===this.generation)
        void this.run().catch(()=>this.io.reportFailure());
    },50);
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
    if (this.flight) {
      if(this.flightGeneration!==this.generation)this.wakeGeneration=this.generation;
      return this.flight;
    }
    this.cancelContinuation();
    const generation = this.generation;
    let more=false;
    const drainGeneration = async (revision: number): Promise<void> => {
      const active = () => this.enabled && this.generation === revision;
      if (!active()) return;
      this.flightGeneration=revision;
      if (this.wakeGeneration === revision) this.wakeGeneration = null;
      more=false;
      more=await this.drain(active);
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
    this.flightGeneration=generation;
    this.flight = task;
    const finish=()=>{
      if(this.flight!==task)return;
      this.flight=null;
      this.flightGeneration=-1;
      // A wake during the second pass or a productive full budget must
      // not wait for the periodic poll. Yield between bounded flights.
      if(this.enabled&&(this.wakeGeneration===this.generation||more))this.continueSoon();
    };
    void task.then(finish,finish);
    return task;
  }

  /** Only the read may time out. Keep its actual bridge promise fenced
   * until settlement, discard late data and wake a fresh snapshot then.
   * Neither a commit nor a native acknowledgement is abandoned. */
  private async readPage():Promise<{entries:NativeInboundEntry[]}>{
    if(this.pendingRead)throw Error("Native inbox snapshot still pending");
    const deadline=performance.now()+5000;
    const read=this.io.pending(this.offset);
    this.pendingRead=read;
    let timedOut=false;
    let timer:ReturnType<typeof setTimeout>|undefined;
    const settled=()=>{
      if(this.pendingRead!==read)return;
      this.pendingRead=null;
      // The WebView may delay its timer callback until after the bridge
      // settles. Both timeout paths must retain a fresh recovery wake.
      if((timedOut||performance.now()>=deadline)&&this.enabled)
        void this.wake().catch(()=>this.io.reportFailure());
    };
    void read.then(settled,settled);
    try{
      return await Promise.race([
        read.then(page=>{
          if(performance.now()>=deadline)throw Error("Native inbox snapshot timed out");
          return page;
        }),
        new Promise<never>((_,reject)=>{
          timer=setTimeout(()=>{timedOut=true;reject(Error("Native inbox snapshot timed out"));},5000);
        }),
      ]);
    }finally{if(timer!==undefined)clearTimeout(timer);}
  }

  private async drain(active: () => boolean): Promise<boolean> {
      let stalledPages = 0, totalProgress=0;
      for (let batch = 0; batch < 32 && active(); batch++) {
        const { entries } = await this.readPage();
        if (!active()) return false;
        if (!Array.isArray(entries) || entries.length > 8)
          throw new Error("Invalid native inbox page");
        if (!entries.length) { this.offset = 0; return false; }
        let progressed = 0;
        let failed = 0;
        for (const entry of entries) {
          if (!active()) return false;
          try {
            if (!entry || typeof entry.id !== "string" || !/^[a-f0-9]{64}$/.test(entry.id) ||
                typeof entry.frame !== "string" || !entry.frame)
              throw new Error("Invalid native inbox entry");
            await this.io.commit(entry.frame);
            // If stopped during the commit, retain the native copy. It can
            // be replayed idempotently after restart, or cleared by a wipe.
            if (!active()) return false;
            await this.io.acknowledge(entry.id);
            if (!active()) return false;
            progressed++;
          } catch {
            if (!active()) return false;
            failed++;
            this.io.reportFailure();
          }
        }
        if (!active()) return false;
        // Successfully acknowledged rows shift toward the front. Failed
        // rows stay before the offset; they are revisited on the next scan.
        totalProgress+=progressed;
        this.offset += failed;
        if (entries.length < 8 || this.offset >= 4096) { this.offset = 0; return false; }
        // Cross several failed pages in one wake, without unbounded scans
        // during a global storage failure. The next poll resumes the offset.
        stalledPages = progressed ? 0 : stalledPages + 1;
        // Continue a productive flight beyond a damaged cluster; a wholly
        // failed flight still waits for a real wake.
        if (stalledPages >= 4) return totalProgress > 0;
      }
      return active()&&totalProgress>0;
  }
}
