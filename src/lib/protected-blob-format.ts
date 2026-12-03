/** On-device binary AES-GCM container for completed attachments.
 * A separate random nonce per bounded chunk; authenticated immutable metadata
 * includes the file identity, version, unique generation and chunk position.
 * No whole-file ArrayBuffer, Base64 or custom cipher.
 */
import { validBlobFileId } from "./blob-request-policy";
import type { BlobRecord } from "./dexie-db";

export const PROTECTED_BLOB_MIME = "application/x-trivo-protected-blob-v1";
export const PROTECTED_BLOB_CHUNK_BYTES = 1024 * 1024;
const OVERHEAD = 12 + 16;
const MAX_BYTES = 1024 * 1024 * 1024;
type Shape = { size: number; data?: Blob; encrypted?: unknown; storageId?: unknown };

export function isProtectedBlobRow(row: unknown): boolean {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const value = row as Partial<Shape>;
  return "encrypted" in value || "storageId" in value ||
    value.data?.type === PROTECTED_BLOB_MIME;
}
function count(size: number): number {
  return Math.max(1, Math.ceil(size / PROTECTED_BLOB_CHUNK_BYTES));
}
export function validStoredBlobShape(row: Shape): boolean {
  if (!(row.data instanceof Blob) || !Number.isSafeInteger(row.size) || row.size < 0) return false;
  if (!isProtectedBlobRow(row)) return row.data.size === row.size;
  return row.encrypted === 1 && typeof row.storageId === "string" &&
    /^[a-f0-9]{32}$/.test(row.storageId) && row.size <= MAX_BYTES &&
    row.data.type === PROTECTED_BLOB_MIME && row.data.size === row.size + count(row.size) * OVERHEAD;
}
function metadata(row: Omit<BlobRecord,"data">): void {
  if (!validBlobFileId(row.fileId) ||
      typeof row.name !== "string" || !row.name || row.name.length > 255 ||
      /[\u0000-\u001f\u007f]/.test(row.name) ||
      typeof row.mimeType !== "string" || !row.mimeType || row.mimeType.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(row.mimeType) ||
      !Number.isSafeInteger(row.storedAt) || row.storedAt < 0 ||
      !Number.isSafeInteger(row.size) || row.size < 0 || row.size > MAX_BYTES ||
      (row.origin !== undefined && row.origin !== "local" && row.origin !== "received"))
    throw new Error("Invalid protected attachment metadata");
}
function aad(row: BlobRecord, index: number): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify(["trivo-protected-blob", 1,
    row.fileId, row.storageId, row.name, row.mimeType, row.size, row.storedAt, row.origin ?? null, index]));
}
export function newBlobGeneration(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, "0")).join("");
}
export async function sealCompletedBlob(
  key: CryptoKey, row: BlobRecord, active: () => boolean = () => true,
): Promise<BlobRecord> {
  if (!active()) throw new Error("Attachment encryption cancelled");
  if (isProtectedBlobRow(row) || !validStoredBlobShape(row))
    throw new Error("Cannot seal malformed attachment");
  const {data,...source}=row;
  return sealCompletedBlobFromReader(key,source,async (start,end)=>
    new Uint8Array(await data.slice(start,end).arrayBuffer()),active);
}

/** Restore can feed authenticated encryption directly from portable Base64
 * ranges; never retain a whole plaintext Blob alongside the encrypted result. */
export async function sealCompletedBlobFromReader(
  key: CryptoKey, row: Omit<BlobRecord,"data">,
  read: (start:number,end:number)=>Promise<Uint8Array<ArrayBuffer>>,
  active:()=>boolean=()=>true,
): Promise<BlobRecord> {
  const check=()=>{if(!active()) throw new Error("Attachment encryption cancelled");};
  check();
  metadata(row);
  if (isProtectedBlobRow(row)) throw new Error("Cannot seal protected attachment metadata");
  const { legacyMigrationToken: _claim, ...source } = row;
  const stored: BlobRecord = { ...source, data:new Blob([]), encrypted: 1, storageId: newBlobGeneration() };
  const parts: BlobPart[] = [];
  for (let index = 0; index < count(row.size); index++) {
    check();
    const offset = index * PROTECTED_BLOB_CHUNK_BYTES;
    const end=Math.min(row.size,offset+PROTECTED_BLOB_CHUNK_BYTES);
    const expected=await read(offset,end);
    let actual: Uint8Array | undefined;
    try {
      check();
      if (expected.length!==end-offset) throw new Error("Attachment source range length mismatch");
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: aad(stored, index), tagLength: 128 }, key, expected,
      );
      check();
      // Verify before a caller can commit the new representation.
      actual = new Uint8Array(await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: aad(stored, index), tagLength: 128 }, key, cipher,
      ));
      check();
      if (actual.length !== expected.length || actual.some((b, i) => b !== expected[i]))
        throw new Error("Protected attachment round-trip failed");
      parts.push(new Blob([iv, cipher]));
    } finally {
      expected.fill(0);
      actual?.fill(0);
    }
  }
  check();
  stored.data = new Blob(parts, { type: PROTECTED_BLOB_MIME });
  if (!validStoredBlobShape(stored)) throw new Error("Protected attachment size mismatch");
  return stored;
}
/** Distinguish authenticated-byte failure from unavailable storage/key
 * or an invalid caller. Only received-cache data may be refetched. */
export class ProtectedBlobAuthenticationError extends Error {
  constructor() { super("Protected attachment authentication failed"); this.name="ProtectedBlobAuthenticationError"; }
}
async function openChunk(key: CryptoKey, row: BlobRecord, index: number): Promise<ArrayBuffer> {
  const plainLength = Math.min(PROTECTED_BLOB_CHUNK_BYTES, row.size - index * PROTECTED_BLOB_CHUNK_BYTES);
  const offset = index * (PROTECTED_BLOB_CHUNK_BYTES + OVERHEAD);
  const chunk = await row.data.slice(offset, offset + plainLength + OVERHEAD).arrayBuffer();
  const iv = new Uint8Array(chunk.slice(0, 12));
  let plain:ArrayBuffer;
  try {
    plain=await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad(row, index), tagLength: 128 },
      key, chunk.slice(12),
    );
  } catch (error) {
    // WebCrypto reports GCM tag failure as OperationError. Other failures
    // (key access, unsupported crypto, storage) are not repair evidence.
    if (error instanceof Error && error.name==="OperationError")
      throw new ProtectedBlobAuthenticationError();
    throw error;
  }
  if (plain.byteLength !== plainLength) {
    new Uint8Array(plain).fill(0);
    throw new Error("Protected attachment chunk length mismatch");
  }
  return plain;
}
function validateReadableBlob(key: CryptoKey | null, row: BlobRecord): void {
  if (!validStoredBlobShape(row)) throw new Error("Stored attachment size or encryption marker mismatch");
  if (isProtectedBlobRow(row)) {
    metadata(row);
    if (!key) throw new Error("Protected attachment requires original local key");
  }
}
export async function openCompletedBlob(
  key: CryptoKey | null, row: BlobRecord, active: () => boolean = () => true,
): Promise<BlobRecord> {
  const check = () => {
    if (!active()) throw new Error("Attachment read cancelled");
  };
  check();
  validateReadableBlob(key, row);
  if (!isProtectedBlobRow(row)) return row;
  const parts: Blob[] = [];
  for (let index = 0; index < count(row.size); index++) {
    check();
    const bytes = new Uint8Array(await openChunk(key!, row, index));
    try {
      check();
      parts.push(new Blob([bytes]));
    } finally { bytes.fill(0); }
  }
  check();
  const { encrypted: _encrypted, storageId: _storageId, ...metadataFields } = row;
  return { ...metadataFields, data: new Blob(parts, { type: row.mimeType }) };
}

/** A single sequential transfer reader caches only one decrypted 1 MiB chunk.
 * Never decrypt a gigabyte attachment just to serve a small Tor window.
 */
export function createCompletedBlobReader(key: CryptoKey | null, row: BlobRecord) {
  validateReadableBlob(key, row);
  const protectedRow = isProtectedBlobRow(row);
  let cachedIndex = -1;
  let cached: Uint8Array | undefined;
  let closed = false;
  let reading = false;
  async function load(index: number): Promise<Uint8Array> {
    if (closed) throw new Error("Attachment reader closed");
    if (cached && cachedIndex === index) return cached;
    const plain = new Uint8Array(await openChunk(key!, row, index));
    if (closed) { plain.fill(0); throw new Error("Attachment reader closed"); }
    cached?.fill(0);
    cached = plain;
    cachedIndex = index;
    return plain;
  }
  return {
    async read(start: number, end: number): Promise<Uint8Array> {
      if (closed || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || end < start || end > row.size || end - start > PROTECTED_BLOB_CHUNK_BYTES)
        throw new Error("Invalid attachment read range");
      // This is a sequential reader. A concurrent caller could otherwise
      // wipe the cached plaintext while another read is copying from it.
      if (reading) throw new Error("Attachment reader busy");
      reading = true;
      let output: Uint8Array | undefined;
      try {
        if (!protectedRow) {
          output = new Uint8Array(await row.data.slice(start, end).arrayBuffer());
        } else {
          output = new Uint8Array(end - start);
          if (row.size === 0) await load(0); // authenticate even an empty file
          for (let pos = start; pos < end;) {
            const index = Math.floor(pos / PROTECTED_BLOB_CHUNK_BYTES);
            const plain = await load(index);
            if (closed) throw new Error("Attachment reader closed");
            const within = pos % PROTECTED_BLOB_CHUNK_BYTES;
            const n = Math.min(end - pos, plain.length - within);
            if (n <= 0) throw new Error("Invalid protected attachment range");
            output.set(plain.subarray(within, within + n), pos - start);
            pos += n;
          }
        }
        if (closed) throw new Error("Attachment reader closed");
        return output;
      } catch (error) {
        output?.fill(0);
        cached?.fill(0);
        cached = undefined;
        cachedIndex = -1;
        throw error;
      } finally { reading = false; }
    },
    close(): void { closed = true; cached?.fill(0); cached = undefined; },
  };
}

/** A new write always gets a new random generation. Recheck after crypto so
 * an old decrypted Blob cannot be returned after a replacement or deletion.
 */
export function sameProtectedBlobGeneration(a: BlobRecord, b: BlobRecord | undefined): boolean {
  return !!b && validStoredBlobShape(b) && a.encrypted === 1 && b.encrypted === 1 &&
    a.storageId === b.storageId && a.fileId === b.fileId && a.size === b.size &&
    a.name === b.name && a.mimeType === b.mimeType && a.storedAt === b.storedAt &&
    a.origin === b.origin && a.data.size === b.data.size;
}

/** Protected generations are unique; legacy rows have only metadata and
 * a migration claim. This rejects normal replacement/migration/deletion,
 * not adversarial same-metadata replacement of an old plaintext Blob. */
export function sameReadableBlobSnapshot(
  source: BlobRecord, current: BlobRecord | undefined,
): boolean {
  if (isProtectedBlobRow(source)) return sameProtectedBlobGeneration(source, current);
  return !!current && !isProtectedBlobRow(current) &&
    validStoredBlobShape(source) && validStoredBlobShape(current) &&
    source.fileId === current.fileId && source.name === current.name &&
    source.mimeType === current.mimeType && source.size === current.size &&
    source.storedAt === current.storedAt && source.origin === current.origin &&
    source.legacyMigrationToken === current.legacyMigrationToken &&
    source.data.type === current.data.type;
}
