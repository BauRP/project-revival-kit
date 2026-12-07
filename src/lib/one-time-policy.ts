import { isMessageWithinRetention } from "./message-retention";

/** Local one-time attachment identity and replay prevention keys. */
export function consumedMediaKey(fileId: string): string {
  if (!fileId || fileId.length > 256) throw new Error("Invalid one-time media ID");
  return `consumed-media::${fileId}`;
}
/** Canonical persisted key wins even when the marker payload is corrupt.
 * Only use this for ROWS read from the consumed-media index, never for
 * untrusted stand-alone objects supplied by a network peer.
 */
export function isCanonicalConsumedMediaRow(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return row.chatKey === "consumed-media" &&
    typeof row.messageId === "string" && row.messageId.length > 0 &&
    row.messageId.length <= 256 &&
    row.key === `consumed-media::${row.messageId}`;
}
export function hasStoredConsumedMediaMarker(value: unknown): boolean {
  return value !== undefined;
}

export function isConsumedMediaRecord(data: unknown): boolean {
  return !!data && typeof data === "object" &&
    (data as { consumed?: unknown }).consumed === true;
}

/**
 * Produce a set of revoked file IDs once, instead of scanning every message
 * for every individual tombstone during a large restore. Ignore unfinished
 * or unrelated keys; they are not valid consumed-media identities.
 */
export function consumedMediaFileIds(revoked: ReadonlySet<string>): Set<string> {
  const prefix = "consumed-media::";
  const result = new Set<string>();
  for (const key of revoked) {
    if (key.startsWith(prefix) && key.length > prefix.length) {
      result.add(key.slice(prefix.length));
    }
  }
  return result;
}

/** Test a message against the precomputed IDs without constructing keys. */
export function hasConsumedMediaReference(
  message: Record<string, unknown>,
  consumedIds: ReadonlySet<string>,
): boolean {
  const media = message.media;
  if (!media || typeof media !== "object" || Array.isArray(media)) return false;
  const fileId = (media as { fileId?: unknown }).fileId;
  return typeof fileId === "string" && consumedIds.has(fileId);
}

/** Never resurrect a viewed attachment from an older encrypted backup. */
export function isProtectedByConsumedTombstone(fileId: string, revoked: ReadonlySet<string>): boolean {
  return revoked.has(consumedMediaKey(fileId));
}
export function sanitizeRestoredOneTimeMessage<T extends object>(
  message: T, revoked: ReadonlySet<string>,
): T {
  const media = (message as { media?: unknown }).media;
  if (!media || typeof media !== "object" || !("fileId" in media) ||
      typeof media.fileId !== "string" || !isProtectedByConsumedTombstone(media.fileId, revoked)) return message;
  return { ...message, media: undefined, oneTimeConsumed: true };
}

/** Single-use media is never eligible for ordinary previews, external
 * sharing or the chat media index. A consumed flag alone also denies access. */
export function isPrivateOneTimeAttachment(message: unknown): boolean {
  // Invalid runtime rows cannot authorize ordinary access.
  if (!message || typeof message !== "object" || Array.isArray(message)) return true;
  const row = message as Record<string, unknown>;
  return (row.oneTimeView !== undefined && row.oneTimeView !== false) ||
    (row.oneTimeConsumed !== undefined && row.oneTimeConsumed !== false);
}
export function canExposeOrdinaryAttachment(message: unknown, now = Date.now()): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const row = message as Record<string, unknown>;
  return !isPrivateOneTimeAttachment(row) && (row.blocked === undefined || row.blocked === false) &&
    isMessageWithinRetention(row, now);
}


/** A delayed local writer must never restore previously consumed media.
 * Accept only the canonical marker read by the caller in its transaction.
 * Clearing the descriptor is a legal monotonic transition of body format 3.
 * Do not silently repair malformed consumption flags. */
export function preserveConsumedMediaOnWrite<T extends object>(
  prepared:T, previous: object | undefined, marker:unknown,
): T {
  const incomingFlag=(prepared as {oneTimeConsumed?:unknown}).oneTimeConsumed;
  const previousFlag=(previous as {oneTimeConsumed?:unknown} | undefined)?.oneTimeConsumed;
  for (const flag of [incomingFlag,previousFlag])
    if (flag!==undefined && typeof flag!=="boolean") throw new Error("Invalid consumption state");
  if (incomingFlag===true || previousFlag===true ||
      hasStoredConsumedMediaMarker(marker))
    return {...prepared,media:undefined,oneTimeConsumed:true};
  return prepared;
}

/** The durable consumption has already committed. Report that terminal state
 * even if navigation cancelled the viewing lease during the commit. A UI
 * observer cannot undo consumption or prevent cleanup. */
export function completeOneTimeConsumption<T>(onConsumed: () => void,
  assertActive: () => void, reveal: () => T): T {
  try { onConsumed(); } catch { /* durable consume remains authoritative */ }
  assertActive();
  return reveal();
}

/** Stop waiting for pre-consumption work on cancellation. The shared Tor
 * download may finish normally, but cannot authorize this cancelled view.
 * Never use this to race a transaction which may already have committed. */
export function awaitOneTimePreparation<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve,reject)=>{
    let settled=false;
    const abort=()=>{
      if(settled)return;
      settled=true;signal.removeEventListener("abort",abort);
      reject(new Error("One-time viewing cancelled"));
    };
    signal.addEventListener("abort",abort,{once:true});
    if(signal.aborted)abort();
    void work.then(value=>{
      if(settled)return;
      settled=true;signal.removeEventListener("abort",abort);resolve(value);
    },error=>{
      if(settled)return;
      settled=true;signal.removeEventListener("abort",abort);reject(error);
    });
  });
}

/** Viewing after durable consumption is a lease, not permission to reopen.
 * Only a current, consumed parent with the canonical local marker can
 * retain the already isolated URL. A deletion or revocation wins. */
export function mayRetainConsumedView(message:unknown,deleted:unknown,consumed:unknown,revoked:unknown,now=Date.now()):boolean{
  if(!message||typeof message!=="object"||Array.isArray(message)||
    deleted!==undefined||consumed===undefined||revoked!==undefined)return false;
  const row=message as Record<string,unknown>;
  return row.oneTimeView===true&&row.oneTimeConsumed===true&&row.media===undefined&&
    (row.blocked===undefined||row.blocked===false)&&isMessageWithinRetention(row,now);
}
