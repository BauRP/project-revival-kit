// ============================================================================
//  Local media store. Uploads persist the blob in Dexie and return a stable
//  fileId; downloads read Dexie first and otherwise pull the blob from a peer
//  over the sealed Tor blob protocol (onion-engine.ts).
// ============================================================================

import { dxdb, getBlobWithSnapshot, isCurrentBlobSnapshot, hasBlob, putBlob, discardUnreferencedUpload, type ReadableBlobSnapshot } from "./dexie-db";
import { sameReadableBlobSnapshot } from "./protected-blob-format";
import { forgetTranscriptionsForAudio } from "./stt-cache";
import { validBlobFileId } from "./blob-request-policy";
import { onionRequestBlob } from "./onion-engine";
import { stripExifMetadata, inspectAttachmentBlob } from "./security-scan";
import { consumedMediaKey, hasStoredConsumedMediaMarker, completeOneTimeConsumption, awaitOneTimePreparation, mayRetainConsumedView } from "./one-time-policy";
import { mayConsumeOneTimeMedia, deletedMessageKey } from "./message-deletion-policy";
import { openMessageBody, sameMessageBody } from "./protected-message-body";
import { publishPrivacyChange } from "./privacy-change-signal";
import { removedContactKey } from "./contact-removal-policy";
import { getChatPreferences, chatAllowsOutbound } from "./chat-preferences";

export const TRIVO_MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GB ceiling

// ─── File "upload" / "download" — local Dexie only ───────────

export interface TrivoUploadResult {
  fileId: string;
  prepared: File | Blob;
  name: string;
  mimeType: string;
  size: number;
}

export interface UploadProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface UploadHandle {
  promise: Promise<TrivoUploadResult>;
  abort: () => void;
}

function makeFileId(): string {
  return `f_${crypto.randomUUID()}`;
}

/**
 * Persist the file blob locally in Dexie and return a stable fileId.
 * Progress reports preparation, then 100% only after the IndexedDB commit.
 */
export function uploadFileToTrivo(
  file: File | Blob,
  filename?: string,
  onProgress?: (p: UploadProgress) => void,
): UploadHandle {
  let aborted = false;
  const preparation = new AbortController();
  const fileId = makeFileId();

  const promise = (async (): Promise<TrivoUploadResult> => {
    // Validation and privacy cleanup at the storage boundary itself.
    // One canvas re-encode only, even if a direct caller skips uploadMedia().
    if (!Number.isSafeInteger(file.size) || file.size <= 0 ||
        file.size > TRIVO_MAX_UPLOAD_BYTES)
      throw new Error("Empty or oversized upload");
    const name = filename || (typeof File !== "undefined" && file instanceof File
      ? file.name : "upload-" + Date.now() + ".bin");
    const mime = file.type || "application/octet-stream";
    if (name.length > 255 || /[\/\\\u0000-\u001f\u007f]/.test(name))
      throw new Error("Unsafe attachment filename");
    const scan = await inspectAttachmentBlob(name, mime, file, preparation.signal);
    if (!scan.safe) throw new Error("Unsupported or unsafe attachment type");
    let working: File | Blob = file;
    if (mime.toLowerCase().startsWith("image/")) {
      const source = new File([file], name, { type: mime });
      working = await stripExifMetadata(source, preparation.signal);
    }
    if (aborted) throw new Error("Upload aborted");
    const outputName = typeof File !== "undefined" && working instanceof File
      ? working.name : name;
    const outputMime = working.type || mime;
    const outputScan = await inspectAttachmentBlob(outputName, outputMime, working, preparation.signal);
    if (aborted) throw new Error("Upload aborted");
    if (!outputScan.safe || working.size > TRIVO_MAX_UPLOAD_BYTES)
      throw new Error("Unsafe prepared attachment");
    const total = working.size || 1;
    onProgress?.({ loaded: 0, total, percent: 0 });

    // Do not allocate an array of ~2000 slices and reassemble a 1 GB Blob.
    // The validated File/Blob is already immutable and can be written into
    // IndexedDB directly. Preparation progress is capped below 100% until
    // the transaction has committed (older code falsely showed completion).
    const PREPARE_CHUNK = 8 * 1024 * 1024;
    for (let offset = 0; offset < working.size; offset += PREPARE_CHUNK) {
      if (aborted) throw new Error("Upload aborted");
      const accounted = Math.min(offset + PREPARE_CHUNK, working.size);
      onProgress?.({ loaded: accounted, total,
        percent: Math.min(95, Math.floor(accounted / total * 95)) });
      if (accounted < working.size)
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    if (aborted) throw new Error("Upload aborted");
    await putBlob(fileId, working, outputName, outputMime, () => !aborted);
    if (aborted) {
      // Cancellation during the actual disk commit must not leave an orphan.
      await discardUnreferencedUpload(fileId);
      throw new Error("Upload aborted");
    }
    onProgress?.({ loaded: total, total, percent: 100 });
    return { fileId, prepared: working, name: outputName, mimeType: outputMime, size: working.size };
  })();

  return {
    promise,
    abort: () => {
      aborted = true;
      preparation.abort();
    },
  };
}

/** Permanent local tombstones prevent a consumed one-time attachment from
 * being downloaded again, even after a WebView restart. */
async function assertNotConsumed(fileId: string): Promise<void> {
  const record = await dxdb.lifecycle.get(consumedMediaKey(fileId));
  if (hasStoredConsumedMediaMarker(record)) throw new Error("One-time attachment already viewed");
}

const blobUrlCache = new Map<string, string>();
const inFlight = new Map<string, { cancelled: boolean; promise?: Promise<string> }>();

/** Register sender and receiver previews in the same revocable registry.
 * Only the protected viewer owns a separate, non-cached URL. */
export function registerStoredMediaUrl(fileId: string, data: Blob): string {
  if (!validBlobFileId(fileId)) throw new Error("Invalid attachment ID");
  const existing = blobUrlCache.get(fileId);
  if (existing) return existing;
  const url = URL.createObjectURL(data);
  blobUrlCache.set(fileId, url);
  return url;
}

/** A repaired received file invalidates the old cached URL, but not the
 * download that just repaired it. Deletion/consumption still cancel both. */
export function revokeRepairedMediaPreview(fileId:string):void {
  const url=blobUrlCache.get(fileId);
  if (!url) return;
  blobUrlCache.delete(fileId);
  URL.revokeObjectURL(url);
  forgetTranscriptionsForAudio(url);
}
/** Cancel an unresolved preview as well as revoking an existing URL.
 * A delayed header read or Tor response must not recreate the revoked URL. */
export function revokeStoredMediaUrls(fileIds: readonly string[]): void {
  for (const id of fileIds) {
    const flight = inFlight.get(id);
    if (flight) flight.cancelled = true;
    revokeRepairedMediaPreview(id);
  }
}

async function assertSafeToOpen(record: { name: string; mimeType: string; data: Blob }): Promise<void> {
  const scan = await inspectAttachmentBlob(record.name, record.mimeType, record.data);
  if (!scan.safe) throw new Error("Attachment type failed local safety checks");
}

/** Load authenticated bytes without creating an ordinary object URL.
 * Single-use viewing uses this path directly, before its consume transaction. */
async function loadAttachment(fileId: string, peer?: string, assertActive: () => void = () => {}): Promise<ReadableBlobSnapshot> {
  const active = () => { assertActive(); return true; };
  if (!validBlobFileId(fileId)) throw new Error("Invalid attachment ID");
  assertActive();
  await assertNotConsumed(fileId);
  assertActive();
  let snapshot = await getBlobWithSnapshot(fileId, active);
  assertActive();
  if (!snapshot) {
    if (!peer || !await onionRequestBlob(fileId, peer).catch(() => false))
      throw new Error("Attachment is unavailable");
    assertActive();
    await assertNotConsumed(fileId);
    snapshot = await getBlobWithSnapshot(fileId, active);
  }
  if (!snapshot) throw new Error("Attachment is unavailable");
  await assertSafeToOpen(snapshot.record);
  assertActive();
  if (!await isCurrentBlobSnapshot(snapshot.stored)) throw new Error("Attachment was removed or changed");
  assertActive();
  return snapshot;
}

/** Resolve a stable attachment ID through local Dexie or authenticated Tor.
 * The in-flight registry is invalidated by deletion, consumption or repair. */
export function downloadFromTrivo(fileId: string, peer?: string): Promise<string> {
  if (!validBlobFileId(fileId)) return Promise.reject(new Error("Invalid attachment ID"));
  const pending = inFlight.get(fileId);
  if (pending?.promise) return pending.promise;
  const flight: { cancelled: boolean; promise?: Promise<string> } = { cancelled: false };
  const assertActive = () => {
    if (flight.cancelled) throw new Error("Attachment preview revoked");
  };
  const task = Promise.resolve().then(async () => {
    const snapshot = await loadAttachment(fileId, peer, assertActive);
    assertActive();
    return registerStoredMediaUrl(fileId, snapshot.record.data);
  }).catch(error => {
    revokeStoredMediaUrls([fileId]);
    throw error;
  });
  flight.promise = task;
  inFlight.set(fileId, flight);
  void task.finally(() => {
    if (inFlight.get(fileId) === flight) inFlight.delete(fileId);
  }).catch(() => undefined);
  return task;
}

export async function ensureMediaUrl<T extends { fileId?: string; url?: string }>(
  media: T | null | undefined,
  peer?: string,
): Promise<T | null | undefined> {
  if (!media || !media.fileId) return media;
  const id = media.fileId;
  try {
    await assertNotConsumed(id);
    // An arbitrary blob URL is not evidence that the current WebView owns it.
    // Reuse only the registered URL with a still-present local file.
    const cached = blobUrlCache.get(id);
    if (cached && media.url === cached && await hasBlob(id) &&
        blobUrlCache.get(id) === cached) {
      await assertNotConsumed(id);
      if (blobUrlCache.get(id) === cached) return media;
    }
    const url = await downloadFromTrivo(id, peer);
    await assertNotConsumed(id);
    if (blobUrlCache.get(id) !== url) throw new Error("Attachment preview revoked");
    media.url = url;
  } catch {
    media.url = undefined;
    revokeStoredMediaUrls([id]);
    console.warn("[trivo] attachment preview unavailable");
  }
  return media;
}

/** Revoke one-time local object URL and remove the consumed attachment. */
export async function purgeConsumedMedia(fileId: string): Promise<void> {
  if (!fileId) throw new Error("Missing consumed attachment ID");
  const now = Date.now();
  // Atomic: store the tombstone and remove every local copy in a single
  // IndexedDB transaction, so a crash cannot make a viewed file replayable.
  await dxdb.transaction("rw", [dxdb.lifecycle, dxdb.blobs, dxdb.partial_chunks], async () => {
    await dxdb.lifecycle.put({
      key: consumedMediaKey(fileId), chatKey: "consumed-media",
      messageId: fileId, data: { consumed: true, consumedAt: now }, updatedAt: now,
    });
    await dxdb.blobs.delete(fileId);
    await dxdb.partial_chunks.where("fileId").equals(fileId).delete();
  });
  revokeStoredMediaUrls([fileId]);
}

/**
 * Single-use attachment: revoke durable access BEFORE revealing it. The
 * temporary viewing URL owns a separate Blob reference, so deleting the
 * persistent copy does not terminate the current viewing session.
 *
 * The message update, consumed tombstone and blob removal are one transaction.
 * A crash or a second Tor delivery can never grant an additional view.
 */
export async function consumeOneTimeMediaForViewing(
  messageId: string, fileId: string, peer?: string, assertActive: () => void = () => {},
  onConsumed: () => void = () => {}, signal?: AbortSignal,
  onDeadline: (deadline:number|undefined)=>void = () => {},
  watchPrivacy?: (check:()=>Promise<boolean>)=>Promise<void>,
): Promise<string> {
  if (!messageId || !validBlobFileId(fileId)) throw new Error("Missing one-time media identity");
  assertActive();
  const peerAllowed=async()=>peer===undefined||chatAllowsOutbound(await getChatPreferences(peer));
  const peerRevocation=()=>peer===undefined?Promise.resolve(undefined):dxdb.lifecycle.get(removedContactKey(peer));
  if(!await awaitOneTimePreparation(peerAllowed(),signal))throw new Error("One-time attachment access revoked");
  assertActive();
  // Check the parent before any fetch or decoding, not merely before consume.
  const snapshot=await dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
    const message = await dxdb.messages.get(messageId);
    const deleted = await dxdb.lifecycle.get(deletedMessageKey(messageId));
    if (!message || !mayConsumeOneTimeMedia(message, fileId, peer, deleted) ||
        await peerRevocation()!==undefined ||
        (message.blocked!==undefined&&message.blocked!==false))
      throw new Error("One-time attachment was already opened or changed");
    await assertNotConsumed(fileId);
    return message;
  });
  await openMessageBody(snapshot);
  assertActive();
  onDeadline(typeof snapshot.deleteAt==="number"?snapshot.deleteAt:undefined);
  assertActive();
  revokeStoredMediaUrls([fileId]);
  const attachment = await awaitOneTimePreparation(loadAttachment(fileId, peer, assertActive),signal);
  if(!await awaitOneTimePreparation(peerAllowed(),signal))throw new Error("One-time attachment access revoked");
  assertActive();
  await dxdb.transaction("rw", [
      dxdb.messages, dxdb.lifecycle, dxdb.blobs, dxdb.partial_chunks,
    ], async () => {
      const message = await dxdb.messages.get(messageId);
      const deleted = await dxdb.lifecycle.get(deletedMessageKey(messageId));
      if (!message || !sameMessageBody(snapshot,message) ||
          !mayConsumeOneTimeMedia(message, fileId, peer, deleted)||
          await peerRevocation()!==undefined ||
          (message.blocked!==undefined&&message.blocked!==false))
        throw new Error("One-time attachment was already opened or changed");
      if (hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(consumedMediaKey(fileId))))
        throw new Error("One-time attachment already viewed");
      if (!sameReadableBlobSnapshot(attachment.stored, await dxdb.blobs.get(fileId)))
        throw new Error("One-time attachment was removed or changed");
      assertActive();
      const now = Date.now();
      await dxdb.lifecycle.put({
        key: consumedMediaKey(fileId), chatKey: "consumed-media", messageId: fileId,
        data: { consumed: true, consumedAt: now }, updatedAt: now,
      });
      await dxdb.messages.update(messageId, { media: undefined, oneTimeConsumed: true });
      await dxdb.blobs.delete(fileId);
      await dxdb.partial_chunks.where("fileId").equals(fileId).delete();
  });
  publishPrivacyChange();
  revokeStoredMediaUrls([fileId]);
  // The consumed parent and marker must remain current throughout display.
  // Report consumption immediately even if the post-commit lease is revoked.
  completeOneTimeConsumption(onConsumed,assertActive,()=>undefined);
  const check=async()=>{
    if(!await peerAllowed())return false;
    return dxdb.transaction("r",[dxdb.messages,dxdb.lifecycle],async()=>{
      const current=await dxdb.messages.get(messageId);
      const deleted=await dxdb.lifecycle.get(deletedMessageKey(messageId));
      const consumed=await dxdb.lifecycle.get(consumedMediaKey(fileId));
      const revoked=await peerRevocation();
      return !!current&&sameMessageBody(snapshot,current)&&
        mayRetainConsumedView(current,deleted,consumed,revoked);
    });
  };
  if(watchPrivacy)await watchPrivacy(check);
  else if(!await awaitOneTimePreparation(check(),signal))throw new Error("One-time attachment access revoked");
  // Only after durable consume may the viewer acquire an isolated URL.
  // If the session was cancelled after commit, keep the tombstone and do not reveal.
  return completeOneTimeConsumption(()=>{}, () => {
    assertActive();
    if(typeof snapshot.deleteAt==="number" && Date.now()>=snapshot.deleteAt)
      throw new Error("One-time attachment expired");
  }, () => URL.createObjectURL(attachment.record.data));
}
