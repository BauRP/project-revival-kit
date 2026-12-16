/** Pure per-chat history protection policy, shared by UI and Tor validation. */
export function deniedByHistoryProtection(enabled: boolean, patch: Record<string, unknown>): boolean {
  return enabled && ("isEdited" in patch || "editedText" in patch || "deletedForEveryone" in patch);
}

/** Shared authority check for the UI, live delivery and portable archives.
 * Missing means no setting; malformed existing records never mean disabled. */
export function readHistoryProtectionAuthority(
  row: { key?: unknown; chatKey?: unknown; messageId?: unknown; updatedAt?: unknown; data?: unknown } | undefined,
  peer: string, scope: "local" | "remote",
): { enabled: boolean; updatedAt: number } | undefined {
  if (!row) return undefined;
  const data = row.data;
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("Invalid history protection authority");
  const state = data as Record<string, unknown>;
  if (row.key !== `history-protection::${scope}::${peer}` ||
      row.chatKey !== `history-protection-${scope}` || row.messageId !== peer ||
      typeof state.enabled !== "boolean" || typeof state.updatedAt !== "number" ||
      !Number.isSafeInteger(state.updatedAt) || state.updatedAt <= 0 ||
      row.updatedAt !== state.updatedAt)
    throw new Error("Invalid history protection authority");
  return { enabled: state.enabled, updatedAt: state.updatedAt };
}

/** Existing but corrupted per-chat protection must never silently become
 * "disabled" during an authenticated remote edit/delete delivery.
 * A missing record still means the user has not enabled protection.
 * Pin and non-destructive changes remain permitted.
 */
export function deniedByStoredHistoryProtection(
  record: { data?: unknown } | undefined,
  patch: Record<string, unknown>,
  peer?: string,
): boolean {
  if (!record) return false;
  if (peer !== undefined) {
    try { return deniedByHistoryProtection(
      readHistoryProtectionAuthority(record, peer, "local")!.enabled, patch); }
    catch { return deniedByHistoryProtection(true, patch); }
  }
  const data = record.data;
  const valid = !!data && typeof data === "object" && !Array.isArray(data) &&
    typeof (data as { enabled?: unknown }).enabled === "boolean" &&
    typeof (data as { updatedAt?: unknown }).updatedAt === "number" &&
    Number.isSafeInteger((data as { updatedAt: number }).updatedAt) &&
    (data as { updatedAt: number }).updatedAt > 0;
  return deniedByHistoryProtection(!valid || (data as { enabled: boolean }).enabled, patch);
}

/** An old toggle is no longer eligible for the durable Tor outbox after
 * another toggle has committed. Both timestamp and enabled flag must agree.
 */
export function isCurrentHistoryProtectionDispatch(
  row: { key?: string; chatKey: string; messageId: string; updatedAt: number;
    data: Record<string, unknown> } | undefined,
  peer: string, enabled: unknown, updatedAt: unknown,
): boolean {
  try {
    const state = readHistoryProtectionAuthority(row, peer, "local");
    return !!state && state.enabled === enabled && state.updatedAt === updatedAt;
  } catch { return false; }
}


/** The authoritative local choice, not the queued frame, controls retries.
 * Missing legacy metadata is never permission to ship an old toggle. */
export function historyProtectionRetryDecision(
  row: Parameters<typeof isCurrentHistoryProtectionDispatch>[0],
  peer: string, queued: { historyProtectionRevision?: number; historyProtectionEnabled?: boolean },
): { kind: "send" | "retire" | "hold" } |
   { kind: "replace"; enabled: boolean; updatedAt: number } {
  if (!row) return { kind: "retire" };
  const enabled = row.data?.enabled;
  const revision = row.data?.updatedAt;
  if (typeof enabled !== "boolean" || typeof revision !== "number" ||
      !isCurrentHistoryProtectionDispatch(row, peer, enabled, revision))
    return { kind: "hold" };
  if (queued.historyProtectionRevision === revision && queued.historyProtectionEnabled === enabled)
    return { kind: "send" };
  return { kind: "replace", enabled, updatedAt: revision };
}

export function chooseHistoryProtectionQueueAction(
  pending: readonly { id: string; historyProtectionRevision?: number; historyProtectionEnabled?: boolean }[],
  enabled: boolean, revision: number,
): { reuseId?: string; retireIds: string[] } {
  const current = pending.find(row =>
    row.historyProtectionRevision === revision && row.historyProtectionEnabled === enabled);
  return { ...(current ? { reuseId: current.id } : {}),
    retireIds: pending.filter(row => row.id !== current?.id).map(row => row.id) };
}

/** Recover local toggles that committed before their signed outbox frame.
 * Invalid records are isolated and never converted to a disabling toggle.
 * A stop/reconnect prevents admission of further records from the old scan. */
export async function recoverHistoryProtectionPage(
  rows: readonly {key?:unknown;chatKey?:unknown;messageId?:unknown;updatedAt?:unknown;data?:unknown}[],
  self: string,
  validPeer: (peer:string)=>boolean,
  publish: (peer:string,state:{enabled:boolean;updatedAt:number},current:()=>boolean)=>Promise<void>,
  active: ()=>boolean,
  concurrency=1,
  capture?:(peer:string)=>{active:()=>boolean;release:()=>void},
): Promise<number> {
  if(!Number.isSafeInteger(concurrency)||concurrency<1||concurrency>4)
    throw new Error("Invalid history recovery concurrency");
  let failed=0,next=0;
  // Capture every selected peer before workers can wait behind other peers.
  const leases=rows.map(row=>active()&&capture&&typeof row.messageId==="string"&&
    row.messageId!==self&&validPeer(row.messageId)?capture(row.messageId):undefined);
  const worker=async()=>{
    while(active() && next<rows.length){
      const index=next++,row=rows[index],lease=leases[index];
      const current=()=>active()&&(!lease||lease.active());
      try {
      const peer=row.messageId;
      if (typeof peer!=="string" || peer===self || !validPeer(peer)) throw new Error("Invalid recovery peer");
      const state=readHistoryProtectionAuthority(row,peer,"local");
      if (!state) throw new Error("Missing recovery state");
      if (current()) await publish(peer,state,current);
      } catch { failed++; }
      finally{lease?.release();}
    }
  };
  try{await Promise.all(Array.from({length:Math.min(concurrency,rows.length)},worker));}
  finally{for(const lease of leases)lease?.release();}
  return failed;
}

/** One durable read lane per visible chat. A wake invalidates an in-flight
 * result; unmount revokes that lane even if the same peer is opened again. */
export class VisibleHistoryProtection<T> {
  private readonly lanes=new Map<string,{listeners:Set<(state:T)=>void>;dirty:boolean;running:boolean;retryDelay:number;retry?:ReturnType<typeof setTimeout>}>();
  constructor(private readonly read:(peer:string)=>Promise<T>,private readonly onError:()=>void){}
  subscribe(peer:string,callback:(state:T)=>void):()=>void{
    let lane=this.lanes.get(peer);
    if(!lane){lane={listeners:new Set(),dirty:false,running:false,retryDelay:1000};this.lanes.set(peer,lane);}
    const owned=lane;
    const listener=(state:T)=>callback(state);
    owned.listeners.add(listener);
    this.refresh(peer);
    return ()=>{
      owned.listeners.delete(listener);
      if(!owned.listeners.size&&this.lanes.get(peer)===owned){
        if(owned.retry!==undefined)clearTimeout(owned.retry);
        this.lanes.delete(peer);
      }
    };
  }
  refresh(peer:string):void{
    const lane=this.lanes.get(peer);
    if(!lane)return;
    if(lane.retry!==undefined){clearTimeout(lane.retry);lane.retry=undefined;}
    lane.dirty=true;
    if(lane.running)return;
    lane.running=true;
    void (async()=>{
      try{
        while(this.lanes.get(peer)===lane&&lane.dirty){
          lane.dirty=false;
          try{
            const state=await this.read(peer);
            if(this.lanes.get(peer)!==lane||lane.dirty)continue;
            lane.retryDelay=1000;
            for(const listener of [...lane.listeners]){
              if(this.lanes.get(peer)!==lane||lane.dirty)break;
              if(lane.listeners.has(listener))try{listener(state);}catch{this.onError();}
            }
          }catch{
            if(this.lanes.get(peer)===lane&&!lane.dirty){
              this.onError();
              lane.retry=setTimeout(()=>{
                lane.retry=undefined;
                if(this.lanes.get(peer)===lane)this.refresh(peer);
              },lane.retryDelay);
              lane.retryDelay=Math.min(30000,lane.retryDelay*2);
            }
          }
        }
      }finally{lane.running=false;}
    })();
  }
  refreshAll():void{for(const peer of this.lanes.keys())this.refresh(peer);}
}


/** Admit the reconnect cooldown only inside the serialized publisher, after
 * current permission and the exact durable choice are verified. A skipped
 * publication must not suppress a subsequent explicit unblock recovery. */
export async function publishCurrentHistoryChoice(
  expected:{enabled:boolean;updatedAt:number},active:()=>boolean,
  allowed:()=>Promise<boolean>,read:()=>Promise<{enabled:boolean;updatedAt:number}>,
  claim:(()=>{failed:()=>void}|null)|undefined,publish:()=>Promise<void>,
):Promise<boolean>{
  if(!active()||!await allowed()||!active())return false;
  const current=await read();
  if(!active()||current.enabled!==expected.enabled||current.updatedAt!==expected.updatedAt||
      !await allowed()||!active())return false;
  const owned=claim?.();
  if(claim&&!owned)return false;
  try{
    await publish();
    return true;
  }catch(error){
    owned?.failed();
    throw error;
  }
}
