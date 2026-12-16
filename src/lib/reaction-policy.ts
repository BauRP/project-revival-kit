/** Ignore older and equal-timestamp signed reactions. A repeated Tor retry
 * must not roll the visible state back or trigger another UI notification.
 */
export function shouldApplyRemoteReaction(previousAt: unknown, incomingAt: number): boolean {
  // Even with no previous row, a signed frame with NaN/negative/fractional
  // timestamp cannot become the authority for subsequent replay ordering.
  if (!Number.isSafeInteger(incomingAt) || incomingAt <= 0) return false;
  return typeof previousAt !== "number" ||
    (Number.isSafeInteger(previousAt) && incomingAt > previousAt);
}

/** Discard malformed legacy reaction values without losing valid reactions. */
export function normalizeLegacyReactions(value: unknown): Record<string, Record<string, string>> {
  const map: Record<string, Record<string, string>> = Object.create(null);
  if (!value || typeof value !== "object" || Array.isArray(value)) return map;
  for (const [id, actors] of Object.entries(value)) {
    if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id) ||
        !actors || typeof actors !== "object" || Array.isArray(actors)) continue;
    const clean: Record<string, string> = Object.create(null);
    for (const [actor, emoji] of Object.entries(actors)) {
      if (actor && actor.length <= 128 && !/[\u0000-\u001f\u007f]/.test(actor) &&
          typeof emoji === "string" && emoji.length > 0 && emoji.length <= 24)
        clean[actor] = emoji;
    }
    map[id] = clean;
  }
  return map;
}

/** Restart recovery must not replay another identity's or an already
 * acknowledged reaction. Revalidate each row after its indexed key is read.
 */
export function isRecoverableReactionRow(
  row: { chatKey?: unknown; messageId?: unknown; data?: Record<string, unknown> } | undefined,
  self: string,
): boolean {
  return !!row && typeof row.chatKey === "string" &&
    row.chatKey.startsWith("reaction::") &&
    typeof row.messageId === "string" && row.messageId.length > 0 &&
    row.messageId.length <= 128 && row.data?.reactorId === self &&
    row.data?.outboundPending === true;
}

/** A newly sealed reaction is allowed into the durable outbox only while
 * its immutable event ID, state and timestamp remain current.
 */
export function isCurrentReactionEnqueue(
  row: { chatKey: string; messageId: string; updatedAt: number;
    data: Record<string, unknown> } | undefined,
  peer: string, messageId: string, eventId: string,
  emoji: unknown, updatedAt: unknown,
): boolean {
  return !!row && row.chatKey === `reaction::${peer}` &&
    row.messageId === messageId && row.data?.outboundEventId === eventId &&
    row.data?.outboundPending === true && row.data?.emoji === emoji &&
    Number.isSafeInteger(updatedAt) && row.updatedAt === updatedAt;
}

/** A queued event can be sent only while its canonical durable reaction
 * still represents the latest local toggle. outboundPending may be false:
 * it means the sealed outbox owns the event, not that the peer ACKed it.
 */
export function isCurrentQueuedReaction(
  row: { key: string; chatKey: string; messageId: string; updatedAt: number;
    data: Record<string, unknown> }, peer: string, self: string, eventId: string,
): boolean {
  if (!self || !peer || self === peer || !eventId ||
      typeof row.messageId !== "string" || !row.messageId ||
      row.messageId.length > 128 || /[\u0000-\u001f\u007f]/.test(row.messageId)) return false;
  const emoji = row.data?.emoji;
  return row.chatKey === `reaction::${peer}` &&
    row.key === JSON.stringify(["reaction", peer, row.messageId, self]) &&
    row.data?.reactorId === self && row.data?.outboundEventId === eventId &&
    Number.isSafeInteger(row.updatedAt) && row.updatedAt > 0 &&
    (emoji === null || (typeof emoji === "string" && emoji.length > 0 && emoji.length <= 24));
}

/** Keep the visible map scoped to the current conversation and live messages.
 * A deleted, expired or unrelated parent cannot grant display of a reaction.
 */
export function visibleReactionActors(
  actors: Record<string, string>, message: { from?: unknown; to?: unknown } | undefined,
  peer: string, deleted: boolean, withinRetention: boolean,
): Record<string, string> | undefined {
  if (!message || deleted || !withinRetention || message.from === message.to ||
      (message.from !== peer && message.to !== peer) ||
      typeof message.from !== "string" || typeof message.to !== "string") return undefined;
  const visible: Record<string, string> = Object.create(null);
  for (const actor of [message.from, message.to]) {
    if (Object.prototype.hasOwnProperty.call(actors, actor)) visible[actor] = actors[actor];
  }
  return visible;
}

/** Transfer ownership from a local reaction intent to its encrypted outbox
 * row in the same write transaction. A completed handoff with no frame must
 * not regenerate an ACKed (or deliberately retired) event. */
export function planReactionHandoff(
  row: Parameters<typeof isCurrentQueuedReaction>[0] | undefined,
  peer: string, self: string, messageId: string, eventId: string,
  emoji: unknown, updatedAt: unknown,
  queued: { id: string; peer: string; kind: string } | undefined,
): "insert" | "reuse" | "complete" {
  if (!row || row.messageId !== messageId || row.updatedAt !== updatedAt ||
      row.data?.emoji !== emoji || !isCurrentQueuedReaction(row, peer, self, eventId) ||
      (row.data.outboundPending !== true && row.data.outboundPending !== false))
    throw new Error("Reaction intent no longer current");
  if (queued && (queued.id !== eventId || queued.peer !== peer || queued.kind !== "message_reaction"))
    throw new Error("Reaction dispatch ID collision");
  if (queued) return "reuse";
  return row.data.outboundPending ? "insert" : "complete";
}


/** Recover durable intents with bounded parallelism, without allowing one
 * failed record to prevent independent messages from reaching the outbox. */
export async function recoverReactionBatches<T>(
  keys: readonly T[], active: () => boolean,
  recover: (key: T) => Promise<boolean>, onError: () => void,
): Promise<number> {
  let next = 0, recovered = 0;
  const worker = async () => {
    while (active() && next < keys.length) {
      const key = keys[next++];
      try { if (await recover(key)) recovered++; }
      catch { onError(); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, keys.length) }, worker));
  return recovered;
}

/** Bounded cryptographic parent checks for reaction history. Preserve input
 * order; missing or unauthenticatable rows have no display authority. */
export async function authenticateReactionParentBatch<T>(
  rows: readonly (T | undefined)[],
  authenticate: (row: T) => Promise<T | undefined>,
): Promise<(T | undefined)[]> {
  const result: (T | undefined)[] = new Array(rows.length).fill(undefined);
  let next = 0;
  const worker = async () => {
    while (next < rows.length) {
      const index = next++;
      const row = rows[index];
      if (row === undefined) continue;
      try { result[index] = await authenticate(row); }
      catch { /* a damaged parent is not authorization to display reactions */ }
    }
  };
  await Promise.all(Array.from({length:Math.min(8,rows.length)},worker));
  return result;
}


/** Extract only a canonical conversation reaction key; indexed metadata
 * itself is not authority for an actor or a parent message. */
export function canonicalReactionKeyParts(key:unknown,chatId:string):[string,string]|undefined{
  if(typeof key!=="string")return undefined;
  let parts:unknown;
  try{parts=JSON.parse(key);}catch{return undefined;}
  if(!Array.isArray(parts)||parts.length!==4||parts[0]!=="reaction"||
      parts[1]!==chatId||JSON.stringify(parts)!==key)return undefined;
  const valid=(id:unknown):id is string=>typeof id==="string"&&id.length>0&&
    id.length<=128&&!/[\u0000-\u001f\u007f]/.test(id);
  return valid(parts[2])&&valid(parts[3])?[parts[2],parts[3]]:undefined;
}

/** An indexed canonical reaction key takes precedence over legacy UI data.
 * If its current record cannot be authenticated, suppress that actor only.
 * Do not use untrusted row metadata to erase a different actor's reaction. */
export function hydrateCanonicalReaction(
  map: Record<string, Record<string,string>>, chatId: string, key: unknown,
  row: {key:string;chatKey:string;messageId:string;updatedAt:number;data:Record<string,unknown>} | undefined,
): void {
  const parts=canonicalReactionKeyParts(key,chatId);
  if(!parts)return;
  const [messageId,actor]=parts;
  const prior = Object.prototype.hasOwnProperty.call(map,messageId) ? map[messageId] : undefined;
  if (prior && Object.prototype.hasOwnProperty.call(prior,actor)) delete prior[actor];
  if (!row || row.key !== key || row.chatKey !== "reaction::"+chatId ||
      row.messageId !== messageId || row.data?.reactorId !== actor ||
      !Number.isSafeInteger(row.updatedAt) || row.updatedAt <= 0) return;
  const emoji = row.data?.emoji;
  if (typeof emoji !== "string" || emoji.length === 0 || emoji.length > 24) return;
  const actors = prior ?? Object.create(null) as Record<string,string>;
  Object.defineProperty(actors,actor,{value:emoji,writable:true,enumerable:true,configurable:true});
  Object.defineProperty(map,messageId,{value:actors,writable:true,enumerable:true,configurable:true});
}

/** Bound retained keys to one page; new intents behind the cursor are
 * picked up on the next wake. Workers re-read current rows. */
export async function recoverPagedReactionIntents(
  readPage:(after:string)=>Promise<readonly string[]>,
  active:()=>boolean,recover:(key:string,current:()=>boolean)=>Promise<boolean>,onError:()=>void,
  capture?:(key:string)=>{active:()=>boolean;release:()=>void}|undefined,
):Promise<number>{
  const prefix='["reaction",';
  let after=prefix,total=0;
  while(active()){
    const keys=await readPage(after);
    if(!active()||!keys.length)break;
    if(keys.length>128 || keys.some((key,i)=>typeof key!=="string" ||
      !key.startsWith(prefix) || key<=(i===0?after:keys[i-1])))
      throw new Error("Invalid reaction recovery page");
    after=keys[keys.length-1];
    // Capture the selected page before workers wait. A contact removal and
    // re-addition cannot grant a new lease to an old waiting key.
    const leases=keys.map(key=>capture?.(key));
    try{
      total+=await recoverReactionBatches(keys.map((key,index)=>({key,lease:leases[index]})),active,
        async({key,lease})=>{
          const current=()=>active()&&(!lease||lease.active());
          try{return current()&&await recover(key,current);}
          catch(error){if(current())throw error;return false;}
          finally{lease?.release();}
        },onError);
    }finally{for(const lease of leases)lease?.release();}
    if(keys.length<128)break;
  }
  return total;
}

/** One full hydration per open chat at a time. Changes during an old read
 * demand a fresh durable snapshot before any UI publication. Independent
 * chats are not serialized; no reaction content is retained after a flight. */
export class LatestReactionHydration<T>{
  private readonly flights=new Map<string,{revision:number;promise:Promise<T>}>();
  constructor(private readonly read:(peer:string)=>Promise<T>,
    private readonly publish:(peer:string,value:T)=>void){}
  request(peer:string):Promise<T>{
    const existing=this.flights.get(peer);
    if(existing){existing.revision++;return existing.promise;}
    const entry={revision:0,promise:undefined as unknown as Promise<T>};
    const task=Promise.resolve().then(async()=>{
      try{
        for(;;){
          const revision=entry.revision;
          let value:T;
          try{value=await this.read(peer);}
          catch(error){if(revision!==entry.revision)continue;throw error;}
          if(revision!==entry.revision)continue;
          // Release before notifying: a synchronous observer-triggered
          // request starts a new flight rather than being swallowed.
          if(this.flights.get(peer)===entry)this.flights.delete(peer);
          this.publish(peer,value);
          return value;
        }
      }finally{if(this.flights.get(peer)===entry)this.flights.delete(peer);}
    });
    entry.promise=task;this.flights.set(peer,entry);
    return task;
  }
}
