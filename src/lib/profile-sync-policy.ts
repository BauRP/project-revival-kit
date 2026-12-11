/** Local profile synchronization metadata. The signed profile payload and
 * recipient-side monotonic timestamps remain unchanged. */
export function chooseProfileQueueAction(
  pending: readonly { id: string; profileRevision?: number }[], revision: number,
): { reuseId?: string; retireIds: string[] } {
  if (!Number.isSafeInteger(revision) || revision <= 0)
    throw new Error("Invalid local profile revision");
  let newest: { id: string; profileRevision?: number } | undefined;
  for (const row of pending) {
    const value = row.profileRevision;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= revision &&
        (!newest || value > newest.profileRevision!)) newest = row;
  }
  if (newest) {
    // Only an exact current revision authorizes compaction. An older
    // callback must not mutate a queue already owned by a newer revision.
    const retireIds = newest.profileRevision === revision
      ? pending.filter(row => row.id !== newest!.id &&
          (row.profileRevision === undefined ||
            (Number.isSafeInteger(row.profileRevision) && row.profileRevision! > 0 &&
             row.profileRevision! <= revision))).map(row => row.id)
      : [];
    return { reuseId: newest.id, retireIds };
  }
  return { retireIds: pending.map(row => row.id) };
}

/** Bounded reconnect suppression. A newer local revision is never delayed
 * by a previous revision's cooldown; errors can release only their own claim. */
export class ProfileReconnectGate {
  private readonly entries = new Map<string, { revision: number; at: number; token: symbol }>();
  begin(peer: string, revision: number, now: number): boolean {
    return this.claim(peer,revision,now)!==null;
  }
  /** A late failure may release only its own admission. */
  claim(peer:string,revision:number,now:number):{failed:()=>void}|null {
    if (!peer || !Number.isSafeInteger(revision) || revision <= 0 ||
        !Number.isSafeInteger(now) || now <= 0) return null;
    const prior = this.entries.get(peer);
    if (prior && (prior.revision > revision ||
        (prior.revision === revision && now >= prior.at && now - prior.at < 60_000))) return null;
    const token=Symbol("profile-admission");
    this.entries.delete(peer);
    this.entries.set(peer, { revision, at: now, token });
    if (this.entries.size > 1024) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return {failed:()=>{
      if(this.entries.get(peer)?.token===token)this.entries.delete(peer);
    }};
  }
  /** A verified new Tor session must not inherit a previous session cooldown. */
  reset(): void { this.entries.clear(); }
  forget(peer:string):void {this.entries.delete(peer);}
  failed(peer: string, revision: number): void {
    if (this.entries.get(peer)?.revision === revision) this.entries.delete(peer);
  }
}

/** An opaque profile frame may only be shipped for the current authenticated
 * local revision. Missing/corrupt/future state must not authorize disclosure. */
export function profileRetryDecision(queuedRevision: unknown, currentRevision: unknown):
  "send" | "replace" | "hold" {
  if (typeof currentRevision !== "number" || !Number.isSafeInteger(currentRevision) || currentRevision <= 0)
    return "hold";
  if (queuedRevision === undefined) return "replace";
  if (typeof queuedRevision !== "number" || !Number.isSafeInteger(queuedRevision) || queuedRevision <= 0 ||
      queuedRevision > currentRevision) return "hold";
  return queuedRevision === currentRevision ? "send" : "replace";
}


/** A local profile read may migrate legacy plaintext. Serialize that
 * read with edits and restore, not just the writes. A failed operation
 * never poisons future reads or updates. */
export class LocalProfileOperations {
  private tail:Promise<void>=Promise.resolve();
  run<T>(work:()=>Promise<T>):Promise<T>{
    const result=this.tail.then(work,work);
    this.tail=result.then(()=>undefined,()=>undefined);
    return result;
  }
}

type ProfileRevision = { userId: string; updatedAt: number };
type PendingBroadcast<T> = {
  value: T;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
};

/** At most one full contact-list pass plus one coalesced pending revision.
 * Callers awaiting the pending pass share its result. Existing peer-specific
 * authorization and durable dispatch remain the responsibility of publish. */
export class ProfileBroadcastQueue<T extends ProfileRevision> {
  private pending: PendingBroadcast<T> | undefined;
  private current: PendingBroadcast<T> | undefined;
  private running = false;
  private owner: string | undefined;
  constructor(private readonly publish: (value: T) => Promise<void>) {}
  run(value: T): Promise<void> {
    if (!value.userId || !Number.isSafeInteger(value.updatedAt) || value.updatedAt <= 0)
      return Promise.reject(new Error("Invalid profile broadcast revision"));
    if (this.running && this.owner !== value.userId)
      return Promise.reject(new Error("Profile broadcast owner changed"));
    if (this.pending) {
      if (value.updatedAt > this.pending.value.updatedAt) this.pending.value = value;
      return this.pending.promise;
    }
    // An identical or older revision is already covered by the active pass.
    // Share its outcome; do not queue another complete contact scan.
    if (this.current && value.updatedAt <= this.current.value.updatedAt)
      return this.current.promise;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    this.pending = { value, promise, resolve, reject };
    if (!this.running) {
      this.running = true;
      this.owner = value.userId;
      void this.drain();
    }
    return promise;
  }
  private async drain(): Promise<void> {
    try {
      while (this.pending) {
        const batch = this.pending;
        this.pending = undefined;
        this.current = batch;
        try {
          await this.publish(batch.value);
          batch.resolve();
        } catch (error) { batch.reject(error); }
        finally { this.current = undefined; }
      }
    } finally {
      this.running = false;
      this.owner = undefined;
    }
  }
}

/** Unlike fixed groups of four, a slow peer occupies just one worker.
 * Independent authorized contacts continue to receive the latest revision. */
export async function publishProfilePeers(
  peers: readonly string[], publish: (peer: string) => Promise<void>,
  active: () => boolean = () => true,
): Promise<number> {
  let next = 0, failed = 0;
  const worker = async () => {
    while (active() && next < peers.length) {
      const peer = peers[next++];
      try { await publish(peer); }
      catch { failed++; }
    }
  };
  await Promise.all(Array.from({length:Math.min(4, peers.length)},worker));
  return failed;
}

/** Recover a committed local profile once on each verified readiness epoch,
 * including a restart before its initial broadcast reached the outbox.
 * Coalesce status updates; cancel an old scan when transport is revoked. */
export function createProfileRecovery(
  recover: (owner: string, active: () => boolean) => Promise<void>,
  onError: () => void,
) {
  let owner: string | null = null;
  let generation = 0;
  let running = false;
  let pending = false;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const cancelRetry = () => {
    if (retry !== undefined) clearTimeout(retry);
    retry = undefined;
  };
  const drain = async () => {
    if (running) return;
    running = true;
    try {
      while (pending && owner !== null) {
        pending = false;
        const expected = owner;
        const revision = generation;
        const active = () => owner === expected && generation === revision;
        try {
          await recover(expected, active);
          if (active()) { failures = 0; cancelRetry(); }
        } catch {
          if (active()) {
            onError();
            // Coalesced requests during the failed pass are covered by its
            // scheduled retry. Do not bypass backoff on a busy database.
            pending = false;
            // Retry only unsuccessful passes, not every successful status
            // event. Re-read the durable current profile on each pass.
            const delay = Math.min(300_000, 5_000 * 2 ** Math.min(failures++, 6));
            cancelRetry();
            retry = setTimeout(() => {
              retry = undefined;
              if (!active()) return;
              pending = true;
              void drain();
            }, delay);
          }
        }
      }
    } finally { running = false; }
  };
  const setReady = (readyOwner: string | null) => {
    if (owner === readyOwner) return;
    owner = readyOwner;
    generation++;
    cancelRetry();
    failures = 0;
    pending = owner !== null;
    if (pending) void drain();
  };
  // An edit/reconnect publication can fail after the readiness pass already
  // succeeded. Request a new durable scan without manufacturing a reconnect
  // or interrupting an existing backoff. Foreign/offline requests are ignored.
  const requestRetry = (expectedOwner: string) => {
    if (owner === null || owner !== expectedOwner || retry !== undefined) return;
    pending = true;
    void drain();
  };
  return Object.assign(setReady, {
    requestRetry,
    requestCurrent() { if (owner !== null) requestRetry(owner); },
  });
}

/** Re-add must not revive a queued async operation captured before removal.
 * Track only live flights, not an ever-growing map of historical contacts. */
export class ProfileMembershipFlights {
  private readonly flights=new Map<string,Set<()=>void>>();
  capture(peer:string){
    let active=true;
    const revoke=()=>{active=false;};
    let set=this.flights.get(peer);
    if(!set){set=new Set();this.flights.set(peer,set);}
    const owned=set;
    owned.add(revoke);
    return {
      active:()=>active,
      release:()=>{
        active=false;owned.delete(revoke);
        if(!owned.size && this.flights.get(peer)===owned)this.flights.delete(peer);
      },
    };
  }
  invalidate(peer:string):void{
    const set=this.flights.get(peer);
    if(!set)return;
    this.flights.delete(peer);
    for(const revoke of set)revoke();
    set.clear();
  }
}

/** Capture the entire selected contact set before workers wait behind a slow peer.
 * Re-addition never reauthorizes an older pass; the new membership wakes recovery. */
export async function publishProfileMembershipPass(
  peers:readonly string[],membership:ProfileMembershipFlights,
  publish:(peer:string,active:()=>boolean)=>Promise<void>,active:()=>boolean,
):Promise<number>{
  const flights=new Map([...new Set(peers)].map(peer=>[peer,membership.capture(peer)]));
  try{
    return await publishProfilePeers([...flights.keys()],async peer=>{
      const flight=flights.get(peer)!;
      const permitted=()=>active()&&flight.active();
      if(!permitted())return;
      try{await publish(peer,permitted);}
      catch(error){if(permitted())throw error;}
      finally{flight.release();}
    },active);
  }finally{for(const flight of flights.values())flight.release();}
}

/** Reconnect callbacks are hints owned by the session that emitted them.
 * Capture before the first async read; a new ready epoch or membership
 * change revokes old callbacks even if the same peer is added again. */
export class ReconnectPublicationScope {
  private generation=0;
  private owner:string|null=null;
  constructor(private readonly membership:ProfileMembershipFlights){}
  setReady(owner:string|null):void{
    this.owner=owner;
    this.generation++;
  }
  capture(peer:string){
    const revision=this.generation,owner=this.owner;
    const flight=this.membership.capture(peer);
    return {owner,active:()=>owner!==null&&this.generation===revision&&flight.active(),
      release:flight.release};
  }
}

/** Repair the derived chat summary from the latest authenticated profile.
 * Only peer IDs/timers are retained, never a stale profile or avatar.
 * External successful hydration/removal cancels the retry. */
export class ProfileHydrationRetry {
  private readonly entries=new Map<string,{attempts:number;timer?:ReturnType<typeof setTimeout>}>();
  constructor(private readonly recover:(peer:string)=>Promise<void>){}
  failed(peer:string):void{
    let entry=this.entries.get(peer);
    if(entry?.timer!==undefined)return;
    if(!entry){
      if(this.entries.size>=128)return;
      entry={attempts:0};this.entries.set(peer,entry);
    }
    if(entry.attempts>=6){this.entries.delete(peer);return;}
    const owned=entry;
    const delay=Math.min(60_000,5_000*2**entry.attempts++);
    entry.timer=setTimeout(()=>{
      if(this.entries.get(peer)!==owned)return;
      owned.timer=undefined;
      void this.recover(peer).catch(()=>{});
    },delay);
  }
  forget(peer:string):void{
    const entry=this.entries.get(peer);
    if(entry?.timer!==undefined)clearTimeout(entry.timer);
    this.entries.delete(peer);
  }
}
