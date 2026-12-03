import { describe, expect, it } from "vitest";
import { orderedCompleteChunkSet, MEDIA_CHUNK_SIZE, matchesSignedChunkByteLength, belongsToChunkManifest, samePersistedChunkSnapshot, mayRepairPersistedChunk } from "../media-chunks";
const row=(index:number,totalChunks=2)=>({fileId:"file",from:"sender",index,totalChunks,
  name:"file.bin",mimeType:"application/octet-stream",
  size:index===totalChunks-1?3:MEDIA_CHUNK_SIZE});
describe("recovering incomplete media chunks",()=>{
  it("reorders a completed manifest",()=>{
    expect(orderedCompleteChunkSet([row(1),row(0)],"file","sender")?.map(x=>x.index)).toEqual([0,1]);
  });
  it("rejects missing, repeated and unsolicited parts",()=>{
    expect(orderedCompleteChunkSet([row(0)],"file","sender")).toBeNull();
    expect(orderedCompleteChunkSet([row(0),row(0)],"file","sender")).toBeNull();
    expect(orderedCompleteChunkSet([row(0),row(1)],"file","other")).toBeNull();
  });
  it("rejects inconsistent metadata and malformed byte lengths",()=>{
    expect(orderedCompleteChunkSet([row(0),{...row(1),name:"changed"}],"file","sender")).toBeNull();
    expect(orderedCompleteChunkSet([{...row(0),size:10},row(1)],"file","sender")).toBeNull();
  });
});

describe("Tor chunk length must match the signed original file", () => {
  it("accepts full chunks and the exact final short chunk", () => {
    const size = MEDIA_CHUNK_SIZE * 2 + 19;
    expect(matchesSignedChunkByteLength(size, 3, 0, MEDIA_CHUNK_SIZE)).toBe(true);
    expect(matchesSignedChunkByteLength(size, 3, 2, 19)).toBe(true);
    expect(matchesSignedChunkByteLength(size, 3, 2, 18)).toBe(false);
    expect(matchesSignedChunkByteLength(size, 3, 2, 20)).toBe(false);
  });
  it("accepts an intentionally empty one-chunk file but not false empty finals", () => {
    expect(matchesSignedChunkByteLength(0, 1, 0, 0)).toBe(true);
    expect(matchesSignedChunkByteLength(7, 1, 0, 0)).toBe(false);
    expect(matchesSignedChunkByteLength(7, 1, 0, 7)).toBe(true);
  });
  it("refuses wrong manifest counts, absurd sizes and invalid lengths", () => {
    for (const bytes of [NaN,-1,1.5,Infinity,1024*1024*1024+1]) {
      expect(matchesSignedChunkByteLength(bytes, 1, 0, 1)).toBe(false);
    }
    expect(matchesSignedChunkByteLength(MEDIA_CHUNK_SIZE+1, 1, 0, 1)).toBe(false);
    expect(matchesSignedChunkByteLength(4, 1, -1, 4)).toBe(false);
  });
});

it("isolates canonical transfer rows from foreign or conflicting persisted manifests", () => {
  const canonical = (index: number) => ({ ...row(index), key: JSON.stringify(["file", "sender", index]) });
  const manifest = canonical(0);
  const healthy = [canonical(1), canonical(0)];
  const conflicting = [
    { ...canonical(0), key: "unrelated" },
    { ...canonical(0), from: "other" },
    { ...canonical(0), name: "changed" },
    { ...canonical(0), totalChunks: 3 },
    { ...canonical(0), index: -1 },
  ];
  const selected = [...conflicting, ...healthy].filter(part => belongsToChunkManifest(part, manifest));
  expect(selected).toEqual(healthy);
  expect(orderedCompleteChunkSet(selected, "file", "sender")?.map(part => part.index)).toEqual([0, 1]);
  expect(belongsToChunkManifest(canonical(0), { ...manifest, totalChunks: 0 })).toBe(false);
});

it("repairs only matching canonical slots and retains intact conflicting data", () => {
  const key = JSON.stringify(["file", "sender", 0]);
  const original = { ...row(0), key, digest: "original", updatedAt: 1, data: new Blob(["old"]) };
  const incoming = { key, fileId: "file", from: "sender", index: 0, digest: "original" };
  expect(mayRepairPersistedChunk(original, incoming, undefined)).toBe(true);
  expect(mayRepairPersistedChunk({ ...original, digest: "damaged" }, incoming, "original")).toBe(true);
  expect(mayRepairPersistedChunk(original, { ...incoming, digest: "different" }, "original")).toBe(false);
  expect(mayRepairPersistedChunk(original, { ...incoming, digest: "different" }, undefined)).toBe(false);
  expect(mayRepairPersistedChunk({ ...original, from: "other" }, incoming, "original")).toBe(false);
  expect(samePersistedChunkSnapshot(original, { ...original })).toBe(true);
  expect(samePersistedChunkSnapshot(original, { ...original, name: "changed" })).toBe(false);
  expect(samePersistedChunkSnapshot(original, { ...original, encrypted: 1 })).toBe(false);
  expect(samePersistedChunkSnapshot(original, undefined)).toBe(false);
  expect(samePersistedChunkSnapshot(undefined, undefined)).toBe(true);
});
