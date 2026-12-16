import { readLegacyReactions } from "./legacy-reaction-migration";
import { dxdb, type LifecycleRecord, type StoredMessage } from "./dexie-db";
import { onionRegisterIncomingListener, onionSendDispatch, onionRecoverReactionDispatch, ensureLocalIdentity } from "./onion-engine";
import { isValidOnion } from "./onion-id";
import { subscribePrivacyChanges } from "./privacy-change-signal";
import { subscribeContactMembershipChanges } from "./contact-membership-policy";
import { ProfileMembershipFlights } from "./profile-sync-policy";
import { getChatPreferences, chatAllowsOutbound } from "./chat-preferences";
import { removedContactKey, hasStoredContactRevocation } from "./contact-removal-policy";
import { deletedMessageKey, isDeletedMessageRecord } from "./message-deletion-policy";
import { canReactToVisibleMessage, hasReactionDeletionMarker } from "./reaction-deletion-policy";
import { isRecoverableReactionRow, visibleReactionActors, recoverPagedReactionIntents, authenticateReactionParentBatch, hydrateCanonicalReaction, canonicalReactionKeyParts, LatestReactionHydration } from "./reaction-policy";
import { isMessageWithinRetention } from "./message-retention";
import { isValidDispatchId } from "./dispatch-commit";
import { openStoredReaction, prepareStoredReaction, sameReactionSnapshot, authenticateReactionParent, sameReactionParent } from "./protected-reaction";

/** Reactions are durable Dexie records, with tombstones for removals. */
export type ReactionMap = Record<string, Record<string, string>>;
const reactionChatKey = (peer: string) => `reaction::${peer}`;
export const reactionRecordKey = (peer: string, message: string, reactor: string) =>
  JSON.stringify(["reaction", peer, message, reactor]);

/** Rebuild the visible map from durable records (including older local data). */
export async function getReactions(chatId: string): Promise<ReactionMap> {
  const map = await readLegacyReactions(chatId);
  // Indexed keys discover candidates, not authority. Legacy entries also
  // contribute candidates even if a canonical row has damaged index metadata.
  const indexed=await dxdb.lifecycle.where("chatKey").equals(reactionChatKey(chatId)).primaryKeys();
  const known=new Set<string>();
  const ids=new Set(Object.keys(map));
  for(const key of indexed){
    const parts=canonicalReactionKeyParts(key,chatId);
    if(parts&&typeof key==="string"){ids.add(parts[0]);known.add(key);}
  }
  const visible:ReactionMap=Object.create(null);
  const candidates=[...ids];
  for(let start=0;start<candidates.length;start+=128){
    const batch=candidates.slice(start,start+128);
    const snapshots=await dxdb.messages.bulkGet(batch);
    const verified=await authenticateReactionParentBatch(snapshots,authenticateReactionParent);
    // Read only the canonical two participant keys. A corrupt indexed field
    // cannot hide a removal/tombstone and resurrect a legacy reaction.
    const keys:string[]=[];
    const byMessage=new Map<string,string[]>();
    for(const parent of verified){
      if(!parent||!visibleReactionActors({},parent,chatId,false,true))continue;
      const own=[parent.from,parent.to].map(actor=>reactionRecordKey(chatId,parent.id,actor))
        .filter(key=>canonicalReactionKeyParts(key,chatId)!==undefined);
      byMessage.set(parent.id,own);keys.push(...own);
    }
    const rows=await dxdb.lifecycle.bulkGet(keys);
    const opened=await authenticateReactionParentBatch(rows,openStoredReaction);
    await dxdb.transaction("r",[dxdb.messages,dxdb.lifecycle],async()=>{
      const [parents,tombstones,current]=await Promise.all([
        dxdb.messages.bulkGet(batch),
        dxdb.lifecycle.bulkGet(batch.map(deletedMessageKey)),
        dxdb.lifecycle.bulkGet(keys),
      ]);
      const positions=new Map(keys.map((key,index)=>[key,index]));
      for(let index=0;index<batch.length;index++){
        const id=batch[index],parent=parents[index],snapshot=verified[index];
        if(!snapshot||!sameReactionParent(snapshot,parent))continue;
        for(const key of byMessage.get(id)??[]){
          const at=positions.get(key)!;
          // Only absence in all observations permits legacy fallback.
          // A canonical row changed/deleted during crypto suppresses that
          // actor until a later hydration, never exposes the old emoji.
          if(known.has(key)||rows[at]!==undefined||current[at]!==undefined)
            hydrateCanonicalReaction(map,chatId,key,
              sameReactionSnapshot(rows[at],current[at])?opened[at]:undefined);
        }
        const actors=visibleReactionActors(map[id]??{},parent,chatId,
          hasReactionDeletionMarker(tombstones[index]),isMessageWithinRetention(parent));
        if(actors&&Object.keys(actors).length)visible[id]=actors;
      }
    });
  }
  return visible;
}

/** Monotonic local/remote timestamp to preserve rapid successive reaction changes. */
export function nextReactionUpdatedAt(previous: number, now: number): number {
  const validPrevious = Number.isSafeInteger(previous) && previous >= 0 ? previous : 0;
  if (validPrevious === Number.MAX_SAFE_INTEGER)
    throw new Error("Reaction timestamp overflow");
  if (!Number.isSafeInteger(now) || now <= 0)
    throw new Error("Invalid local reaction clock");
  return Math.max(now, validPrevious + 1);
}

/** Local user action; serialize read/modify/write inside one transaction. */
export async function toggleReaction(
  chatId: string, messageId: string, reactorId: string, emoji: string,
): Promise<ReactionMap> {
  if (typeof messageId !== "string" || !messageId ||
      typeof reactorId !== "string" || !reactorId ||
      typeof emoji !== "string" || !emoji || emoji.length > 24)
    throw new Error("Invalid reaction");
  const legacy = await readLegacyReactions(chatId);
  const key = reactionRecordKey(chatId,messageId,reactorId);
  let committed = false;
  for (let attempt = 0; attempt < 6 && !committed; attempt++) {
    const parentSnapshot=await authenticateReactionParent(await dxdb.messages.get(messageId));
    const snapshot = await dxdb.lifecycle.get(key);
    const opened = snapshot ? await openStoredReaction(snapshot) : undefined;
    const oldEmoji = opened ? opened.data.emoji : legacy?.[messageId]?.[reactorId];
    const updatedAt = nextReactionUpdatedAt(snapshot?.updatedAt || 0, Date.now());
    const record = await prepareStoredReaction({
      key, chatKey:reactionChatKey(chatId), messageId, updatedAt,
      data:{reactorId,emoji:oldEmoji === emoji ? null : emoji,outboundEventId:crypto.randomUUID(),
        outboundPending:isValidOnion(chatId)},
    });
    committed = await dxdb.transaction("rw", [dxdb.messages, dxdb.lifecycle, dxdb.outbox], async () => {
    // A deleted message stays deleted even when the UI still displays its
    // redacted placeholder or an event races the user's Delete action.
    const stored = await dxdb.messages.get(messageId);
    if (!sameReactionParent(parentSnapshot,stored)) return false;
    const erased = await dxdb.lifecycle.get(deletedMessageKey(messageId));
    if (hasReactionDeletionMarker(erased) ||
        !canReactToVisibleMessage(stored, chatId, reactorId, erased?.data))
      throw new Error("Cannot react to a deleted or unrelated message");
    const previous = await dxdb.lifecycle.get(key);
    if (!sameReactionSnapshot(previous,snapshot)) return false;
    // The previous queued encrypted reaction is superseded by this toggle.
    // Cancel only a matching peer/kind in the same Dexie transaction.
    const oldEvent = previous?.data?.outboundEventId;
    if (typeof oldEvent === "string" && oldEvent.length > 0 && oldEvent.length <= 128) {
      const queued = await dxdb.outbox.get(oldEvent);
      if (queued?.peer === chatId && queued.kind === "message_reaction")
        await dxdb.outbox.delete(oldEvent);
    }
    await dxdb.lifecycle.put(record);
    return true;
    });
  }
  if (!committed) throw new Error("Concurrent reaction change; retry");
  // Start the durable handoff even when subsequent UI hydration fails.
  if (isValidOnion(chatId)) void persistReactionToOutbox(chatId, messageId, reactorId)
    .catch(() => { console.warn("[reactions] encrypted handoff deferred"); requestReactionRecovery(); });
  // Local and signed remote updates share the newest durable read.
  return reactionHydration.request(chatId);
}

/** Display listeners fire AFTER the authenticated inbound Dexie commit. */
const listeners = new Set<(peer: string, map: ReactionMap) => void>();
// Local wake only. The active workspace monitor owns the recovery scan,
// readiness, backoff and shutdown. No message content or peer is retained.
const recoveryWakes=new Set<()=>void>();
export function subscribeReactionRecoveryWake(wake:()=>void):()=>void{
  recoveryWakes.add(wake);
  return ()=>{recoveryWakes.delete(wake);};
}
function requestReactionRecovery():void{
  for(const wake of [...recoveryWakes])try{wake();}catch{/* durable intent remains */}
}
const openChats=new Map<string,number>();
const reactionMembership=new ProfileMembershipFlights();
const reactionHydration=new LatestReactionHydration(getReactions,(peer,map)=>{
  for(const listener of [...listeners]){
    try{listener(peer,map);}catch{console.warn("[reactions] listener failed");}
  }
});
function refreshVisibleReactions(peer:string):void{
  if(openChats.has(peer))void reactionHydration.request(peer).catch(()=>
    console.warn("[reactions] hydration deferred"));
}
export function subscribeReactions(chatId: string, cb: (map: ReactionMap) => void): () => void {
  const listener = (peer: string, map: ReactionMap) => { if (peer === chatId) cb(map); };
  listeners.add(listener);
  openChats.set(chatId,(openChats.get(chatId)??0)+1);
  refreshVisibleReactions(chatId);
  let stopped=false;
  return () => {
    if(stopped)return;
    stopped=true;listeners.delete(listener);
    const count=(openChats.get(chatId)??1)-1;
    if(count>0)openChats.set(chatId,count);else openChats.delete(chatId);
  };
}
// Deletion/expiry/consumption and committed preference changes can occur
// while the chat remains mounted. Refresh only subscribed conversations.
subscribePrivacyChanges(()=>{for(const peer of openChats.keys())refreshVisibleReactions(peer);});
subscribeContactMembershipChanges(({peer})=>{
  reactionMembership.invalidate(peer);
  refreshVisibleReactions(peer);
});
onionRegisterIncomingListener((payload) => {
  if (payload.type !== "message_reaction") return;
  const peer = typeof payload.from === "string" ? payload.from : "";
  if (isValidOnion(peer))refreshVisibleReactions(peer);
});

/** A stale completion must never clear the pending flag of a newer toggle. */
export function isSameReactionDispatch(
  current: Record<string, unknown> | undefined,
  expectedId: string,
): boolean {
  return current?.outboundEventId === expectedId &&
    current.outboundPending === true;
}

async function persistReactionToOutbox(peer: string, messageId: string, self: string,
  active: () => boolean = () => true, recoveryOnly = false): Promise<boolean> {
  if (!active() || !isValidOnion(peer)) return false;
  const membership=reactionMembership.capture(peer);
  const permitted=()=>active()&&membership.active();
  try{
  // Do not revive an old queued reaction on reconnect after the user blocked
  // this contact. Keep the pending marker so a later unblock can retry.
  if (!chatAllowsOutbound(await getChatPreferences(peer)) ||
      hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(peer)))) return false;
  const key = reactionRecordKey(peer, messageId, self);
  let stored = await dxdb.lifecycle.get(key);
  if (!stored || stored.data.outboundPending !== true || !permitted()) return false;
  const [message, erased] = await Promise.all([
    dxdb.messages.get(messageId),
    dxdb.lifecycle.get(deletedMessageKey(messageId)),
  ]);
  if (hasReactionDeletionMarker(erased) ||
      !canReactToVisibleMessage(message, peer, self, erased?.data)) return false;
  // Older pending rows may lack a dispatch ID. Authenticate both the
  // intent and its parent before allocating that ID, then compare the
  // exact snapshots in the write transaction. Never repair corrupt IDs.
  if (stored.data.outboundEventId === undefined) {
    const intentSnapshot=stored;
    await openStoredReaction(intentSnapshot);
    const parentSnapshot=await authenticateReactionParent(message);
    const candidate = crypto.randomUUID();
    stored = await dxdb.transaction("rw", [dxdb.lifecycle, dxdb.messages], async () => {
      if (!permitted() || hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(peer)))) return undefined;
      const current = await dxdb.lifecycle.get(key);
      const parent = await dxdb.messages.get(messageId);
      const marker = await dxdb.lifecycle.get(deletedMessageKey(messageId));
      if (!current || !sameReactionSnapshot(current,intentSnapshot) ||
          !sameReactionParent(parentSnapshot,parent) ||
          current.data.reactorId !== self || current.data.outboundPending !== true ||
          hasReactionDeletionMarker(marker) || !canReactToVisibleMessage(parent, peer, self, marker?.data))
        return undefined;
      if (!permitted()) return undefined;
      if (current.data.outboundEventId !== undefined) return current;
      const repaired = { ...current, data: { ...current.data, outboundEventId: candidate } };
      await dxdb.lifecycle.put(repaired);
      return repaired;
    });
    if (!stored) return false;
  }
  const opened = await openStoredReaction(stored);
  const emoji = opened.data.emoji;
  if (emoji !== null && (typeof emoji !== "string" || !emoji.length || emoji.length > 24)) return false;
  const eventId = stored.data.outboundEventId;
  if (!isValidDispatchId(eventId) || !permitted() ||
      hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(peer))) || !permitted()) return false;
  // A false result means Tor delivery is pending, not that the durable
  // encrypted outbox failed. Only rejected writes leave the marker intact.
  const payload = {
    type: "message_reaction", id: eventId,
    messageId, emoji, updatedAt: stored.updatedAt,
  };
  if (recoveryOnly) {
    // Recovery restores durable ownership, not the socket delivery itself.
    // The existing bounded Tor poller sends the sealed frames independently.
    await onionRecoverReactionDispatch(peer, payload, permitted);
  } else {
    await onionSendDispatch(peer, payload, false, permitted);
  }
  // queueDispatch commits the ownership marker together with the frame.
  // No second transaction after a potentially slow socket/ACK is needed.
  return true;
  }finally{membership.release();}
}

export function broadcastReaction(peer: string, messageId: string, _emoji: string | null): void {
  if (!isValidOnion(peer)) return;
  const lease=reactionMembership.capture(peer);
  void ensureLocalIdentity().then((self) =>
    persistReactionToOutbox(peer, messageId, self,lease.active))
    .catch((error) => { if(lease.active()){console.warn("[reactions] encrypted dispatch failed; will retry", error); requestReactionRecovery();} })
    .finally(lease.release);
}

/** Recover reactions committed immediately before WebView death or a crash. */
export async function recoverPendingReactionSync(
  active: () => boolean = () => true, expectedSelf?: string,
): Promise<number> {
  if (!active()) return 0;
  const self = await ensureLocalIdentity();
  if (!active() || (expectedSelf !== undefined && expectedSelf !== self)) return 0;
  // Re-read current rows by indexed primary key, without allocating all
  // pending reaction payloads or replaying stale cancelled toggles.
  let failed = false;
  const recovered = await recoverPagedReactionIntents(async after=>{
    const keys=await dxdb.lifecycle.where("key")
      .between(after,'["reaction",\uffff',false,false)
      .filter(row=>row.data?.reactorId===self && row.data?.outboundPending===true)
      .limit(128).primaryKeys();
    return keys.map(key=>{
      if(typeof key!=="string")throw new Error("Invalid reaction key");
      return key;
    });
  }, active, async (key,current) => {
    if (!current() || typeof key !== "string") return false;
    const row = await dxdb.lifecycle.get(key);
    if (!current() || !row || !isRecoverableReactionRow(row, self)) return false;
    const peer = row.chatKey.slice("reaction::".length);
    if (!isValidOnion(peer) || key !== reactionRecordKey(peer, row.messageId, self))
      return false;
    return persistReactionToOutbox(peer, row.messageId, self, current, true);
  }, () => { failed = true; },key=>{
    // Parse only the canonical index key for lease ownership; durable row
    // and authenticated parent checks still authorize the actual handoff.
    let parts:unknown;
    try{parts=JSON.parse(key);}catch{return undefined;}
    if(!Array.isArray(parts)||typeof parts[1]!=="string"||!isValidOnion(parts[1]))return undefined;
    const peer=parts[1],ids=canonicalReactionKeyParts(key,peer);
    if(!ids||ids[1]!==self)return undefined;
    return reactionMembership.capture(peer);
  });
  // Complete independent healthy records before requesting a bounded retry
  // of the remaining durable intents. No retry for cancelled/blocked rows.
  if (failed && active()) throw new Error("Pending reaction recovery incomplete");
  return recovered;
}

export function aggregate(
  forMsg: Record<string, string> | undefined,
): Array<{ emoji: string; count: number }> {
  if (!forMsg) return [];
  const counts = new Map<string, number>();
  for (const emoji of Object.values(forMsg)) {
    if (typeof emoji !== "string" || !emoji || emoji.length > 24) continue;
    counts.set(emoji, (counts.get(emoji) ?? 0) + 1);
  }
  return [...counts].map(([emoji, count]) => ({ emoji, count }));
}

export { shouldApplyRemoteReaction } from "./reaction-policy";
