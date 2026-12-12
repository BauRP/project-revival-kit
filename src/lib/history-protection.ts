/**
 * Per-peer protection against REMOTE edit/delete-for-everyone actions.
 *
 * The recipient is the enforcement authority: a modified peer application
 * cannot change a protected message in our local Dexie database. The peer's
 * published state is an advisory UX signal and is cached for offline use.
 * No server, subscriptions or third-party services.
 */
import { dxdb, type LifecycleRecord } from "./dexie-db";
import { isValidOnion } from "./onion-id";
import { onionOnConnectionChange, onionOnStatus, onionRegisterIncomingListener, onionSendDispatch, onionSelfAddress } from "./onion-engine";
import { ProfileReconnectGate, createProfileRecovery, ProfileMembershipFlights, ReconnectPublicationScope } from "./profile-sync-policy";
import { createTorReadinessObserver } from "./tor-status-policy";
import { subscribeContactMembershipChanges } from "./contact-membership-policy";
import { subscribeOutboundPermissionChanges, subscribePrivacyChanges, subscribeRestoredHistoryProtection } from "./privacy-change-signal";
import { watchTransportResume } from "./transport-startup";
import { removedContactKey, hasStoredContactRevocation } from "./contact-removal-policy";
import { getChatPreferences, chatAllowsOutbound } from "./chat-preferences";
import { KeyedSerialQueue } from "./keyed-serial-queue";
import { readHistoryProtectionAuthority, recoverHistoryProtectionPage, VisibleHistoryProtection } from "./history-protection-policy";

export interface HistoryProtectionState {
  enabled: boolean;
  updatedAt: number;
}
export const HISTORY_PROTECTION_NOTICE =
  "У пользователя включена защита истории переписки.";

export class HistoryProtectionError extends Error {
  constructor() {
    super(HISTORY_PROTECTION_NOTICE);
    this.name = "HistoryProtectionError";
  }
}

export function localProtectionKey(peer: string): string {
  return `history-protection::local::${peer}`;
}
export function remoteProtectionKey(peer: string): string {
  return `history-protection::remote::${peer}`;
}
/** Only remote author-driven edit and delete-for-everyone are denied.
 * "Delete for me" never goes over Tor and remains allowed. */
export function deniedByHistoryProtection(
  enabled: boolean,
  patch: Record<string, unknown>,
): boolean {
  return enabled && (
    "isEdited" in patch || "editedText" in patch || "deletedForEveryone" in patch
  );
}

export function validProtectionUpdate(
  enabled: unknown, updatedAt: unknown, now = Date.now(),
): enabled is boolean {
  return typeof enabled === "boolean" &&
    typeof updatedAt === "number" && Number.isSafeInteger(updatedAt) &&
    updatedAt > 0 && updatedAt <= now + 10 * 60_000;
}
/** Two fast toggles must never share the same timestamp. */
export function nextProtectionUpdateAt(previous: number, now: number): number {
  if (!Number.isSafeInteger(previous) || previous < 0 ||
      !Number.isSafeInteger(now) || now <= 0)
    throw new Error("Invalid protection timestamp");
  if (previous === Number.MAX_SAFE_INTEGER) throw new Error("Protection timestamp overflow");
  return Math.max(now, previous + 1);
}
export function parseHistoryProtectionState(data?: Record<string, unknown>): HistoryProtectionState {
  if (data === undefined) return { enabled: false, updatedAt: 0 };
  if (typeof data.enabled !== "boolean" ||
      typeof data.updatedAt !== "number" ||
      !Number.isSafeInteger(data.updatedAt) || data.updatedAt <= 0)
    throw new Error("History protection record is corrupted");
  return { enabled: data.enabled, updatedAt: data.updatedAt };
}
export async function getLocalHistoryProtection(peer: string): Promise<HistoryProtectionState> {
  const record = await dxdb.lifecycle.get(localProtectionKey(peer));
  return readHistoryProtectionAuthority(record, peer, "local") ?? { enabled: false, updatedAt: 0 };
}
export async function getRemoteHistoryProtection(peer: string): Promise<HistoryProtectionState> {
  const record = await dxdb.lifecycle.get(remoteProtectionKey(peer));
  return readHistoryProtectionAuthority(record, peer, "remote") ?? { enabled: false, updatedAt: 0 };
}
export async function assertRemoteHistoryAllowsChanges(peer: string): Promise<void> {
  const state = await getRemoteHistoryProtection(peer);
  if (state.enabled) throw new HistoryProtectionError();
}

/** Called by the chat menu. Store locally FIRST, then queue a sealed Tor update. */
export async function setLocalHistoryProtection(
  self: string, peer: string, enabled: boolean, expected?:HistoryProtectionState,
): Promise<HistoryProtectionState> {
  if (typeof enabled !== "boolean" || !isValidOnion(self) || !isValidOnion(peer) || self === peer)
    throw new Error("History protection requires a valid peer chat");
  const state = await dxdb.transaction("rw", dxdb.lifecycle, async () => {
    const prev = await dxdb.lifecycle.get(localProtectionKey(peer));
    const current=readHistoryProtectionAuthority(prev,peer,"local")??{enabled:false,updatedAt:0};
    if(expected&&(current.updatedAt!==expected.updatedAt||current.enabled!==expected.enabled)){
      throw new Error("History protection changed; reload the current setting");
    }
    const updatedAt = nextProtectionUpdateAt(current.updatedAt, Date.now());
    const record: LifecycleRecord = {
      key: localProtectionKey(peer),
      chatKey: "history-protection-local", messageId: peer,
      data: { enabled, updatedAt }, updatedAt,
    };
    // Store the local choice durably. Do not erase the previous sealed
    // outbox frame here: sealing the replacement can fail. The new frame
    // atomically replaces old frames only when it is safely committed.
    await dxdb.lifecycle.put(record);
    return { enabled, updatedAt };
  }).catch(error=>{localProtectionViews.refresh(peer);throw error;});
  localProtectionViews.refresh(peer);
  // Network availability is not required. The durable sealed outbox retains
  // the newest toggle until the recipient reconnects.
  // Await durable sealing/queue insertion before the setting is reported as
  // synchronized. A temporarily unreachable peer is fine: its frame remains
  // in the Tor outbox. Failure to seal is explicitly surfaced to the caller.
  try { await publishHistoryProtection(peer, state); }
  catch (error) {
    // The local restriction is already committed. Recover publication even
    // if Tor never emits another reconnect for this peer.
    recoverOnReady.requestRetry(self);
    throw error;
  }
  return state;
}

/** Re-announce the latest durable state on a fresh authenticated Tor link.
 * A missed toggle is otherwise possible if the original outbound queue was
 * interrupted before persistence. Duplicate updates are idempotent on receipt.
 */
const publishQueue = new KeyedSerialQueue();
const membershipFlights = new ProfileMembershipFlights();
const reconnectScope = new ReconnectPublicationScope(membershipFlights);

async function historyPeerAllowed(peer:string):Promise<boolean>{
  return !hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(peer))) &&
    chatAllowsOutbound(await getChatPreferences(peer));
}
async function publishHistoryProtection(peer: string, state: HistoryProtectionState, permitted: () => boolean = () => true): Promise<void> {
  const flight=membershipFlights.capture(peer);
  const active=()=>flight.active()&&permitted();
  try {
    await publishQueue.run(peer, async () => {
      if (!active() || !await historyPeerAllowed(peer)) return;
      const current = await getLocalHistoryProtection(peer);
      if (!active() || current.updatedAt !== state.updatedAt || current.enabled !== state.enabled) return;
      await onionSendDispatch(peer, {
        type: "history_protection",
        id: crypto.randomUUID(),
        enabled: state.enabled,
        updatedAt: state.updatedAt,
      }, true, active);
    });
  } finally {flight.release();}
}

const reconnectGate = new ProfileReconnectGate();
onionOnConnectionChange((peer, connected) => {
  if (!connected || !isValidOnion(peer)) return;
  const scope=reconnectScope.capture(peer);
  void (async () => {
    try {
      if(!scope.active() || !await historyPeerAllowed(peer) || !scope.active())return;
      const state = await getLocalHistoryProtection(peer);
      if (!scope.active() || state.updatedAt === 0) return;
      const claim=reconnectGate.claim(peer,state.updatedAt,Date.now());
      if(!claim)return;
      try { await publishHistoryProtection(peer, state, scope.active); }
      catch (error) {
        claim.failed();
        if(scope.active())throw error;
      }
    } catch(error) {
      if(scope.active()&&scope.owner)recoverOnReady.requestRetry(scope.owner);
      if(scope.active())throw error;
    } finally {scope.release();}
  })().catch(() => console.warn("[history-protection] reconnect sync failed"));
});

// A readiness transition must recover a committed toggle even when no chat
// is mounted and no peer reconnect event has occurred yet. Read only the
// reserved local namespace using bounded primary-key pages.
const recoverOnReady = createProfileRecovery(async (self, epochActive) => {
  const active = () => epochActive() && onionSelfAddress() === self;
  const prefix = "history-protection::local::";
  let after = prefix;
  let failed = 0;
  let publicationFailed = 0;
  while (active()) {
    const rows = await dxdb.lifecycle.where("key")
      .between(after, prefix + "\uffff", false, false).limit(32).toArray();
    if (!active() || !rows.length) break;
    after = rows[rows.length - 1].key;
    failed += await recoverHistoryProtectionPage(rows,self,isValidOnion,async (peer,state,current) => {
      let claim:ReturnType<ProfileReconnectGate["claim"]>=null;
      try {
        if (!current() || !await historyPeerAllowed(peer) || !current()) return;
        claim=reconnectGate.claim(peer,state.updatedAt,Date.now());
        if(!claim)return;
        await publishHistoryProtection(peer,state,current);
      } catch (error) {
        claim?.failed();
        if(current()){
          publicationFailed++;
          throw error;
        }
      }
    },active,4,peer=>membershipFlights.capture(peer));
    if (rows.length < 32) break;
  }
  if (failed && active()) console.warn("[history-protection] some recovery records deferred");
  // Only transient publication/storage failures retry automatically.
  // Corrupt authority rows remain isolated, never converted into "off".
  if(publicationFailed && active())throw new Error("History protection publication deferred");
}, () => console.warn("[history-protection] readiness recovery deferred"));
let stopResume:(()=>void)|undefined;
onionOnStatus(createTorReadinessObserver(owner=>{
  reconnectScope.setReady(owner);
  reconnectGate.reset();
  stopResume?.();stopResume=undefined;
  recoverOnReady(owner);
  if(owner && typeof document!=="undefined" && typeof window!=="undefined")
    stopResume=watchTransportResume(document,window,recoverOnReady.requestCurrent);
}));
subscribeContactMembershipChanges(({peer,added})=>{
  membershipFlights.invalidate(peer);
  reconnectGate.forget(peer);
  localProtectionViews.refresh(peer);
  remoteProtectionViews.refresh(peer);
  if(added)recoverOnReady.requestCurrent();
});
subscribeOutboundPermissionChanges(recoverOnReady.requestCurrent);
subscribeRestoredHistoryProtection(recoverOnReady.requestCurrent);

const localProtectionViews=new VisibleHistoryProtection(getLocalHistoryProtection,
  ()=>console.warn("[history-protection] local status read deferred"));
const remoteProtectionViews=new VisibleHistoryProtection(getRemoteHistoryProtection,
  ()=>console.warn("[history-protection] remote status read deferred"));
export function onLocalHistoryProtection(peer:string,callback:(state:HistoryProtectionState)=>void):()=>void{
  return localProtectionViews.subscribe(peer,callback);
}
export function onRemoteHistoryProtection(peer:string,callback:(state:HistoryProtectionState)=>void):()=>void{
  return remoteProtectionViews.subscribe(peer,callback);
}
// Restore, deletion and other durable privacy changes can affect open chats.
subscribePrivacyChanges(()=>{
  localProtectionViews.refreshAll();
  remoteProtectionViews.refreshAll();
});
onionRegisterIncomingListener(payload=>{
  if(payload.type!=="history_protection")return;
  const peer=typeof payload.from==="string"?payload.from:"";
  if(isValidOnion(peer))remoteProtectionViews.refresh(peer);
});
