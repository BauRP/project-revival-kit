import { describe, expect, it } from "vitest";
import { importLocalRecordKey } from "../local-record-crypto";
import { selectRestoreMedia, prepareRestoredMedia, sameClaimedLegacyBlob } from "../protected-blob-migration";
import { openCompletedBlob, sealCompletedBlob, isProtectedBlobRow } from "../protected-blob-format";
import type { BlobRecord } from "../dexie-db";

describe("privacy-safe completed media migration and restore", () => {
  it("selects only missing, nonconsumed and still referenced or standalone archive files", () => {
    const archive = [{id:"dead",fileId:"shared"},{id:"expired",fileId:"expired-file"},
      {id:"old",fileId:"old-file"},{id:"live",fileId:"live-file"}];
    const local = [{id:"local",fileId:"shared"},{id:"old",fileId:"different"}];
    const files = ["shared","expired-file","old-file","live-file","viewed","existing"].map(fileId=>({fileId}));
    expect([...selectRestoreMedia(archive,local,new Set(["dead","expired","old"]),
      new Set(["consumed-media::viewed"]),new Set(["existing"]),files)])
      .toEqual(["shared","live-file"]);
  });
  it("preserves unreferenced legacy attachments unless an actual deletion forbids them", () => {
    expect([...selectRestoreMedia([],[],new Set(),new Set(),new Set(),[{fileId:"standalone"}])])
      .toEqual(["standalone"]);
  });
  it("encrypts selected restore media with the receiving key and skips unselected data", async () => {
    const key = await importLocalRecordKey(new Uint8Array(32).fill(11));
    const wrong = await importLocalRecordKey(new Uint8Array(32).fill(12));
    const base = {fileId:"live",name:"file.bin",mimeType:"application/octet-stream",size:3,storedAt:1,dataB64:"AQID"};
    const prepared = await prepareRestoredMedia([base,{...base,fileId:"skip",dataB64:"bad!"}],new Set(["live"]),key);
    expect(prepared.size).toBe(1);
    const stored = prepared.get("live")!;
    expect(isProtectedBlobRow(stored)).toBe(true);
    expect(new Uint8Array(await (await openCompletedBlob(key,stored)).data.arrayBuffer())).toEqual(new Uint8Array([1,2,3]));
    await expect(openCompletedBlob(wrong,stored)).rejects.toThrow();
  });
  it("a stale migration claim cannot overwrite a replacement, deleted row or new ciphertext", async () => {
    const row: BlobRecord = {fileId:"id",name:"file",mimeType:"application/octet-stream",
      size:3,storedAt:1,data:new Blob(["abc"]),legacyMigrationToken:"a".repeat(32)};
    expect(sameClaimedLegacyBlob(row,{...row})).toBe(true);
    expect(sameClaimedLegacyBlob(row,undefined)).toBe(false);
    expect(sameClaimedLegacyBlob(row,{...row,legacyMigrationToken:"b".repeat(32)})).toBe(false);
    expect(sameClaimedLegacyBlob(row,{...row,legacyMigrationToken:undefined})).toBe(false);
    expect(sameClaimedLegacyBlob(row,{...row,name:"replacement"})).toBe(false);
    const key = await importLocalRecordKey(new Uint8Array(32).fill(13));
    const sealed = await sealCompletedBlob(key,row);
    expect(sealed.legacyMigrationToken).toBeUndefined();
    expect(sameClaimedLegacyBlob(row,sealed)).toBe(false);
    expect(await (await openCompletedBlob(key,sealed)).data.text()).toBe("abc");
  });
});

it("stops preparing further selected media when recovery authority changes",async()=>{
  const key=await importLocalRecordKey(new Uint8Array(32).fill(21));
  const first={fileId:"first",name:"file",mimeType:"application/octet-stream",size:3,storedAt:1,dataB64:"AQID"};
  let checks=0;
  await expect(prepareRestoredMedia([first,{...first,fileId:"second",dataB64:"bad!"}],
    new Set(["first","second"]),key,async()=>{
      if(++checks===2)throw Error("Recovery authority changed");
    })).rejects.toThrow("Recovery authority changed");
  expect(checks).toBe(2);
});
