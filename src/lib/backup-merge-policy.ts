/**
 * Portable recovery must be a monotonic merge for irreversible privacy events.
 * An older local lifecycle row must never override a restored deletion or a
 * consumed one-time media marker, even when both have the same primary key.
 * Ordinary profile/edit/pin state still prefers this device's current value.
 */
import { consumedMediaKey, isConsumedMediaRecord } from "./one-time-policy";
import { deletedMessageKey, isDeletedMessageRecord, LOCAL_DELETED_CHAT_KEY, isIndependentLifecycleRecord } from "./message-deletion-policy";
import { REMOVED_CONTACT_CHAT_KEY, isRemovedContactMarker } from "./contact-removal-policy";

export interface BackupLifecycleRow {
  key: string;
  chatKey: string;
  messageId: string;
  data: Record<string, unknown>;
}

export function isIrreversiblePrivacyMarker(row: BackupLifecycleRow): boolean {
  if (row.chatKey === "consumed-media" && isConsumedMediaRecord(row.data)) {
    try { return row.key === consumedMediaKey(row.messageId); }
    catch { return false; }
  }
  if (row.chatKey === LOCAL_DELETED_CHAT_KEY && isDeletedMessageRecord(row.data)) {
    try { return row.key === deletedMessageKey(row.messageId); }
    catch { return false; }
  }
  return false;
}

/**
 * Preserve existing keys except when the imported record establishes an
 * irreversible deletion. The resulting rows are committed in the same Dexie
 * transaction as the corresponding message and media removal.
 */
export function lifecycleRowsForRestore<T extends BackupLifecycleRow>(
  restored: readonly T[], existingKeys: ReadonlySet<string>,
): T[] {
  return restored.filter((row) => !existingKeys.has(row.key) ||
    isIrreversiblePrivacyMarker(row));
}

/** Restoration of a deletion must not retain old edit text, reactions or
 * pending reaction replay metadata from either the current device or backup.
 * Irreversible tombstones remain authoritative and must be kept.
 */
export function lifecycleRowsToPurgeForDeletedMessages<T extends BackupLifecycleRow>(
  rows: readonly T[],
  deletedIds: ReadonlySet<string>,
): T[] {
  return rows.filter((row) => deletedIds.has(row.messageId) &&
    !isIndependentLifecycleRecord(row));
}

/** Security-sensitive primary keys retain their namespace even when the
 * secondary chatKey index is damaged. A portable archive must not disguise
 * such a key as an ordinary mutable lifecycle record. */
export function assertPortableLifecycleAuthority(row: BackupLifecycleRow): void {
  const key = row.key;
  let tuple: unknown;
  if (key.startsWith("[")) {
    try { tuple = JSON.parse(key); } catch { /* ordinary legacy key */ }
  }
  const namespace = Array.isArray(tuple) ? tuple[0] : undefined;
  const consumed = key.startsWith("consumed-media::") || row.chatKey === "consumed-media";
  const deleted = namespace === "deleted-message" || row.chatKey === LOCAL_DELETED_CHAT_KEY;
  if ((consumed || deleted) && !isIrreversiblePrivacyMarker(row))
    throw new Error("Invalid backup privacy marker authority");
  if ((namespace === "removed-contact" || row.chatKey === REMOVED_CONTACT_CHAT_KEY) &&
      !isRemovedContactMarker(row))
    throw new Error("Invalid backup contact revocation authority");
  if (namespace === "reaction" && !row.chatKey.startsWith("reaction::"))
    throw new Error("Invalid backup reaction namespace");
  if (key.startsWith("profile::") && row.chatKey !== "remote-profile")
    throw new Error("Invalid backup profile namespace");
  if (key.startsWith("history-protection::") || row.chatKey.startsWith("history-protection")) {
    const scope = row.chatKey === "history-protection-local" ? "local" :
      row.chatKey === "history-protection-remote" ? "remote" : null;
    if (!scope || key !== `history-protection::${scope}::${row.messageId}` ||
        typeof row.data?.enabled !== "boolean" ||
        !Number.isSafeInteger(row.data?.updatedAt) || (row.data.updatedAt as number) <= 0 ||
        (row as BackupLifecycleRow & { updatedAt?: number }).updatedAt !== row.data.updatedAt)
      throw new Error("Invalid backup history protection authority");
  }
}


/** Parent IDs referenced by imported history, including archives that carry
 * only an edit/pin or reaction without the parent body. Contact/profile and
 * consumed-file namespaces have different identity semantics. */
export function backupHistoryParentIds(
  messages: readonly { id: string }[], lifecycle: readonly BackupLifecycleRow[],
): string[] {
  const ids = new Set(messages.map(row => row.id));
  for (const row of lifecycle) {
    if (isIndependentLifecycleRecord(row)) continue;
    if (typeof row.messageId !== "string" || !row.messageId ||
        row.messageId.length > 128 || /[\u0000-\u001f\u007f]/.test(row.messageId)) continue;
    // Include legacy mutable lifecycle keys as well as canonical mirrors.
    ids.add(row.messageId);
  }
  return [...ids];
}
