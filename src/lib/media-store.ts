// ============================================================================
//  Local media store. Uploads persist the blob in Dexie and return a stable
//  fileId; downloads read Dexie first and otherwise pull the blob from a peer
//  over the sealed Tor blob protocol (onion-engine.ts).
// ============================================================================

import { dxdb, getBlob, putBlob, discardUnreferencedUpload } from "./dexie-db";
import { onionRequestBlob } from "./onion-engine";
import { stripExifMetadata, inspectAttachmentBlob } from "./security-scan";
import { consumedMediaKey, hasStoredConsumedMediaMarker } from "./one-time-policy";
import { mayConsumeOneTimeMedia, deletedMessageKey } from "./message-deletion-policy";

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
    const scan = await inspectAttachmentBlob(name, mime, file);
    if (!scan.safe) throw new Error("Unsupported or unsafe attachment type");
    let working: File | Blob = file;
    if (mime.toLowerCase().startsWith("image/")) {
      const source = new File([file], name, { type: mime });
      working = await stripExifMetadata(source);
    }
    if (aborted) throw new Error("Upload aborted");
    const outputName = typeof File !== "undefined" && working instanceof File
      ? working.name : name;
    const outputMime = working.type || mime;
    const outputScan = await inspectAttachmentBlob(outputName, outputMime, working);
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
    await putBlob(fileId, working, outputName, outputMime);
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

/** Erase this WebView's in-memory preview handles after local deletion. */
export function revokeStoredMediaUrls(fileIds: readonly string[]): void {
  for (const id of fileIds) {
    const url = blobUrlCache.get(id);
    if (!url) continue;
    URL.revokeObjectURL(url);
    blobUrlCache.delete(id);
  }
}
const inFlight = new Map<string, Promise<string>>();

async function assertSafeToOpen(record: { name: string; mimeType: string; data: Blob }): Promise<void> {
  const scan = await inspectAttachmentBlob(record.name, record.mimeType, record.data);
  if (!scan.safe) throw new Error("Attachment type failed local safety checks");
}

/**
 * Resolve a fileId to a local blob URL. Order of attempts:
 *   1) URL already cached in this page session.
 *   2) Blob present in Dexie (sender side, or a previously received chunk set).
 *   3) Ask the original peer over the open RTCDataChannel.
 */
export function downloadFromTrivo(fileId: string, peer?: string): Promise<string> {
  if (!fileId) return Promise.reject(new Error("downloadFromTrivo: missing fileId"));
  const pending = inFlight.get(fileId);
  if (pending) return pending;

  const task = (async (): Promise<string> => {
    // Check BEFORE returning even a cached URL: consumed media is never replayable.
    await assertNotConsumed(fileId);
    const cached = blobUrlCache.get(fileId);
    const local = await getBlob(fileId);
    if (cached && local) {
      // Previously a cache hit skipped the file-signature check entirely.
      // A restored legacy Blob must meet today's safety rules as well.
      await assertSafeToOpen(local);
      await assertNotConsumed(fileId);
      return cached;
    }
    if (cached) revokeStoredMediaUrls([fileId]);
    if (local) {
      await assertSafeToOpen(local);
      // The file can be consumed in another async task while its header is
      // being inspected. Do not reopen/cache that one-time media afterwards.
      await assertNotConsumed(fileId);
      const url = URL.createObjectURL(local.data);
      blobUrlCache.set(fileId, url);
      return url;
    }
    // Try to pull it from any open peer connection that has it.
    const ok = peer ? await onionRequestBlob(fileId, peer).catch(() => false) : false;
    if (!ok) throw new Error(`Blob ${fileId} not available locally or via peer`);
    // The viewer may have consumed the attachment while the Tor fetch was
    // in flight. Never return a freshly downloaded copy after revocation.
    await assertNotConsumed(fileId);
    const fetched = await getBlob(fileId);
    if (!fetched) throw new Error(`Blob ${fileId} not in Dexie after peer fetch`);
    await assertSafeToOpen(fetched);
    await assertNotConsumed(fileId);
    const url = URL.createObjectURL(fetched.data);
    blobUrlCache.set(fileId, url);
    return url;
  })();

  inFlight.set(fileId, task);
  void task.finally(() => {
    if (inFlight.get(fileId) === task) inFlight.delete(fileId);
  }).catch(() => undefined);
  return task;
}

export async function ensureMediaUrl<T extends { fileId?: string; url?: string }>(
  media: T | null | undefined,
  peer?: string,
): Promise<T | null | undefined> {
  if (!media) return media;
  const needsResolve =
    !!media.fileId &&
    (!media.url ||
      media.url.startsWith("trivo://") ||
      media.url.length === 0 ||
      media.url.startsWith("blob:") === false);
  // Do not trust a cached object URL after another tab or background task
  // revoked the file. The durable one-time tombstone takes precedence.
  if (media.fileId) {
    try { await assertNotConsumed(media.fileId); }
    catch {
      // A background task may have consumed the file. Forget both the stale
      // UI reference and its WebView object URL to avoid retaining a private
      // Blob in memory after the durable tombstone was committed elsewhere.
      revokeStoredMediaUrls([media.fileId]);
      (media as { url?: string }).url = undefined;
      return media;
    }
  }
  // Only fetch when we don't already have a usable local URL.
  if (!needsResolve && media.url) {
    if (media.fileId && blobUrlCache.get(media.fileId) === media.url &&
        !(await getBlob(media.fileId))) {
      revokeStoredMediaUrls([media.fileId]);
      (media as { url?: string }).url = undefined;
    } else return media;
  }
  if (!media.fileId) return media;
  try {
    const url = await downloadFromTrivo(media.fileId, peer);
    // A user may consume the attachment in another task while Tor is
    // resolving its URL. Recheck before exposing the returned reference.
    await assertNotConsumed(media.fileId);
    (media as { url?: string }).url = url;
  } catch (e) {
    // On failed or revoked media lookup, do not leave a stale preview URL
    // from an earlier WebView session attached to the UI message object.
    (media as { url?: string }).url = undefined;
    console.warn("[trivo] ensureMediaUrl failed", e);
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
  const url = blobUrlCache.get(fileId);
  if (url) {
    blobUrlCache.delete(fileId);
    URL.revokeObjectURL(url);
  }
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
): Promise<string> {
  if (!messageId || !fileId) throw new Error("Missing one-time media identity");
  assertActive();
  await downloadFromTrivo(fileId, peer);
  const record = await getBlob(fileId);
  if (!record) throw new Error("One-time attachment is no longer available");
  await assertSafeToOpen(record);
  assertActive();
  const isolatedUrl = URL.createObjectURL(record.data);
  try {
    await dxdb.transaction("rw", [
      dxdb.messages, dxdb.lifecycle, dxdb.blobs, dxdb.partial_chunks,
    ], async () => {
      const message = await dxdb.messages.get(messageId);
      const deleted = await dxdb.lifecycle.get(deletedMessageKey(messageId));
      if (!mayConsumeOneTimeMedia(message, fileId, peer, deleted))
        throw new Error("One-time attachment was already opened or changed");
      if (hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(consumedMediaKey(fileId))))
        throw new Error("One-time attachment already viewed");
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
    revokeStoredMediaUrls([fileId]);
    return isolatedUrl;
  } catch (error) {
    URL.revokeObjectURL(isolatedUrl);
    throw error;
  }
}
