import { isMessageWithinRetention } from "./message-retention";
import type { StoredMessage } from "./dexie-db";

/** Local skips are not transport failures. In particular they must not
 * starve later control frames addressed to the same peer. */
export type OutboxAttemptOutcome = "sent" | "failed" | "skipped";
export const TOR_RETRY_MAX_MS = 5 * 60_000;
/** Normal retry deadlines are respected. A clock set far backwards can
 * otherwise strand an already persisted frame for days. Only plausible
 * timestamps from the existing bounded retry writer qualify for recovery. */
export function isTorRetryDue(row: {nextAttemptAt:number;updatedAt:number}, now:number):boolean {
  if(!Number.isSafeInteger(now)||now<0||!Number.isSafeInteger(row.nextAttemptAt)||row.nextAttemptAt<0)return false;
  if(row.nextAttemptAt<=now)return true;
  return row.nextAttemptAt-now>TOR_RETRY_MAX_MS &&
    Number.isSafeInteger(row.updatedAt)&&row.updatedAt>now &&
    row.nextAttemptAt>=row.updatedAt && row.nextAttemptAt-row.updatedAt<=TOR_RETRY_MAX_MS;
}
export function shouldStopPeerDrain(outcome: OutboxAttemptOutcome): boolean {
  return outcome === "failed";
}

export function textOutboxDisposition(
  message: StoredMessage | undefined,
  frame: { id: string; peer: string },
  self: string | null,
  deleted: boolean,
  now = Date.now(),
): "send" | "retire" | "defer" {
  if (deleted || !message) return "retire";
  // Do not destroy a pending frame while identity is still initializing,
  // or a conflicting row needs investigation. Never ship such a frame.
  if (!self || message.id !== frame.id || message.from !== self || message.to !== frame.peer)
    return "defer";
  if (message.status === "delivered" || message.status === "read") return "retire";
  if (!Number.isSafeInteger(now) || now < 0) return "defer";
  if (!isMessageWithinRetention(message, now)) {
    const deadline = message.deleteAt;
    return typeof deadline === "number" && Number.isSafeInteger(deadline) &&
      deadline > 0 && deadline <= now ? "retire" : "defer";
  }
  return message.status === "pending" || message.status === "sent" ? "send" : "defer";
}


export interface PeerRetryItem { id: string; createdAt: number }
function compareRetryItems(a: PeerRetryItem, b: PeerRetryItem): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Retain a bounded retry page plus one lookahead, with the same stable
 * chronological ordering as the existing retry window. The fallback page
 * supports wraparound when every remaining durable item precedes the cursor.
 * Only tiny metadata is retained, never sealed frames. */
export class PeerRetrySelection {
  private readonly first:PeerRetryItem[]=[];
  private readonly later:PeerRetryItem[]=[];
  private earliest:PeerRetryItem|undefined;
  constructor(private readonly previous?:PeerRetryItem){}
  offer(item:PeerRetryItem):void{
    const copy={id:item.id,createdAt:item.createdAt};
    if(!this.earliest||compareRetryItems(copy,this.earliest)<0)this.earliest=copy;
    const retain=(page:PeerRetryItem[])=>{
      const index=page.findIndex(other=>compareRetryItems(copy,other)<0);
      if(index<0){if(page.length<65)page.push(copy);}
      else {page.splice(index,0,copy);if(page.length>65)page.pop();}
    };
    if(!this.previous || compareRetryItems(copy,this.previous)>0){
      this.first.length=0;
      retain(this.later);
    }else if(!this.later.length)retain(this.first);
  }
  get oldest():PeerRetryItem|undefined{
    return this.earliest;
  }
  items():readonly PeerRetryItem[]{
    return this.later.length?this.later:this.first;
  }
}

/** Bounded fairness cursor only, not a second queue. Every attempt still
 * rereads the durable row and uses the authoritative per-frame send gate. */
export class PeerRetryWindow {
  private readonly cursors = new Map<string, PeerRetryItem>();
  private generation=0;
  clear(): void { this.generation++;this.cursors.clear(); }
  select(peer:string):PeerRetrySelection{
    return new PeerRetrySelection(this.cursors.get(peer));
  }
  async run(peer: string, queue: readonly PeerRetryItem[], active: () => boolean,
    attempt: (item: PeerRetryItem) => Promise<OutboxAttemptOutcome>,
    report: () => void): Promise<void> {
    const generation=this.generation;
    const current=()=>active()&&generation===this.generation;
    if (!current()) return;
    const sorted = [...queue].sort(compareRetryItems);
    const previous = this.cursors.get(peer);
    const start = previous ? sorted.findIndex(item => compareRetryItems(item, previous) > 0) : 0;
    const index = start < 0 ? 0 : start;
    let examined = 0, charged = 0;
    let last: PeerRetryItem | undefined;
    for (let i = index; i < sorted.length; i++) {
      if (!current()) return;
      const item = sorted[i];
      examined++;
      last = item;
      try {
        const outcome = await attempt(item);
        if (!current()) return;
        if (shouldStopPeerDrain(outcome)) {
          this.cursors.delete(peer);
          return; // genuine network failure: preserve normal peer backoff
        }
        if (outcome !== "skipped") charged++;
      } catch {
        if (!current()) return;
        // A failed local check/result write is not proof of a network
        // failure. Charge it conservatively but let other frames advance.
        charged++;
        report();
      }
      if (examined >= 64 || charged >= 16) {
        if (i + 1 < sorted.length && last) {
          this.cursors.delete(peer);
          this.cursors.set(peer, last);
          if (this.cursors.size > 1024) {
            const oldest = this.cursors.keys().next().value;
            if (oldest !== undefined) this.cursors.delete(oldest);
          }
        } else this.cursors.delete(peer);
        return;
      }
    }
    if (current()) this.cursors.delete(peer);
  }
}

/** Local bridge/socket refusal is not remote failure. Briefly defer only
 * that peer in this process, leaving durable retry time and attempts intact.
 * An epoch reset clears all hints; no second persistent queue. */
export class LocalOutboxAdmission {
  private readonly until=new Map<string,number>();
  allowed(peer:string,now:number):boolean{
    if(!Number.isFinite(now)||now<0)return false;
    const deadline=this.until.get(peer);
    if(deadline===undefined)return true;
    if(now<deadline)return false;
    this.until.delete(peer);
    return true;
  }
  defer(peer:string,now:number):void{
    if(!peer||!Number.isFinite(now)||now<0)return;
    this.until.delete(peer);
    this.until.set(peer,now+2_000);
    if(this.until.size>1024){
      const first=this.until.keys().next().value;
      if(first!==undefined)this.until.delete(first);
    }
  }
  clear():void{this.until.clear();}
}
