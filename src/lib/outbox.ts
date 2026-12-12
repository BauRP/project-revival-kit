import { describeScheduledEntry, matchesScheduledSelection, type ScheduledDisplayEntry, type ScheduledListEntry, nextScheduledRetry, nextBlockedScheduledCheck, scheduledWakeAt, scheduledMaintenanceWakeAt, nextScheduledExpiryRetry, validateScheduledItem, validateStoredScheduledItem, sameScheduledState, canScheduleRecipient, retainDueScheduled, classifyScheduledRow, scheduledExpiryObserved, ScheduledWriteCooldown, ScheduledAttemptLease, scheduledHandoffDisposition, acceleratedScheduledRetry, cancelScheduledSelectionBatch, retryScheduledSelectionBatch, ScheduledBatchHold, ScheduledRuntimeAdmission, readScheduledRecipientState, resumePrivacyPausedSchedule, scheduledSelectionWakeAt, LatestScheduledWakeRead, ScheduledPermissionSweep } from "./scheduled-policy";
import { protectScheduledItem, revealScheduledItem, isSealedScheduledText, isBoundScheduledText } from "./scheduled-encryption";
import { isNative } from "./platform";
import { getChatPreferences, chatAllowsOutbound } from "./chat-preferences";
import { removedContactKey, hasStoredContactRevocation } from "./contact-removal-policy";
import { isLocalSupportPeer } from "./local-only-peer-policy";
import { reserveScheduledCancellation } from "./scheduled-cancellation";
import { subscribePrivacyChanges, subscribeOutboundPermissionChanges } from "./privacy-change-signal";
import { watchTransportResume } from "./transport-startup";
import { subscribeContactMembershipChanges } from "./contact-membership-policy";
// Local outbox for Scheduled Send (Turn 2).
//
// Persists pending messages in IndexedDB so a page reload doesn't lose them.
// A single in-process timer wakes up to fire due items via the registered
// sender. Native Android WorkManager parity is documented as a TODO in
// legacy/android/ — this module is the web-layer source of truth.
//
// Decoupled from ChatRoom: ChatRoom registers a sender at mount, enqueues
// items, and gets fire-time callbacks. No backend coupling here; the sender
// itself decides how to actually deliver (P2P / Tor / etc.).

const DB_NAME = "trivo-outbox";
const STORE = "scheduled";
const VERSION = 1;

export interface ScheduledItem {
  id: string;
  chatId: string;
  text: string;
  silent: boolean;
  scheduledAt: number; // epoch ms
  deleteAt?: number; // immutable expiry chosen when scheduling
  createdAt: number;
  attempts?: number; // retained across retries; never reset the scheduled item
  nextAttemptAt?: number; // separate from immutable scheduledAt
  expiryRetryAt?: number; // maintenance retry only; not authenticated delivery metadata
  privacyPaused?: true; // mutable retry hint, never authorization
}

// false means admission changed before durable handoff; retain the schedule.
type Sender = (item: ScheduledItem, stillAllowed: () => Promise<boolean>, signal: AbortSignal) => Promise<void | boolean> | void | boolean;

const writeCooldown = new ScheduledWriteCooldown();
const attemptLease = new ScheduledAttemptLease();
const batchHold = new ScheduledBatchHold();
const runtime = new ScheduledRuntimeAdmission();
const runtimeCurrent=()=>!closed&&runtime.active;
let dbPromise: Promise<IDBDatabase> | null = null;
const senders = new Map<string, Sender>(); // chatId → sender
let timer: ReturnType<typeof setTimeout> | null = null;
let wakeGeneration = 0;
const wakeReader = new LatestScheduledWakeRead();
let closed = false;
let migrationRunning = false;
let migrationRetryTimer: ReturnType<typeof setTimeout> | null = null;
let stopResume: (() => void) | null = null;
let stopPrivacyWake: (() => void) | null = null;
let stopPermissionWake: (() => void) | null = null;
const permissionSweep=new ScheduledPermissionSweep();
let stopMembershipWake:(()=>void)|null=null;
// All fire/cancel operations in the same WebView serialize through this mutex.
let mutationTail: Promise<void> = Promise.resolve();
const scheduleListeners = new Set<() => void>();
/** Local invalidation only. Listeners never receive plaintext or ciphertext. */
export function subscribeScheduledChanges(listener: () => void): () => void {
  if (closed) return () => {};
  scheduleListeners.add(listener);
  return () => { scheduleListeners.delete(listener); };
}
function publishScheduledChange(): void {
  if (closed) return;
  for (const listener of [...scheduleListeners]) {
    try { listener(); } catch { /* an observer cannot invalidate a committed write */ }
  }
}
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const result = mutationTail.then(work, work);
  mutationTail = result.then(() => undefined, () => undefined);
  return result;
}

function openDB(): Promise<IDBDatabase> {
  if (closed) return Promise.reject(new Error("Scheduled outbox is closed"));
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB unavailable"));
  }
  // IndexedDB may remain blocked while another WebView has an older schema.
  // Fail visibly instead of leaving Scheduled Send stuck on a never-settling
  // promise, and invalidate a connection closed by an external upgrade.
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    let blocked = false;
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("byScheduledAt", "scheduledAt");
      }
    };
    req.onsuccess = () => {
      if (blocked) { req.result.close(); return; }
      if (closed) { req.result.close(); if(dbPromise===pending)dbPromise=null; reject(new Error("Scheduled outbox is closed")); return; }
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        if (dbPromise === pending) dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      if (dbPromise === pending) dbPromise = null;
      reject(req.error || new Error("Cannot open scheduled outbox"));
    };
    req.onblocked = () => {
      blocked = true;
      if (dbPromise === pending) dbPromise = null;
      reject(new Error("Scheduled outbox is blocked by another app window"));
    };
  });
  dbPromise = pending;
  return pending;
}

/** Find the next wake without materializing every encrypted scheduled message.
 * The expensive full list is still available for user-visible queue browsing
 * and actual due-message processing.
 */
async function nextScheduledWake(): Promise<number | null> {
  const db = await openDB();
  return new Promise<number | null>((resolve, reject) => {
    let earliest = Number.POSITIVE_INFINITY;
    let validationError: unknown;
    const t = db.transaction(STORE, "readonly");
    const req = t.objectStore(STORE).openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      try {
        const item = cursor.value as ScheduledItem;
        if (classifyScheduledRow(item, isNative()) === "ready")
          earliest = Math.min(earliest, Math.max(scheduledMaintenanceWakeAt(item),
            Date.now() + writeCooldown.remaining(item, performance.now())));
        cursor.continue();
      } catch (error) {
        validationError = error;
        t.abort();
      }
    };
    req.onerror = () => { validationError = req.error; };
    t.oncomplete = () => resolve(Number.isFinite(earliest) ? earliest : null);
    t.onerror = () => reject(validationError ?? t.error ?? new Error("Cannot read scheduled wake"));
    t.onabort = () => reject(validationError ?? t.error ?? new Error("Scheduled wake aborted"));
  });
}

async function tx<T>(
  mode: IDBTransactionMode,
  run: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDB();
  if(mode==="readwrite"&&!runtimeCurrent())throw Error("Scheduled outbox is not active");
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    let result: T;
    try {
      const req = run(t.objectStore(STORE));
      req.onsuccess = () => { result = req.result; };
      req.onerror = () => t.abort();
      t.oncomplete = () => {
        if (mode === "readwrite") publishScheduledChange();
        resolve(result);
      };
      t.onerror = () => reject(t.error || new Error("Scheduled outbox transaction failed"));
      t.onabort = () => reject(t.error || new Error("Scheduled outbox transaction aborted"));
    } catch (error) {
      t.abort();
      reject(error);
    }
  });
}

/** Compare and mutate in ONE IndexedDB write transaction. A serialized
 * JavaScript mutex cannot protect another WebView/process. In particular,
 * encrypting legacy text must not recreate a schedule deleted by a peer
 * window, and a late send/retry must not erase a replacement under its ID.
 * No network or Keystore promises are awaited inside the transaction.
 */
async function updateScheduledIfCurrent(
  expected: ScheduledItem,
  apply: (store: IDBObjectStore, current: ScheduledItem) => void,
): Promise<boolean> {
  const db = await openDB();
  if(!runtimeCurrent())return false;
  return new Promise<boolean>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(STORE, "readwrite");
    } catch (error) {
      reject(error);
      return;
    }
    const store = tx.objectStore(STORE);
    let changed = false;
    let cause: unknown;
    const req = store.get(expected.id) as IDBRequest<ScheduledItem | undefined>;
    req.onsuccess = () => {
      if (!runtimeCurrent() || !sameScheduledState(expected, req.result)) return;
      try {
        apply(store, req.result!);
        changed = true;
      } catch (error) {
        cause = error;
        tx.abort();
      }
    };
    req.onerror = () => { cause = req.error; };
    tx.oncomplete = () => {
      if (changed) publishScheduledChange();
      resolve(changed);
    };
    tx.onerror = () => reject(cause ?? tx.error ?? new Error("Scheduled update failed"));
    tx.onabort = () => reject(cause ?? tx.error ?? new Error("Scheduled update aborted"));
  });
}

/** Enumerate only primary keys of legacy plaintext scheduled messages.
 * No full getAll/listOutbox of possibly huge protected text envelopes.
 * The actual row is fetched again and CAS-checked before sealing.
 */
async function legacyScheduledKeys(): Promise<string[]> {
  const db = await openDB();
  return new Promise<string[]>((resolve, reject) => {
    const keys: string[] = [];
    let failure: unknown;
    const transaction = db.transaction(STORE, "readonly");
    const request = transaction.objectStore(STORE).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      try {
        const row = cursor.value as ScheduledItem;
        if (classifyScheduledRow(row, true) === "migration") keys.push(row.id);
        cursor.continue();
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    request.onerror = () => { failure = request.error; };
    transaction.oncomplete = () => resolve(keys);
    transaction.onerror = () => reject(failure ?? transaction.error ??
      new Error("Unable to enumerate scheduled migration keys"));
    transaction.onabort = () => reject(failure ?? transaction.error ??
      new Error("Scheduled migration key scan aborted"));
  });
}

/** Keystore migration may race an old WebView writing a legacy plaintext
 * schedule. Check the committed store without copying all queued texts into
 * JS memory before declaring Android's schedule migration complete.
 */
async function assertAllScheduledTextsProtected(): Promise<void> {
  const db = await openDB();
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE, "readonly");
    let failure: unknown;
    let foundPlaintext = false;
    const request = transaction.objectStore(STORE).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      try {
        const item = cursor.value as ScheduledItem;
        const protectedText = isSealedScheduledText(item.text);
        validateStoredScheduledItem(item, protectedText);
        if (!isBoundScheduledText(item.text)) {
          foundPlaintext = true;
          return;
        }
        cursor.continue();
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    request.onerror = () => { failure = request.error; };
    transaction.oncomplete = () => foundPlaintext
      ? reject(new Error("Scheduled Android queue still contains legacy plaintext"))
      : resolve();
    transaction.onerror = () => reject(failure ?? transaction.error ?? new Error("Cannot inspect scheduled queue"));
    transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Scheduled queue scan aborted"));
  });
}

/** Identity bootstrap/recovery needs only occupancy, not private text.
 * A single native IndexedDB count avoids materializing the whole queue.
 * Read errors propagate: failure is never mistaken for an empty queue.
 */
export async function countScheduledOutbox(): Promise<number> {
  return tx<number>("readonly", (store) => store.count());
}

export async function listOutbox(): Promise<ScheduledItem[]> {
  // A failed read is not an empty queue. Propagate the error to prevent
  // falsely reporting that scheduled messages were delivered or deleted.
  const all = await tx<ScheduledItem[]>(
    "readonly",
    (store) => store.getAll() as IDBRequest<ScheduledItem[]>,
  );
  // Corrupt old retry metadata must never turn into NaN → setTimeout(0)
  // and a continuous background wake loop. Keep invalid rows on disk so
  // they can be recovered rather than treating them as sent/deleted.
  for (const item of all) {
    validateStoredScheduledItem(item, isSealedScheduledText(item.text));
  }
  return all.sort((a, b) => scheduledWakeAt(a) - scheduledWakeAt(b));
}

/** Read only a bounded number of due schedules for delivery.
 * The user-facing listOutbox() still returns the complete queue, but each
 * background wake keeps at most 64 potentially large ciphertext rows in RAM.
 * We scan every row so retry timestamps (not just the scheduledAt index)
 * determine which entries are actually due.
 */
async function dueScheduledBatch(now: number, limit = 64, resumePaused = false): Promise<ScheduledItem[]> {
  const db = await openDB();
  return new Promise<ScheduledItem[]>((resolve, reject) => {
    const due: ScheduledItem[] = [];
    let failure: unknown;
    const transaction = db.transaction(STORE, "readonly");
    const request = transaction.objectStore(STORE).openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      try {
        const item = cursor.value as ScheduledItem;
        if (classifyScheduledRow(item, isNative()) === "ready" &&
            writeCooldown.remaining(item, performance.now()) === 0)
          retainDueScheduled(due, item, now, limit, resumePaused);
        cursor.continue();
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    request.onerror = () => { failure = request.error; };
    transaction.oncomplete = () => resolve(due);
    transaction.onerror = () => reject(failure ?? transaction.error ??
      new Error("Cannot read due scheduled messages"));
    transaction.onabort = () => reject(failure ?? transaction.error ??
      new Error("Due scheduled scan aborted"));
  });
}

/** Only early-paused rows, in durable primary-key order. Ordinary due
 * work retains the existing chronological selection and retry owner. */
async function earlyPausedBatch(now:number,after:string|undefined):Promise<ScheduledItem[]>{
  const db=await openDB();
  return new Promise((resolve,reject)=>{
    const rows:ScheduledItem[]=[];
    let failure:unknown;
    const transaction=db.transaction(STORE,"readonly");
    const request=transaction.objectStore(STORE).openCursor(after===undefined?undefined:IDBKeyRange.lowerBound(after,true));
    request.onsuccess=()=>{
      const cursor=request.result;if(!cursor)return;
      try{
        const row=cursor.value as ScheduledItem;
        if(cursor.primaryKey===row.id&&classifyScheduledRow(row,isNative())==="ready"&&
            writeCooldown.remaining(row,performance.now())===0&&resumePrivacyPausedSchedule(row,now))
          rows.push(row);
        if(rows.length<64)cursor.continue();
      }catch(error){failure=error;transaction.abort();}
    };
    transaction.oncomplete=()=>resolve(rows);
    transaction.onerror=()=>reject(failure??transaction.error??new Error("Paused schedule scan failed"));
    transaction.onabort=()=>reject(failure??transaction.error??new Error("Paused schedule scan aborted"));
  });
}

export async function enqueue(
  item: Omit<ScheduledItem, "id" | "createdAt"> & { id?: string },
): Promise<ScheduledItem> {
  const full: ScheduledItem = {
    id: item.id ?? `out_${crypto.randomUUID()}`,
    chatId: item.chatId,
    text: item.text,
    silent: item.silent,
    scheduledAt: item.scheduledAt,
    ...(item.deleteAt === undefined ? {} : { deleteAt: item.deleteAt }),
    createdAt: Date.now(),
    attempts: 0,
  };
  validateScheduledItem(full);
  if (!canScheduleRecipient(full.chatId))
    throw new Error("Cannot schedule: recipient must be a valid Tor onion address");
  if (closed || !runtime.active) throw new Error("Scheduled outbox is not active");
  // Never persist unencrypted text on Android. A Keystore failure aborts
  // enqueue rather than quietly saving a plaintext fallback.
  await serialized(async () => {
    const persisted: ScheduledItem = { ...full, text: await protectScheduledItem(full) };
    if (closed || !runtime.active) throw new Error("Scheduled outbox is not active");
    await tx("readwrite", (s) => s.add(persisted));
  });
  scheduleNextWake();
  return full;
}

export async function remove(id: string): Promise<void> {
  if (!runtimeCurrent()) throw new Error("Scheduled outbox is not active");
  await serialized(() => tx("readwrite", (s) => s.delete(id)));
  scheduleNextWake();
}

export function registerSender(chatId: string, send: Sender): () => void {
  senders.set(chatId, send);
  scheduleNextWake();
  return () => {
    if (senders.get(chatId) === send) senders.delete(chatId);
    scheduleNextWake();
  };
}

/** Removal is a privacy pause, even when legacy preferences say unblocked. */
async function scheduledRecipientAvailable(peer: string): Promise<boolean> {
  if (!chatAllowsOutbound(await getChatPreferences(peer))) return false;
  if (isLocalSupportPeer(peer)) return true;
  const { dxdb } = await import("./dexie-db");
  return !hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(peer)));
}

/** Current recipient restriction for the metadata-only management panel. */
export function getScheduledRecipientState(peer:string){
  return readScheduledRecipientState(async()=>{
    if(!canScheduleRecipient(peer))throw new Error("Invalid scheduled recipient");
    return scheduledRecipientAvailable(peer);
  });
}

/** A crash between the Dexie commit and deleting the schedule must not
 * resurrect an erased message or present an already handed-off item as
 * cancellable. No crypto or native calls run inside a live transaction. */
async function reconcileScheduledHandoff(row: ScheduledItem, plaintext?: string): Promise<boolean> {
  if(!runtimeCurrent())return false;
  // Local support uses its deterministic pair commit, without a Tor frame.
  const [{dxdb},{deletedMessageKey,hasStoredDeletedMessageMarker},
    {openMessageBody,sameMessageBody},{ensureLocalIdentity}] = await Promise.all([
    import("./dexie-db"),import("./message-deletion-policy"),
    import("./protected-message-body"),import("./onion-engine"),
  ]);
  const read = () => dxdb.transaction("r",[dxdb.messages,dxdb.outbox,dxdb.lifecycle],async()=>{
    const [message,queued,marker]=await Promise.all([
      dxdb.messages.get(row.id),dxdb.outbox.get(row.id),dxdb.lifecycle.get(deletedMessageKey(row.id)),
    ]);
    return {message,queued,deleted:hasStoredDeletedMessageMarker(marker)};
  });
  const snapshot=await read();
  if(!runtimeCurrent())return false;
  if (snapshot.deleted) return true;
  if (isLocalSupportPeer(row.chatId)) {
    if (!snapshot.message) return false;
    const {finishScheduledSupport}=await import("./scheduled-support");
    const text=plaintext ?? await revealScheduledItem(row);
    return (await finishScheduledSupport({...row,text},runtimeCurrent))!==null;
  }
  if (!snapshot.message && !snapshot.queued) return false;
  if (!snapshot.message) throw new Error("Scheduled handoff has no matching history");
  const text=plaintext ?? await revealScheduledItem(row);
  if(!runtimeCurrent())return false;
  const self=await ensureLocalIdentity();
  if(!runtimeCurrent())return false;
  const opened=await openMessageBody(snapshot.message);
  const latest=await read();
  if(!runtimeCurrent())return false;
  if (latest.deleted) return true;
  if (!latest.message || !sameMessageBody(snapshot.message,latest.message) ||
      !sameMessageBody(latest.message,snapshot.message))
    throw new Error("Scheduled handoff changed during authentication");
  const state=scheduledHandoffDisposition({...row,text},self,
    {...opened,status:latest.message.status},latest.queued,false);
  if (state==="conflict") throw new Error("Scheduled handoff identity conflict");
  if (state==="committed" && runtimeCurrent()) {
    // The message/frame already belong to Dexie. Finish the local preview
    // before retiring this schedule, including recovery after a crash.
    // No second send and no contact membership change.
    const { recordScheduledChatSummary } = await import("./p2p");
    if (runtimeCurrent()) await recordScheduledChatSummary({
      friendId:row.chatId, friendName:row.chatId.slice(0,8),
      messageId:row.id, text, timestamp:row.scheduledAt,
    }, runtimeCurrent);
  }
  return runtimeCurrent()&&state==="committed";
}

let firingDue = false;

/** Optional traffic yields before a due schedule enters the Tor outbox.
 * A failed database read must not be treated as an idle queue. */
export async function hasDueScheduledWork(): Promise<boolean> {
  if (closed || !runtime.active || firingDue || batchHold.held) return true;
  const db = await openDB();
  const now = Date.now();
  return new Promise<boolean>((resolve, reject) => {
    let due = false;
    const tx = db.transaction(STORE, "readonly");
    // Expiry already observed before a clock rollback may belong to a row
    // whose original scheduledAt is now in the future. Include that row
    // without copying the whole queue; optional cover traffic must yield.
    const req = tx.objectStore(STORE).openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const row = cursor.value as ScheduledItem;
      if (classifyScheduledRow(row, isNative()) === "ready" &&
          scheduledMaintenanceWakeAt(row, now) <= now) {
        due = true;
        return;
      }
      cursor.continue();
    };
    tx.oncomplete = () => resolve(due || firingDue || closed || !runtime.active || batchHold.held);
    tx.onerror = () => reject(tx.error ?? new Error("Cannot inspect scheduled queue"));
    tx.onabort = () => reject(tx.error ?? new Error("Scheduled queue inspection aborted"));
  });
}

/** Resume the existing durable timer and mutex, not a second queue. */
export function wakeScheduledOutbox(): void {
  if (closed || !runtime.active || batchHold.held || typeof window === "undefined") return;
  initializeScheduledOutbox();
  void fireDue().catch(() => {
    console.warn("[outbox] scheduled recovery deferred");
    scheduleNextWake();
  });
}

async function fireDue() {
  // Only valid, individually authenticated bound Android rows may dispatch.
  // An unrelated malformed or legacy record must not stall valid schedules.
  if (firingDue || closed || !runtime.active || batchHold.held) return;
  firingDue = true;
  ++wakeGeneration;
  if (timer) clearTimeout(timer);
  timer = null;
  let scanFailed=false;
  const permission=permissionSweep.takePage();
  let lastPermissionId:string|undefined;
  let pageComplete=false;
  try {
  const now = Date.now();
  const resumePaused = permission!==null;
  const items = permission?await earlyPausedBatch(now,permission.after):await dueScheduledBatch(now,64);
  let visited=0;
  for (const item of items) {
    if (closed || !runtime.active || batchHold.held) break;
    if (scheduledSelectionWakeAt(item, now, resumePaused) > now) break;
    visited++;
    if(permission)lastPermissionId=item.id;
    // A backwards clock adjustment during a long batch must not release future items.
    if (scheduledSelectionWakeAt(item, Date.now(), resumePaused) > Date.now()) continue;
    let authenticatedExpiry = false;
    const signal = attemptLease.begin(item);
    const currentAttempt=()=>runtimeCurrent()&&!signal.aborted;
    try {
      await serialized(async () => {
        if (closed || !runtime.active || signal.aborted || batchHold.held) return;
        // A user may have cancelled this schedule after listOutbox().
        const current = await tx<ScheduledItem | undefined>(
          "readonly", (store) => store.get(item.id) as IDBRequest<ScheduledItem | undefined>,
        );
        if (!current || !sameScheduledState(item, current) ||
            scheduledSelectionWakeAt(current, Date.now(), resumePaused) > Date.now()) return;
        // A legacy WebView or interrupted migration can leave a new plaintext
        // entry after startup. Do not dispatch it or treat migration as done.
        if (classifyScheduledRow(current, isNative()) !== "ready") {
          initializeScheduledOutbox();
          return;
        }
        const decrypted = await revealScheduledItem(current);
        if(!runtime.active || signal.aborted || closed)return;
        const dispatch: ScheduledItem = { ...current, text: decrypted };
        validateScheduledItem(dispatch);
        // Never delete based solely on unauthenticated expiry metadata.
        // A bound row must first authenticate; corrupt rows remain recoverable.
        const retireExpired = async (): Promise<boolean> => {
          if (!scheduledExpiryObserved(dispatch)) return false;
          authenticatedExpiry = true;
          if (!currentAttempt()) return true;
          // Reserve the existing canonical tombstone BEFORE removing an
          // authenticated expired schedule. A concurrent late handoff may
          // already own history; never erase that history here.
          const latest = await tx<ScheduledItem | undefined>("readonly",
            store => store.get(current.id) as IDBRequest<ScheduledItem | undefined>);
          if (!currentAttempt() || !sameScheduledState(current, latest)) return true;
          await reserveScheduledCancellation(current.id, currentAttempt);
          if (!closed) await updateScheduledIfCurrent(current, store => { store.delete(current.id); });
          return true;
        };
        if (await retireExpired()) return;
        // Resolve an already completed handoff even if the peer was
        // blocked since the crash. Deletion remains irreversible.
        if (await reconcileScheduledHandoff(current,decrypted)) {
          if (!closed) await updateScheduledIfCurrent(current,store=>{store.delete(current.id);});
          return;
        }
        if (closed || !runtime.active || signal.aborted) return;
        // Resume only an authenticated, currently permitted privacy-paused
        // row by exact CAS. Normal dispatch rechecks all admission rules.
        if (scheduledMaintenanceWakeAt(current) > Date.now()) {
          if (!resumePaused || !resumePrivacyPausedSchedule(current, Date.now()) ||
              !await scheduledRecipientAvailable(current.chatId) || closed || !runtime.active || signal.aborted) return;
          await updateScheduledIfCurrent(current, (store, latest) => {
            if (closed || !runtime.active || signal.aborted) return;
            const resumed = resumePrivacyPausedSchedule(latest, Date.now());
            if (resumed) store.put(resumed);
          });
          return;
        }

        // Decryption and identity initialization can take time. Recheck the
        // durable row and block setting as close to dispatch as possible.
        // This also prevents a late callback from starting a send after wipe.
        const stillAllowed = async (): Promise<boolean> => {
          if (!currentAttempt()) return false;
          const latest = await tx<ScheduledItem | undefined>(
            "readonly", (store) => store.get(current.id) as IDBRequest<ScheduledItem | undefined>,
          );
          if (!currentAttempt() || !latest || !sameScheduledState(current, latest) ||
              scheduledWakeAt(latest) > Date.now()) return false;
          const allowed = await scheduledRecipientAvailable(current.chatId);
          if (!currentAttempt() || await retireExpired() || !currentAttempt()) return false;
          if (!allowed) {
            await updateScheduledIfCurrent(current, (store, row) => {
              store.put(nextBlockedScheduledCheck(row, Date.now(), true));
            });
            return false;
          }
          if (await retireExpired()) return false;
          // Preferences were asynchronous; a different WebView may have
          // cancelled or replaced the schedule while they were being read.
          const finalRow = await tx<ScheduledItem | undefined>(
            "readonly", (store) => store.get(current.id) as IDBRequest<ScheduledItem | undefined>,
          );
          if (!currentAttempt() || !finalRow || !sameScheduledState(current, finalRow) ||
              scheduledWakeAt(finalRow) > Date.now()) return false;
          if (scheduledExpiryObserved(dispatch)) { await retireExpired(); return false; }
          return true;
        };
        if (!await stillAllowed()) return;
        const sender = senders.get(current.chatId);
        if (sender) {
          if (await sender(dispatch, stillAllowed, signal) === false) {
            // An unchanged row with a declined local admission must not
            // spin a zero-delay timer. Preserve attempts and immutable time.
            if (!closed && !signal.aborted) await updateScheduledIfCurrent(current, (store, row) => {
              store.put(nextBlockedScheduledCheck(row, Date.now()));
            });
            return;
          }
        } else {
          // The scheduled message must not depend on the chat screen being open.
          // The onion outbox becomes the durable owner after sendP2PMessage.
          const [{ ensureLocalIdentity }, { sendP2PMessage }] = await Promise.all([
            import("./onion-engine"), import("./p2p"),
          ]);
          if (!currentAttempt()) return;
          if (!canScheduleRecipient(item.chatId))
            throw new Error("Scheduled recipient is not a valid Tor address");
          const self = await ensureLocalIdentity();
          if (!await stillAllowed()) return;
          if (isLocalSupportPeer(dispatch.chatId)) {
            const {finishScheduledSupport}=await import("./scheduled-support");
            if (await finishScheduledSupport(dispatch,currentAttempt,stillAllowed,signal)===null) {
              if (!closed && !signal.aborted) await updateScheduledIfCurrent(current,(store,row)=>{
                store.put(nextBlockedScheduledCheck(row,Date.now()));
              });
              return;
            }
          } else await sendP2PMessage(dispatch.chatId, {
            id: dispatch.id,
            from: self,
            to: dispatch.chatId,
            text: dispatch.text,
            timestamp: dispatch.scheduledAt,
            status: "pending",
            silent: dispatch.silent,
            deleteAt: dispatch.deleteAt,
          }, true, stillAllowed);
        }
        // Both mounted and headless Tor sends finish through the same
        // authenticated reconciliation. A failed preview write leaves the
        // schedule for recovery, never creates another outgoing frame.
        if(!runtimeCurrent())return;
        if (!isLocalSupportPeer(current.chatId) &&
            !await reconcileScheduledHandoff(current,decrypted))
          throw new Error("Scheduled handoff not durably committed");
        if (!closed) await updateScheduledIfCurrent(current, (store) => {
          store.delete(current.id);
        });
      });
    } catch (e) {
      if (signal.aborted || !runtime.active) continue; // cancellation or recovery owns the next durable decision
      console.warn("[outbox] scheduled delivery deferred");
      // Retain the same immutable identity; never resurrect an item cancelled
      // during an async send or replace a newly scheduled item with old data.
      try {
        await serialized(async () => {
          if (closed || !runtime.active) return;
          await updateScheduledIfCurrent(item, (store, current) => {
            const retryNow = Date.now();
            const expired=authenticatedExpiry || scheduledExpiryObserved(current,retryNow);
            // A clock rollback is not a failed dispatch. Keep the original
            // schedule and retry state; the timer will wake at its true due time.
            if(!expired&&retryNow<current.scheduledAt)return;
            store.put(expired
              ? nextScheduledExpiryRetry(current, retryNow, authenticatedExpiry)
              : nextScheduledRetry(current, retryNow));
            // A rolled-back clock makes recorded expiry immediately due.
            // Preserve bounded retry even if the persisted wall deadline
            // remains far ahead; no hot loop after a vault/storage failure.
            if(expired && current.deleteAt!==undefined && retryNow<current.deleteAt)
              writeCooldown.defer(current,performance.now());
          });
        });
      } catch {
        // Keep the original durable row. A failed retry write for one
        // schedule must not prevent processing independent due items.
        writeCooldown.defer(item, performance.now());
        console.warn("[outbox] scheduled retry persistence deferred");
      }
    } finally {
      attemptLease.finish(signal);
    }
  }
  pageComplete=visited===items.length&&items.length<64;
  } catch(error){
    scanFailed=true;
    console.warn("[outbox] scheduled scan deferred",error);
  } finally {
    if(permission)permissionSweep.finish(permission,lastPermissionId,pageComplete);
    firingDue = false;
    if (permissionSweep.pending && !closed && runtime.active && !batchHold.held) {
      // Yield between bounded pages; a failed read retries with backoff
      // rather than consuming the explicit unblock or spinning a hot loop.
      timer=setTimeout(wakeScheduledOutbox,scanFailed?30_000:0);
    } else scheduleNextWake();
  }
}

function scheduleNextWake() {
  if (typeof window === "undefined" || closed || !runtime.active || firingDue || batchHold.held) return;
  const generation = ++wakeGeneration;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  const current = () => generation === wakeGeneration && !closed && runtime.active && !firingDue && !batchHold.held;
  // An explicit unblock already supplies the next wake time. Do not wait
  // behind an obsolete read-only full scan; fireDue still owns all writes.
  if(permissionSweep.pending){
    wakeReader.clearPending();
    timer=setTimeout(()=>{
      if(current())wakeScheduledOutbox();
    },0);
    return;
  }
  void wakeReader.request(async () => {
    if (!current()) return;
    try {
      const wake = await nextScheduledWake();
      if (!current() || wake === null) return;
      const delay = Math.max(0, wake - Date.now());
      // Periodically re-evaluate wall-clock changes while this runtime lives.
      timer = setTimeout(() => void fireDue().catch((error) => {
        console.error("[outbox] scheduled delivery failed", error);
        scheduleNextWake();
      }), Math.min(delay, 60_000));
    } catch (error) {
      if (!current()) return;
      console.error("[outbox] unable to read pending messages", error);
      timer = setTimeout(scheduleNextWake, 30_000);
    }
  });
}

/** Stop admission before switching identity. Keep the database readable
 * for the pristine-device count and do not delete any scheduled record. */
export async function suspendScheduledOutboxForTransfer():Promise<void>{
  runtime.revoke();
  attemptLease.stop();
  stopPrivacyWake?.(); stopPrivacyWake = null;
  stopPermissionWake?.(); stopPermissionWake = null;
  stopMembershipWake?.();stopMembershipWake=null;
  permissionSweep.clear();
  ++wakeGeneration; // invalidate asynchronous wake planners during account wipe
  wakeReader.clearPending();
  if (timer) { clearTimeout(timer); timer = null; }
  if (migrationRetryTimer) { clearTimeout(migrationRetryTimer); migrationRetryTimer = null; }
  stopResume?.();stopResume=null;
  senders.clear();
  writeCooldown.clear();
  scheduleListeners.clear();
  await mutationTail;
}
/** Release the scheduled IndexedDB connection before a full account wipe. */
export async function closeScheduledOutbox(): Promise<void> {
  closed = true;
  await suspendScheduledOutboxForTransfer();
  const pending = dbPromise;
  dbPromise = null;
  if (pending) {
    // A pending open may reject because this very shutdown closed admission.
    // Do not mistake a prevented open for a still-live database connection.
    try { const db = await pending; db.close(); }
    catch (error) { if (!(error instanceof Error) || error.message!=="Scheduled outbox is closed") throw error; }
  }
}

/**
 * Transparently upgrade plaintext scheduled messages from older Android builds.
 * Keep the original id/time so the encrypted Tor outbox can de-duplicate.
 * Never delete data after a Keystore failure: retain the legacy item and
 * report the failure so the next startup can retry migration.
 */
export async function migrateLegacyScheduledTexts(): Promise<number> {
  if (!isNative() || !runtime.active) return 0;
  return serialized(async () => {
    if(!runtime.active)return 0;
    let changed = 0;
    for (const key of await legacyScheduledKeys()) {
      // Another WebView may cancel or encrypt this entry after the cursor
      // closed. Do not recreate it, and never overwrite the replacement.
      const item = await tx<ScheduledItem | undefined>(
        "readonly",
        (store) => store.get(key) as IDBRequest<ScheduledItem | undefined>,
      );
      if (closed || !runtime.active) break;
      if (!item || classifyScheduledRow(item, true) !== "migration") continue;
      try {
        const plaintext = await revealScheduledItem(item);
        const sealed = await protectScheduledItem({ ...item, text: plaintext });
        if(closed || !runtime.active)break;
        const migrated = await updateScheduledIfCurrent(item, (store, current) => {
          store.put({ ...current, text: sealed });
        });
        if (migrated) changed++;
      } catch {
        // Keep the exact legacy row; independent records can still migrate.
        console.warn("[outbox] scheduled row migration deferred");
      }
    }
    if(runtime.active && !closed)await assertAllScheduledTextsProtected();
    return changed;
  });
}

// Migration remains retryable; valid protected rows are independently
// eligible. Never approve a legacy/plaintext Android row for dispatch.
function initializeScheduledOutbox(): void {
  if (closed || !runtime.active || migrationRunning) return;
  if (migrationRetryTimer) {
    clearTimeout(migrationRetryTimer);
    migrationRetryTimer = null;
  }
  migrationRunning = true;
  void migrateLegacyScheduledTexts().catch(() => {
    console.warn("[outbox] scheduled migration incomplete; pending messages retained");
    if (!closed && runtime.active && typeof window !== "undefined")
      migrationRetryTimer = setTimeout(initializeScheduledOutbox, 60_000);
  }).finally(() => {
    migrationRunning = false;
    if (!closed) scheduleNextWake();
  });
}
/** Explicitly authorized by the initialized IdentityProvider, not imports. */
export function startScheduledOutbox():void{
  if(typeof window==="undefined" || closed || !runtime.start())return;
  initializeScheduledOutbox();
  scheduleNextWake();
  // Android may suspend timers when the WebView is backgrounded. Recover
  // overdue scheduled messages immediately upon returning to the foreground.
  stopResume=watchTransportResume(document,window,wakeScheduledOutbox);
  // A committed block/unblock preference wakes due work, but cannot reset
  // the stored retry deadline or bypass the authenticated send admission.
  stopPrivacyWake = subscribePrivacyChanges(wakeScheduledOutbox);
  const resumePermissions=()=>{
    if(closed||!runtime.active)return;
    permissionSweep.request();
    wakeScheduledOutbox();
  };
  stopPermissionWake=subscribeOutboundPermissionChanges(resumePermissions);
  // Re-adding a contact removes the durable revocation. Wake the same
  // authenticated privacy-paused schedule pass, not a second sender.
  stopMembershipWake=subscribeContactMembershipChanges(({added})=>{
    if(added)resumePermissions();
  });
}

/** Read a bounded metadata page in scheduled-time order. No decryption and
 * no private message content is copied into UI state. */
export async function listChatSchedules(chatId: string, offset = 0): Promise<{ entries: ScheduledDisplayEntry[]; total: number }> {
  if (!canScheduleRecipient(chatId) || !Number.isSafeInteger(offset) || offset < 0)
    throw new Error("Invalid scheduled message list");
  if (closed) throw new Error("Scheduled outbox is closed");
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const entries: ScheduledDisplayEntry[] = [];
    const now = Date.now();
    const native = isNative();
    let total = 0;
    const transaction = db.transaction(STORE, "readonly");
    const request = transaction.objectStore(STORE).index("byScheduledAt").openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const entry = describeScheduledEntry(cursor.value, chatId, native, now);
      if (entry && cursor.primaryKey === entry.id) {
        if (total >= offset && entries.length < 30) entries.push(entry);
        total++;
      }
      cursor.continue();
    };
    transaction.oncomplete = () => closed ? reject(new Error("Scheduled outbox is closed")) : resolve({ entries, total });
    transaction.onerror = () => reject(transaction.error ?? new Error("Cannot read scheduled messages"));
    transaction.onabort = () => reject(transaction.error ?? new Error("Scheduled list aborted"));
  });
}

/** Cancellation serializes with local dispatch and compares the selection
 * against the current row. A send that already committed cannot be recalled. */
export async function cancelChatSchedule(selection: ScheduledListEntry): Promise<boolean> {
  if (closed || !runtime.active) throw new Error("Scheduled outbox is not active");
  attemptLease.interrupt(selection);
  const cancelled = await serialized(async () => {
    if (closed || !runtime.active) throw new Error("Scheduled outbox is not active");
    const row = await tx<ScheduledItem | undefined>("readonly",
      store => store.get(selection.id) as IDBRequest<ScheduledItem | undefined>);
    if (closed || !row || !matchesScheduledSelection(selection, row)) return false;
    const ready = classifyScheduledRow(row,isNative()) === "ready";
    if (ready && await reconcileScheduledHandoff(row)) {
      // Already handed off, or irreversibly deleted. Remove only the stale
      // schedule, never the authoritative history or encrypted dispatch.
      if (!closed) await updateScheduledIfCurrent(row,store=>{store.delete(selection.id);});
      return false;
    }
    if (closed) return false;
    if (ready) {
      // Authenticate the selected schedule BEFORE creating any durable marker.
      // The marker and outgoing message/frame admission share the same Dexie
      // transaction scope, even when another WebView is firing this schedule.
      const text = await revealScheduledItem(row);
      validateScheduledItem({...row,text});
      const latest = await tx<ScheduledItem | undefined>("readonly",
        store => store.get(row.id) as IDBRequest<ScheduledItem | undefined>);
      if (closed || !sameScheduledState(row, latest)) return false;
      const result = await reserveScheduledCancellation(row.id, () => !closed && runtime.active);
      if (result === "handed-off") return false;
      // The durable marker is authoritative now. An interrupted cleanup
      // cannot authorize a send; normal handoff reconciliation removes it.
      try {
        if (!closed) await updateScheduledIfCurrent(row,store=>{store.delete(row.id);});
      } catch {
        console.warn("[outbox] cancelled schedule cleanup deferred");
      }
      return true;
    }
    // Damaged/non-ready rows cannot dispatch. Preserve the exact-row CAS,
    // and never create a deletion marker from unauthenticated metadata.
    return updateScheduledIfCurrent(row, store => { store.delete(selection.id); });
  });
  scheduleNextWake();
  return cancelled;
}

/** Accelerate the same authenticated durable schedule, not a second send. */
export async function retryChatSchedule(selection: ScheduledListEntry): Promise<boolean> {
  if (closed || !runtime.active) throw new Error("Scheduled outbox is not active");
  const changed = await serialized(async () => {
    if (closed || !runtime.active) return false;
    const row = await tx<ScheduledItem | undefined>("readonly",
      store => store.get(selection.id) as IDBRequest<ScheduledItem | undefined>);
    if (!row || !matchesScheduledSelection(selection, row) ||
        classifyScheduledRow(row, isNative()) !== "ready" ||
        !acceleratedScheduledRetry(row, Date.now()) ||
        writeCooldown.remaining(row, performance.now()) > 0) return false;
    const text = await revealScheduledItem(row);
    validateScheduledItem({ ...row, text });
    if (closed || !await scheduledRecipientAvailable(row.chatId) || closed) return false;
    if (await reconcileScheduledHandoff(row, text)) {
      if (!closed) await updateScheduledIfCurrent(row, store => { store.delete(row.id); });
      return false;
    }
    if (closed) return false;
    let accelerated = false;
    const current = await updateScheduledIfCurrent(row, (store, latest) => {
      if (closed || !runtime.active) return;
      const next = acceleratedScheduledRetry(latest, Date.now());
      if (next) { store.put(next); accelerated = true; }
    });
    return current && accelerated;
  });
  if (changed) wakeScheduledOutbox();
  else scheduleNextWake();
  return changed;
}

export async function cancelChatSchedulePage(chatId:string, entries:readonly ScheduledListEntry[],
  active:()=>boolean) {
  return batchHold.run(
    ()=>cancelScheduledSelectionBatch(chatId,entries,cancelChatSchedule,()=>runtimeCurrent()&&active()),
    wakeScheduledOutbox);

}

export async function retryChatSchedulePage(chatId:string, entries:readonly ScheduledListEntry[],
  active:()=>boolean) {
  return batchHold.run(
    ()=>retryScheduledSelectionBatch(chatId,entries,retryChatSchedule,()=>runtimeCurrent()&&active()),
    wakeScheduledOutbox);

}
