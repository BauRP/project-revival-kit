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

  get busy(): boolean { return this.flight !== null; }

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

/** Coalesce probes for the same peer in the same live observation epoch.
 * Keep old flights until settlement, but never join one revoked by stop or
 * reconnect. Capacity rejection is not evidence that a peer is offline. */
export class PeerProbeFlights {
  private readonly flights = new Map<string,{active:()=>boolean; task:Promise<boolean>}>();
  constructor(private readonly limit=16) {
    if(!Number.isSafeInteger(limit)||limit<1||limit>32)throw new Error("Invalid probe capacity");
  }
  run(peer:string,active:()=>boolean,work:()=>Promise<boolean>):Promise<boolean>{
    if(!active())return Promise.resolve(false);
    const existing=this.flights.get(peer);
    if(existing)return existing.active()?existing.task:Promise.resolve(false);
    if(this.flights.size>=this.limit)return Promise.resolve(false);
    const task=Promise.resolve().then(()=>active()?work():false).then(result=>active()&&result);
    this.flights.set(peer,{active,task});
    const release=()=>{if(this.flights.get(peer)?.task===task)this.flights.delete(peer);};
    void task.then(release,release);
    return task;
  }
}

/** Only recover a confirmed missing native service while the existing
 * workspace wants transport. Never restart a manually stopped service,
 * restart from an unreadable status, or fight Android background limits. */
export class ForegroundTorRestart {
  private enabled = false;
  private firstMissing: number | null = null;
  private nextAttempt = 0;
  private attempts = 0;
  enable(): void { this.enabled = true; }
  disable(): void { this.enabled = false; this.healthy(); }
  healthy(): void { this.firstMissing=null; this.nextAttempt=0; this.attempts=0; }
  observe(missing: boolean, foreground: boolean, busy: boolean, now: number): boolean {
    if (!this.enabled || !missing || !foreground || busy || !Number.isFinite(now) || now<0) {
      this.firstMissing=null; return false;
    }
    if (this.firstMissing===null || now<this.firstMissing) { this.firstMissing=now; return false; }
    if (now-this.firstMissing<5000 || now<this.nextAttempt) return false;
    this.nextAttempt=now+Math.min(300000,30000*2**Math.min(this.attempts++,4));
    this.firstMissing=null;
    return true;
  }
}

/** Track startup recovery initiated outside TransportStartup as well as
 * explicit recovery callers. Invalidation closes the old generation before
 * any asynchronous destructive shutdown stage can begin. */
export class TransportRecoveryTasks {
  private generation=0;
  private readonly flights=new Set<Promise<unknown>>();
  run<T>(work:(active:()=>boolean)=>Promise<T>, permitted:()=>boolean, cancelled:T):Promise<T> {
    if(!permitted())return Promise.resolve(cancelled);
    const generation=this.generation;
    const active=()=>generation===this.generation && permitted();
    const task=Promise.resolve().then(()=>active()?work(active):cancelled);
    this.flights.add(task);
    const finish=()=>{this.flights.delete(task);};
    void task.then(finish,finish);
    return task;
  }
  invalidate():void {this.generation++;}
  get activeFlights():Promise<unknown>[] {return [...this.flights];}
  waitForIdle(timeoutMs=30000):Promise<void>{return waitForTransportTasks(this.activeFlights,timeoutMs);}
}

/** Online is a wake hint, never proof that Tor is ready or a peer delivered
 * anything. An alive hidden WebView may resume work, without starting a
 * missing service from the background. Remove all listeners at shutdown. */
export function watchTransportResume(
  doc: EventTarget & {readonly hidden:boolean}, page: EventTarget,
  wake:(reason:"foreground"|"network")=>void,
):()=>void {
  const foreground=()=>{if(!doc.hidden)wake("foreground");};
  const online=()=>wake("network");
  doc.addEventListener("visibilitychange",foreground);
  page.addEventListener("pageshow",foreground);
  page.addEventListener("online",online);
  return ()=>{
    doc.removeEventListener("visibilitychange",foreground);
    page.removeEventListener("pageshow",foreground);
    page.removeEventListener("online",online);
  };
}
