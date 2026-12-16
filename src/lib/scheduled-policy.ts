import { isValidOnion } from "./onion-id";
import { isLocalSupportPeer } from "./local-only-peer-policy";
import { duplicateMessageMatches, type InboundIdentityMessage } from "./inbound-identity";
/**
 * Scheduled messages keep their ORIGINAL timestamp/identity through retries.
 * The retry wake time must never replace scheduledAt; otherwise a retry
 * collides with an already sealed Tor dispatch carrying the old timestamp.
 */
export interface ScheduledRetryState {
  scheduledAt: number;
  deleteAt?: number;
  nextAttemptAt?: number;
  /** Retry a failed authenticated expiry cleanup without reattempting delivery. */
  expiryRetryAt?: number;
  attempts?: number;
  /** Observed privacy pause, not a failed socket attempt. */
  privacyPaused?: true;
}
export function scheduledWakeAt(
  item: ScheduledRetryState, now = Date.now(),
): number {
  const retry = item.nextAttemptAt ?? item.scheduledAt;
  // If Android's clock was corrected backwards after a previous Tor retry,
  // an obsolete future retry timestamp must not stall a due message for
  // days. The actual requested scheduledAt is NEVER moved earlier.
  // A blocked schedule also has nextAttemptAt, but no network attempts.
  const maxRetryDelay = (item.attempts ?? 0) > 0 ? 61 * 60_000 : 60_000;
  if (item.nextAttemptAt !== undefined && retry > now + maxRetryDelay)
    return Math.max(item.scheduledAt, now);
  return Math.max(item.scheduledAt, retry);
}
/** Maintenance wakes at expiry independently of network backoff.
 * An expired row must authenticate before deletion; retry cleanup at most
 * once a minute if the vault fails. Once cleanup was attempted, a backwards
 * clock correction must not turn the row back into a deliverable message. */
export function scheduledMaintenanceWakeAt(item: ScheduledRetryState, now = Date.now()): number {
  const delivery = scheduledWakeAt(item, now);
  if (item.deleteAt === undefined || !Number.isSafeInteger(item.deleteAt) ||
      item.deleteAt <= item.scheduledAt) return delivery;
  if (item.expiryRetryAt !== undefined) {
    // This marker records an expiry already observed. A clock rollback
    // cannot postpone its authenticated cleanup until the old wall deadline.
    // The caller uses a monotonic cooldown on failed cleanup attempts.
    if (now < item.deleteAt) return now;
    return item.expiryRetryAt > now + 60_000 ? now : Math.max(item.deleteAt, item.expiryRetryAt);
  }
  return Math.min(delivery, item.deleteAt);
}
export function nextScheduledExpiryRetry<T extends ScheduledRetryState>(item: T, now: number,
  authenticatedExpiry = false): T & { expiryRetryAt: number } {
  if (!Number.isSafeInteger(now) || now <= 0 ||
      (!scheduledExpiryObserved(item, now) && !authenticatedExpiry) ||
      !Number.isSafeInteger(item.deleteAt) || item.deleteAt! <= item.scheduledAt)
    throw new Error("Invalid scheduled cleanup retry");
  const expiryRetryAt = Math.max(item.deleteAt!, now + 60_000);
  if (!Number.isSafeInteger(expiryRetryAt)) throw new Error("Invalid scheduled cleanup retry");
  return { ...item, expiryRetryAt };
}

/** Keep only the earliest due schedules while scanning IndexedDB.
 * A large pending queue must not load every encrypted text into JS memory.
 * The caller validates persisted rows before passing them here.
 */
export function retainDueScheduled<T extends ScheduledRetryState & { id: string }>(
  due: T[], item: T, now: number, limit = 64, resumePaused = false,
): void {
  if (!Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 256)
    throw new Error("Invalid due schedule batch");
  const wake = scheduledSelectionWakeAt(item, now, resumePaused);
  if (wake > now) return;
  const before = (other: T): boolean => {
    const otherWake = scheduledSelectionWakeAt(other, now, resumePaused);
    return wake < otherWake || (wake === otherWake && item.id < other.id);
  };
  const at = due.findIndex(before);
  if (at === -1) due.push(item);
  else due.splice(at, 0, item);
  if (due.length > limit) due.pop();
}

export function nextScheduledRetry<T extends ScheduledRetryState>(
  item: T, now: number,
): T {
  if (!Number.isSafeInteger(now) || now <= 0 ||
      !Number.isSafeInteger(item.scheduledAt) || item.scheduledAt <= 0 ||
      (item.attempts !== undefined &&
       (!Number.isSafeInteger(item.attempts) || item.attempts < 0 || item.attempts > 1000)))
    throw new Error("Invalid scheduled retry clock or attempts");
  const attempts = Math.min(1000, (item.attempts ?? 0) + 1);
  const delay = Math.min(30_000 * 2 ** Math.min(attempts - 1, 7), 60 * 60_000);
  const nextAttemptAt = now + delay;
  if (!Number.isSafeInteger(nextAttemptAt))
    throw new Error("Scheduled retry clock overflow");
  return { ...item, attempts, nextAttemptAt, ...(item.privacyPaused ? { privacyPaused: undefined } : {}) };
}

/** A recipient's block is a privacy pause, NOT a failed send.
 * Keep retry history unchanged and reconsider a due message shortly after
 * a block is lifted; never overwrite the original scheduled timestamp.
 */
export function nextBlockedScheduledCheck<T extends ScheduledRetryState>(
  item: T, now: number, privacyPaused = false,
): T & { nextAttemptAt: number; privacyPaused?: true } {
  if (!Number.isSafeInteger(now) || now <= 0 ||
      !Number.isSafeInteger(item.scheduledAt) || item.scheduledAt <= 0 ||
      (item.attempts !== undefined &&
        (!Number.isSafeInteger(item.attempts) || item.attempts < 0 || item.attempts > 1000)))
    throw new Error("Invalid blocked scheduled retry time");
  const nextAttemptAt = Math.max(item.scheduledAt, now + 60_000);
  if (!Number.isSafeInteger(nextAttemptAt))
    throw new Error("Blocked schedule retry clock overflow");
  return { ...item, nextAttemptAt, ...(privacyPaused ? { privacyPaused: true as const } : item.privacyPaused ? { privacyPaused: undefined } : {}) };
}

/** An explicit unblock can shorten only a due privacy pause. This is a
 * wake hint, never authorization; dispatch still authenticates the row. */
export function resumePrivacyPausedSchedule<T extends ScheduledRetryState>(item: T, now: number): T | null {
  if (item.privacyPaused !== true || !Number.isSafeInteger(now) || now <= 0 ||
      !Number.isSafeInteger(item.scheduledAt) || item.scheduledAt <= 0 || item.scheduledAt > now ||
      !Number.isSafeInteger(item.nextAttemptAt) || item.nextAttemptAt! <= now ||
      scheduledExpiryObserved(item, now)) return null;
  return { ...item, nextAttemptAt: now, privacyPaused: undefined };
}
export function scheduledSelectionWakeAt(item: ScheduledRetryState, now: number, resumePaused: boolean): number {
  const wake = scheduledMaintenanceWakeAt(item, now);
  return resumePaused && resumePrivacyPausedSchedule(item, now) ? Math.min(now, wake) : wake;
}

// Android vault encodes a 12-byte IV, dot separator, and AES-GCM payload
// including its 16-byte tag. A UTF-16 code unit can require three UTF-8 bytes.
// Keep the bound consistent with the existing plaintext character limit.
export const MAX_SCHEDULED_TEXT_UNITS = 200_000;
export const SCHEDULED_STORAGE_PREFIX = "TRIVO-SCHEDULED-V1:";
export const BOUND_SCHEDULED_STORAGE_PREFIX = SCHEDULED_STORAGE_PREFIX + "V2.";
export const MAX_SEALED_SCHEDULED_TEXT_LENGTH =
  SCHEDULED_STORAGE_PREFIX.length + 16 + 1 +
  4 * Math.ceil((3 * MAX_SCHEDULED_TEXT_UNITS + 16) / 3);

/** Reject structurally damaged reserved ciphertext before migration/dispatch.
 * This is only a shape check; the native Keystore must still authenticate
 * the complete IV, ciphertext and bound context before any delivery. */
export function hasScheduledCiphertextShape(text: string): boolean {
  if (typeof text !== "string" || !text.startsWith(SCHEDULED_STORAGE_PREFIX)) return false;
  const bound = text.startsWith(BOUND_SCHEDULED_STORAGE_PREFIX);
  const prefix = bound ? BOUND_SCHEDULED_STORAGE_PREFIX : SCHEDULED_STORAGE_PREFIX;
  if (text.length > MAX_SEALED_SCHEDULED_TEXT_LENGTH + (bound ? 3 : 0)) return false;
  const parts = text.slice(prefix.length).split(".");
  return parts.length === 2 && parts.every(part =>
    part === part.trim() && /^[A-Za-z0-9+/]+={0,2}$/.test(part));
}

/** A durable schedule cannot be changed while its sealed Tor frame exists. */
export function validateScheduledItem(item: { id: string; chatId: string; text: string; scheduledAt: number; silent: boolean; deleteAt?: number }): void {
  if (typeof item.id !== "string" || !item.id || item.id.length > 128 || /[\u0000-\u001f\u007f]/.test(item.id)) throw new Error("Invalid scheduled message ID");
  if (typeof item.chatId !== "string" || !item.chatId || item.chatId.length > 128) throw new Error("Invalid scheduled destination");
  if (typeof item.text !== "string" || !item.text.trim() || item.text.length > MAX_SCHEDULED_TEXT_UNITS) throw new Error("Invalid scheduled text");
  if (!Number.isSafeInteger(item.scheduledAt) || item.scheduledAt <= 0) throw new Error("Invalid scheduled time");
  if (typeof item.silent !== "boolean") throw new Error("Invalid scheduled notification mode");
  if (item.deleteAt !== undefined && (!Number.isSafeInteger(item.deleteAt) || item.deleteAt <= item.scheduledAt))
    throw new Error("Invalid scheduled retention deadline");
}

/**
 * On Android the queued text is an authenticated Keystore ciphertext, whose
 * encoded size can exceed the original 200k-character plaintext limit.
 * Validate its persisted metadata without misclassifying valid encrypted
 * schedules as corrupt and blocking the entire outbox. The decrypted text
 * still passes validateScheduledItem() before actual delivery.
 */
export function validateStoredScheduledItem(
  item: {
    id: string; chatId: string; text: string; silent: boolean;
    scheduledAt: number; createdAt: number; attempts?: number; nextAttemptAt?: number; deleteAt?: number; expiryRetryAt?: number; privacyPaused?: true;
  },
  encrypted: boolean,
): void {
  validateScheduledItem(encrypted ? { ...item, text: "keystore-protected" } : item);
  if (encrypted && (typeof item.text !== "string" || item.text.length > MAX_SEALED_SCHEDULED_TEXT_LENGTH + (item.text.startsWith("TRIVO-SCHEDULED-V1:V2.") ? 3 : 0)))
    throw new Error("Corrupted encrypted scheduled message");
  if (!Number.isSafeInteger(item.createdAt) || item.createdAt <= 0 ||
      (item.privacyPaused !== undefined && (item.privacyPaused !== true || item.nextAttemptAt === undefined)) ||
      (item.attempts !== undefined &&
        (!Number.isSafeInteger(item.attempts) || item.attempts < 0 || item.attempts > 1000)) ||
      (item.nextAttemptAt !== undefined &&
        (!Number.isSafeInteger(item.nextAttemptAt) || item.nextAttemptAt < 0)) ||
      (item.expiryRetryAt !== undefined &&
        (!Number.isSafeInteger(item.expiryRetryAt) || item.deleteAt === undefined ||
          item.expiryRetryAt < item.deleteAt)))
    throw new Error("Corrupted scheduled message retry metadata");
}

/** Only the exact same queued item may be retried after an attempted send.
 * In particular a cancellation/recreation must never be overwritten by an
 * older callback rescheduling its obsolete data.
 */
export function sameScheduledIdentity(
  expected: { id: string; chatId: string; text: string; scheduledAt: number; createdAt: number },
  current: { id: string; chatId: string; text: string; scheduledAt: number; createdAt: number } | undefined,
): boolean {
  return !!current && current.id === expected.id &&
    current.chatId === expected.chatId && current.text === expected.text &&
    current.scheduledAt === expected.scheduledAt &&
    current.createdAt === expected.createdAt;
}

/** The exact persisted version of a schedule, including retry metadata.
 * A second WebView may cancel, replace or reschedule the same ID while a
 * Keystore operation or network dispatch is waiting. Identity alone is not
 * enough: stale callbacks must never overwrite the newer durable state.
 */
export interface ScheduledQueueSnapshot extends ScheduledRetryState {
  id: string;
  chatId: string;
  text: string;
  silent: boolean;
  createdAt: number;
}
export function sameScheduledState(
  expected: ScheduledQueueSnapshot,
  current: ScheduledQueueSnapshot | undefined,
): boolean {
  return sameScheduledIdentity(expected, current) &&
    current?.silent === expected.silent &&
    current?.deleteAt === expected.deleteAt &&
    current?.attempts === expected.attempts &&
    current?.nextAttemptAt === expected.nextAttemptAt &&
    current?.expiryRetryAt === expected.expiryRetryAt &&
    current?.privacyPaused === expected.privacyPaused;
}

/** Reject permanently undeliverable recipients while preserving the local
 * test-bot fixture, which is never routed over Tor.
 */
export function canScheduleRecipient(peer: string): boolean {
  // Peer identity is a canonical lowercase v3 .onion host, not a URL or
  // display string. isValidOnion normalizes URLs for convenience in other
  // UI contexts; never apply that normalization at a durable queue boundary.
  return isLocalSupportPeer(peer) ||
    (typeof peer === "string" && /^[a-z2-7]{56}\.onion$/.test(peer) && isValidOnion(peer));
}


/** Malformed persisted rows remain on disk but never authorize a send or
 * stall the independent, valid schedules. Android requires bound ciphertext. */
export function classifyScheduledRow(value: unknown, native: boolean):
  "ready" | "migration" | "invalid" {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid";
  const row = value as ScheduledQueueSnapshot;
  if (typeof row.text !== "string") return "invalid";
  const sealed = row.text.startsWith(SCHEDULED_STORAGE_PREFIX);
  // A truncated reserved marker must never be migrated as a new plaintext
  // message, nor occupy the bounded due queue ahead of valid schedules.
  if (sealed && !hasScheduledCiphertextShape(row.text)) return "invalid";
  try {
    validateStoredScheduledItem(row, sealed);
    if (!canScheduleRecipient(row.chatId)) return "invalid";
  } catch { return "invalid"; }
  if (native) return row.text.startsWith(BOUND_SCHEDULED_STORAGE_PREFIX) ? "ready" : "migration";
  return sealed ? "invalid" : "ready";
}

/** Metadata-only queue management; never expose the private text/ciphertext
 * to a list UI. Cancellation must target exactly the selected schedule. */
export interface ScheduledListEntry {
  id: string;
  chatId: string;
  createdAt: number;
  scheduledAt: number;
  silent: boolean;
  deleteAt?: number;
}
export function scheduledListEntry(value: unknown, chatId: string): ScheduledListEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as ScheduledQueueSnapshot;
  if (row.chatId !== chatId || !canScheduleRecipient(chatId) ||
      typeof row.id !== "string" || !row.id || row.id.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(row.id) ||
      !Number.isSafeInteger(row.createdAt) || row.createdAt <= 0 ||
      !Number.isSafeInteger(row.scheduledAt) || row.scheduledAt <= 0 ||
      typeof row.silent !== "boolean" ||
      (row.deleteAt !== undefined && (!Number.isSafeInteger(row.deleteAt) || row.deleteAt <= row.scheduledAt))) return null;
  return { id: row.id, chatId: row.chatId, createdAt: row.createdAt,
    scheduledAt: row.scheduledAt, silent: row.silent,
    ...(row.deleteAt === undefined ? {} : { deleteAt: row.deleteAt }) };
}
export function matchesScheduledSelection(expected: ScheduledListEntry, value: unknown): boolean {
  const current = scheduledListEntry(value, expected.chatId);
  return !!current && current.id === expected.id && current.createdAt === expected.createdAt &&
    current.scheduledAt === expected.scheduledAt && current.silent === expected.silent &&
    current.deleteAt === expected.deleteAt;
}

/** A deadline belongs to the original scheduled time, not an eventual retry.
 * Authenticated expired schedules can be retired without sending their text. */
export function scheduledRetentionExpired(item: ScheduledRetryState, now = Date.now()): boolean {
  return item.deleteAt !== undefined && Number.isSafeInteger(item.deleteAt) &&
    item.deleteAt > item.scheduledAt && Number.isSafeInteger(now) && now >= item.deleteAt;
}

/** A recorded cleanup attempt is monotonic: a wall-clock correction must
 * never make an authenticated expired schedule sendable again. */
export function scheduledExpiryObserved(item: ScheduledRetryState, now = Date.now()): boolean {
  return scheduledRetentionExpired(item, now) ||
    (Number.isSafeInteger(item.deleteAt) && item.deleteAt! > item.scheduledAt &&
      Number.isSafeInteger(item.expiryRetryAt) && item.expiryRetryAt! >= item.deleteAt!);
}

/** A metadata-only user-facing state, not an assertion of network delivery.
 * Never expose the stored text or ciphertext in the management screen. */
export type ScheduledDisplayState = "scheduled" | "due" | "waiting" | "retry" | "expired" | "repair";
export interface ScheduledDisplayEntry extends ScheduledListEntry {
  state: ScheduledDisplayState;
  retryAt?: number;
  canRetrySooner?: true;
}

/** Shorten a long retry only; preserve the first 30s cooldown, original
 * schedule and expiry. Repeated requests cannot reset the attempts. */
export function acceleratedScheduledRetry<T extends ScheduledRetryState>(item: T, now: number): T | null {
  if (item.privacyPaused === true) return resumePrivacyPausedSchedule(item, now);
  const attempts = item.attempts ?? 0, next = item.nextAttemptAt;
  if (!Number.isSafeInteger(now) || now <= 0 ||
      !Number.isSafeInteger(item.scheduledAt) || item.scheduledAt <= 0 || item.scheduledAt > now ||
      !Number.isSafeInteger(attempts) || attempts < 2 || attempts > 1000 ||
      next === undefined || !Number.isSafeInteger(next) || next <= now + 30_000 ||
      scheduledExpiryObserved(item, now) || scheduledWakeAt(item, now) !== next) return null;
  const delay = Math.min(30_000 * 2 ** Math.min(attempts - 1, 7), 60 * 60_000);
  const lastAttempt = next - delay;
  if (lastAttempt < item.scheduledAt || lastAttempt > now) return null;
  const retryAt = Math.max(now, lastAttempt + 30_000);
  if (retryAt >= next || (item.deleteAt !== undefined && retryAt >= item.deleteAt)) return null;
  return { ...item, nextAttemptAt: retryAt };
}
export function describeScheduledEntry(value: unknown, chatId: string, native: boolean,
  now = Date.now()): ScheduledDisplayEntry | null {
  const entry = scheduledListEntry(value, chatId);
  if (!entry) return null;
  const row = value as ScheduledQueueSnapshot;
  if (classifyScheduledRow(row, native) !== "ready" ||
      !Number.isSafeInteger(now) || now < 0)
    return { ...entry, state: "repair" };
  if (row.expiryRetryAt !== undefined || scheduledRetentionExpired(row, now))
    return { ...entry, state: "expired" };
  if (row.scheduledAt > now) return { ...entry, state: "scheduled" };
  const wake = scheduledWakeAt(row, now);
  if (wake > now) return { ...entry, state: (row.attempts ?? 0) > 0 ? "retry" : "waiting", retryAt: wake,
    ...(acceleratedScheduledRetry(row, now) ? { canRetrySooner: true as const } : {}) };
  return { ...entry, state: "due" };
}


/** Temporary local storage-error cooldown, not a second outgoing queue.
 * Monotonic time protects against system clock adjustments. No private
 * message text or ciphertext is retained; bounded entries expire. */
export class ScheduledWriteCooldown {
  private readonly until = new Map<string, number>();
  constructor(private readonly limit=1024, private readonly delay=30_000) {}
  private key(item: { id:string; createdAt:number }): string {
    return JSON.stringify([item.id,item.createdAt]);
  }
  remaining(item: { id:string; createdAt:number }, now: number): number {
    const key=this.key(item), until=this.until.get(key);
    if (until===undefined) return 0;
    if (until<=now) { this.until.delete(key); return 0; }
    return until-now;
  }
  defer(item: { id:string; createdAt:number }, now:number):void {
    for (const [key,until] of this.until) if(until<=now) this.until.delete(key);
    const key=this.key(item);
    this.until.delete(key);
    if(this.until.size>=this.limit) {
      const oldest=this.until.keys().next().value;
      if(oldest!==undefined)this.until.delete(oldest);
    }
    this.until.set(key,now+this.delay);
  }
  clear():void { this.until.clear(); }
}


/** Reconcile an interrupted schedule-to-outbox handoff. A pending history
 * row alone is NOT evidence of durable dispatch (e.g. a restored archive).
 * The caller authenticates both message bodies and rechecks live snapshots. */
export function scheduledHandoffDisposition(
  schedule: { id:string; chatId:string; text:string; scheduledAt:number; silent:boolean; deleteAt?:number },
  self: string,
  message: (InboundIdentityMessage & {status:string}) | undefined,
  queued: {id:string;peer:string;kind:string} | undefined,
  deleted: boolean,
): "pending" | "committed" | "deleted" | "conflict" {
  if (deleted) return "deleted";
  if (!message) return queued ? "conflict" : "pending";
  if (!self || !duplicateMessageMatches(message,{
    id:schedule.id,from:self,to:schedule.chatId,text:schedule.text,
    timestamp:schedule.scheduledAt,silent:schedule.silent,deleteAt:schedule.deleteAt,
  })) return "conflict";
  if (queued && (queued.id!==schedule.id || queued.peer!==schedule.chatId || queued.kind!=="text_message"))
    return "conflict";
  if (message.status==="delivered" || message.status==="read" || queued) return "committed";
  return "pending";
}

/** Cancellation and the outgoing history/frame commit share one database
 * transaction scope. A prior tombstone wins; an existing history or frame
 * is never removed by a schedule cancellation, even if it looks stale. */
export function scheduledCancellationDisposition(
  message: unknown, queued: unknown, marker: unknown,
): "reserve" | "cancelled" | "handed-off" {
  if (marker !== undefined) return "cancelled";
  if (message !== undefined || queued !== undefined) return "handed-off";
  return "reserve";
}


/** A deterministic reply identity, separate from the user's immutable
 * scheduled message ID. The hash contains no message text. */
export async function scheduledSupportReplyId(id: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
  return "support-reply-v1-" + Array.from(new Uint8Array(digest),
    b=>b.toString(16).padStart(2,"0")).join("");
}

export function scheduledSupportReplyMatches(
  reply: InboundIdentityMessage & {status:unknown}, id: string,
  self: string, peer: string, scheduledAt: number,
): boolean {
  return reply.id === id && reply.from === peer && reply.to === self &&
    isLocalSupportPeer(peer) && typeof reply.text === "string" &&
    reply.text.trim().length > 0 && reply.text.length <= 200_000 &&
    Number.isSafeInteger(reply.timestamp) && reply.timestamp >= scheduledAt &&
    (reply.status === "delivered" || reply.status === "read") &&
    reply.media == null && reply.caption == null && reply.deleteAt == null &&
    (reply.silent === undefined || reply.silent === false) &&
    (reply.oneTimeView === undefined || reply.oneTimeView === false) &&
    (reply.oneTimeConsumed === undefined || reply.oneTimeConsumed === false) &&
    (reply.roundVideo === undefined || reply.roundVideo === false);
}

/** A stalled inline NLP fallback must not keep the scheduled outbox mutex
 * forever. A late result is ignored; only the caller may commit history.
 * This bounds asynchronous waiting, not synchronous main-thread work. */
export async function boundedScheduledSupportReply(
  reply: () => Promise<string>, timeoutMs = 90_000, signal?: AbortSignal,
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const cancelled = () => new DOMException("Scheduled support cancelled", "AbortError");
  if (signal?.aborted) throw cancelled();
  const deadline=performance.now()+timeoutMs;
  const check=()=>{
    if(signal?.aborted)throw cancelled();
    if(performance.now()>=deadline)throw new Error("Scheduled support response timed out");
  };
  try {
    const result=await Promise.race([
      Promise.resolve().then(() => {check();return reply();}).then(value=>{check();return value;}),
      new Promise<never>((_, reject) => {
        abort = () => reject(cancelled());
        signal?.addEventListener("abort",abort,{once:true});
        if (signal?.aborted) abort();
        timer = setTimeout(() => reject(new Error("Scheduled support response timed out")), timeoutMs);
      }),
    ]);
    check();
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort",abort);
  }
}

/** A transient cancellation signal, not a durable cancellation marker.
 * Only the matching selected schedule can interrupt its active attempt.
 * The normal serialized cancellation still authenticates and commits the
 * canonical tombstone before reporting success to the user. */
export class ScheduledAttemptLease {
  private current: { row: ScheduledListEntry; controller: AbortController } | null = null;
  begin(row: ScheduledListEntry): AbortSignal {
    if (this.current) throw new Error("Another scheduled attempt is active");
    const controller = new AbortController();
    this.current = {row,controller};
    return controller.signal;
  }
  interrupt(selection: ScheduledListEntry): void {
    if (this.current && matchesScheduledSelection(selection,this.current.row))
      this.current.controller.abort();
  }
  finish(signal: AbortSignal): void {
    if (this.current?.controller.signal === signal) this.current = null;
  }
  stop(): void { this.current?.controller.abort(); }
}

/** Cancel only the explicitly confirmed snapshot of one chat page. Newly
 * arriving schedules are not included. Each existing cancellation remains
 * authoritative; this is not a cross-database atomic batch. */
async function applyScheduledSelectionBatch(
  chatId: string, selected: readonly ScheduledListEntry[],
  apply: (entry: ScheduledListEntry)=>Promise<boolean>,
  active: ()=>boolean,
): Promise<{changed:number;unavailable:number;failed:number;skipped:number}> {
  if(!canScheduleRecipient(chatId) || selected.length<1 || selected.length>30 ||
      new Set(selected.map(entry=>entry.id)).size!==selected.length)
    throw new Error("Invalid batch schedule selection");
  const entries=selected.map(entry=>{
    const snapshot=scheduledListEntry(entry,chatId);
    if(!snapshot)throw new Error("Invalid batch schedule selection");
    return snapshot;
  });
  const result={changed:0,unavailable:0,failed:0,skipped:0};
  for(let i=0;i<entries.length;i++){
    if(!active()){result.skipped=entries.length-i;break;}
    try {
      if(await apply(entries[i]))result.changed++;
      else result.unavailable++;
    }catch{result.failed++;}
  }
  return result;
}

/** Each operation retains its own authenticated admission and transaction. */
export async function cancelScheduledSelectionBatch(
  chatId: string, selected: readonly ScheduledListEntry[],
  cancel: (entry: ScheduledListEntry)=>Promise<boolean>, active: ()=>boolean,
): Promise<{cancelled:number;unavailable:number;failed:number;skipped:number}> {
  const {changed,...rest}=await applyScheduledSelectionBatch(chatId,selected,cancel,active);
  return {cancelled:changed,...rest};
}

/** Retry only the selected eligible rows, not future messages or the entire
 * outbox. The existing retry operation reauthenticates every current row. */
export async function retryScheduledSelectionBatch(
  chatId: string, selected: readonly ScheduledListEntry[],
  retry: (entry: ScheduledListEntry)=>Promise<boolean>, active: ()=>boolean,
): Promise<{retried:number;unavailable:number;failed:number;skipped:number}> {
  const {changed,...rest}=await applyScheduledSelectionBatch(chatId,selected,retry,active);
  return {retried:changed,...rest};
}

/** A confirmed page action temporarily prevents new scheduled attempts.
 * It cannot recall a send that was already admitted or committed. Multiple
 * overlapping callers share the hold; only the last exit wakes the owner. */
export class ScheduledBatchHold {
  private count=0;
  get held():boolean{return this.count>0;}
  async run<T>(work:()=>Promise<T>,resume:()=>void):Promise<T>{
    this.count++;
    try{return await work();}
    finally{
      this.count--;
      if(!this.held)resume();
    }
  }
}

/** Module evaluation is not identity authorization. Once transfer or wipe
 * revokes this WebView, only a new app startup may admit scheduled work. */
export class ScheduledRuntimeAdmission {
  private state:"dormant"|"active"|"revoked"="dormant";
  get active():boolean{return this.state==="active";}
  start():boolean{
    if(this.state!=="dormant")return false;
    this.state="active";return true;
  }
  revoke():void{this.state="revoked";}
}
export type ScheduledRecipientState="available"|"paused"|"unknown";
/** A management hint, never authority to bypass the actual send check. */
export async function readScheduledRecipientState(check:()=>Promise<boolean>):Promise<ScheduledRecipientState>{
  const budget=5000,deadline=performance.now()+budget;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    return await Promise.race([
      Promise.resolve().then(check).then((allowed):ScheduledRecipientState=>
        performance.now()>=deadline?"unknown":allowed===true?"available":allowed===false?"paused":"unknown"),
      new Promise<ScheduledRecipientState>(resolve=>{timer=setTimeout(()=>resolve("unknown"),budget);}),
    ]);
  }catch{return "unknown";}
  finally{if(timer!==undefined)clearTimeout(timer);}
}

/** Serialize read-only timer planning. Bursts of edits, registration and
 * resume signals retain only the latest request, never a backlog of full
 * IndexedDB scans. The caller still fences timer publication by generation. */
export class LatestScheduledWakeRead {
  private pending: (()=>Promise<void>) | null = null;
  private flight: Promise<void> | null = null;
  request(work:()=>Promise<void>):Promise<void>{
    this.pending=work;
    if(this.flight)return this.flight;
    const task=Promise.resolve().then(async()=>{
      try{
        while(this.pending){
          const next=this.pending;
          this.pending=null;
          try{await next();}
          catch(error){
            // A newer invalidation still owns the next planner pass.
            // Preserve the error when no replacement request can recover it.
            if(!this.pending)throw error;
          }
        }
      }finally{this.flight=null;}
    });
    this.flight=task;
    return task;
  }
  clearPending():void{this.pending=null;}
}

/** A single explicit permission wake visits each early-paused schedule in
 * primary-key order. New invalidation restarts the pass; blocked rows cannot
 * occupy every bounded page and starve later permitted recipients. */
export class ScheduledPermissionSweep {
  private revision=0;
  private cursor:string|undefined;
  private requested=false;
  private preferPermission=true;
  get pending():boolean{return this.requested;}
  request():void{this.revision++;this.cursor=undefined;this.requested=true;}
  snapshot():{revision:number;after:string|undefined}|null{
    return this.requested?{revision:this.revision,after:this.cursor}:null;
  }
  /** Alternate ordinary due work with permission pages, even when a new
   * unblock event resets the permission cursor. */
  takePage():{revision:number;after:string|undefined}|null{
    if(!this.requested){this.preferPermission=true;return null;}
    const permission=this.preferPermission;
    this.preferPermission=!permission;
    return permission?this.snapshot():null;
  }
  finish(snapshot:{revision:number},last:string|undefined,exhausted:boolean):void{
    if(snapshot.revision!==this.revision||!this.requested)return;
    if(exhausted){this.requested=false;this.cursor=undefined;}
    else if(last!==undefined)this.cursor=last;
  }
  clear():void{this.revision++;this.requested=false;this.cursor=undefined;this.preferPermission=true;}
}
