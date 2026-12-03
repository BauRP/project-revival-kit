import { describe, expect, it } from "vitest";
import { importLocalRecordKey } from "../local-record-crypto";
import { sealCompletedBlob, openCompletedBlob, validStoredBlobShape, sameProtectedBlobGeneration, createCompletedBlobReader,
  PROTECTED_BLOB_CHUNK_BYTES, PROTECTED_BLOB_MIME, ProtectedBlobAuthenticationError, sameReadableBlobSnapshot } from "../protected-blob-format";
import { verifiedBlobSize, isMatchingReceivedCache, needsReceivedCacheRepair } from "../media-cache-policy";
import { assertExportSnapshotSafe } from "../backup-snapshot-policy";
import type { BlobRecord } from "../dexie-db";

const key = (n: number) => importLocalRecordKey(new Uint8Array(32).fill(n));
const row = (data: Blob): BlobRecord => ({
  fileId: "fixture", name: "file.bin", mimeType: "application/octet-stream",
  size: data.size, data, storedAt: 100, origin: "received",
});
describe("completed attachment encryption", () => {
  it("round trips binary data across a chunk boundary and preserves actual disk accounting", async () => {
    const k = await key(1);
    const bytes = new Uint8Array(PROTECTED_BLOB_CHUNK_BYTES + 7).fill(42);
    bytes[bytes.length - 1] = 99;
    const input = row(new Blob([bytes]));
    const sealed = await sealCompletedBlob(k, input);
    expect(sealed.data.type).toBe(PROTECTED_BLOB_MIME);
    expect(verifiedBlobSize(sealed)).toBe(bytes.length + 56);
    expect(isMatchingReceivedCache(sealed, input)).toBe(true);
    const opened = await openCompletedBlob(k, sealed);
    expect(opened.encrypted).toBeUndefined();
    // Avoid Vitest's generic deep equality walking a million array keys.
    // Still check every byte and the exact length, not a sampled digest.
    const actual = new Uint8Array(await opened.data.arrayBuffer());
    expect(actual.length).toBe(bytes.length);
    expect(actual.every((byte,index) => byte === bytes[index])).toBe(true);
  });
  it("authenticates empty files and rejects missing or foreign keys", async () => {
    const k = await key(2);
    const sealed = await sealCompletedBlob(k, row(new Blob([])));
    expect(sealed.data.size).toBe(28);
    expect((await openCompletedBlob(k, sealed)).data.size).toBe(0);
    await expect(openCompletedBlob(null, sealed)).rejects.toThrow();
    await expect(openCompletedBlob(await key(3), sealed)).rejects.toThrow();
  });
  it("rejects changed metadata, corrupt length and same-length tampering", async () => {
    const k = await key(4);
    const sealed = await sealCompletedBlob(k, row(new Blob(["example"])));
    await expect(openCompletedBlob(k, { ...sealed, fileId: "other" })).rejects.toThrow();
    await expect(openCompletedBlob(k, { ...sealed, origin: "local" })).rejects.toThrow();
    const bad = { ...sealed, data: sealed.data.slice(0, -1, PROTECTED_BLOB_MIME) };
    expect(validStoredBlobShape(bad)).toBe(false);
    expect(needsReceivedCacheRepair(bad)).toBe(true);
    const bytes = new Uint8Array(await sealed.data.arrayBuffer());
    bytes[bytes.length - 1] ^= 1;
    await expect(openCompletedBlob(k, { ...sealed, data: new Blob([bytes], {type:PROTECTED_BLOB_MIME}) })).rejects.toThrow();
  });
  it("prevents a late read from reusing a replaced generation", async () => {
    const k = await key(5);
    const input = row(new Blob(["example"]));
    const a = await sealCompletedBlob(k, input), b = await sealCompletedBlob(k, input);
    expect(sameProtectedBlobGeneration(a, a)).toBe(true);
    expect(sameProtectedBlobGeneration(a, b)).toBe(false);
    expect(sameProtectedBlobGeneration(a, undefined)).toBe(false);
  });
  it("keeps old plaintext readable and prevents accidental device-bound backup export", async () => {
    const k = await key(6);
    const legacy = row(new Blob(["legacy"]));
    expect(await openCompletedBlob(null, legacy)).toBe(legacy);
    const encrypted = await sealCompletedBlob(k, legacy);
    const snapshot = { contacts: [], messages: [], outbox: [], lifecycle: [], blobs: [encrypted] };
    expect(() => assertExportSnapshotSafe(snapshot)).toThrow(/portable decryption/);
    expect(() => assertExportSnapshotSafe(snapshot, true)).not.toThrow();
    expect(() => assertExportSnapshotSafe({ ...snapshot, blobs: [legacy] })).not.toThrow();
    expect(await (await openCompletedBlob(k, encrypted)).data.text()).toBe("legacy");
  });
});

describe("bounded encrypted attachment transfer", () => {
  it("reads authenticated ranges across chunk boundaries without opening the entire file", async () => {
    const k = await key(7);
    const boundary = PROTECTED_BLOB_CHUNK_BYTES;
    const bytes = new Uint8Array(boundary + 20);
    for (let i = boundary - 8; i < boundary + 20; i++) bytes[i] = i % 251;
    const sealed = await sealCompletedBlob(k, row(new Blob([bytes])));
    const reader = createCompletedBlobReader(k, sealed);
    try {
      expect(await reader.read(boundary - 8, boundary + 8)).toEqual(bytes.slice(boundary - 8, boundary + 8));
      expect(await reader.read(boundary + 8, boundary + 20)).toEqual(bytes.slice(boundary + 8));
      await expect(reader.read(0, boundary + 1)).rejects.toThrow(/range/);
      await expect(reader.read(-1, 0)).rejects.toThrow(/range/);
    } finally { reader.close(); }
    await expect(reader.read(0, 1)).rejects.toThrow(/range/);
  });
  it("authenticates the empty transfer and rejects a changed final chunk independently", async () => {
    const k = await key(8);
    const empty = await sealCompletedBlob(k, row(new Blob([])));
    const wrong = createCompletedBlobReader(await key(9), empty);
    await expect(wrong.read(0, 0)).rejects.toThrow();
    wrong.close();
    const boundary = PROTECTED_BLOB_CHUNK_BYTES;
    const sealed = await sealCompletedBlob(k, row(new Blob([new Uint8Array(boundary+1)])));
    const bad = { ...sealed, data: new Blob([sealed.data.slice(0, -1), new Uint8Array([255])],
      { type: PROTECTED_BLOB_MIME }) };
    // Toggle the last byte deterministically rather than relying on random tag contents.
    const last = new Uint8Array(await sealed.data.slice(-1).arrayBuffer());
    last[0] ^= 1;
    bad.data = new Blob([sealed.data.slice(0, -1), last], { type: PROTECTED_BLOB_MIME });
    const reader = createCompletedBlobReader(k, bad);
    expect(await reader.read(0, 1)).toEqual(new Uint8Array([0]));
    await expect(reader.read(boundary, boundary+1)).rejects.toThrow();
    reader.close();
  });
});


describe("attachment reader cancellation and bounded concurrency", () => {
  it("rejects overlapping reads without corrupting the active authenticated range", async () => {
    const k = await key(10);
    const sealed = await sealCompletedBlob(k, row(new Blob(["private"])));
    const reader = createCompletedBlobReader(k, sealed);
    try {
      const first = reader.read(0, 7);
      await expect(reader.read(0, 1)).rejects.toThrow(/busy/);
      expect(await first).toEqual(new TextEncoder().encode("private"));
      expect(await reader.read(1, 3)).toEqual(new TextEncoder().encode("ri"));
    } finally { reader.close(); }
  });
  it("never returns a late plaintext or encrypted read after close", async () => {
    const k = await key(11);
    const legacy = row(new Blob(["private"]));
    for (const record of [legacy, await sealCompletedBlob(k, legacy)]) {
      const reader = createCompletedBlobReader(k, record);
      const pending = reader.read(0, 7);
      reader.close();
      await expect(pending).rejects.toThrow(/closed/);
    }
  });
});


it("distinguishes same-length GCM damage from unavailable key and malformed storage",async()=>{
  const k=await key(12);
  const sealed=await sealCompletedBlob(k,row(new Blob(["private"])));
  const last=new Uint8Array(await sealed.data.slice(-1).arrayBuffer());
  last[0]^=1;
  const corrupt={...sealed,data:new Blob([sealed.data.slice(0,-1),last],{type:PROTECTED_BLOB_MIME})};
  expect(validStoredBlobShape(corrupt)).toBe(true);
  await expect(openCompletedBlob(k,corrupt)).rejects.toBeInstanceOf(ProtectedBlobAuthenticationError);
  await expect(openCompletedBlob(null,sealed)).rejects.not.toBeInstanceOf(ProtectedBlobAuthenticationError);
  await expect(openCompletedBlob(k,{...sealed,data:sealed.data.slice(0,-1)})).rejects.not.toBeInstanceOf(ProtectedBlobAuthenticationError);
  const repaired=await sealCompletedBlob(k,row(new Blob(["private"])));
  expect(sameProtectedBlobGeneration(sealed,repaired)).toBe(false);
  expect(await (await openCompletedBlob(k,repaired)).data.text()).toBe("private");
});

it("cancels completed attachment encryption mid-chunk and preserves the original", async () => {
  const k = await key(13);
  const source = row(new Blob([new Uint8Array(PROTECTED_BLOB_CHUNK_BYTES + 1).fill(7)]));
  let checks = 0;
  await expect(sealCompletedBlob(k, source, () => ++checks < 4))
    .rejects.toThrow(/cancelled/);
  expect(checks).toBe(4);
  expect(source.encrypted).toBeUndefined();
  expect(new Uint8Array(await source.data.slice(-1).arrayBuffer())[0]).toBe(7);
  const sealed = await sealCompletedBlob(k, source);
  expect(validStoredBlobShape(sealed)).toBe(true);
});

it("stops cancelled decryption without releasing an opened attachment", async () => {
  const k = await key(14);
  const input = row(new Blob([new Uint8Array(PROTECTED_BLOB_CHUNK_BYTES + 1).fill(9)]));
  const sealed = await sealCompletedBlob(k, input);
  let checks = 0;
  await expect(openCompletedBlob(k, sealed, () => ++checks < 3)).rejects.toThrow(/cancelled/);
  expect(checks).toBe(3);
  expect(validStoredBlobShape(sealed)).toBe(true);
  expect((await openCompletedBlob(k, sealed)).data.size).toBe(input.size);
});
it("invalidates opened snapshots on replacement, deletion or legacy migration", async () => {
  const k = await key(15);
  const legacy = row(new Blob(["abc"]));
  const sealed = await sealCompletedBlob(k, legacy);
  expect(sameReadableBlobSnapshot(sealed, { ...sealed })).toBe(true);
  expect(sameReadableBlobSnapshot(sealed, await sealCompletedBlob(k, legacy))).toBe(false);
  expect(sameReadableBlobSnapshot(sealed, undefined)).toBe(false);
  expect(sameReadableBlobSnapshot(legacy, { ...legacy })).toBe(true);
  expect(sameReadableBlobSnapshot(legacy, { ...legacy, storedAt: 101 })).toBe(false);
  expect(sameReadableBlobSnapshot(legacy, { ...legacy, legacyMigrationToken: "claim" })).toBe(false);
  expect(sameReadableBlobSnapshot(legacy, sealed)).toBe(false);
});
