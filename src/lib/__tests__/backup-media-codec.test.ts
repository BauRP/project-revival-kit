import { describe, expect, it } from "vitest";
import { decodePortableMedia, encodePortableMedia, encodeStoredPortableMedia, portableMediaRangeReader } from "../backup-media-codec";

describe("portable attachment streaming codec (V3 backward compatible)", () => {
  for (const size of [0,1,2,3,4,32767,98303,98304,98305,98306,196607,262144]) {
    it(`round-trips ${size} arbitrary binary bytes with identical Base64 format`, async () => {
      const content = new Uint8Array(size);
      for (let i = 0; i < content.length; i++) content[i] = (i * 37 + 19) % 256;
      const encoded = await encodePortableMedia(new Blob([content], {type:"image/png"}));
      const restored = decodePortableMedia(encoded, "image/png");
      expect(restored.size).toBe(size);
      expect(restored.type).toBe("image/png");
      expect(new Uint8Array(await restored.arrayBuffer())).toEqual(content);
      // Compare with a completely independent legacy one-pass btoa.
      let legacy = "";
      for (let i=0;i<content.length;i++) legacy+=String.fromCharCode(content[i]);
      expect(encoded).toBe(btoa(legacy));
    });
  }
  it("does not swallow damaged backup Base64", () => {
    expect(() => decodePortableMedia("AA", "image/png")).toThrow();
    expect(() => decodePortableMedia("!!==", "image/png")).toThrow();
  });
});


import { importLocalRecordKey } from "../local-record-crypto";
import { sealCompletedBlobFromReader, PROTECTED_BLOB_CHUNK_BYTES, PROTECTED_BLOB_MIME } from "../protected-blob-format";
it("round-trips encrypted portable attachments directly through bounded readers",async()=>{
  const key=await importLocalRecordKey(new Uint8Array(32).fill(22));
  for(const size of [0,1,PROTECTED_BLOB_CHUNK_BYTES+17]) {
    const bytes=new Uint8Array(size);
    for(let i=0;i<size;i++) bytes[i]=i%251;
    const encoded=await encodePortableMedia(new Blob([bytes]));
    const sealed=await sealCompletedBlobFromReader(key,{
      fileId:"backup-fixture",name:"file.bin",mimeType:"application/octet-stream",size,storedAt:1
    },portableMediaRangeReader(encoded,size));
    expect(sealed.data.type).toBe(PROTECTED_BLOB_MIME);
    expect(await encodeStoredPortableMedia(sealed,key)).toBe(encoded);
    const corrupt=new Uint8Array(await sealed.data.arrayBuffer());
    corrupt[corrupt.length-1]^=1;
    await expect(encodeStoredPortableMedia({...sealed,data:new Blob([corrupt],{type:PROTECTED_BLOB_MIME})},key)).rejects.toThrow();
  }
});
it("rejects bad range lengths, noncanonical pad bits and internal padding",async()=>{
  await expect(portableMediaRangeReader("AR==",1)(0,1)).rejects.toThrow(/Noncanonical/);
  expect(()=>decodePortableMedia("AR==","text/plain")).toThrow(/Noncanonical/);
  const internal="AAAA".repeat(32767)+"AA=="+"AAAA";
  expect(()=>decodePortableMedia(internal,"text/plain")).toThrow(/padding/);
  expect(()=>portableMediaRangeReader("AA==",5)).toThrow(/length/);
  const read=portableMediaRangeReader("AAEC",3);
  await expect(read(1,4)).rejects.toThrow(/range/);
  expect(await read(1,3)).toEqual(new Uint8Array([1,2]));
});
it("wipes an owned range when encryption cannot accept it",async()=>{
  const key=await importLocalRecordKey(new Uint8Array(32).fill(23));
  const bytes=new Uint8Array([1,2]);
  await expect(sealCompletedBlobFromReader(key,{
    fileId:"backup-fixture",name:"file.bin",mimeType:"application/octet-stream",size:3,storedAt:1,
  },async()=>bytes)).rejects.toThrow(/length mismatch/);
  expect(bytes).toEqual(new Uint8Array(2));
});
