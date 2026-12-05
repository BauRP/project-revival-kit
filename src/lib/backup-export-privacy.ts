/**
 * A viewed one-time attachment is irrevocably consumed: a newly exported
 * archive must not contain its binary data even if an old Blob survived a
 * crash before local cleanup. Preserve the irreversible lifecycle marker,
 * and sanitize the corresponding message preview in the same snapshot.
 *
 * The input comes from one Dexie snapshot, so the consumed-marker decision
 * cannot race against another transaction while composing the archive.
 */
import type { BlobRecord, LifecycleRecord, StoredMessage, OutboxRecord } from "./dexie-db";
import { hasExpiredMessage } from "./message-retention";
import { queuedReactionEventIds } from "./reaction-deletion-policy";
import { isProtectedByConsumedTombstone, isCanonicalConsumedMediaRow, consumedMediaKey } from "./one-time-policy";
import { validBlobFileId } from "./blob-request-policy";
import { isRemovedContactMarker } from "./contact-removal-policy";
import { sanitizeRestoredOneTimeMessage } from "./one-time-policy";
import { assertPortableLifecycleAuthority } from "./backup-merge-policy";
import { stripSessionMediaUrl } from "./backup-media-policy";
import { LOCAL_DELETED_CHAT_KEY, unusedBackupMedia, isCanonicalDeletedMarkerRow, deletedMessageKey, messageMediaFileId } from "./message-deletion-policy";
import { lifecycleRowsToPurgeForDeletedMessages } from "./backup-merge-policy";

/** Synthesize canonical expiry tombstones in the portable snapshot. Do not
 * mutate the source DB or rely on a later cleanup timer. The same markers
 * can be committed on restore before any expired body or binary is written.
 */
export function withExpiredBackupMarkers(
  messages: readonly StoredMessage[], lifecycle: readonly LifecycleRecord[], now: number,
): LifecycleRecord[] {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid backup expiry clock");
  const result = [...lifecycle];
  const existing = new Set(lifecycle.map(row => row.key));
  for (const message of messages) {
    if (!hasExpiredMessage(message.deleteAt, now)) continue;
    const key = deletedMessageKey(message.id);
    if (existing.has(key)) continue;
    result.push({
      key, chatKey: LOCAL_DELETED_CHAT_KEY, messageId: message.id,
      data: { deleted: true, deletedAt: now }, updatedAt: now,
    });
    existing.add(key);
  }
  return result;
}

/** Old clients could retain a consumed flag and a file reference without
 * the canonical file tombstone. A verified portable snapshot must never
 * resurrect that file, including a second message referencing it. */
export function withConsumedBackupMarkers(messages: readonly StoredMessage[],
  lifecycle: readonly LifecycleRecord[], now: number): LifecycleRecord[] {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid backup consumption clock");
  const result = [...lifecycle];
  const existing = new Set(lifecycle.map(row=>row.key));
  for (const message of messages) {
    if (message.oneTimeConsumed !== true) continue;
    const fileId = messageMediaFileId(message);
    if (!fileId) continue;
    if (!validBlobFileId(fileId)) throw new Error("Invalid consumed backup attachment identity");
    const key = consumedMediaKey(fileId);
    if (existing.has(key)) continue;
    result.push({key,chatKey:"consumed-media",messageId:fileId,
      data:{consumed:true,consumedAt:now},updatedAt:now});
    existing.add(key);
  }
  return result;
}

/** Do not archive stale encrypted dispatches associated with removed text
 * or reactions. Unrelated pending events remain inert in the archive.
 */
export function filterPrivateBackupOutbox(
  outbox: readonly OutboxRecord[], originalLifecycle: readonly LifecycleRecord[],
  safeLifecycle: readonly LifecycleRecord[],
): OutboxRecord[] {
  const deleted = new Set(safeLifecycle.filter(isCanonicalDeletedMarkerRow).map(row => row.messageId));
  const reactionIds = new Set(queuedReactionEventIds(
    lifecycleRowsToPurgeForDeletedMessages(originalLifecycle, deleted),
  ));
  const revokedPeers=new Set(safeLifecycle.filter(isRemovedContactMarker).map(row=>row.messageId));
  return outbox.filter(row =>
    !(row.kind === "profile_update" && revokedPeers.has(row.peer)) &&
    !(row.kind === "text_message" && deleted.has(row.id)) &&
    !(row.kind === "message_reaction" && reactionIds.has(row.id)));
}

export function sanitizePortableExportPrivacy(
  messages: readonly StoredMessage[],
  lifecycle: readonly LifecycleRecord[],
  blobs: readonly BlobRecord[],
  now = Date.now(),
): { messages: StoredMessage[]; lifecycle: LifecycleRecord[]; blobs: BlobRecord[] } {
  // A corrupted irreversible local row must never yield an archive that
  // recreates deleted files or contains invalid markers on another phone.
  // Abort BEFORE Base64 encoding / overwriting an older valid backup.
  for (const row of lifecycle) {
    try { assertPortableLifecycleAuthority(row); }
    catch { throw new Error("Cannot export with corrupted privacy marker or lifecycle authority"); }
  }
  const retainedLifecycle = withConsumedBackupMarkers(messages,
    withExpiredBackupMarkers(messages, lifecycle, now), now);
  const revoked = new Set(retainedLifecycle.filter(isCanonicalConsumedMediaRow).map((row) => row.key));

  // A crash or an older app version may have left private message or edit
  // plaintext beside an authoritative deletion tombstone. Do not copy those
  // bytes into a NEW portable archive, even when cleanup was interrupted.
  const deletedIds = new Set(retainedLifecycle.filter(isCanonicalDeletedMarkerRow).map((row) => row.messageId));
  const staleLifecycle = new Set(lifecycleRowsToPurgeForDeletedMessages(
    lifecycle, deletedIds,
  ));
  const unusedDeletedMedia = new Set(unusedBackupMedia(messages, deletedIds));

  return {
    messages: messages.filter((msg) => !deletedIds.has(msg.id))
      .map((msg) => sanitizeRestoredOneTimeMessage(stripSessionMediaUrl(msg), revoked)),
    lifecycle: retainedLifecycle.filter((row) => !staleLifecycle.has(row)),
    blobs: blobs.filter((blob) =>
      !unusedDeletedMedia.has(blob.fileId) &&
      !isProtectedByConsumedTombstone(blob.fileId, revoked)),
  };
}
