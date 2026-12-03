/**
 * Stream bounded chunks for the existing V3 portable backup JSON format.
 * Keep chunk sizes divisible by 3 bytes (and thus 4 Base64 chars), so the
 * concatenation remains EXACTLY the legacy encoded file representation.
 * No additional dependencies, no change to on-disk backup compatibility.
 */
import type { BlobRecord } from "./dexie-db";
import { createCompletedBlobReader, PROTECTED_BLOB_CHUNK_BYTES } from "./protected-blob-format";

const BASE64_CHUNK_BYTES = 3 * 32 * 1024;
const BASE64_CHUNK_CHARS = (BASE64_CHUNK_BYTES / 3) * 4;

function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return text;
}

/** Encode bounded owned byte ranges, authenticating even a zero-byte file. */
async function encodeReader(size: number, read: (start: number, end: number) => Promise<Uint8Array>): Promise<string> {
  const segments: string[] = [];
  for (let offset = 0; offset < size || (size === 0 && offset === 0); offset += BASE64_CHUNK_BYTES) {
    const end = Math.min(size, offset + BASE64_CHUNK_BYTES);
    const part = await read(offset,end);
    try {
      if (part.length !== end-offset) throw new Error("Backup attachment range length mismatch");
      segments.push(btoa(latin1(part)));
    } finally { part.fill(0); }
  }
  return segments.join("");
}
export async function encodePortableMedia(blob: Blob): Promise<string> {
  if (!(blob instanceof Blob)) throw new Error("Invalid backup Blob");
  return encodeReader(blob.size,async (start,end)=>new Uint8Array(await blob.slice(start,end).arrayBuffer()));
}

/** Export the immutable database snapshot directly from its authenticated
 * reader, without constructing an additional full plaintext Blob. */
export async function encodeStoredPortableMedia(row: BlobRecord,key: CryptoKey|null): Promise<string> {
  const reader=createCompletedBlobReader(key,row);
  try { return await encodeReader(row.size,reader.read); }
  finally { reader.close(); }
}

function decodeCanonical(segment: string): string {
  let decoded: string;
  try { decoded=atob(segment); }
  catch { throw new Error("Invalid backup Base64 data"); }
  if (btoa(decoded)!==segment) throw new Error("Noncanonical backup Base64 data");
  return decoded;
}

/** A bounded random-access reader for the existing portable Base64 format.
 * Round outward to complete Base64 groups then copy only the requested bytes.
 * The caller owns and must wipe the returned array. */
export function portableMediaRangeReader(encoded: string,size: number) {
  if (typeof encoded!=="string" || !Number.isSafeInteger(size) || size<0 ||
      encoded.length!==4*Math.ceil(size/3))
    throw new Error("Invalid backup attachment length");
  return async (start: number,end: number): Promise<Uint8Array<ArrayBuffer>> => {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start<0 || end<start || end>size || end-start>PROTECTED_BLOB_CHUNK_BYTES)
      throw new Error("Invalid backup attachment range");
    if (start===end) return new Uint8Array(0);
    const first=Math.floor(start/3)*3;
    const last=Math.ceil(end/3)*3;
    const decoded=decodeCanonical(encoded.slice(first/3*4,last/3*4));
    if (decoded.length!==Math.min(size,last)-first) throw new Error("Backup attachment range length mismatch");
    const bytes=new Uint8Array(end-start);
    for(let i=0;i<bytes.length;i++) bytes[i]=decoded.charCodeAt(start-first+i);
    return bytes;
  };
}

/** Compose immutable Blob parts, wiping each mutable array immediately.
 * Refuse internal padding or noncanonical data even outside import validation. */
export function decodePortableMedia(encoded: string, mime: string): Blob {
  if (typeof encoded !== "string") throw new Error("Invalid backup attachment");
  if (encoded.length % 4 !== 0) throw new Error("Invalid backup Base64 alignment");
  const parts: Blob[] = [];
  for (let offset = 0; offset < encoded.length; offset += BASE64_CHUNK_CHARS) {
    const end=Math.min(encoded.length,offset+BASE64_CHUNK_CHARS);
    const segment=decodeCanonical(encoded.slice(offset,end));
    if (end<encoded.length && segment.length!==BASE64_CHUNK_BYTES)
      throw new Error("Invalid internal backup Base64 padding");
    const bytes = new Uint8Array(segment.length);
    try {
      for (let i = 0; i < segment.length; i++) bytes[i] = segment.charCodeAt(i);
      parts.push(new Blob([bytes]));
    } finally { bytes.fill(0); }
  }
  return new Blob(parts, { type: mime });
}
