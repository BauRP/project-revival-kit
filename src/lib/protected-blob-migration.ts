/** Preflight protected restore: only prepare files which the consistent
 * local snapshot and archive allow. Commit repeats the live privacy checks.
 * If a previously skipped file becomes eligible, abort rather than restore
 * plaintext or silently leave an attachment missing.
 */
import type { BlobRecord, DexieDump } from "./dexie-db";
import { isProtectedBlobRow, validStoredBlobShape, sealCompletedBlobFromReader } from "./protected-blob-format";
import { portableMediaRangeReader } from "./backup-media-codec";
import { consumedMediaKey } from "./one-time-policy";

export interface MediaReference { id: string; fileId?: string | null }
export function selectRestoreMedia(
  archive: readonly MediaReference[], local: readonly MediaReference[],
  deleted: ReadonlySet<string>, consumed: ReadonlySet<string>,
  existing: ReadonlySet<string>, files: readonly { fileId: string }[],
): Set<string> {
  const removed = new Set<string>(), retained = new Set<string>();
  const localIds = new Set(local.map(m => m.id));
  for (const m of local) {
    if (m.fileId) (deleted.has(m.id) ? removed : retained).add(m.fileId);
  }
  for (const m of archive) {
    if (!m.fileId) continue;
    if (deleted.has(m.id)) removed.add(m.fileId);
    else if (!localIds.has(m.id)) retained.add(m.fileId);
  }
  return new Set(files.filter(f => !existing.has(f.fileId) &&
    !consumed.has(consumedMediaKey(f.fileId)) &&
    (!removed.has(f.fileId) || retained.has(f.fileId))).map(f => f.fileId));
}

export async function prepareRestoredMedia(
  files: DexieDump["blobs"], selected: ReadonlySet<string>, key: CryptoKey,verify?:()=>Promise<void>,
): Promise<Map<string, BlobRecord>> {
  const prepared = new Map<string, BlobRecord>();
  for (const b of files) {
    if (!selected.has(b.fileId)) continue;
    if(verify)await verify();
    // Explicit fields only; portable input cannot supply local migration state.
    const mimeType = b.mimeType || "application/octet-stream";
    const row: Omit<BlobRecord,"data"> = {
      fileId: b.fileId, mimeType, name: b.name, size: b.size,
      storedAt: b.storedAt ?? 0,
    };
    prepared.set(b.fileId, await sealCompletedBlobFromReader(key,row,
      portableMediaRangeReader(b.dataB64,b.size)));
  }
  return prepared;
}

/** Legacy row is claimed in one write transaction. Every regular binary
 * writer replaces the row and removes the claim. The same token must be
 * present at commit; a concurrent delete, restore or replacement wins.
 */
export function sameClaimedLegacyBlob(
  claimed: BlobRecord, current: BlobRecord | undefined,
): boolean {
  return !!current && !isProtectedBlobRow(claimed) && !isProtectedBlobRow(current) &&
    typeof claimed.legacyMigrationToken === "string" &&
    /^[a-f0-9]{32}$/.test(claimed.legacyMigrationToken) &&
    current.legacyMigrationToken === claimed.legacyMigrationToken &&
    validStoredBlobShape(claimed) && validStoredBlobShape(current) &&
    current.fileId === claimed.fileId && current.name === claimed.name &&
    current.mimeType === claimed.mimeType && current.size === claimed.size &&
    current.storedAt === claimed.storedAt && current.origin === claimed.origin &&
    current.data.type === claimed.data.type;
}
