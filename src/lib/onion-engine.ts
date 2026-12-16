// ============================================================================
//  Trivo Onion Engine — the ONLY network transport (Tor v3 hidden services).
//  ---------------------------------------------------------------------------
//  * Identity = `.onion` address derived from our Ed25519 key (onion-id.ts);
//    the same key is published by the native tor daemon via ADD_ONION.
//  * Egress: every frame is sealed (E2EE + signature, envelope.ts) before it
//    reaches TorTransport.send — there is no plaintext path.
//  * Outbox: Dexie `outbox` is the single source of truth. A frame is stored
//    sealed with status 'pending', shipped, marked 'sent' when the remote
//    hidden service accepted the bytes, and deleted only when the peer returns
//    a signed DELIVERED_ACK (sent after it committed the payload to its DB).
//  * Inbox: raw sealed frames land in `inbox_raw` first, are decrypted and
//    committed to `messages` in one transaction, and only then removed.
//    recoverInbox() replays leftovers after a crash.
// ============================================================================

import {
  TorTransport,
  isTorNativeAvailable,
  TOR_UNAVAILABLE_STATUS,
  type TorStatus,
} from "./tor-native";
import { getOrCreateIdentity } from "./crypto";
import { sealFrameAsync, openFrameAsync } from "./crypto-async";
import { type SealedFrame, isPlausibleSealedFrame } from "./envelope";
import {
  isValidOnion,
  normalizeOnion,
  onionFromPublicKey,
  torServiceKeyFromSigningSecret,
} from "./onion-id";
import {
  dxdb,
  getBlobTransferSize,
  getBlobTransferSource,
  hasBlob,
  putReceivedBlob,
  setContactLastSeen,
  type OutboxKind,
  type OutboxRecord,
  type StoredMessage,
  type LifecycleRecord,
} from "./dexie-db";
import { updateLegacySetting } from "./legacy-setting-cas";
import { removedContactKey, hasStoredContactRevocation, revokedContactDispatchShouldWait } from "./contact-removal-policy";
import { hasActiveProfileContact } from "./dexie-db";
import { shouldPauseBlockedUserDispatch, chatAllowsOutbound, getChatPreferences } from "./chat-preferences";
import { textOutboxDisposition, PeerRetryWindow, isTorRetryDue, TOR_RETRY_MAX_MS, LocalOutboxAdmission, type OutboxAttemptOutcome } from "./outbox-attempt-policy";
import { PeerOutboxDrain } from "./peer-outbox-drain";
import { isTorPaddingEnabled, coverPayloadBytes, coverPeerCandidates, updatesPeerPresence, CoverAttemptBudget, coverMayUseTransport, coverFinalAdmission, nativeAckQueueIdle, inboundCoverIdle, CoverIdleReader } from "./traffic-padding-policy";
import { isLegacyFriendEvent, isPermanentlyInvalidInboundFrame, canReuseInboundRawId } from "./inbound-durability";
import { InboundFrameSingleFlight } from "./inbound-frame-single-flight";
import { KeyedSerialQueue } from "./keyed-serial-queue";
import { PollLanes } from "./poll-lanes";
import { TransportStartup, TransportObservationEpoch, ForegroundTorRestart, TransportRecoveryTasks, waitForTransportTasks, watchTransportResume, PeerProbeFlights } from "./transport-startup";
import { NativeInboundReplay } from "./native-inbound-replay";
import { RawInboxRecovery } from "./raw-inbox-recovery";
import { validateIncomingTextMessage } from "./inbound-message";
import { chunkDigest, matchesChunkDigest } from "./chunk-integrity";
import { inspectAttachmentBlob } from "./security-scan";
import { orderedCompleteChunkSet, matchesSignedChunkByteLength, belongsToChunkManifest,
  samePersistedChunkSnapshot, mayRepairPersistedChunk } from "./media-chunks";
import { sealIncomingChunk, readIncomingChunk, persistedChunkPlainSize, upgradeVerifiedLegacyChunk,
  shouldEncryptPartialChunks, hasProtectedPartialChunkMarker } from "./partial-chunk-vault";
import { validateSharedProfile, makeSharedProfile } from "./profile-wire";
import { chooseProfileQueueAction, profileRetryDecision } from "./profile-sync-policy";
import { remoteProfileDataKey, sealRemoteProfile, openRemoteProfile, sameRemoteProfileRow } from "./protected-remote-profile";
import { deniedByStoredHistoryProtection, isCurrentHistoryProtectionDispatch,
  historyProtectionRetryDecision, chooseHistoryProtectionQueueAction, readHistoryProtectionAuthority } from "./history-protection-policy";
import { validateDispatchBody, boundedAcknowledgements, boundedDispatchString } from "./inbound-frame-policy";
import { boundedChunkIndexes, boundedMediaTransferWindow, validBlobFileId, MAX_MEDIA_CHUNKS } from "./blob-request-policy";
import { nextMissingChunkPage, initialTransferWindow, selectMediaRetryBatch, mergeRecoveredTransferIndexes, invalidateAssemblyProgress } from "./media-retry-policy";
import { hasTransferTimedOut } from "./media-timeout-policy";
import { isMessageWithinRetention } from "./message-retention";
import { prepareEditPatch, mergeStoredEdit } from "./protected-edit-text";
import { MediaSendGate } from "./media-send-gate";
import { matchesPublishedOnion } from "./onion-publication-policy";
import { isTorServiceReady, unavailableTorStatus, verifyLocalTorStatus, isCurrentTorStatusRead, isFreshTorObservation, nativeTorResultFlag, torReadyEndpointsChanged, isConfirmedMissingTorService, TorQueueSnapshotReader, readTransportQueueDiagnostics, sameQueueDiagnosticSession, readCurrentTorStatus, mayPublishTorStatus, BoundedTorStatusReader, nativeTorObservationFlag, type TransportQueueDiagnostics } from "./tor-status-policy";
import { subscribePrivacyChanges } from "./privacy-change-signal";
import { shouldApplyRemoteReaction, isCurrentQueuedReaction, planReactionHandoff } from "./reaction-policy";
import { openStoredReaction, prepareStoredReaction, sameReactionSnapshot, authenticateReactionParent, sameReactionParent } from "./protected-reaction";
import { canReactToVisibleMessage, queuedReactionEventIds, hasReactionDeletionMarker } from "./reaction-deletion-policy";
import { validateIncomingFriendRequest, shouldApplyIncomingFriendRequest } from "./friend-request-policy";
import { deletedMessageKey, hasStoredDeletedMessageMarker, LOCAL_DELETED_CHAT_KEY, messageMediaFileId, redactLocalMessage, isExpectedIncomingAttachment, matchesIncomingChunkManifest, mayPersistIncomingChunkFromRows, hasAuthorizedAttachmentParent, mayShareOutgoingAttachment } from "./message-deletion-policy";
import { duplicateMessageMatches, deletedRetryMatchesKnownParticipants } from "./inbound-identity";
import { prepareMessageBody, openMessageBody, useAuthenticatedBody, sameMessageBody, hasProtectedMessageBody, AttachmentParentProofs } from "./protected-message-body";
import { consumedMediaKey, hasStoredConsumedMediaMarker, preserveConsumedMediaOnWrite } from "./one-time-policy";
import { shouldAckDispatch, shouldNotifyDispatch, isValidDispatchId, sameOutgoingDispatchRoute, planOutgoingTextCommit, finishCommittedTextDispatch, assertTextHandoffAllowed, type DispatchCommitResult } from "./dispatch-commit";
import { assertScheduledCommitDue } from "./dispatch-commit";
import { advanceDeliveryStatus, shouldEmitDeliveryEvent, shouldNotifyMessageAcknowledgement, planTextMessageAcknowledgement, sameOutboxFrameForResult, type DeliveryEvent } from "./delivery-status-policy";
import { canApplyRemoteLifecycle, acceptsLifecycleTimestamp, canMutateDeletedMessage, isDuplicateRemoteDeletion, canQueueLifecycleAfterLocalDeletionRow } from "./lifecycle-auth";

export const ONION_SERVICE_PORT = 8443;
export const POLL_INTERVAL_MS = 5_000;
const BLOB_CHUNK_BYTES = 48 * 1024;
const ONLINE_TTL_MS = 30_000;
const BLOB_REQUEST_TIMEOUT_MS = 120_000;
/** Re-send an un-ACKed frame after this long (exponential up to MAX). */
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = TOR_RETRY_MAX_MS;

// ─── Inner (decrypted) frame model ───────────────────────────

type InnerKind =
  | "dispatch"
  | "ack"
  | "hello"
  | "blob_request"
  | "blob_chunk"
  | "blob_sync_request"
  | "blob_missing"
  | "cover";

interface InnerFrame {
  kind: InnerKind;
  id: string;
  body: Record<string, unknown>;
}

export type DeliveryState = "sent" | "delivered";

// ─── State ───────────────────────────────────────────────────

let selfOnion: string | null = null;
let signingSecret: string | null = null;
let torStatus: TorStatus = { ...TOR_UNAVAILABLE_STATUS };
let torStatusRevision = 0;
const statusReader = new BoundedTorStatusReader();
const nativeQueueDiagnostics = new TorQueueSnapshotReader();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let stopTransportResume: (() => void) | null = null;
let stopPrivacyWake: (() => void) | null = null;
let listenersBound = false;
const startup = new TransportStartup();
const recoveryTasks = new TransportRecoveryTasks();
const foregroundRestart = new ForegroundTorRestart();
const observationEpoch = new TransportObservationEpoch();
const localOutboxAdmission=new LocalOutboxAdmission();
let stopping: Promise<void> | null = null;
// A destructive account operation cannot be followed by a late auto-start
// in the same WebView. A failed wipe requires an explicit application restart.
let accountDeletionPending = false;

const incomingDispatchListeners = new Set<(payload: Record<string, unknown>) => void>();
const connectionListeners = new Set<(peer: string, connected: boolean) => void>();
const statusListeners = new Set<(status: TorStatus) => void>();
const deliveryListeners = new Set<(messageId: string, state: DeliveryState) => void>();
const recentDeliveryEvents = new Map<string, DeliveryEvent>();
const inboundFrameFlights = new InboundFrameSingleFlight();
const MAX_DELIVERY_EVENT_HISTORY = 4096;
function notifyDelivery(messageId: string, state: DeliveryEvent): void {
  const prior = recentDeliveryEvents.get(messageId);
  if (!shouldEmitDeliveryEvent(prior, state)) return;
  recentDeliveryEvents.delete(messageId);
  recentDeliveryEvents.set(messageId, state);
  if (recentDeliveryEvents.size > MAX_DELIVERY_EVENT_HISTORY) {
    const oldest = recentDeliveryEvents.keys().next().value;
    if (oldest) recentDeliveryEvents.delete(oldest);
  }
  safeEach(deliveryListeners, messageId, state);
}

const reachability = new Map<string, number>();
interface BlobRequest {
  peer: string;
  resolve: (ok: boolean) => void;
  lastProgressAt: number;
  parentProofs?: AttachmentParentProofs;
}
const blobRequests = new Map<string, BlobRequest>();
interface PartialReceive {
  fileId: string;
  from: string;
  name: string;
  mimeType: string;
  totalChunks: number;
  received: Set<number>;
  updatedAt: number;
  retryCursor?: number;
}
const partialReceives = new Map<string, PartialReceive>();
const inboundChunkQueue = new KeyedSerialQueue();

function safeEach<T extends (...args: never[]) => void>(set: Set<T>, ...args: Parameters<T>) {
  set.forEach((cb) => {
    try {
      cb(...args);
    } catch (e) {
      console.warn("[onion] listener failed", e);
    }
  });
}

export function onionRegisterIncomingListener(
  cb: (payload: Record<string, unknown>) => void,
): () => void {
  incomingDispatchListeners.add(cb);
  return () => void incomingDispatchListeners.delete(cb);
}
export function onionOnConnectionChange(
  cb: (peer: string, connected: boolean) => void,
): () => void {
  connectionListeners.add(cb);
  return () => void connectionListeners.delete(cb);
}
export function onionOnStatus(cb: (status: TorStatus) => void): () => void {
  statusListeners.add(cb);
  cb(torStatus);
  return () => void statusListeners.delete(cb);
}
export function onionOnDelivery(cb: (messageId: string, state: DeliveryState) => void): () => void {
  deliveryListeners.add(cb);
  return () => void deliveryListeners.delete(cb);
}

function notifyStatus(status: TorStatus): void {
  const previous = torStatus;
  const wasReady = isTorServiceReady(previous);
  torStatusRevision++;
  torStatus = verifyLocalTorStatus(status, selfOnion);
  const ready = isTorServiceReady(torStatus);
  const replaced = wasReady && ready && torReadyEndpointsChanged(previous, torStatus);
  if (wasReady && (!ready || replaced)) {
    // A locally disconnected Tor cannot certify a reachable peer. Delayed
    // socket/probe results from the previous connection must not revive it.
    observationEpoch.invalidate();
    localOutboxAdmission.clear();
    const peers = [...reachability.keys()];
    reachability.clear();
    for (const peer of peers) safeEach(connectionListeners, peer, false);
  }
  safeEach(statusListeners, torStatus);
  if (ready) foregroundRestart.healthy();
  if (ready && (!wasReady || replaced)) wakeTransportRecovery();
}
function markReachable(peer: string, ok: boolean): void {
  if (accountDeletionPending || stopping || !isTorServiceReady(torStatus) || !isValidOnion(peer)) return;
  const wasOnline = onionIsConnectedTo(peer);
  if (ok) {
    const now = performance.now();
    // Keep memory bounded even if a malicious sender cycles thousands of
    // signed .onion identities. Expire old reachability before eviction.
    for (const [id, last] of reachability)
      if (!isFreshTorObservation(last, now, ONLINE_TTL_MS)) {
        reachability.delete(id);
        if (id !== peer) safeEach(connectionListeners, id, false);
      }
    if (!reachability.has(peer) && reachability.size >= 1024) {
      const oldest = reachability.keys().next().value;
      if (oldest) {
        reachability.delete(oldest);
        safeEach(connectionListeners, oldest, false);
      }
    }
    reachability.delete(peer); // refresh recency for bounded oldest-first eviction
    reachability.set(peer, now);
    void setContactLastSeen(peer, Date.now()).catch((error) =>
      console.warn("[onion] unable to update optional last-seen metadata", error));
  } else {
    reachability.delete(peer);
  }
  // A repeated successful probe is not a new connection. Avoid triggering
  // reconnect sync storms for profiles, history protection, etc.
  if (wasOnline !== ok) safeEach(connectionListeners, peer, ok);
}

// ─── Identity ────────────────────────────────────────────────

/** Load our key and derive our onion address. Works without Tor. */
export async function ensureLocalIdentity(): Promise<string> {
  if (selfOnion && signingSecret) return selfOnion;
  const id = await getOrCreateIdentity();
  signingSecret = id.signing.secretKey;
  selfOnion = onionFromPublicKey(id.signing.publicKey);
  return selfOnion;
}

export function onionSelfAddress(): string | null {
  return selfOnion;
}
export function onionCurrentStatus(): TorStatus {
  return torStatus;
}

// ─── Bootstrap ───────────────────────────────────────────────

/** Start tor with our identity key and begin the poll loop. */
export async function onionInit(): Promise<string> {
  if (stopping || accountDeletionPending) throw new Error("Tor is stopping");
  foregroundRestart.enable();
  return startup.run(async (active) => {
    const check = () => {
      if (!active() || stopping || accountDeletionPending) throw new Error("Tor startup cancelled");
    };
    const onion = await ensureLocalIdentity();
    check();
    await recoverInbox(active);
    check();
    startPolling();
    if (!isTorNativeAvailable()) {
      notifyStatus({ ...TOR_UNAVAILABLE_STATUS });
      throw new Error("TOR_UNAVAILABLE: native Android runtime required");
    }
    await bindNativeListeners();
    check();
    const startRevision = torStatusRevision;
    const res = await TorTransport.start({
      label: onion,
      secretKey: torServiceKeyFromSigningSecret(signingSecret as string),
    });
    check();
    const published = res.onion ? normalizeOnion(res.onion) : null;
    // A running Tor daemon is not evidence that our own service has the
    // identity shown to contacts. Refuse to operate under a different onion.
    if (!matchesPublishedOnion(onion, published)) {
      foregroundRestart.disable(); // identity mismatch requires explicit user retry
      await TorTransport.stop().catch((error) =>
        console.error("[onion] unable to stop mismatched onion service", error));
      notifyStatus({
        ...TOR_UNAVAILABLE_STATUS,
        lastError: "Published onion does not match the local identity key",
      });
      throw new Error("TOR_IDENTITY_MISMATCH: published hidden service key differs from local identity");
    }
    // A later native event or stop may already have superseded this result.
    if (isCurrentTorStatusRead(startRevision, torStatusRevision)) {
      notifyStatus({
        running: res.running,
        bootstrapped: res.bootstrapped,
        bootstrapPercent: res.bootstrapPercent,
        onion: published,
        socksPort: res.socksPort,
        servicePort: res.servicePort,
        inboundListening: res.inboundListening,
        networkSession: res.networkSession,
        lastError: res.lastError ?? null,
      });
    }
    // Replay after the hidden service starts, so deferred application ACKs
    // have a usable route. Do not delay opening the app on a large backlog.
    void replayNativeInbound().catch((error) =>
      console.warn("[onion] native inbox replay failed", error));
    // Use the tracked maintenance lane, not an independent untracked drain.
    pollTick();
    return onion;
  });
}

const nativeReplay = new NativeInboundReplay({
  pending: offset => TorTransport.pendingInbound({ offset }),
  commit: frame => acceptRawFrame(frame),
  acknowledge: id => TorTransport.acknowledgeInbound({ id }),
  reportFailure: () => console.warn("[onion] retaining uncommitted native frame"),
});

/** Native removal follows durable Dexie commit; late native notifications
 * cannot restart a replay after polling has been stopped. */
export function replayNativeInbound(wake = false): Promise<void> {
  return isTorNativeAvailable() ? (wake ? nativeReplay.wake() : nativeReplay.run()) : Promise.resolve();
}

async function bindNativeListeners(): Promise<void> {
  if (listenersBound) return;
  // Registration is a two-step native operation. If either listener fails,
  // remove any partial registration and allow the next startup to retry.
  const message = await TorTransport.addListener("onionMessage", () => {
    void replayNativeInbound(true).catch((error) =>
      console.warn("[onion] native notification replay failed", error));
  });
  try {
    await TorTransport.addListener("onionStatus", (status) => {
      if (pollLanes.running && !stopping && !accountDeletionPending) notifyStatus(status);
    });
    listenersBound = true;
  } catch (error) {
    await message.remove().catch(() => undefined);
    throw error;
  }
}

// ─── Egress ──────────────────────────────────────────────────

/**
 * Experimental *real* encrypted Tor cover frame, opt-in only.
 * This can add uncertainty to simple traffic timing observations, but does
 * NOT provide Vuvuzela/Alpenhorn anonymity, constant-rate mixing, or
 * protection against a global network observer. No backend is required.
 */
const coverAttemptBudget = new CoverAttemptBudget();
/** Local diagnostics only: no peer list, traffic content or socket probe. */
export function onionCoverBudgetSnapshot() {
  return coverAttemptBudget.snapshot(performance.now());
}
function coverTransportIdle(): boolean {
  return !stopping && !accountDeletionPending && coverMayUseTransport(
    outboxFlights.size, dispatchInFlight.size, blobRequests.size, false);
}
const coverIdleReader=new CoverIdleReader();
const coverPeerReader=new CoverIdleReader();
function coverQueueIdle():Promise<boolean>{
  return coverIdleReader.read(readCoverQueueIdle);
}
async function readCoverQueueIdle(active:()=>boolean): Promise<boolean> {
  const idle=()=>active()&&coverTransportIdle();
  if (!idle()) return false;
  try {
    // Committed native ACKs are real delivery traffic too. An unknown
    // native count cannot authorize an optional socket attempt.
    if (!await nativeAckQueueIdle(() => TorTransport.committedAckCount()) || !idle()) return false;
    if (!await inboundCoverIdle(()=>TorTransport.inboundCount(),
      ()=>idle()?dxdb.inbox_raw.limit(1).primaryKeys():Promise.resolve(["revoked"])) || !idle()) return false;
    // Read only a single indexed primary key, not queued ciphertext or chat history.
    const now = Date.now();
    const due = await dxdb.outbox.where("nextAttemptAt").belowOrEqual(now).limit(1).primaryKeys();
    if (due.length !== 0 || !idle()) return false;
    // Use the same recovery eligibility as the actual Tor retry selector.
    // A wall-clock correction must not grant optional traffic priority over
    // a stranded real message. The filter stops after the first match.
    const stranded = await dxdb.outbox.where("nextAttemptAt").above(now+TOR_RETRY_MAX_MS)
      .filter(row=>isTorRetryDue(row,now)).limit(1).primaryKeys();
    if (stranded.length !== 0 || !idle()) return false;
    const { hasDueScheduledWork } = await import("./outbox");
    return !await hasDueScheduledWork() && idle();
  } catch { return false; }
}
export async function onionSendCoverFrame(active: () => boolean = () => true): Promise<boolean> {
  if (!active() || !isTorNativeAvailable() || !isTorServiceReady(torStatus) || !isTorPaddingEnabled() ||
      !coverAttemptBudget.available(performance.now()))
    return false;
  const owner = selfOnion;
  const epochCurrent = observationEpoch.capture();
  const permitted = () => active() && epochCurrent() && !!owner && selfOnion === owner &&
    isTorPaddingEnabled() && isTorServiceReady(torStatus) && coverTransportIdle();
  if(!permitted() || !await coverQueueIdle() || !permitted())return false;
  const candidates = coverPeerCandidates(
    [...reachability.keys()].filter(onionIsConnectedTo), owner,
    crypto.getRandomValues(new Uint32Array(1))[0]);
  const allowed = (peer: string) => coverPeerReader.read(async current => {
    const eligible=()=>current()&&permitted()&&onionIsConnectedTo(peer);
    return eligible() && await hasActiveProfileContact(peer) &&
      eligible() && chatAllowsOutbound(await getChatPreferences(peer)) && eligible();
  });
  for (const peer of candidates) {
    if (!permitted()) return false;
    if (!await allowed(peer)) continue;
    const size = coverPayloadBytes(crypto.getRandomValues(new Uint32Array(1))[0]);
    const bytes = crypto.getRandomValues(new Uint8Array(size));
    const id = `cover-${crypto.randomUUID()}`;
    const frame = await seal(peer, { kind: "cover", id, body: { padding: bytesToBase64(bytes) } });
    // Recheck after encryption. Never dial new/unknown/blocked contacts,
    // and never send more than one dummy frame per invocation.
    if (!permitted()) return false;
    if (!await allowed(peer)) continue;
    if (!await coverFinalAdmission(coverQueueIdle, () => allowed(peer), permitted) ||
        !permitted() || !onionIsConnectedTo(peer)) return false;
    // Reserve immediately before socket admission; even overlapping direct
    // callers cannot exceed this process-local attempt budget.
    if (!coverAttemptBudget.reserve(performance.now())) return false;
    return ship(peer, frame, id, "cover");
  }
  return false;
}


async function seal(to: string, inner: InnerFrame): Promise<string> {
  const from = await ensureLocalIdentity();
  const frame = await sealFrameAsync(inner, from, to, signingSecret as string, isTorPaddingEnabled());
  return JSON.stringify(frame);
}

/** Push sealed bytes to the peer's hidden service. True = remote socket accepted. */
async function shipObserved(peer: string, sealed: string, id: string, kind = "dispatch"): Promise<boolean|null> {
  if (accountDeletionPending || stopping) return null;
  if (!isTorNativeAvailable() || !isTorServiceReady(torStatus) || !isValidOnion(peer)) return null;
  const current = observationEpoch.capture();
  const session=torStatus.networkSession;
  try {
    const res = await TorTransport.send({
      id,
      onion: `${peer}:${ONION_SERVICE_PORT}`,
      frame: sealed,
      ...(session===undefined?{}:{networkSession:session}),
    });
    if (!current() || !isTorServiceReady(torStatus) || accountDeletionPending || stopping) return null;
    const delivered = nativeTorObservationFlag(res, "delivered",session);
    if (updatesPeerPresence(kind) && delivered !== null) markReachable(peer, delivered);
    return delivered;
  } catch (e) {
    // Bridge rejection does not prove a remote socket was even attempted.
    console.warn("[onion] send observation unavailable", e);
    return null;
  }
}
async function ship(peer:string,sealed:string,id:string,kind="dispatch"):Promise<boolean>{
  return (await shipObserved(peer,sealed,id,kind))===true;
}

async function sendCommittedAck(peer: string, messageId: string): Promise<void> {
  if (accountDeletionPending || stopping) return;
  const id = `ack-${crypto.randomUUID()}`;
  const frame = await seal(peer, { kind: "ack", id, body: { ids: [messageId] } });
  if (accountDeletionPending || stopping) return;
  if (isTorNativeAvailable()) {
    try {
      const result = await TorTransport.queueCommittedAck({ peer, frame });
      if (nativeTorResultFlag(result, "accepted") === true) return;
    } catch {
      // Older native bridge or unavailable service: preserve existing send path.
    }
  }
  await ship(peer, frame, id);
}

async function sendEphemeral(
  peer: string,
  kind: InnerKind,
  body: Record<string, unknown>,
  active: () => boolean = () => true,
  authorize?: () => Promise<boolean>,
): Promise<boolean> {
  if (!active()) return false;
  const id = `${kind}-${crypto.randomUUID()}`;
  const frame = await seal(peer, { kind, id, body });
  if (!active() || (authorize && !await authorize())) return false;
  return active() ? ship(peer, frame, id) : false;
}

/**
 * Durable dispatch: seal → persist in Dexie outbox ('pending') → attempt now.
 * Returns true when the remote hidden service accepted the bytes.
 */
// A repeated scheduled item must reuse the exact sealed frame. Guard the
// check-and-insert phase from concurrent callers in the same WebView.
const dispatchInFlight = new Map<string, {
  peer: string; kind: string; promise: Promise<boolean>;
}>();
/** The message and its sealed dispatch must commit together. No automatic
 * reconstruction of old backup messages: only an explicit send/retry enters
 * this path. Crypto and socket I/O are outside the write transaction. */
const textCommitQueue = new KeyedSerialQueue();
export async function onionSendTextMessage(
  message: StoredMessage,
  wire: Record<string, unknown>,
  queueOnly = false,
  beforeCommit?: () => Promise<boolean>,
): Promise<boolean> {
  if (accountDeletionPending) throw new Error("Account deletion in progress");
  if (!isValidDispatchId(message.id) || !isValidOnion(message.to) ||
      message.to === message.from || message.from !== await ensureLocalIdentity())
    throw new Error("Invalid outgoing message identity");
  const id = message.id, to = message.to;
  const alreadyDelivered = await textCommitQueue.run(id, async () => {
    if (accountDeletionPending) throw new Error("Account deletion in progress");
    const prepared = await prepareMessageBody(message);
    const snapshot = await dxdb.messages.get(id);
    const opened = snapshot ? await openMessageBody(snapshot) : undefined;
    const frame = await seal(to, { kind: "dispatch", id, body: { payload: { ...wire, id } } });
    await assertTextHandoffAllowed(beforeCommit);
    const now = Date.now();
    if (accountDeletionPending) throw new Error("Account deletion in progress");
    return dxdb.transaction("rw", [dxdb.messages, dxdb.outbox, dxdb.lifecycle], async () => {
      if (accountDeletionPending) throw new Error("Account deletion in progress");
      if (hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(to))))
        throw new Error("Recipient has been removed");
      const current = await dxdb.messages.get(id);
      const queued = await dxdb.outbox.get(id);
      const deleted = hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(id)));
      const authenticated = current ? useAuthenticatedBody(current, snapshot, opened) : undefined;
      const decision = planOutgoingTextCommit(message, authenticated, queued, deleted);
      if (decision === "delivered") return true;
      if (beforeCommit && (decision==="insert-both"||decision==="insert-frame"))
        assertScheduledCommitDue(message.timestamp);
      if (decision === "insert-both") await dxdb.messages.add(prepared);
      if (decision === "insert-both" || decision === "insert-frame") {
        await dxdb.outbox.add({
          id, peer: to, kind: "text_message", frame, status: "pending",
          attempts: 0, nextAttemptAt: now, createdAt: now, updatedAt: now,
        });
      }
      return false;
    });
  });
  // The durable outbox owns the message after commit. Wake the tracked
  // lane for queue-only handoff, without awaiting any remote socket.
  if (queueOnly && !alreadyDelivered) wakeQueuedDispatch();
  return finishCommittedTextDispatch(alreadyDelivered, queueOnly, () => attemptOutbox(id),
    () => console.warn("[onion] committed dispatch retry deferred"));
}

export async function onionSendDispatch(
  peer: string,
  payload: Record<string, unknown>,
  queueOnly = false,
  active: () => boolean = () => true,
): Promise<boolean> {
  return queueDispatch(peer, payload, queueOnly, active);
}

/** Restore an already committed reaction into the existing sealed Dexie
 * outbox, without making restart recovery wait for a remote socket. */
export async function onionRecoverReactionDispatch(
  peer: string, payload: Record<string, unknown>, active: () => boolean,
): Promise<void> {
  if (payload.type !== "message_reaction" || !active())
    throw new Error("Reaction recovery cancelled or invalid");
  await queueDispatch(peer, payload, true, active);
}

/** Queue-only is used internally to replace obsolete history toggles and
 * recover reactions without recursively starting a socket attempt. */
async function queueDispatch(
  peer: string, payload: Record<string, unknown>, queueOnly: boolean,
  active: () => boolean = () => true,
): Promise<boolean> {
  if (!active()) throw new Error("Dispatch cancelled");
  if (accountDeletionPending) throw new Error("Account deletion in progress");
  const to = normalizeOnion(peer);
  if (!isValidOnion(to)) throw new Error(`Not a valid .onion address: ${peer}`);
  const id = payload.id === undefined ? crypto.randomUUID() : payload.id;
  if (!isValidDispatchId(id)) throw new Error("Invalid dispatch ID");
  const kind = payload.type === undefined ? "text_message" : payload.type;
  if (typeof kind !== "string" || !kind || kind.length > 64)
    throw new Error("Invalid outgoing dispatch type");
  const inFlight = dispatchInFlight.get(id);
  if (inFlight) {
    if (!sameOutgoingDispatchRoute(inFlight, { peer: to, kind }))
      throw new Error("Dispatch ID already belongs to a different destination or event");
    return inFlight.promise;
  }
  const work = (async () => {
    const previous = await dxdb.outbox.get(id);
    if (!active() || accountDeletionPending) throw new Error("Dispatch cancelled");
    if (previous && kind !== "message_reaction") {
      if (previous.peer !== to || previous.kind !== kind)
        throw new Error("Dispatch ID already belongs to a different destination or event");
      if (queueOnly) { wakeQueuedDispatch(); return false; }
      return attemptOutbox(id);
    }
    const profileRevision = kind === "profile_update"
      ? validateSharedProfile(payload.profile, await ensureLocalIdentity())?.updatedAt
      : undefined;
    if (kind === "profile_update" && profileRevision === undefined)
      throw new Error("Invalid local profile dispatch");
    const sealed = await seal(to, { kind: "dispatch", id, body: { payload: { ...payload, id } } });
    const now = Date.now();
    const reactionSnapshot = kind === "message_reaction" && selfOnion && typeof payload.messageId === "string"
      ? await dxdb.lifecycle.get(JSON.stringify(["reaction",to,payload.messageId,selfOnion])) : undefined;
    const openedReaction = reactionSnapshot ? await openStoredReaction(reactionSnapshot) : undefined;
    const reactionParent = kind === "message_reaction" && typeof payload.messageId === "string"
      ? await authenticateReactionParent(await dxdb.messages.get(payload.messageId)) : undefined;
    // Sealing is asynchronous. A user may delete the original message while
    // this frame is being encrypted; atomically check its tombstone BEFORE
    // the sealed frame can enter the outbound queue.
    const queuedId = await dxdb.transaction("rw", [dxdb.outbox, dxdb.lifecycle, dxdb.contacts, dxdb.messages], async () => {
      if (!active()) throw new Error("Dispatch cancelled");
      if (accountDeletionPending) throw new Error("Account deletion in progress");
      if (kind === "text_message") {
        const original = await dxdb.messages.get(id);
        if (!isMessageWithinRetention(payload) ||
            (original && !isMessageWithinRetention(original)))
          throw new Error("Message expired before encrypted dispatch");
      }
      if (kind === "profile_update" && !await hasActiveProfileContact(to))
        throw new Error("Profile update recipient is not an active contact");
      if (kind === "text_message" &&
          hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(id))))
        throw new Error("Original message was deleted before it could be queued");
      if (kind === "history_protection" &&
          (hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(to))) ||
          !isCurrentHistoryProtectionDispatch(
            await dxdb.lifecycle.get(`history-protection::local::${to}`),
            to, payload.enabled, payload.updatedAt,
          )))
        throw new Error("History protection changed or contact removed before encrypted dispatch");
      if (kind === "message_reaction") {
        // Encryption may finish after the user toggled a newer reaction.
        // Only the current authenticated local event may enter the outbox.
        const mid = payload.messageId;
        if (typeof mid !== "string" || !mid || mid.length > 128)
          throw new Error("Invalid queued reaction message ID");
        const parent = await dxdb.messages.get(mid);
        if (!sameReactionParent(reactionParent,parent)) throw new Error("Reaction parent changed during enqueue");
        const erased = await dxdb.lifecycle.get(deletedMessageKey(mid));
        if (!selfOnion || hasStoredDeletedMessageMarker(erased) ||
            !canReactToVisibleMessage(parent, to, selfOnion, erased?.data))
          throw new Error("Cannot queue reaction for unavailable message");
        const key = JSON.stringify(["reaction", to, mid, selfOnion]);
        const intent = await dxdb.lifecycle.get(key);
        const queued = await dxdb.outbox.get(id);
        if (!sameReactionSnapshot(intent,reactionSnapshot)) throw new Error("Reaction intent changed during authentication");
        const action = planReactionHandoff(openedReaction, to, selfOnion, mid, id,
          payload.emoji, payload.updatedAt, queued);
        if (!active()) throw new Error("Reaction recovery cancelled");
        if (action === "complete") return null;
        if (action === "insert") {
          await dxdb.outbox.add({
            id, peer: to, kind: "message_reaction", frame: sealed, status: "pending",
            attempts: 0, nextAttemptAt: now, createdAt: now, updatedAt: now,
          });
        }
        // Both writes commit together; a failed put aborts the frame insert.
        // Socket dispatch and ACK processing happen only after this commit.
        if (intent!.data.outboundPending === true)
          await dxdb.lifecycle.put({ ...intent!, data: { ...intent!.data, outboundPending: false } });
        return id;
      }
      if (kind === "message_lifecycle") {
        // Prevent stale pending edits and pins from leaking into the durable
        // Tor outbox after the user locally erased that message. The signed
        // global deletion itself remains permitted and deliverable.
        const changedId = payload.messageId;
        if (typeof changedId !== "string" || !changedId || changedId.length > 128)
          throw new Error("Invalid lifecycle message reference");
        const tombstone = await dxdb.lifecycle.get(deletedMessageKey(changedId));
        if (!canQueueLifecycleAfterLocalDeletionRow(tombstone, payload.patch))
          throw new Error("Cannot queue an edit or pin for a deleted message");
      }
      const concurrent = await dxdb.outbox.get(id);
      if (concurrent) {
        if (concurrent.peer !== to || concurrent.kind !== kind)
          throw new Error("Dispatch ID already belongs to a different destination or event");
        return id;
      }
      if (kind === "profile_update" && profileRevision !== undefined) {
        const pending = await dxdb.outbox.where("peer").equals(to)
          .filter((row) => row.kind === "profile_update").toArray();
        const action = chooseProfileQueueAction(pending, profileRevision);
        if (!active() || accountDeletionPending) throw new Error("Profile publication cancelled");
        // Reuse the exact sealed frame and immutable event ID while pending.
        // Never replace a newer committed snapshot with an older callback.
        await dxdb.outbox.bulkDelete(action.retireIds);
        if (!active() || accountDeletionPending) throw new Error("Profile publication cancelled");
        if (action.reuseId !== undefined) return action.reuseId;
      }
      if (kind === "history_protection") {
        // The current choice was verified above in this same transaction.
        // Keep the existing signed frame/ID when the revision is unchanged.
        const pending = await dxdb.outbox.where("peer").equals(to)
          .filter(row => row.kind === "history_protection").toArray();
        const action = chooseHistoryProtectionQueueAction(
          pending, payload.enabled as boolean, payload.updatedAt as number);
        if (!active() || accountDeletionPending) throw new Error("History protection publication cancelled");
        await dxdb.outbox.bulkDelete(action.retireIds);
        if (!active() || accountDeletionPending) throw new Error("History protection publication cancelled");
        if (action.reuseId !== undefined) return action.reuseId;
      }
      if (!active() || accountDeletionPending) throw new Error("Dispatch cancelled");
      await dxdb.outbox.add({
        id, peer: to, kind: kind as OutboxKind, frame: sealed, status: "pending",
        attempts: 0, nextAttemptAt: now, createdAt: now, updatedAt: now,
        ...(profileRevision === undefined ? {} : { profileRevision }),
        ...(kind === "history_protection" ? {
          historyProtectionRevision: payload.updatedAt as number,
          historyProtectionEnabled: payload.enabled as boolean,
        } : {}),
      });
      return id;
    });
    if (queuedId === null) return false;
    if (queueOnly) { wakeQueuedDispatch(); return false; }
    return attemptOutbox(queuedId);
  })();
  dispatchInFlight.set(id, { peer: to, kind, promise: work });
  try {
    return await work;
  } finally {
    if (dispatchInFlight.get(id)?.promise === work) dispatchInFlight.delete(id);
  }
}

function backoff(attempts: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

// The poller, a fresh dispatch and peer reconnect can all attempt the same
// frame at once. Serialize shipping per ID to prevent duplicate network sends.
const outboxFlights = new Map<string, Promise<OutboxAttemptOutcome>>();
async function attemptOutbox(id: string): Promise<boolean> {
  return (await attemptOutboxOutcome(id)) === "sent";
}
async function attemptOutboxOutcome(id: string): Promise<OutboxAttemptOutcome> {
  if (accountDeletionPending || stopping) return "skipped";
  const existing = outboxFlights.get(id);
  if (existing) return existing;
  const work = sendOutboxOnce(id);
  outboxFlights.set(id, work);
  try { return await work; } finally {
    if (outboxFlights.get(id) === work) outboxFlights.delete(id);
  }
}
async function sendOutboxOnce(id: string): Promise<OutboxAttemptOutcome> {
  // Offline is a pause, not a failed socket attempt. Keep the durable row due.
  if (!mayDrainPeerOutbox()) return "skipped";
  const networkCurrent = observationEpoch.capture();
  const rec = await dxdb.transaction("rw", [dxdb.outbox, dxdb.lifecycle, dxdb.contacts], async () => {
    const queued = await dxdb.outbox.get(id);
    if (!queued) return undefined;
    if (queued.kind === "profile_update" && !await hasActiveProfileContact(queued.peer)) {
      await dxdb.outbox.delete(id);
      return undefined;
    }
    if (queued.kind === "text_message" &&
        hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(id)))) {
      // The deletion marker is irreversible. An old outbound frame must not
      // survive reconnect/restart and repeatedly attempt to send erased text.
      await dxdb.outbox.delete(id);
      return undefined;
    }
    return queued;
  });
  if (!rec || !localOutboxAdmission.allowed(rec.peer,performance.now())) return "skipped";
  // The contact might have been blocked AFTER this frame was sealed. Never
  // ship queued user text/profile/reactions against the latest block choice.
  // Keep ciphertext durable and retryable; control events remain eligible.
  if (await shouldPauseBlockedUserDispatch(rec.peer, rec.kind)) return "skipped";
  if (rec.kind === "profile_update") {
    // Read the durable authenticated local profile, not an obsolete cached
    // avatar/status or an old opaque frame after a failed broadcast.
    try {
      const owner = await ensureLocalIdentity();
      const { exportMyProfileForBackup } = await import("./profile");
      const profile = await exportMyProfileForBackup(owner);
      const decision = profileRetryDecision(rec.profileRevision, profile?.updatedAt);
      if (decision === "hold" || !profile || owner !== selfOnion) return "skipped";
      const shared = makeSharedProfile(profile);
      const eligible = await dxdb.transaction("r", [dxdb.contacts, dxdb.lifecycle, dxdb.outbox], async () => {
        const current = await dxdb.outbox.get(id);
        return !!current && sameOutboxFrameForResult(current, rec) &&
          await hasActiveProfileContact(rec.peer);
      });
      if (!eligible || await shouldPauseBlockedUserDispatch(rec.peer, rec.kind) || owner !== selfOnion)
        return "skipped";
      if (decision === "replace") {
        // Queue-only: atomic compaction preserves the old frame if sealing
        // fails, and avoids recursive network dispatch in this retry lane.
        await queueDispatch(rec.peer, { type: "profile_update", id: crypto.randomUUID(), profile: shared }, true,
          () => networkCurrent() && mayDrainPeerOutbox() && owner === selfOnion);
        return "skipped";
      }
      // A local profile edit may have committed during the async checks.
      const latest = await exportMyProfileForBackup(owner);
      if (!latest || latest.updatedAt !== shared.updatedAt ||
          JSON.stringify(makeSharedProfile(latest)) !== JSON.stringify(shared) ||
          owner !== selfOnion) return "skipped";
      const stillQueued = await dxdb.transaction("r", [dxdb.contacts, dxdb.lifecycle, dxdb.outbox], async () => {
        const current = await dxdb.outbox.get(id);
        return !!current && sameOutboxFrameForResult(current, rec) &&
          await hasActiveProfileContact(rec.peer);
      });
      if (!stillQueued || await shouldPauseBlockedUserDispatch(rec.peer, rec.kind) || owner !== selfOnion)
        return "skipped";
    } catch {
      console.warn("[onion] profile revision verification deferred");
      return "skipped";
    }
  }
  if (rec.kind === "history_protection") {
    const decision = await dxdb.transaction("rw", [dxdb.outbox, dxdb.lifecycle], async () => {
      const current = await dxdb.outbox.get(id);
      if (!current || !sameOutboxFrameForResult(current, rec)) return { kind: "hold" } as const;
      const choice = historyProtectionRetryDecision(
        await dxdb.lifecycle.get(`history-protection::local::${rec.peer}`), rec.peer, current);
      if (choice.kind === "retire") await dxdb.outbox.delete(id);
      return choice;
    });
    if (decision.kind === "replace") {
      // Old APK rows lack revision metadata. Re-seal the current durable
      // choice, rather than sending the old opaque ciphertext. A failed
      // replacement leaves the previous row available for future repair.
      try {
        await queueDispatch(rec.peer, { type: "history_protection", id: crypto.randomUUID(),
          enabled: decision.enabled, updatedAt: decision.updatedAt }, true);
      } catch {
        console.warn("[onion] history protection queue replacement deferred");
      }
      return "skipped";
    }
    if (decision.kind !== "send") return "skipped";
  }
  // Authenticate the stored body outside the Dexie transaction before
  // using its visible retention settings to retire or ship ciphertext.
  let textSnapshot: StoredMessage | undefined;
  if (rec.kind === "text_message") {
    textSnapshot=await dxdb.messages.get(id);
    if (textSnapshot && hasProtectedMessageBody(textSnapshot)) {
      try { await openMessageBody(textSnapshot); }
      catch {
        console.warn("[onion] encrypted message authentication deferred");
        return "skipped";
      }
    }
    // Recheck after the asynchronous block preference read. A due expiry
    // must not send old ciphertext while the retention monitor catches up.
    const eligible = await dxdb.transaction("rw", [dxdb.messages, dxdb.lifecycle, dxdb.outbox], async () => {
      const original = await dxdb.messages.get(id);
      const erased = await dxdb.lifecycle.get(deletedMessageKey(id));
      const current = await dxdb.outbox.get(id);
      if (!current || !sameOutboxFrameForResult(current, rec)) return false;
      if (original && (!textSnapshot || !sameMessageBody(textSnapshot,original))) return false;
      const decision = textOutboxDisposition(original, rec, selfOnion, hasStoredDeletedMessageMarker(erased));
      // Only retire the sealed queue entry. History and tombstones remain
      // under their existing atomic retention/deletion policies.
      if (decision === "retire") await dxdb.outbox.delete(id);
      return decision === "send";
    });
    if (!eligible) return "skipped";
  }
  let verifiedReaction: LifecycleRecord | undefined;
  let verifiedReactionParent: StoredMessage | undefined;
  if (rec.kind === "message_reaction") {
    // Resolve the current immutable event through the peer's reaction rows.
    // This also covers retries after restart and toggles during permission
    // reads. A frame already being sent cannot be recalled.
    const owner = selfOnion;
    if (!owner) return "skipped";
    const findIntent = () => dxdb.lifecycle.where("chatKey").equals(`reaction::${rec.peer}`)
      .filter(candidate => candidate.data?.reactorId === owner && candidate.data?.outboundEventId === id).first();
    const snapshot = await findIntent();
    const opened = snapshot ? await openStoredReaction(snapshot) : undefined;
    const parentSnapshot = snapshot ? await authenticateReactionParent(await dxdb.messages.get(snapshot.messageId)) : undefined;
    const eligible = await dxdb.transaction("rw", [dxdb.outbox, dxdb.messages, dxdb.lifecycle], async () => {
      const current = await dxdb.outbox.get(id);
      if (!current || !sameOutboxFrameForResult(current, rec)) return false;
      if (selfOnion !== owner) return false;
      const row = await findIntent();
      if (!sameReactionSnapshot(row,snapshot)) throw new Error("Reaction changed during retry authentication");
      if (row && opened && isCurrentQueuedReaction(opened,rec.peer,owner,id)) {
        const parent = await dxdb.messages.get(row.messageId);
        if (!sameReactionParent(parentSnapshot,parent)) throw new Error("Reaction parent changed during retry");
        const erased = await dxdb.lifecycle.get(deletedMessageKey(row.messageId));
        if (!hasStoredDeletedMessageMarker(erased) &&
            canReactToVisibleMessage(parent, rec.peer, owner, erased?.data)) return true;
      }
      await dxdb.outbox.delete(id);
      return false;
    });
    if (!eligible) return "skipped";
    verifiedReaction=snapshot;
    verifiedReactionParent=parentSnapshot;
  }
  // Last durable admission after asynchronous authentication/preference
  // work. A removed peer must not receive old private frames. Keep the
  // sealed queue retryable; explicit re-adding the peer may restore access.
  // Privacy control events (deletion, acknowledgments) remain independent.
  if (await shouldPauseBlockedUserDispatch(rec.peer, rec.kind)) return "skipped";
  const currentFrame = await dxdb.transaction("r", [dxdb.outbox, dxdb.lifecycle, dxdb.messages, dxdb.contacts], async () => {
    const current = await dxdb.outbox.get(id);
    if (!current || !sameOutboxFrameForResult(current, rec)) return false;
    if (revokedContactDispatchShouldWait(rec.kind,
      await dxdb.lifecycle.get(removedContactKey(rec.peer)))) return false;
    if (rec.kind === "profile_update") return hasActiveProfileContact(rec.peer);
    if (rec.kind === "history_protection")
      return historyProtectionRetryDecision(
        await dxdb.lifecycle.get(`history-protection::local::${rec.peer}`), rec.peer, current).kind === "send";
    if (rec.kind === "message_reaction") {
      if (!verifiedReaction || !verifiedReactionParent || !selfOnion) return false;
      const row=await dxdb.lifecycle.get(verifiedReaction.key);
      const parent=await dxdb.messages.get(verifiedReaction.messageId);
      const erased=await dxdb.lifecycle.get(deletedMessageKey(verifiedReaction.messageId));
      return sameReactionSnapshot(row,verifiedReaction) &&
        sameReactionParent(verifiedReactionParent,parent) &&
        !hasReactionDeletionMarker(erased) &&
        canReactToVisibleMessage(parent,rec.peer,selfOnion,erased?.data);
    }
    if (rec.kind === "text_message") {
      const message=await dxdb.messages.get(id);
      if (!message || !textSnapshot || !sameMessageBody(textSnapshot,message)) return false;
      return textOutboxDisposition(message, current, selfOnion,
        hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(id)))) === "send";
    }
    return true;
  });
  if (!currentFrame || !networkCurrent() || !mayDrainPeerOutbox() ||
      !localOutboxAdmission.allowed(rec.peer,performance.now())) return "skipped";
  const ok = await shipObserved(rec.peer, rec.frame, rec.id);
  // A locally refused or unverified attempt retains the durable retry
  // state and peer evidence. No false socket failure or increased backoff.
  if (!networkCurrent() || !mayDrainPeerOutbox()) return "skipped";
  if(ok===null){
    localOutboxAdmission.defer(rec.peer,performance.now());
    return "skipped";
  }
  // The record can be deleted or replaced with a different sealed event
  // while network I/O is in progress. Never apply an old result to a new
  // record that happens to reuse the same immutable event ID.
  const changedToSent = await dxdb.transaction("rw", [dxdb.outbox, dxdb.messages, dxdb.lifecycle], async () => {
    const current = await dxdb.outbox.get(id);
    if (!current || !sameOutboxFrameForResult(current, rec)) return false;
    if (rec.kind === "text_message") {
      const message = await dxdb.messages.get(id);
      const erased = await dxdb.lifecycle.get(deletedMessageKey(id));
      const deleted = hasStoredDeletedMessageMarker(erased);
      if (message && !deleted && (!textSnapshot ||
          !sameMessageBody(textSnapshot, message) || !sameMessageBody(message, textSnapshot))) return false;
      const decision = textOutboxDisposition(message, rec, selfOnion, deleted);
      if (decision === "retire") await dxdb.outbox.delete(id);
      if (decision !== "send") return false;
    }
    // The network epoch may change while the transaction reads rows.
    if(!networkCurrent() || !mayDrainPeerOutbox())return false;
    const attempts = current.attempts + 1;
    const updatedAt = Date.now();
    await dxdb.outbox.put({ ...current, status: ok ? "sent" : "failed",
      attempts, updatedAt, nextAttemptAt: updatedAt + backoff(attempts) });
    if (!ok || rec.kind !== "text_message") return false;
    const message = await dxdb.messages.get(id);
    if (!message) return false;
    const next = advanceDeliveryStatus(message.status, "sent");
    if (next === message.status) return false;
    await dxdb.messages.update(id, { status: next });
    return true;
  });
  if (changedToSent) notifyDelivery(id, "sent");
  return ok ? "sent" : "failed";
}

const peerOutboxDrain = new PeerOutboxDrain(3);
const peerRetryWindow = new PeerRetryWindow();
const mayDrainPeerOutbox = () => !accountDeletionPending && !stopping && isTorNativeAvailable() && isTorServiceReady(torStatus);

type QueuedPeerItem = { id: string; createdAt: number };

async function retryPeerItems(peer: string, queue: readonly QueuedPeerItem[],
  active: () => boolean, dueOnly: boolean): Promise<void> {
  // Removed private frames must not consume the retry budget ahead of
  // deletion/control frames. Final socket admission reads the marker again.
  const admitted=()=>active()&&localOutboxAdmission.allowed(peer,performance.now());
  if(!admitted())return;
  const revocation = await dxdb.lifecycle.get(removedContactKey(peer));
  await peerRetryWindow.run(peer, queue, admitted, async item => {
    const current = await dxdb.outbox.get(item.id);
    if (!current || current.peer !== peer ||
        (dueOnly && !isTorRetryDue(current, Date.now()))) return "skipped";
    if (revokedContactDispatchShouldWait(current.kind, revocation) ||
        await shouldPauseBlockedUserDispatch(peer, current.kind)) return "skipped";
    if (!admitted()) return "skipped";
    return attemptOutboxOutcome(item.id);
  }, () => console.warn("[onion] individual queued frame deferred"));
}

async function drainOutboxFor(peer: string): Promise<void> {
  const current = observationEpoch.capture();
  const active = () => current() && mayDrainPeerOutbox();
  if (!active() || !localOutboxAdmission.allowed(peer,performance.now())) return;
  await peerOutboxDrain.run(peer, async () => {
    if (!active() || !localOutboxAdmission.allowed(peer,performance.now())) return;
    const selection=peerRetryWindow.select(peer);
    await dxdb.outbox.where("peer").equals(peer).each(row=>{
      if(active())selection.offer(row);
    });
    if(active())await retryPeerItems(peer,selection.items(),active,false);
  }, active);
}

export async function drainOutbox(active: () => boolean = () => true): Promise<void> {
  const current = observationEpoch.capture();
  const allowed = () => active() && current() && mayDrainPeerOutbox();
  if (!allowed()) return;
  const now = Date.now();
  // Keep one oldest metadata entry per due peer, not every due frame.
  // Each of the three existing workers reads its own bounded retry page
  // after obtaining the peer lane, so a reconnect cannot stale its cursor.
  const byPeer=new Map<string,number>();
  const collect=(row:OutboxRecord)=>{
    if(!allowed()||!isTorRetryDue(row,now)||!localOutboxAdmission.allowed(row.peer,performance.now()))return;
    const prior=byPeer.get(row.peer);
    if(prior===undefined||row.createdAt<prior)byPeer.set(row.peer,row.createdAt);
  };
  // Two disjoint index ranges: ordinary due frames and anomalous deadlines
  // beyond the maximum retry delay. No mutation or early send of normal rows.
  await dxdb.outbox.where("nextAttemptAt").belowOrEqual(now).each(collect);
  if(!allowed())return;
  await dxdb.outbox.where("nextAttemptAt").above(now+TOR_RETRY_MAX_MS).each(collect);
  if(!allowed())return;
  const peers=[...byPeer.keys()].sort((a,b)=>byPeer.get(a)!-byPeer.get(b)!);
  await peerOutboxDrain.drain(peers, async peer=>{
    if (!allowed() || !localOutboxAdmission.allowed(peer,performance.now())) return;
    const selection=peerRetryWindow.select(peer);
    const peerNow=Date.now();
    await dxdb.outbox.where("peer").equals(peer).each(row=>{
      if(allowed()&&isTorRetryDue(row,peerNow))selection.offer(row);
    });
    if(allowed())await retryPeerItems(peer,selection.items(),allowed,true);
  },
    allowed, () => console.warn("[onion] peer retry deferred"));
}

// ─── Reachability ────────────────────────────────────────────

const peerProbeFlights=new PeerProbeFlights();
export async function onionProbe(peer: string): Promise<boolean> {
  if (accountDeletionPending || stopping) return false;
  if (!isTorNativeAvailable() || !isTorServiceReady(torStatus) || !isValidOnion(peer)) return false;
  const current = observationEpoch.capture();
  const session=torStatus.networkSession;
  const active=()=>current()&&!accountDeletionPending&&!stopping&&isTorServiceReady(torStatus);
  return peerProbeFlights.run(peer,active,async()=>{
    try {
      const res = await TorTransport.probe({ onion: `${peer}:${ONION_SERVICE_PORT}`,
        ...(session===undefined?{}:{networkSession:session}) });
      if (!active()) return false;
      const reachable = nativeTorObservationFlag(res, "reachable",session);
      if (reachable !== null) markReachable(peer, reachable);
      return reachable === true;
    } catch {
      // A rejected bridge call has no trustworthy remote observation.
      return false;
    }
  });
}

export function onionIsConnectedTo(peer: string): boolean {
  if (accountDeletionPending || stopping || !isTorServiceReady(torStatus)) return false;
  const last = reachability.get(peer);
  return isFreshTorObservation(last, performance.now(), ONLINE_TTL_MS);
}

/** Probe the peer, announce ourselves and flush everything queued for it. */
export async function onionEnsureConnection(peer: string): Promise<boolean> {
  if (accountDeletionPending || stopping || !isValidOnion(peer)) return false;
  const current = observationEpoch.capture();
  if (onionIsConnectedTo(peer)) return true;
  const ok = await onionProbe(peer);
  if (!current() || accountDeletionPending || stopping) return false;
  if (ok) {
    await sendEphemeral(peer, "hello", {});
    if (!current() || accountDeletionPending || stopping) return false;
    await drainOutboxFor(peer);
  }
  return ok && current() && !accountDeletionPending && !stopping;
}

// ─── Ingress (transactional) ─────────────────────────────────

async function acceptRawFrame(raw: string): Promise<void> {
  if (accountDeletionPending || stopping) throw new Error("Inbound recovery paused");
  let outer: SealedFrame;
  try {
    outer = JSON.parse(raw) as SealedFrame;
  } catch {
    return;
  }
  if (!isPlausibleSealedFrame(outer)) return;
  // Persist with full signature to prevent truncated-ID collisions. A live
  // notification and native replay may attempt to save/process the same frame
  // simultaneously. Coalesce the complete durable operation by signed ID.
  const id = `${outer.from}:${outer.sig}`;
  await inboundFrameFlights.run(id, async () => {
    if (accountDeletionPending || stopping) throw new Error("Inbound recovery paused");
    // The same signature-derived key may appear in a malicious retransmit.
    // Never overwrite the first durably committed frame with different raw
    // ciphertext, even if two WebViews or crash replay races hit the DB.
    const admitted = await dxdb.transaction("rw", dxdb.inbox_raw, async () => {
      const existing = await dxdb.inbox_raw.get(id);
      if (!canReuseInboundRawId(existing?.raw, raw)) return false;
      if (!existing) {
        await dxdb.inbox_raw.add({ id, raw, receivedAt: Date.now() });
      }
      return true;
    });
    if (!admitted) {
      console.warn("[onion] rejected conflicting signed frame ID");
      return;
    }
    await processInboxRecord(id, raw);
  });
}

async function recoverInboxRow(id: string, active: () => boolean): Promise<void> {
  if (!active() || accountDeletionPending || stopping) return;
  await inboundFrameFlights.run(id, async () => {
    const current = await dxdb.inbox_raw.get(id);
    if (current && active() && !accountDeletionPending && !stopping) await processInboxRecord(current.id, current.raw);
  });
}

const rawInboxRecovery = new RawInboxRecovery({
  keys: (after, limit) => after === undefined
    ? dxdb.inbox_raw.orderBy("id").limit(limit).primaryKeys()
    : dxdb.inbox_raw.where("id").above(after).limit(limit).primaryKeys(),
  process: recoverInboxRow,
  report: () => console.warn("[onion] retaining failed inbox row for live retry"),
});

/** Replay every unprocessed inbound frame (crash / power-loss recovery). */
export function recoverInbox(active: () => boolean = () => true): Promise<number> {
  return recoveryTasks.run(recoverInboxPass,()=>active() && !accountDeletionPending && !stopping,0);
}
async function recoverInboxPass(active:()=>boolean):Promise<number> {
  if (!active()) return 0;
  await ensureLocalIdentity();
  if (!active()) return 0;
  // The encrypted native/JS queues may contain large frames (up to 8 MiB
  // each). Read only ordered primary keys first, then one ciphertext at a
  // time, avoiding an entire second queue copy in WebView heap.
  const ids = await dxdb.inbox_raw.orderBy("receivedAt").primaryKeys();
  for (const id of ids) {
    if (!active()) break;
    try {
      await recoverInboxRow(id, active);
    } catch (error) {
      console.warn("[onion] retaining failed inbox row for retry", error);
    }
  }
  return ids.length;
}

async function processInboxRecord(rawId: string, raw: string): Promise<void> {
  const self = await ensureLocalIdentity();
  let outer: SealedFrame;
  let inner: InnerFrame;
  try {
    outer = JSON.parse(raw) as SealedFrame;
    const opened = await openFrameAsync(outer, self, signingSecret as string);
    if (!opened || typeof opened !== "object" || Array.isArray(opened))
      throw new Error("Invalid decrypted frame");
    inner = opened as InnerFrame;
    if (typeof inner.kind !== "string" || !inner.body ||
        typeof inner.body !== "object" || Array.isArray(inner.body))
      throw new Error("Invalid decrypted frame body");
  } catch (e) {
    if (isPermanentlyInvalidInboundFrame(e)) {
      console.warn("[onion] permanently rejected authenticated frame structure");
      await dxdb.inbox_raw.delete(rawId);
      return;
    }
    // An unavailable crypto worker, temporarily unreadable identity, or a
    // JavaScript runtime error must NEVER erase a frame native Tor already
    // acknowledged as durably received. Rethrow so native replay retains it.
    console.warn("[onion] retaining inbound frame after transient open failure",
      e instanceof Error ? e.message : e);
    throw e;
  }
  const from = outer.from;
  if (updatesPeerPresence(inner.kind)) markReachable(from, true);

  switch (inner.kind) {
    case "dispatch": {
      const body = validateDispatchBody(inner.body.payload);
      if (!body) {
        await dxdb.inbox_raw.delete(rawId);
        return;
      }
      const payload: Record<string, unknown> = { ...body, from, to: self };
      const result = await commitDispatch(rawId, payload);
      if (shouldAckDispatch(result))
        await sendCommittedAck(from, String(payload.id)).catch(() => undefined);
      if (!accountDeletionPending && !stopping && shouldNotifyDispatch(result)) safeEach(incomingDispatchListeners, payload);
      return;
    }
    case "ack": {
      const ids = boundedAcknowledgements(inner.body.ids);
      // Capture at most 32 exact frame/history pairs; authenticate private
      // history outside the write transaction. A temporarily unavailable
      // key must not turn an ACK into a destructive queue update.
      const snapshots = await dxdb.transaction("r", [dxdb.outbox, dxdb.messages, dxdb.lifecycle], async () => {
        const result: Array<{ record: OutboxRecord; message?: StoredMessage;
          deleted: boolean; authenticated: boolean }> = [];
        for (const mid of ids) {
          const record = await dxdb.outbox.get(mid);
          if (!record || record.peer !== from) continue;
          const text = record.kind === "text_message";
          const deleted = text && hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(mid)));
          const message = text && !deleted ? await dxdb.messages.get(mid) : undefined;
          result.push({ record, message, deleted, authenticated: false });
        }
        return result;
      });
      for (const snapshot of snapshots) {
        try {
          if (snapshot.message) await openMessageBody(snapshot.message);
          snapshot.authenticated = true;
        } catch {
          // Other valid ACKs in this batch can still commit.
        }
      }
      const confirmedMessages: string[] = [];
      let deferred = false;
      await dxdb.transaction("rw", [dxdb.outbox, dxdb.messages, dxdb.lifecycle, dxdb.inbox_raw], async () => {
        for (const snapshot of snapshots) {
          const original = snapshot.record, mid = original.id;
          const rec = await dxdb.outbox.get(mid);
          if (!rec || !sameOutboxFrameForResult(rec, original)) continue;
          if (rec.kind !== "text_message") {
            await dxdb.outbox.delete(mid);
            continue;
          }
          const deleted = hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(mid)));
          const message = await dxdb.messages.get(mid);
          // A durable deletion marker or missing history can retire a frame,
          // but never manufacture a visible delivery event.
          if (deleted || !message) {
            await dxdb.outbox.delete(mid);
            continue;
          }
          if (!snapshot.authenticated || snapshot.deleted || !snapshot.message ||
              !sameMessageBody(snapshot.message, message) || !sameMessageBody(message, snapshot.message)) {
            deferred = true;
            continue;
          }
          const decision = planTextMessageAcknowledgement(message, mid, from, self, false);
          if (decision === "hold") { deferred = true; continue; }
          await dxdb.outbox.delete(mid);
          if (decision === "confirm") {
            await dxdb.messages.update(mid, { status: advanceDeliveryStatus(message.status, "delivered") });
            if (shouldNotifyMessageAcknowledgement(rec.kind, true)) confirmedMessages.push(mid);
          }
        }
        // Preserve the encrypted ACK for the existing recovery lane if any
        // exact text pair is temporarily unreadable. Committed siblings
        // disappear from outbox and will be idempotently skipped on replay.
        if (!deferred) await dxdb.inbox_raw.delete(rawId);
      });
      confirmedMessages.forEach((mid) => notifyDelivery(mid, "delivered"));
      if (deferred) throw new Error("Authenticated ACK history recovery deferred");
      return;
    }
    case "hello":
      await dxdb.inbox_raw.delete(rawId);
      // The committed hello can trigger tracked peer recovery without
      // blocking the incoming queue on a slow outbound socket.
      void drainOutboxFor(from).catch(() => console.warn("[onion] hello recovery deferred"));
      return;
    case "cover":
      // A valid, signed dummy frame; it is never a chat message and never
      // persisted outside the transient sealed inbox.
      await dxdb.inbox_raw.delete(rawId);
      return;
    case "blob_request": {
      await dxdb.inbox_raw.delete(rawId);
      const fileId = inner.body.fileId;
      const have = boundedChunkIndexes(inner.body.have);
      if (!validBlobFileId(fileId) || !have) return;
      const hasWindow = inner.body.windowStart !== undefined ||
        inner.body.windowCount !== undefined;
      // Authorize BEFORE fetching the Blob. A revoked peer must not force
      // repeated large reads of files they can no longer request.
      const parentId = await canPeerRequestBlob(from, fileId);
      const availableSize = parentId ? await getBlobTransferSize(fileId) : undefined;
      if (!parentId || availableSize === undefined) {
        await sendEphemeral(from, "blob_missing", { fileId });
        return;
      }
      const window = hasWindow
        ? boundedMediaTransferWindow(inner.body.windowStart, inner.body.windowCount,
          Math.max(1, Math.ceil(availableSize / BLOB_CHUNK_BYTES)))
        : null;
      if (hasWindow && !window) return;
      {
        // A 1 GB attachment may take hours. Never block the signed inbound
        // inbox and other chats while sending its individual Tor chunks.
        mediaSendGate.start(from, fileId, () =>
          sendBlob(from, fileId, (i) => !have.has(i) &&
            (!window || (i >= window.start && i < window.start + window.count)), parentId));
      }
      return;
    }
    case "blob_sync_request": {
      await dxdb.inbox_raw.delete(rawId);
      const missing = boundedChunkIndexes(inner.body.missing);
      if (!missing) return;
      const requestedFile = inner.body.fileId;
      if (!validBlobFileId(requestedFile)) return;
      const parentId = await canPeerRequestBlob(from, requestedFile);
      if (parentId && await hasBlob(requestedFile)) {
        mediaSendGate.start(from, requestedFile, () =>
          sendBlob(from, requestedFile, (i) => missing.has(i), parentId));
      }
      return;
    }
    case "blob_chunk":
      // Chunks are transient until their parent blob is assembled. Keep the
      // sealed frame on disk if processing fails; replay can retry safely.
      await acceptBlobChunk(from, inner.body);
      await dxdb.inbox_raw.delete(rawId);
      return;
    case "blob_missing": {
      await dxdb.inbox_raw.delete(rawId);
      const fileId = inner.body.fileId;
      if (!validBlobFileId(fileId)) return;
      const pending = blobRequests.get(fileId);
      if (pending && pending.peer === from && !partialReceives.has(fileId)) {
        blobRequests.delete(fileId);
        pending.resolve(false);
      }
      return;
    }
    default:
      await dxdb.inbox_raw.delete(rawId);
  }
}

/**
 * Persist a decrypted dispatch payload and drop its raw frame in the same
 * transaction. Returns false for duplicates (already committed earlier).
 */
async function commitDispatch(rawId: string, payload: Record<string, unknown>): Promise<DispatchCommitResult> {
  const type = String(payload.type || "");
  const id = String(payload.id || "");
  let fresh = false;
  let rejected = false;
  if (!isValidDispatchId(payload.id)) {
    await dxdb.inbox_raw.delete(rawId);
    return "rejected";
  }
  // Crypto must finish before opening an IndexedDB write transaction.
  const validatedMessage = type === "text_message" ? validateIncomingTextMessage(payload) : null;
  const preparedMessage = validatedMessage && isMessageWithinRetention(validatedMessage)
    ? await prepareMessageBody(validatedMessage as StoredMessage) : null;
  const messageSnapshot = preparedMessage ? await dxdb.messages.get(id) : undefined;
  const openedMessage = messageSnapshot ? await openMessageBody(messageSnapshot) : undefined;
  const incomingRemoteProfile = type === "profile_update" &&
    typeof payload.from === "string"
    ? validateSharedProfile(payload.profile, payload.from) : null;
  const profileKey = incomingRemoteProfile ? await remoteProfileDataKey() : null;
  const preparedProfile = incomingRemoteProfile
    ? (profileKey ? { ...await sealRemoteProfile(profileKey, incomingRemoteProfile) }
      : { ...incomingRemoteProfile }) : null;
  // Validate the edit shape before key access. Actual parent and policy
  // authorization is repeated in the same durable inbound transaction.
  let preparedEdit: Record<string, unknown> | undefined;
  if (type === "message_lifecycle") {
    const ck = boundedDispatchString(payload.chatKey, 256);
    const mid = boundedDispatchString(payload.messageId);
    const sender = payload.from, recipient = payload.to;
    if (ck && mid && typeof sender === "string" && typeof recipient === "string" &&
        canApplyRemoteLifecycle({ from: sender, to: recipient }, sender, recipient, ck, payload.patch) &&
        typeof payload.patch.editedText === "string") {
      preparedEdit = await prepareEditPatch(`${ck}::${mid}`, payload.patch);
    }
  }
  const reactionMid = type === "message_reaction" ? boundedDispatchString(payload.messageId) : undefined;
  const reactionAt = payload.updatedAt;
  const reactionEmoji = payload.emoji;
  const preparedReaction = reactionMid && reactionMid.length <= 128 &&
    typeof payload.from === "string" && typeof reactionAt === "number" &&
    Number.isSafeInteger(reactionAt) && reactionAt > 0 && reactionAt <= Date.now()+60_000 &&
    (reactionEmoji === null || (typeof reactionEmoji === "string" && !!reactionEmoji && reactionEmoji.length <= 24))
    ? await prepareStoredReaction({
      key:JSON.stringify(["reaction",payload.from,reactionMid,payload.from]),
      chatKey:"reaction::"+payload.from,messageId:reactionMid,updatedAt:reactionAt,
      data:{reactorId:payload.from,emoji:reactionEmoji},
    }) : undefined;
  const incomingReactionParent=preparedReaction && reactionMid
    ? await authenticateReactionParent(await dxdb.messages.get(reactionMid)) : undefined;
  const previousReaction=preparedReaction ? await dxdb.lifecycle.get(preparedReaction.key) : undefined;
  if (previousReaction) await openStoredReaction(previousReaction);
  const previousProfile=incomingRemoteProfile
    ? await dxdb.lifecycle.get(`profile::${incomingRemoteProfile.userId}`) : undefined;
  if (previousProfile && incomingRemoteProfile) {
    if (previousProfile.chatKey!=="remote-profile" || previousProfile.messageId!==incomingRemoteProfile.userId)
      throw new Error("Remote profile identity mismatch");
    const decoded=await openRemoteProfile(profileKey,incomingRemoteProfile.userId,previousProfile.data);
    if (decoded.updatedAt!==previousProfile.updatedAt)
      throw new Error("Remote profile revision authentication mismatch");
  }
  await dxdb.transaction("rw", [
    dxdb.messages, dxdb.inbox_raw, dxdb.lifecycle, dxdb.contacts,
    dxdb.blobs, dxdb.partial_chunks, dxdb.outbox,
  ], async () => {
    if (type === "text_message") {
      const validated = validatedMessage;
      if (!validated || !preparedMessage || !isMessageWithinRetention(validated)) rejected = true;
      if (validated && !rejected) {
        const erased = await dxdb.lifecycle.get(deletedMessageKey(id));
        if (hasStoredDeletedMessageMarker(erased)) {
          // Do not ACK a different sender's collision with a deleted ID.
          // The original redacted shell still knows both participants.
          if (!deletedRetryMatchesKnownParticipants(
            await dxdb.messages.get(id), validated,
          )) rejected = true;
        } else {
          const existing = await dxdb.messages.get(id);
          if (!existing) {
            // A signed new message may reference an already consumed file.
            // Preserve the text and single-use shell, not a renewed view.
            // Ordinary shared references retain metadata for exact duplicate
            // matching; the canonical marker still denies their media access.
            const fileId=messageMediaFileId(preparedMessage);
            const marker=fileId && validated.oneTimeView===true
              ? await dxdb.lifecycle.get(consumedMediaKey(fileId)) : undefined;
            await dxdb.messages.add(preserveConsumedMediaOnWrite(preparedMessage!,undefined,marker));
            fresh = true;
          } else if (!duplicateMessageMatches(useAuthenticatedBody(existing, messageSnapshot, openedMessage), validated)) {
          // A collision from another sender is NOT a successful duplicate.
            rejected = true;
          }
        }
      }
    } else if (type === "message_status") {
      const mid = boundedDispatchString(payload.messageId) ?? "";
      const msg = await dxdb.messages.get(mid);
      if (msg && msg.from === payload.to && msg.to === payload.from && payload.status === "read") {
        if (msg.status !== "read") {
          await dxdb.messages.update(mid, { status: "read" });
          fresh = true;
        }
      } else {
        rejected = true;
      }
    } else if (type === "message_reaction") {
      const mid = boundedDispatchString(payload.messageId) ?? "";
      const original = await dxdb.messages.get(mid);
      const erased = mid ? await dxdb.lifecycle.get(deletedMessageKey(mid)) : undefined;
      const emoji = payload.emoji;
      if (hasReactionDeletionMarker(erased) ||
          !canReactToVisibleMessage(
            original, String(payload.from), String(payload.to), erased?.data,
          ) ||
          (emoji !== null && (typeof emoji !== "string" || !emoji.length || emoji.length > 24)) ||
          mid.length > 128) {
        rejected = true;
        await dxdb.inbox_raw.delete(rawId);
        return;
      }
      const key = JSON.stringify(["reaction", String(payload.from), mid, String(payload.from)]);
      const incomingAt = typeof payload.updatedAt === "number" ? payload.updatedAt : NaN;
      if (!Number.isSafeInteger(incomingAt) || incomingAt <= 0 || incomingAt > Date.now() + 60_000) {
        rejected = true;
        await dxdb.inbox_raw.delete(rawId);
        return;
      }
      const timestamp = incomingAt;
      const previous = await dxdb.lifecycle.get(key);
      if (!sameReactionParent(incomingReactionParent,original) ||
          !sameReactionSnapshot(previousReaction,previous))
        throw new Error("Reaction state changed during inbound authentication");
      if (shouldApplyRemoteReaction(previous?.updatedAt, timestamp)) {
        if (!preparedReaction || preparedReaction.key !== key ||
            preparedReaction.updatedAt !== timestamp) {
          rejected = true;
          await dxdb.inbox_raw.delete(rawId);
          return;
        }
        await dxdb.lifecycle.put(preparedReaction);
        fresh = true;
      }
    } else if (type === "profile_update") {
      // Validate and persist before ACK. Only an existing contact may update
      // their own profile; the authenticated frame sender is authoritative.
      const sender = String(payload.from || "");
      const profile = validateSharedProfile(payload.profile, sender);
      const contact = profile ? await dxdb.contacts.get(sender) : undefined;
      if (!profile || !contact || !preparedProfile ||
          hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(sender)))) {
        rejected = true;
        await dxdb.inbox_raw.delete(rawId);
        return;
      }
      const key = `profile::${sender}`;
      const previous = await dxdb.lifecycle.get(key);
      if (!sameRemoteProfileRow(previous,previousProfile))
        throw new Error("Profile changed during inbound authentication");
      // The encrypted row retains its indexed timestamp, not plaintext data.
      if (!previous || previous.updatedAt < profile.updatedAt) {
        await dxdb.lifecycle.put({
          key, chatKey: "remote-profile", messageId: sender,
          data: preparedProfile, updatedAt: profile.updatedAt,
        });
        fresh = true;
      }
    } else if (type === "history_protection") {
      const enabled = payload.enabled;
      const time = payload.updatedAt;
      const from = String(payload.from || "");
      if (typeof enabled !== "boolean" || typeof time !== "number" ||
          !Number.isSafeInteger(time) || time <= 0 || time > Date.now() + 600_000 ||
          !(await dxdb.contacts.get(from)) ||
          hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(from)))) {
        rejected = true;
      } else {
        const key = `history-protection::remote::${from}`;
        const previous = await dxdb.lifecycle.get(key);
        // A valid signed update may repair a damaged remote advisory row,
        // but must not roll back its last structurally valid indexed revision.
        let priorRevision = 0;
        try { priorRevision = readHistoryProtectionAuthority(previous, from, "remote")?.updatedAt ?? 0; }
        catch {
          if (previous && Number.isSafeInteger(previous.updatedAt) && previous.updatedAt > 0)
            priorRevision = previous.updatedAt;
        }
        if (time > priorRevision) {
          await dxdb.lifecycle.put({ key, chatKey: "history-protection-remote",
            messageId: from, data: { enabled, updatedAt: time }, updatedAt: time });
          fresh = true;
        }
      }
    } else if (type === "message_lifecycle") {
      const ck = boundedDispatchString(payload.chatKey, 256) ?? "";
      const mid = boundedDispatchString(payload.messageId) ?? "";
      if (ck && mid) {
        const original = await dxdb.messages.get(mid);
        const sender = String(payload.from || "");
        const recipient = String(payload.to || "");
        const expectedChatKey = [sender, recipient].sort().join("__");
        // An authenticated sender may still send null, arrays or primitives.
        // "in" checks inside history protection must never throw on them,
        // leaving a hostile frame stuck in the durable inbox.
        const patchInput = payload.patch;
        if (!patchInput || typeof patchInput !== "object" || Array.isArray(patchInput)) {
          rejected = true;
          await dxdb.inbox_raw.delete(rawId);
          return;
        }
        const patch = patchInput as Record<string, unknown>;
        const protectedRecord = await dxdb.lifecycle.get(`history-protection::local::${sender}`);
        if (deniedByStoredHistoryProtection(protectedRecord, patch, sender)) {
          rejected = true;
          await dxdb.inbox_raw.delete(rawId);
          return;
        }
        if (!canApplyRemoteLifecycle(original, sender, recipient, ck, patch)) {
          rejected = true;
          await dxdb.inbox_raw.delete(rawId);
          return;
        }
        const key = `${ck}::${mid}`;
        const priorRecord = await dxdb.lifecycle.get(key);
        const prev = priorRecord?.data || { messageId: mid };
        if (hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(mid))) &&
            patch.deletedForEveryone !== true) {
          rejected = true;
          await dxdb.inbox_raw.delete(rawId);
          return;
        }
        if (!canMutateDeletedMessage(prev, patch)) {
          // A retry of the same authenticated deletion must receive an ACK.
          // Otherwise the sender's durable outbox will retry it forever.
          // A later edit/pin is still rejected without modifying the tombstone.
          if (!isDuplicateRemoteDeletion(prev, patch)) rejected = true;
          await dxdb.inbox_raw.delete(rawId);
          return;
        }
        if (!acceptsLifecycleTimestamp(prev.remoteUpdatedAt, payload.updatedAt)) {
          await dxdb.inbox_raw.delete(rawId);
          return;
        }
        const next: Record<string, unknown> = {
          ...mergeStoredEdit(prev, preparedEdit ?? patch),
          messageId: mid,
          updatedAt: payload.updatedAt,
          remoteUpdatedAt: payload.updatedAt,
        };
        if (patch.clearPin) {
          delete next.pinnedAt;
          delete next.pinnedBy;
        }
        if (patch.deletedForEveryone === true) {
          // A verified deletion should not merely hide text in React while
          // retaining recoverable plaintext and media in IndexedDB.
          const originalStored = await dxdb.messages.get(mid);
          if (originalStored) {
            // An old chat can contain thousands of rows. Count shared
            // attachment references by cursor without cloning every message
            // into JS memory during an authenticated remote deletion.
            const mediaId = messageMediaFileId(originalStored);
            const stillReferenced = mediaId ? await dxdb.messages.filter((row) =>
              row.id !== mid && messageMediaFileId(row) === mediaId
            ).count() > 0 : false;
            const orphaned = mediaId && !stillReferenced ? [mediaId] : [];
            await dxdb.messages.put(redactLocalMessage(originalStored));
            if (orphaned.length) {
              await dxdb.blobs.bulkDelete(orphaned);
              await dxdb.partial_chunks.where("fileId").anyOf(orphaned).delete();
            }
          }
          // A signed global deletion is also terminal for local pending
          // reactions. Cancel immutable reaction-event outbox IDs while the
          // same IndexedDB transaction removes their lifecycle records.
          const reactions = await dxdb.lifecycle.where("messageId").equals(mid)
            .filter((row) => row.chatKey.startsWith("reaction::")).toArray();
          const reactionIds = queuedReactionEventIds(reactions);
          if (reactionIds.length) await dxdb.outbox.bulkDelete(reactionIds);
          if (reactions.length)
            await dxdb.lifecycle.bulkDelete(reactions.map((row) => row.key));
          // Prevent late retries and old backups from recreating the deleted
          // message body even when a visible tombstone shell is retained.
          const now = Date.now();
          await dxdb.lifecycle.put({
            key: deletedMessageKey(mid),
            chatKey: LOCAL_DELETED_CHAT_KEY, messageId: mid,
            data: { deleted: true, deletedAt: now }, updatedAt: now,
          });
          delete next.editedText;
          delete next.sealedEditedText;
          next.isEdited = false;
        }
        await dxdb.lifecycle.put({
          key,
          chatKey: ck,
          messageId: mid,
          data: next,
          updatedAt: Date.now(),
        });
      } else {
        // An incomplete lifecycle command is not a valid delivered event.
        rejected = true;
      }
      if (!rejected) fresh = true;
    } else if (type === "friend_request" || type === "friend_request_status") {
      // The second database decides whether the event really changed state.
      // A signed replay is ACKed but MUST NOT re-notify or un-accept friends.
    } else {
      // Unknown events must not be surfaced as successfully handled features.
      rejected = true;
      fresh = false;
    }
    // Friend requests are persisted in a second IndexedDB database. Keep
    // the sealed frame until that database has fully committed as well.
    if (!isLegacyFriendEvent(type)) await dxdb.inbox_raw.delete(rawId);
  });
  if (type === "friend_request") {
    const request = validateIncomingFriendRequest(payload);
    if (!request) {
      await dxdb.inbox_raw.delete(rawId);
      return "rejected";
    }
    const key = `friend-req-in-${request.from}`;
    const change = await updateLegacySetting<typeof request>(key, (previous) =>
      shouldApplyIncomingFriendRequest(previous, request.timestamp)
        ? request : undefined);
    fresh = change.changed;
  }
  if (type === "friend_request_status" && payload.status === "accepted") {
    const change = await updateLegacySetting<Record<string, unknown>>(
      `friend-req-out-${payload.from}`, (previous) => {
        if (!previous || previous.to !== payload.from ||
            previous.status === "accepted" || previous.status === "declined") return undefined;
        return { ...previous, status: "accepted" };
      });
    fresh = change.changed;
  } else if (type === "friend_request_status") {
    // Unrecognized statuses are not acknowledged as supported updates.
    rejected = true;
  }
  // Only acknowledge the remote peer after BOTH databases have committed.
  // If a power loss happens here, recoverInbox safely repeats the idempotent
  // legacy write; the sender will not be ACKed until it is durable.
  if (isLegacyFriendEvent(type)) await dxdb.inbox_raw.delete(rawId);
  return rejected ? "rejected" : fresh ? "committed" : "duplicate";
}

/** Keep a file private to the chat participants to whom it was sent. */
/** Find a live signed parent WITHOUT reading the private attachment.
 * A shared file remains accessible if one parent is deleted and another
 * legitimate message still references it.
 */
async function canPeerRequestBlob(peer: string, fileId: string): Promise<StoredMessage | null> {
  if (!validBlobFileId(fileId) || !isValidOnion(peer) ||
      !/^[a-z2-7]{56}\.onion$/.test(peer)) return null;
  const self = await ensureLocalIdentity();
  const candidates = await dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
    const revoked = await dxdb.lifecycle.get(removedContactKey(peer));
    const consumed = await dxdb.lifecycle.get(consumedMediaKey(fileId));
    if (hasStoredContactRevocation(revoked) || hasStoredConsumedMediaMarker(consumed))
      return [];
    const live: StoredMessage[] = [];
    // Only load matching primary keys, not every full chat message.
    const ids = await dxdb.messages.where("to").equals(peer)
      .filter((row) => row.from === self && messageMediaFileId(row) === fileId)
      .primaryKeys();
    for (const id of ids) {
      if (typeof id !== "string") continue;
      const [row, deleted] = await Promise.all([
        dxdb.messages.get(id),
        dxdb.lifecycle.get(deletedMessageKey(id)),
      ]);
      if (row && mayShareOutgoingAttachment(row, self, peer, fileId, deleted, consumed, revoked))
        live.push(row);
    }
    return live;
  });
  for (const candidate of candidates) {
    try { await openMessageBody(candidate); } catch { continue; }
    if (await mayContinueBlobSend(peer,fileId,candidate)) return candidate;
  }
  return null;
}

/** Recheck just the indexed message ID before every streamed Tor chunk,
 * avoiding O(chat history length × chunk count) scanning.
 */
async function mayContinueBlobSend(
  peer: string, fileId: string, snapshot: StoredMessage,
): Promise<boolean> {
  const self = await ensureLocalIdentity();
  return dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
    const [parent, deleted, consumed, revoked] = await Promise.all([
      dxdb.messages.get(snapshot.id),
      dxdb.lifecycle.get(deletedMessageKey(snapshot.id)),
      dxdb.lifecycle.get(consumedMediaKey(fileId)),
      dxdb.lifecycle.get(removedContactKey(peer)),
    ]);
    return !!parent && sameMessageBody(snapshot,parent) &&
      mayShareOutgoingAttachment(parent, self, peer, fileId, deleted, consumed, revoked);
  });
}

// ─── Blob transfer (sealed, chunked, resumable) ──────────────

// Keep bulk media sending away from the inbound transaction/replay path.
// Concurrent requests for one transfer are coalesced; receivers can retry
// missing pieces. A hard global limit prevents peer-controlled send storms.
const mediaSendGate = new MediaSendGate(4, (error) =>
  console.warn("[onion] background media transfer failed", error));

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sendBlob(
  peer: string, fileId: string, include: (index: number) => boolean,
  authorizedParentId: StoredMessage,
) {
  const rec = await getBlobTransferSource(fileId);
  if (!rec) return;
  // Stream each slice separately. Never materialize a 1 GB attachment in RAM.
  const totalChunks = Math.max(1, Math.ceil(rec.size / BLOB_CHUNK_BYTES));
  let parentId = authorizedParentId;
  try {
  for (let index = 0; index < totalChunks; index++) {
    if (!include(index)) continue;
    // A chat deletion or one-time revocation must stop an already-running
    // bulk send; do not hold the old Blob as perpetual access permission.
    if (!(await hasBlob(fileId))) return;
    if (!(await mayContinueBlobSend(peer, fileId, parentId))) {
      // If one shared parent vanished, check for another live signed parent.
      const replacement = await canPeerRequestBlob(peer, fileId);
      if (!replacement) return;
      parentId = replacement;
    }
    const slice = await rec.read(
      index * BLOB_CHUNK_BYTES, Math.min(rec.size, (index + 1) * BLOB_CHUNK_BYTES),
    );
    if (!slice) return;
    try {
      // Recheck both after the read and after asynchronous frame sealing.
      // Stop a transfer on account shutdown or newly revoked permission.
      const active = () => !accountDeletionPending && !stopping;
      const authorized = async () => active() &&
        chatAllowsOutbound(await getChatPreferences(peer)) &&
        await hasBlob(fileId) && await mayContinueBlobSend(peer, fileId, parentId);
      if (!await authorized()) return;
      const ok = await sendEphemeral(peer, "blob_chunk", {
        fileId,
        index,
        totalChunks,
        name: rec.name,
        mimeType: rec.mimeType,
        data: bytesToBase64(slice),
        digest: chunkDigest(slice),
      }, active, authorized);
      if (!ok) return;
    } finally {
      // The mutable transfer buffer is ours; do not retain private bytes.
      slice.fill(0);
    }
  }
  } finally { rec.close(); }
}

async function acceptBlobChunk(from: string, body: Record<string, unknown>): Promise<void> {
  const fileId = body.fileId;
  if (!validBlobFileId(fileId)) return;
  // Two signed chunk frames can arrive from live Tor and replay at once.
  // Serialize one file's lifecycle/chunk writes and final assembly so the
  // same file cannot be assembled twice or resolve the request prematurely.
  await inboundChunkQueue.run(fileId, () => persistBlobChunk(from, body));
}

async function persistBlobChunk(from: string, body: Record<string, unknown>): Promise<void> {
  const fileId = body.fileId;
  if (!validBlobFileId(fileId)) return;
  const pending = blobRequests.get(fileId);
  // A consumed one-time attachment may not be re-created by a late Tor frame.
  if (fileId && await dxdb.lifecycle.get(consumedMediaKey(fileId))) return;
  // Reject unsolicited frames, unexpected senders and abusive chunk counts.
  const index = body.index;
  const chunks = body.totalChunks;
  const base64 = body.data;
  if (!pending || pending.peer !== from ||
      typeof index !== "number" || typeof chunks !== "number" ||
      typeof base64 !== "string" ||
      !Number.isSafeInteger(index) || !Number.isSafeInteger(chunks) ||
      chunks < 1 || chunks > Math.ceil((1024 * 1024 * 1024) / BLOB_CHUNK_BYTES) ||
      index < 0 || index >= chunks ||
      base64.length > 80000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return;
  if (typeof body.name !== "string" || !body.name || body.name.length > 255 ||
      typeof body.mimeType !== "string" || !body.mimeType || body.mimeType.length > 128) return;
  const prior = partialReceives.get(fileId);
  if (prior && (prior.from !== from || prior.totalChunks !== chunks ||
      prior.name !== body.name || prior.mimeType !== body.mimeType)) return;
  const entry: PartialReceive = prior || {
    fileId,
    from,
    name: body.name,
    mimeType: body.mimeType,
    totalChunks: chunks,
    received: new Set<number>(),
    updatedAt: Date.now(),
  };
  // Verify a decoded chunk before accepting it into the assembly buffer.
  // Legacy senders without an integrity field must update before transfer.
  let chunkBytes: Uint8Array;
  try { chunkBytes = base64ToBytes(base64); } catch { return; }
  try {
  if (chunkBytes.length > BLOB_CHUNK_BYTES ||
      (index !== chunks - 1 && chunkBytes.length !== BLOB_CHUNK_BYTES) ||
      !matchesChunkDigest(chunkBytes, body.digest)) return;
  // Keep only received indexes in RAM. The verified bytes live in Dexie,
  // avoiding gigabytes of base64 strings for large attachments.
  const key = JSON.stringify([fileId, from, index]);
  const diskChunk = await dxdb.partial_chunks.get(key);
  let actualOldDigest: string | undefined;
  let actualOldSize: number | undefined;
  if (diskChunk) {
    let bytes: Uint8Array | undefined;
    try {
      bytes = await readIncomingChunk(diskChunk);
      actualOldDigest = chunkDigest(bytes);
      actualOldSize = bytes.length;
    } catch {
      // Only the same recorded digest can justify a repair without a
      // readable original. A key failure cannot enable plaintext fallback.
    } finally { bytes?.fill(0); }
    if (!mayRepairPersistedChunk(diskChunk,
      { key, fileId, from, index, digest: String(body.digest) }, actualOldDigest)) return;
  }
  const storedValid = !!diskChunk && belongsToChunkManifest(diskChunk, entry) &&
    actualOldDigest === diskChunk.digest && actualOldSize === chunkBytes.length;
  const needsWrite = !storedValid || (shouldEncryptPartialChunks() && diskChunk?.encrypted !== 1);
  if (blobRequests.get(fileId) !== pending || accountDeletionPending || stopping ||
      !chatAllowsOutbound(await getChatPreferences(from))) return;
  // Reuse verified duplicates without another encryption or disk write.
  const protectedPayload = needsWrite ? await sealIncomingChunk(key, chunkBytes) : undefined;
  if (diskChunk && hasProtectedPartialChunkMarker(diskChunk) &&
      protectedPayload && protectedPayload.encrypted !== 1) return;
  // Atomically authorize the current parent message and write the chunk.
  // Deletion and consumed-media purges use this same lifecycle table, so a
  // delayed chunk cannot recreate unreferenced media after a user deletes it.
  const recipient = await ensureLocalIdentity();
  if (!chatAllowsOutbound(await getChatPreferences(from))) return;
  const authenticated = await authorizedIncomingParents(fileId, from, entry);
  if (!authenticated.length || blobRequests.get(fileId) !== pending) return;
  const persisted = await dxdb.transaction("rw", [
    dxdb.messages, dxdb.lifecycle, dxdb.partial_chunks,
  ], async () => {
    // A fileId may be referenced by multiple authenticated messages.
    // The first matching parent might be locally deleted even while another
    // reference is live. Materialize ONLY metadata-matching parents, and
    // authorize against tombstones in this same atomic write transaction.
    if (blobRequests.get(fileId) !== pending || accountDeletionPending || stopping ||
        hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(from)))) return false;
    const matching = await dxdb.messages.where("from").equals(from)
      .filter((msg) => (msg.oneTimeConsumed === undefined || msg.oneTimeConsumed === false) && matchesIncomingChunkManifest(
        msg, from, recipient, fileId, entry.name, entry.mimeType,
        chunks, BLOB_CHUNK_BYTES,
      )).toArray();
    const consumed = await dxdb.lifecycle.get(consumedMediaKey(fileId));
    if (!await hasAuthorizedAttachmentParent(matching, async (parent) => {
      // Match the exact signed file length BEFORE saving another chunk.
      // A wrong-size final chunk used to occupy storage until assembly
      // failed the later whole-file metadata check.
      if (!authenticated.some(snapshot => sameMessageBody(snapshot,parent))) return false;
      const size = (parent.media as { size?: unknown } | undefined)?.size;
      if (!matchesSignedChunkByteLength(
        size, chunks, index, chunkBytes.length, BLOB_CHUNK_BYTES,
      )) return false;
      const deleted = await dxdb.lifecycle.get(deletedMessageKey(parent.id));
      return mayPersistIncomingChunkFromRows(deleted, consumed);
    })) return false;
    const current = await dxdb.partial_chunks.get(key);
    if (!samePersistedChunkSnapshot(diskChunk, current) ||
        blobRequests.get(fileId) !== pending || accountDeletionPending || stopping) return false;
    if (protectedPayload) {
      await dxdb.partial_chunks.put({
        key, fileId, from, index, totalChunks: chunks,
        name: entry.name, mimeType: entry.mimeType,
        digest: String(body.digest),
        ...protectedPayload, updatedAt: Date.now(),
      });
    }
    return true;
  });
  chunkBytes.fill(0);
  if (blobRequests.get(fileId) !== pending || accountDeletionPending || stopping) return;
  if (!persisted) {
    partialReceives.delete(fileId);
    if (blobRequests.get(fileId) === pending) {
      blobRequests.delete(fileId);
      pending.resolve(false);
    }
    return;
  }
  entry.received.add(index);
  entry.updatedAt = Date.now();
  // A large Tor transfer can legitimately take longer than two minutes.
  // Only an actual newly verified chunk extends the inactivity deadline;
  // duplicate retransmissions cannot keep a stalled download alive forever.
  if (!storedValid) pending.lastProgressAt = performance.now();
  partialReceives.set(fileId, entry);
  if (entry.received.size < entry.totalChunks) return;
  const assembled = await assemblePersistedBlob(fileId, from, pending, entry);
  if (assembled === "incomplete" || blobRequests.get(fileId) !== pending) return;
  partialReceives.delete(fileId);
  const request = blobRequests.get(fileId);
  if (request === pending && request.peer === from) {
    blobRequests.delete(fileId);
    request.resolve(assembled === "saved");
  }
  } finally { chunkBytes.fill(0); }
}

/** Assemble only validated persisted parts, without keeping another whole-file
 * copy in JavaScript memory. Safe to run again after a crash.
 */
type AssemblyOutcome = "saved" | "incomplete" | "rejected";
async function assemblePersistedBlob(fileId: string, from: string,
  request: BlobRequest, entry: PartialReceive): Promise<AssemblyOutcome> {
  const active=()=>!accountDeletionPending && !stopping &&
    blobRequests.get(fileId)===request && partialReceives.get(fileId)===entry;
  if (!active()) return "incomplete";
  const invalidate=(index?:number):AssemblyOutcome=>{
    if (active()) {
      invalidateAssemblyProgress(entry.received,index);
      entry.updatedAt=Date.now();
    }
    return "incomplete";
  };
  // Keep metadata/indexes only. A 1 GiB transfer can contain 20,000+
  // Blob-bearing records; toArray() would duplicate them all in WebView RAM
  // before a single byte is assembled. Validate the complete manifest first.
  const records: Array<{
    key: string; fileId: string; from: string; index: number;
    totalChunks: number; name: string; mimeType: string;
    digest: string; size: number;
  }> = [];
  await dxdb.partial_chunks.where("fileId").equals(fileId).each((row) => {
    if (!belongsToChunkManifest(row, entry)) return;
    records.push({
      key: row.key, fileId: row.fileId, from: row.from, index: row.index,
      totalChunks: row.totalChunks, name: row.name, mimeType: row.mimeType,
      digest: row.digest, size: persistedChunkPlainSize(row),
    });
  });
  if (!active()) return "incomplete";
  const ordered = orderedCompleteChunkSet(records, fileId, from);
  if (!ordered) return invalidate();
  const parts: BlobPart[] = [];
  for (const row of ordered) {
    if (!active()) return "incomplete";
    // Read one encrypted chunk at a time and reject changes made between
    // manifest scan and read; never retain full IndexedDB row arrays.
    const current = await dxdb.partial_chunks.get(row.key);
    if (!current || current.fileId !== row.fileId || current.from !== row.from ||
        current.index !== row.index || current.totalChunks !== row.totalChunks ||
        current.name !== row.name || current.mimeType !== row.mimeType ||
        current.digest !== row.digest ||
        persistedChunkPlainSize(current) !== row.size) return invalidate(row.index);
    let bytes:Uint8Array|undefined;
    try {
      bytes=await readIncomingChunk(current);
      if (!active()) return "incomplete";
      if (bytes.length!==row.size || !matchesChunkDigest(bytes,row.digest))
        return invalidate(row.index);
      request.lastProgressAt=performance.now();
      if (current.encrypted===undefined) {
        try { await upgradeVerifiedLegacyChunk(current,bytes); }
        catch { console.warn("[onion] legacy chunk upgrade deferred"); }
      }
      if (!active()) return "incomplete";
      parts.push(new Blob([new Uint8Array(bytes)]));
    } catch {
      return invalidate(row.index);
    } finally { bytes?.fill(0); }
  }
  const first = ordered[0];
  // Recheck after digest verification: revocation can race a large assembly.
  if (!await authorizeIncomingTransfer(fileId,from,entry)) return active()?"rejected":"incomplete";
  if (!active()) return "incomplete";
  const assembled = new Blob(parts, { type: first.mimeType });
  // Hashes verify transport integrity, NOT whether the file is safe.
  // Apply the same offline signature policy to completed incoming files as
  // to outgoing uploads before storing them as downloadable media.
  const inspected = await inspectAttachmentBlob(first.name, first.mimeType, assembled);
  if (!active()) return "incomplete";
  if (!await authorizeIncomingTransfer(fileId,from,entry)) return active()?"rejected":"incomplete";
  const owner=await ensureLocalIdentity();
  if (!active()) return "incomplete";
  const saved = inspected.safe && await putReceivedBlob(
    fileId, assembled, first.name, first.mimeType, from, owner, active,
  );
  // Only the current request may remove durable parts after completion.
  // A cancelled owner must leave resumable data for its successor.
  if (!active()) return "incomplete";
  if (saved || !inspected.safe) await dxdb.transaction("rw",dxdb.partial_chunks,async()=>{
    // Remove only the exact transfer's canonical rows, not other peer
    // manifests sharing a file ID. Other cleanup remains policy-owned.
    if (active()) await dxdb.partial_chunks.where("fileId").equals(fileId)
      .filter(row => belongsToChunkManifest(row, entry)).delete();
  });
  return active() ? (saved ? "saved" : "rejected") : "incomplete";
}

/** Durable signed parent authority for initial and resumed requests. */
async function authorizedIncomingParents(fileId: string, source: string,
  manifest?: Pick<PartialReceive, "name" | "mimeType" | "totalChunks">): Promise<StoredMessage[]> {
  if (accountDeletionPending || stopping ||
      !chatAllowsOutbound(await getChatPreferences(source))) return [];
  const owner = selfOnion;
  if (!owner) return [];
  const request = blobRequests.get(fileId);
  const proofs = request?.peer === source
    ? (request.parentProofs ??= new AttachmentParentProofs())
    : new AttachmentParentProofs();
  const readLive = () => dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
    if (owner !== selfOnion ||
        hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(source))) ||
        hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(consumedMediaKey(fileId)))) return [];
    const parents = await dxdb.messages.where("from").equals(source)
      .filter(msg => isExpectedIncomingAttachment(msg, source, owner, fileId) &&
        (msg.oneTimeConsumed === undefined || msg.oneTimeConsumed === false) &&
        (!manifest || matchesIncomingChunkManifest(msg, source, owner, fileId,
          manifest.name, manifest.mimeType, manifest.totalChunks, BLOB_CHUNK_BYTES))).toArray();
    const live: StoredMessage[] = [];
    for (const parent of parents) {
      if (!hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(parent.id))))
        live.push(parent);
    }
    return live;
  });
  const candidates = await readLive();
  const verified: StoredMessage[] = [];
  for (const candidate of candidates) {
    if (await proofs.authenticate(candidate)) verified.push(candidate);
  }
  if (!verified.length || accountDeletionPending || stopping ||
      owner !== selfOnion || (request && blobRequests.get(fileId) !== request)) return [];
  // Do not use an authenticated but subsequently replaced/deleted parent.
  return (await readLive()).filter(row =>
    verified.some(snapshot => sameMessageBody(snapshot,row)));
}
async function authorizeIncomingTransfer(fileId: string, source: string,
  manifest?: Pick<PartialReceive, "name" | "mimeType" | "totalChunks">): Promise<boolean> {
  return (await authorizedIncomingParents(fileId, source, manifest)).length > 0;
}

/** Only request encrypted media from its authenticated message sender. */
export function onionRequestBlob(fileId: string, peer: string): Promise<boolean> {
  const source = normalizeOnion(peer);
  if (accountDeletionPending || stopping || !validBlobFileId(fileId) || !isValidOnion(source))
    return Promise.resolve(false);
  const existing = blobRequests.get(fileId);
  if (existing) return Promise.resolve(false); // One active owner per file.
  return new Promise<boolean>((resolve) => {
    const request: BlobRequest = { peer: source, resolve, lastProgressAt: performance.now() };
    blobRequests.set(fileId, request);
    const active = () => !accountDeletionPending && !stopping && blobRequests.get(fileId) === request;
    const finishFailed = () => {
      if (blobRequests.get(fileId) !== request) return;
      blobRequests.delete(fileId);
      partialReceives.delete(fileId);
      resolve(false);
    };
    void (async () => {
      await ensureLocalIdentity();
      if (!active()) return;
      if (!await authorizeIncomingTransfer(fileId, source)) { finishFailed(); return; }
      if (!active()) return;
      // Rehydrate verified chunks after app restart; only ask for missing data.
      let partial = partialReceives.get(fileId);
      if (!partial) {
        // An attachment may contain 20,000+ verified chunks. Never call
        // toArray() on those Blob-bearing records during restart recovery:
        // that can retain an entire gigabyte in the WebView at once.
        const parents = await authorizedIncomingParents(fileId, source);
        if (!active()) return;
        const owner = selfOnion;
        if (!owner || !parents.length) { finishFailed(); return; }
        type ResumePart = Pick<PartialReceive, "fileId" | "from" | "name" | "mimeType" | "totalChunks"> &
          { key: string; index: number };
        const keys: ResumePart[] = [];
        const matchesParent = (row: ResumePart, parent: StoredMessage) =>
          matchesIncomingChunkManifest(parent, source, owner, fileId,
            row.name, row.mimeType, row.totalChunks, BLOB_CHUNK_BYTES);
        await dxdb.partial_chunks.where("fileId").equals(fileId).each((row) => {
          if (row.fileId === fileId && row.from === source &&
              belongsToChunkManifest(row, row) && parents.some(parent => matchesParent(row, parent))) {
            keys.push({ key: row.key, index: row.index, fileId, from: source,
              name: row.name, mimeType: row.mimeType, totalChunks: row.totalChunks });
          }
        });
        keys.sort((a, b) => a.index - b.index);
        const first = keys[0];
        if (first && active() && await authorizeIncomingTransfer(fileId, source, first)) {
          const matchingParents = parents.filter(parent => matchesParent(first, parent));
          const received = new Set<number>();
          // Read a bounded number of parts at once. Verification and legacy
          // Keystore migration still occur before an index counts as saved.
          for (let i = 0; i < keys.length; i += 24) {
            if (blobRequests.get(fileId) !== request) return;
            const batch = await dxdb.partial_chunks.bulkGet(
              keys.slice(i, i + 24).map((row) => row.key),
            );
            if (blobRequests.get(fileId) !== request) return;
            for (const row of batch) {
              if (!row || !belongsToChunkManifest(row, first) ||
                  row.fileId !== fileId || row.from !== source ||
                  received.has(row.index)) continue;
              const size = persistedChunkPlainSize(row);
              if (!matchingParents.some(parent => matchesSignedChunkByteLength(
                (parent.media as { size?: unknown } | undefined)?.size,
                first.totalChunks, row.index, size, BLOB_CHUNK_BYTES,
              ))) continue;
              let bytes: Uint8Array | undefined;
              try {
                bytes = await readIncomingChunk(row);
                if (!active()) return;
                if (bytes.length !== size || !matchesChunkDigest(bytes, row.digest)) continue;
                received.add(row.index);
                request.lastProgressAt = performance.now();
                if (row.encrypted === undefined) {
                  try { await upgradeVerifiedLegacyChunk(row, bytes); }
                  catch { console.warn("[onion] legacy chunk upgrade deferred"); }
                }
              } catch {
                // A damaged part is missing, not a failed entire transfer.
              } finally { bytes?.fill(0); }
            }
          }
          if (!active()) return;
          const recovered = { fileId, from: source, name: first.name,
            mimeType: first.mimeType, totalChunks: first.totalChunks,
            received, updatedAt: Date.now() };
          const live = partialReceives.get(fileId);
          if (live) {
            // A new signed live manifest wins over an old disk selection.
            // Never abort the active owner because a competing disk snapshot
            // happened to be scanned before its first chunk arrived.
            mergeRecoveredTransferIndexes(live, recovered);
            partial = live;
          } else {
            partial = recovered;
            partialReceives.set(fileId, partial);
          }
        }
      }
      if (blobRequests.get(fileId) !== request) return;
      partial = partialReceives.get(fileId) ?? partial;
      if (!await authorizeIncomingTransfer(fileId, source, partial)) { finishFailed(); return; }
      if (!active()) return;
      if (partial && partial.received.size === partial.totalChunks) {
        const complete=partial;
        const assembled = await inboundChunkQueue.run(fileId, async (): Promise<AssemblyOutcome> =>
          active() ? assemblePersistedBlob(fileId, source, request,complete) : "incomplete");
        if (blobRequests.get(fileId) !== request) return;
        if (assembled !== "incomplete") {
          partialReceives.delete(fileId);
          blobRequests.delete(fileId);
          resolve(assembled === "saved");
          return;
        }
      }
      if (blobRequests.get(fileId) !== request) return;
      const firstWindow = initialTransferWindow(
        partial?.from === source ? partial.totalChunks : null,
        partial?.from === source ? partial.received : new Set<number>(),
      );
      if (blobRequests.get(fileId) !== request) return;
      const sent = await sendEphemeral(source, "blob_request", {
        fileId,
        // Resume at the first missing piece. Both the advertised window and
        // the legacy "have" array stay small even for a gigabyte file.
        ...firstWindow,
      }, active, () => authorizeIncomingTransfer(fileId, source, partial));
      if (!sent) finishFailed();
    })().catch(finishFailed);
    // A fixed two-minute deadline terminated healthy multi-minute file
    // downloads. Check inactivity instead, retaining verified chunks for
    // later resumable retries when the peer actually stops transferring.
    const checkIdle = () => {
      if (blobRequests.get(fileId) !== request) return;
      if (hasTransferTimedOut(request.lastProgressAt, performance.now(), BLOB_REQUEST_TIMEOUT_MS)) {
        blobRequests.delete(fileId);
        partialReceives.delete(fileId);
        resolve(false);
        return;
      }
      setTimeout(checkIdle, Math.min(30_000,
        Math.max(1, request.lastProgressAt + BLOB_REQUEST_TIMEOUT_MS - performance.now())));
    };
    setTimeout(checkIdle, Math.min(30_000, BLOB_REQUEST_TIMEOUT_MS));
  });
}

// ─── Poll loop ───────────────────────────────────────────────

// A slow peer must not freeze the connection indicator or the native inbox.
// Each lane runs at most once at a time, including across stop/start.
const pollLanes = new PollLanes((lane) => {
  console.warn("[onion] background lane failed", lane);
});

let lastRawRecoveryAt = Number.NEGATIVE_INFINITY;
async function maintainRawInbox(active: () => boolean): Promise<void> {
  if (!active() || stopping || accountDeletionPending) return;
  lastRawRecoveryAt = performance.now();
  const current=()=>active()&&!stopping&&!accountDeletionPending;
  // A productive backlog continues in bounded pages rather than waiting
  // thirty seconds per sixteen frames. Yield between pages to the UI;
  // a fully failed page still uses normal periodic backoff.
  for(let page=0;page<8&&current();page++){
    const more=await rawInboxRecovery.run(current);
    if(!more)return;
    if(page===7){lastRawRecoveryAt=Number.NEGATIVE_INFINITY;return;}
    await new Promise<void>(resolve=>setTimeout(resolve,50));
  }
}

async function maintainOutbound(active: () => boolean): Promise<void> {
  const ready = () => active() && !stopping && !accountDeletionPending && isTorServiceReady(torStatus);
  if (ready()) await drainOutbox(ready);
}
function wakeQueuedDispatch(): void {
  if (stopping || accountDeletionPending || !isTorNativeAvailable() ||
      !isTorServiceReady(torStatus)) return;
  pollLanes.wake("outbound", maintainOutbound);
}
/** User-triggered recovery uses the existing tracked lanes. This does not
 * mark a message delivered or bypass the stored retry deadline. */
export function requestTorQueueRecovery(): boolean {
  if (!pollLanes.running || stopping || accountDeletionPending || !isTorNativeAvailable()) return false;
  // Local journals can be recovered without a network connection. Refresh
  // native readiness separately before admitting any network work.
  wakeTransportRecovery();
  pollLanes.wake("status", active=>refreshTransportStatus(active,true));
  return true;
}

export async function onionQueueDiagnostics(): Promise<TransportQueueDiagnostics | null> {
  if (stopping || accountDeletionPending || !isTorNativeAvailable()) return null;
  const captured = { ...torStatus };
  const epoch = observationEpoch.capture();
  const active = () => !stopping && !accountDeletionPending && epoch() &&
    sameQueueDiagnosticSession(captured,torStatus);
  return readTransportQueueDiagnostics(
    () => nativeQueueDiagnostics.read(() => TorTransport.inboundCount(), () => TorTransport.committedAckCount()),
    () => dxdb.transaction("r",[dxdb.outbox,dxdb.inbox_raw],async()=>{
      const [outgoing,rawIncoming]=await Promise.all([dxdb.outbox.count(),dxdb.inbox_raw.count()]);
      return {outgoing,rawIncoming};
    }),
    async () => (await import("./outbox")).countScheduledOutbox(),
    active,
  );
}

function wakeTransportRecovery(): void {
  if (stopping || accountDeletionPending || !isTorNativeAvailable()) return;
  pollLanes.wake("inbound", async active => {
    if (active()) await replayNativeInbound();
  });
  pollLanes.wake("recovery", maintainRawInbox);
  wakeQueuedDispatch();
  if (isTorServiceReady(torStatus)) {
    pollLanes.wake("media", maintainMedia);
    const epoch=observationEpoch.capture();
    void import("./outbox").then(({ wakeScheduledOutbox }) => {
      if (epoch() && !stopping && !accountDeletionPending && isTorServiceReady(torStatus)) wakeScheduledOutbox();
    }).catch(() => console.warn("[onion] scheduled recovery deferred"));
  }
}

/** Do not block the status lane on a potentially three-minute native
 * startup. The existing startup gate owns the single start flight and the
 * existing outbox/inbox remain the only durable message authority. */
function recoverMissingService(status: TorStatus): void {
  if (!pollLanes.running || stopping || accountDeletionPending || !isTorNativeAvailable()) return;
  if (!foregroundRestart.observe(isConfirmedMissingTorService(status),
    typeof document !== "undefined" && !document.hidden, startup.busy, performance.now())) return;
  void onionInit().catch(()=>console.warn("[onion] foreground Tor recovery deferred"));
}

async function refreshTransportStatus(active:()=>boolean,recover=false):Promise<void>{
  const permitted=()=>active()&&!stopping&&!accountDeletionPending&&isTorNativeAvailable();
  const revision=torStatusRevision;
  const status=await readCurrentTorStatus(()=>statusReader.read(()=>TorTransport.getStatus()),()=>torStatusRevision,permitted);
  // Recheck at publication, not only in the helper before its promise resolves.
  if(!status||!mayPublishTorStatus(revision,torStatusRevision,permitted))return;
  notifyStatus(status);
  if(!permitted())return;
  recoverMissingService(torStatus);
  if(recover)wakeTransportRecovery();
}

async function maintainMedia(active:()=>boolean):Promise<void>{
  const epoch=observationEpoch.capture();
  const ready = () => active() && epoch() && !stopping && !accountDeletionPending && isTorServiceReady(torStatus);
  if (!ready()) return;
  const batch = selectMediaRetryBatch(
    partialReceives.values(), Date.now(), POLL_INTERVAL_MS * 2,
    entry => blobRequests.get(entry.fileId)?.peer === entry.from,
  );
  for (const entry of batch) {
    if (!ready()) break;
    const request = blobRequests.get(entry.fileId);
    const current = () => ready() && !!request &&
      request.peer === entry.from && blobRequests.get(entry.fileId) === request &&
      partialReceives.get(entry.fileId) === entry;
    if (!current()) continue;
    // Pause blocked/revoked/consumed downloads before allocating a new
    // request. Retain verified chunks for a later authorized retry.
    try {
      if (!chatAllowsOutbound(await getChatPreferences(entry.from))) {
        if (current()) entry.updatedAt = Date.now();
        continue;
      }
      const eligible = await authorizeIncomingTransfer(entry.fileId, entry.from, entry);
      if (!current()) continue;
      if (!eligible) {
        blobRequests.delete(entry.fileId);
        partialReceives.delete(entry.fileId);
        request!.resolve(false);
        continue;
      }
      const page = nextMissingChunkPage(
        entry.totalChunks, entry.received, entry.retryCursor ?? 0,
      );
      if (!page.missing.length) {
        // A temporary assembly/storage failure may leave all indices
        // present. Retry assembly rather than waiting for idle timeout.
        entry.updatedAt=Date.now();
        const assembled=await inboundChunkQueue.run(entry.fileId,async():Promise<AssemblyOutcome>=>
          current() ? assemblePersistedBlob(entry.fileId,entry.from,request!,entry) : "incomplete");
        if (current() && assembled!=="incomplete") {
          blobRequests.delete(entry.fileId);
          partialReceives.delete(entry.fileId);
          request!.resolve(assembled==="saved");
        }
        continue;
      }
      entry.retryCursor = page.nextCursor;
      entry.updatedAt = Date.now();
      await sendEphemeral(entry.from, "blob_sync_request", {
        fileId: entry.fileId, missing: page.missing,
      }, current, () => authorizeIncomingTransfer(entry.fileId, entry.from, entry));
    } catch {
      console.warn("[onion] media retry deferred");
      if (current()) entry.updatedAt = Date.now();
    }
  }
}

function pollTick(): void {
  if (!pollLanes.running) return;
  if (isTorNativeAvailable()) {
    pollLanes.run("status", refreshTransportStatus);
    // Native replay already has its own single-flight for event-driven calls.
    // Replay durably received frames even if Tor is currently disconnected.
    pollLanes.run("inbound", async (active) => {
      if (active()) await replayNativeInbound();
    });
    // Retry sealed records stranded by transient JS/storage failures even
    // if the native queue or Tor status has no new events.
    if (performance.now() - lastRawRecoveryAt >= 30_000)
      pollLanes.run("recovery", maintainRawInbox);
    // No automatic socket attempts while the local service is not verified.
    // A direct explicit send continues to use the existing durable path.
    pollLanes.run("outbound", maintainOutbound);
    // A congested message queue must not starve a resumed download, nor
    // may a slow download hold the outgoing message maintenance lane.
    pollLanes.run("media", maintainMedia);
  }
  // Expire peer reachability even when native bridge operations are slow.
  for (const [peer, ts] of reachability) {
    if (!isFreshTorObservation(ts, performance.now(), ONLINE_TTL_MS)) {
      reachability.delete(peer);
      safeEach(connectionListeners, peer, false);
    }
  }
}

export function startPolling(): void {
  if (pollTimer || stopping || accountDeletionPending) return;
  nativeReplay.start();
  pollLanes.start();
  pollTimer = setInterval(pollTick, POLL_INTERVAL_MS);
  stopPrivacyWake = subscribePrivacyChanges(wakeQueuedDispatch);
  // Android can throttle WebView timers. A foreground transition requests
  // an immediate verified status read and recovery, not another outbox.
  if (typeof document !== "undefined" && typeof window !== "undefined") {
    stopTransportResume = watchTransportResume(document,window,reason => {
      if (stopping || accountDeletionPending ||
          !pollLanes.running || !isTorNativeAvailable()) return;
      // Native journal replay does not depend on network status. An online
      // hint respects normal replay backoff; foreground retains its existing
      // explicit recovery behavior.
      if(reason==="foreground")
        void replayNativeInbound(true).catch(() => console.warn("[onion] foreground inbox replay deferred"));
      else pollLanes.wake("inbound",async active=>{if(active())await replayNativeInbound();});
      pollLanes.wake("recovery", maintainRawInbox);
      pollLanes.wake("status", active=>refreshTransportStatus(active,true));
    });
  }
  pollTick();
}

export function stopPolling(): void {
  nativeReplay.stop();
  pollLanes.stop();
  rawInboxRecovery.reset();
  lastRawRecoveryAt = Number.NEGATIVE_INFINITY;
  peerRetryWindow.clear();
  localOutboxAdmission.clear();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  stopPrivacyWake?.(); stopPrivacyWake = null;
  stopTransportResume?.();stopTransportResume=null;
}

/** Account deletion must detect a failed stop, not silently continue
 * and erase the identity while native Tor still holds it in memory.
 */
function stopTransport(): Promise<void> {
  if (stopping) return stopping;
  foregroundRestart.disable();
  recoveryTasks.invalidate();
  startup.cancel();
  observationEpoch.invalidate();
  stopPolling();
  notifyStatus({ ...TOR_UNAVAILABLE_STATUS });
  // Assign the stop flight before any async continuation can start work.
  const task = Promise.resolve().then(async () => {
    // Native start must settle before stop: otherwise a delayed start could
    // publish a service again after Android confirmed the stop.
    await startup.waitForIdle();
    if (isTorNativeAvailable()) await TorTransport.stop();
    await Promise.all([nativeReplay.waitForIdle(), pollLanes.waitForIdle(), recoveryTasks.waitForIdle()]);
    // In-flight sealed dispatch/ACK result writes also need to finish.
    await waitForTransportTasks([
      ...inboundFrameFlights.activeFlights,
      ...peerOutboxDrain.activeFlights,
      ...textCommitQueue.activeFlights,
      ...outboxFlights.values(),
      ...[...dispatchInFlight.values()].map(row => row.promise),
    ]);
    notifyStatus({ ...TOR_UNAVAILABLE_STATUS });
  });
  stopping = task;
  const formerlyReachable = [...reachability.keys()];
  reachability.clear();
  for (const peer of formerlyReachable) safeEach(connectionListeners, peer, false);
  void task.finally(() => { if (stopping === task) stopping = null; }).catch(() => undefined);
  return task;
}

export async function onionStopForAccountDeletion(): Promise<void> {
  accountDeletionPending = true;
  await stopTransport();
}

export async function onionClearNativeInboxForAccountDeletion(): Promise<void> {
  if (isTorNativeAvailable()) await TorTransport.clearInbound();
}

export async function onionShutdownNative(): Promise<void> {
  await stopTransport().catch(() => console.warn("[onion] transport shutdown incomplete"));
}
