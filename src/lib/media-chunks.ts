/** Pure validation for an incomplete, authenticated Tor media transfer.
 * Reject mismatched metadata, duplicates, missing indexes or huge manifests
 * before attempting to construct a browser Blob from persisted chunks.
 */
export const MAX_MEDIA_CHUNKS = Math.ceil((1024 * 1024 * 1024) / (48 * 1024));
export const MEDIA_CHUNK_SIZE = 48 * 1024;
/** Validate the exact signed file size of each Tor chunk BEFORE committing
 * it into private storage. The final chunk may be short or empty ONLY when
 * the authenticated message advertises that exact byte count.
 */
export function expectedSignedChunkLength(
  fileBytes: number, totalChunks: number, index: number,
  chunkBytes: number = MEDIA_CHUNK_SIZE,
): number | null {
  if (!Number.isSafeInteger(fileBytes) || fileBytes < 0 ||
      fileBytes > 1024 * 1024 * 1024 ||
      !Number.isSafeInteger(chunkBytes) || chunkBytes < 1 ||
      !Number.isSafeInteger(totalChunks) || totalChunks < 1 ||
      totalChunks > MAX_MEDIA_CHUNKS ||
      !Number.isSafeInteger(index) || index < 0 || index >= totalChunks ||
      Math.max(1, Math.ceil(fileBytes / chunkBytes)) !== totalChunks) return null;
  return index === totalChunks - 1
    ? fileBytes - (totalChunks - 1) * chunkBytes
    : chunkBytes;
}

export function matchesSignedChunkByteLength(
  fileBytes: unknown, totalChunks: number, index: number, actualLength: number,
  chunkBytes: number = MEDIA_CHUNK_SIZE,
): boolean {
  if (typeof fileBytes !== "number" || !Number.isSafeInteger(actualLength))
    return false;
  const expected = expectedSignedChunkLength(fileBytes, totalChunks, index, chunkBytes);
  return expected !== null && expected === actualLength;
}

export interface MediaChunkDescriptor {
  fileId: string;
  from: string;
  index: number;
  totalChunks: number;
  name: string;
  mimeType: string;
  size: number;
}
export function orderedCompleteChunkSet<T extends MediaChunkDescriptor>(
  records: T[], fileId: string, from: string,
): T[] | null {
  if (!records.length) return null;
  const head = records[0];
  if (!Number.isSafeInteger(head.totalChunks) || head.totalChunks < 1 ||
      head.totalChunks > MAX_MEDIA_CHUNKS || records.length !== head.totalChunks ||
      !head.name || head.name.length > 255 || !head.mimeType ||
      head.mimeType.length > 128) return null;
  const positions = new Array<T | undefined>(head.totalChunks);
  for (const row of records) {
    if (row.fileId !== fileId || row.from !== from || row.name !== head.name ||
        row.mimeType !== head.mimeType || row.totalChunks !== head.totalChunks ||
        !Number.isSafeInteger(row.index) || row.index < 0 ||
        row.index >= head.totalChunks || positions[row.index] ||
        !Number.isSafeInteger(row.size) || row.size < 0 ||
        row.size > MEDIA_CHUNK_SIZE ||
        (row.index !== head.totalChunks - 1 && row.size !== MEDIA_CHUNK_SIZE))
      return null;
    positions[row.index] = row;
  }
  return positions.every((row) => row !== undefined) ? positions as T[] : null;
}

/** Only canonical rows belonging to this authenticated transfer may contribute
 * to a complete manifest. Leave unrelated or malformed disk rows untouched. */
export function belongsToChunkManifest(
  row: Pick<MediaChunkDescriptor, "fileId" | "from" | "index" | "name" | "mimeType" | "totalChunks"> & { key: string },
  manifest: Pick<MediaChunkDescriptor, "fileId" | "from" | "name" | "mimeType" | "totalChunks">,
): boolean {
  return row.fileId === manifest.fileId && row.from === manifest.from &&
    row.name === manifest.name && row.mimeType === manifest.mimeType &&
    row.totalChunks === manifest.totalChunks &&
    Number.isSafeInteger(manifest.totalChunks) && manifest.totalChunks >= 1 &&
    manifest.totalChunks <= MAX_MEDIA_CHUNKS &&
    Number.isSafeInteger(row.index) && row.index >= 0 && row.index < manifest.totalChunks &&
    row.key === JSON.stringify([manifest.fileId, manifest.from, row.index]);
}

type PersistedChunkSnapshot = Omit<MediaChunkDescriptor, "size"> & {
  key: string; digest: string; updatedAt: number; data: Blob;
  encrypted?: unknown; plaintextSize?: unknown;
};

/** Compare durable metadata before replacing a previously examined part.
 * Concurrent migration or repair must not be undone by stale work. */
export function samePersistedChunkSnapshot(
  previous: PersistedChunkSnapshot | undefined, current: PersistedChunkSnapshot | undefined,
): boolean {
  if (!previous || !current) return previous === current;
  return previous.key === current.key && previous.fileId === current.fileId &&
    previous.from === current.from && previous.index === current.index &&
    previous.name === current.name && previous.mimeType === current.mimeType &&
    previous.totalChunks === current.totalChunks && previous.digest === current.digest &&
    previous.updatedAt === current.updatedAt && previous.encrypted === current.encrypted &&
    previous.plaintextSize === current.plaintextSize &&
    previous.data.size === current.data.size && previous.data.type === current.data.type;
}

/** A signed retransmission may correct damaged metadata or bytes only for
 * its own canonical slot. An intact conflicting digest remains authoritative
 * evidence of different data; never overwrite it automatically. */
export function mayRepairPersistedChunk(
  row: Pick<PersistedChunkSnapshot, "key" | "fileId" | "from" | "index" | "digest">,
  incoming: { key: string; fileId: string; from: string; index: number; digest: string },
  actualOldDigest: string | undefined,
): boolean {
  if (row.key !== incoming.key || row.fileId !== incoming.fileId ||
      row.from !== incoming.from || row.index !== incoming.index ||
      incoming.key !== JSON.stringify([incoming.fileId, incoming.from, incoming.index])) return false;
  if (actualOldDigest === row.digest && row.digest !== incoming.digest) return false;
  return row.digest === incoming.digest || actualOldDigest === incoming.digest;
}
