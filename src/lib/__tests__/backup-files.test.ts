import { describe, expect, it, vi } from "vitest";
import { pendingBackupFilename, 
  createDatedBackupFilename, isSafeBackupFilename, newestBackupFilename,
  automaticBackupsToPrune, isAutomaticBackupFilename,
} from "../backup-files";

describe("safe portable backup retention", () => {
  it("creates different, valid manual and auto filenames", () => {
    const day = new Date("2026-11-03T01:20:30.000Z");
    const manual = createDatedBackupFilename(day);
    const auto = createDatedBackupFilename(day, "auto");
    expect(manual).not.toBe(createDatedBackupFilename(day));
    expect(manual).toContain("TrivoBackup-2026-11-03T01-20-30-000Z");
    expect(auto).toContain("TrivoAutoBackup-2026-11-03T01-20-30-000Z");
    expect(isSafeBackupFilename(manual)).toBe(true);
    expect(isSafeBackupFilename(auto)).toBe(true);
    expect(isAutomaticBackupFilename(auto)).toBe(true);
    expect(isAutomaticBackupFilename(manual)).toBe(false);
  });
  it("finds newest by timestamp across both archive prefixes", () => {
    const old = "TrivoBackup-2026-11-01T01-20-30-000Z-00000000.tvc";
    const auto = "TrivoAutoBackup-2026-11-03T01-20-30-000Z-00000000.tvc";
    const next = "TrivoBackup-2026-11-04T01-20-30-000Z-00000000.tvc";
    expect(newestBackupFilename([old,auto,next,"TrivoBackup.tvc"])).toBe(next);
    expect(newestBackupFilename([old,auto])).toBe(auto);
    expect(newestBackupFilename(["TrivoBackup.tvc"])).toBe("TrivoBackup.tvc");
  });
  it("prunes only excess automatic archives and leaves manual exports alone", () => {
    const manual = "TrivoBackup-2026-10-01T01-20-30-000Z-00000000.tvc";
    const copies = Array.from({length: 9}, (_, i) =>
      "TrivoAutoBackup-2026-11-" + String(i+1).padStart(2, "0") + "T01-20-30-000Z-00000000.tvc");
    expect(automaticBackupsToPrune([...copies,manual,"TrivoBackup.tvc"],7))
      .toEqual([copies[1], copies[0]]);
    expect(automaticBackupsToPrune([manual])).toEqual([]);
    expect(isSafeBackupFilename("../TrivoBackup.tvc")).toBe(false);
  });
});

describe("unfinished encrypted backups", () => {
  it("does not allow a pending file to appear as a restorable backup", () => {
    const finished = createDatedBackupFilename(new Date("2026-11-04T05:00:00.000Z"));
    const partial = pendingBackupFilename(finished);
    expect(isSafeBackupFilename(partial)).toBe(false);
    expect(newestBackupFilename([partial])).toBeNull();
    expect(newestBackupFilename([partial, finished])).toBe(finished);
  });
  it("refuses to derive a pending filename from untrusted paths", () => {
    expect(() => pendingBackupFilename("../bad.tvc")).toThrow();
  });
});

import { listLocalBackupEntries } from "../backup-files";
describe("explicit native backup selection", () => {
  const old = "TrivoBackup-2026-11-01T01-20-30-000Z-00000000.tvc";
  const recent = "TrivoAutoBackup-2026-11-03T01-20-30-000Z-12345678.tvc";
  const file = (name: string, size=100) => ({name,size,type:"file"});
  it("lists only finished files newest first and keeps legacy copies selectable", () => {
    const result = listLocalBackupEntries([file(old),file(recent),file("TrivoBackup.tvc"),file(recent)],1000);
    expect(result.map(row=>row.filename)).toEqual([recent,old,"TrivoBackup.tvc"]);
    expect(result[0]).toMatchObject({kind:"auto",size:100,createdAt:Date.parse("2026-11-03T01:20:30.000Z")});
  });
  it("rejects unsafe paths, directories, invalid dates, pending, empty and oversized entries", () => {
    expect(listLocalBackupEntries([null,file("../TrivoBackup.tvc"),file(old+".pending"),
      {...file(old),type:"directory"},file(recent,0),file(recent,1001),
      file("TrivoBackup-2026-02-30T00-00-00-000Z-00000000.tvc")],1000)).toEqual([]);
  });
});

import { safeAutomaticBackupsToPrune } from "../backup-files";
describe("rotation retains the archive just created", () => {
  const names = Array.from({length:9}, (_,i) =>
    "TrivoAutoBackup-2026-11-" + String(i+1).padStart(2,"0") + "T01-20-30-000Z-00000000.tvc");
  const file = (name:string) => ({name,type:"file",size:100});
  it("retains a new archive even if clock correction makes it sort oldest", () => {
    expect(safeAutomaticBackupsToPrune(names.map(file),names[0],1000,7))
      .toEqual([names[2],names[1]]);
  });
  it("ignores directories, empty entries, manual copies and a missing publication", () => {
    const rows = [file(names[0]),file(names[1]),file(names[2]),
      {...file(names[3]),type:"directory"},{...file(names[4]),size:0},
      file("TrivoBackup.tvc"),file(names[2]+".pending")];
    expect(safeAutomaticBackupsToPrune(rows,names[0],1000,2)).toEqual([names[1]]);
    expect(safeAutomaticBackupsToPrune(rows,names[8],1000,1)).toEqual([]);
  });
});

import { publishVerifiedBackup } from "../backup-files";
describe("verified encrypted archive publication",()=>{
  const name="TrivoBackup.tvc";
  const fixture=()=>({
    write:vi.fn(async(_path:string)=>{}),
    stat:vi.fn(async(_path:string):Promise<{type:string;size:number;mtime?:number}>=>({type:"file",size:128})),
    verifyPending:vi.fn(async(_path:string)=>{}),
    rename:vi.fn(async(_from:string,_to:string)=>{}),
    removePending:vi.fn(async(_path:string)=>{}),
  });
  it("checks pending and final sizes before reporting success",async()=>{
    const io=fixture();
    await publishVerifiedBackup(name,128,io);
    expect(io.stat.mock.calls).toEqual([[name+".pending"],[name+".pending"],[name]]);
    expect(io.stat.mock.invocationCallOrder[0]).toBeLessThan(io.verifyPending.mock.invocationCallOrder[0]);
    expect(io.verifyPending.mock.invocationCallOrder[0]).toBeLessThan(io.stat.mock.invocationCallOrder[1]);
    expect(io.stat.mock.invocationCallOrder[1]).toBeLessThan(io.rename.mock.invocationCallOrder[0]);
    expect(io.rename.mock.invocationCallOrder[0]).toBeLessThan(io.stat.mock.invocationCallOrder[2]);
    expect(io.removePending).not.toHaveBeenCalled();
  });
  it("does not publish a partial write or delete an existing final archive",async()=>{
    const io=fixture();
    io.stat.mockResolvedValueOnce({type:"file",size:127});
    await expect(publishVerifiedBackup(name,128,io)).rejects.toThrow("incomplete");
    expect(io.rename).not.toHaveBeenCalled();
    expect(io.removePending).toHaveBeenCalledExactlyOnceWith(name+".pending");
  });
  it("keeps prior archives when content verification fails or pending file changes",async()=>{
    const corrupted=fixture();
    corrupted.verifyPending.mockRejectedValueOnce(Error("content verification failed"));
    await expect(publishVerifiedBackup(name,128,corrupted)).rejects.toThrow("content verification");
    expect(corrupted.rename).not.toHaveBeenCalled();
    expect(corrupted.removePending).toHaveBeenCalledExactlyOnceWith(name+".pending");
    const replaced=fixture();
    replaced.stat.mockResolvedValueOnce({type:"file",size:128,mtime:1000})
      .mockResolvedValueOnce({type:"file",size:128,mtime:1001});
    await expect(publishVerifiedBackup(name,128,replaced)).rejects.toThrow("changed");
    expect(replaced.rename).not.toHaveBeenCalled();
  });
  it("reports a final size mismatch or missing publication instead of successful backup",async()=>{
    for(const final of [{type:"file",size:127},{type:"directory",size:128}]){
      const io=fixture();
      io.stat.mockResolvedValueOnce({type:"file",size:128}).mockResolvedValueOnce({type:"file",size:128}).mockResolvedValueOnce(final);
      await expect(publishVerifiedBackup(name,128,io)).rejects.toThrow("incomplete");
      expect(io.removePending).toHaveBeenCalledExactlyOnceWith(name+".pending");
    }
  });
});

import { automaticBackupPruneCandidates, matchesBackupPruneCandidate } from "../backup-files";
it("does not select conflicting archive sizes for recovery or rotation",()=>{
  const a="TrivoAutoBackup-2026-11-01T01-20-30-000Z-00000000.tvc";
  const b="TrivoAutoBackup-2026-11-02T01-20-30-000Z-00000000.tvc";
  const file=(name:string,size:number)=>({name,size,type:"file"});
  const rows=[file(a,100),file(a,101),file(a,100),file(b,100)];
  expect(listLocalBackupEntries(rows,1000).map(x=>x.filename)).toEqual([b]);
  expect(automaticBackupPruneCandidates(rows,a,1000,1)).toEqual([]);
});
it("retains an old archive replaced or truncated since rotation enumeration",()=>{
  const a="TrivoAutoBackup-2026-11-01T01-20-30-000Z-00000000.tvc";
  const b="TrivoAutoBackup-2026-11-02T01-20-30-000Z-00000000.tvc";
  const candidates=automaticBackupPruneCandidates([a,b].map(name=>({name,size:100,type:"file"})),b,1000,1);
  expect(candidates.map(x=>x.filename)).toEqual([a]);
  expect(matchesBackupPruneCandidate(candidates[0],{type:"file",size:100})).toBe(true);
  expect(matchesBackupPruneCandidate(candidates[0],{type:"file",size:101})).toBe(false);
  expect(matchesBackupPruneCandidate(candidates[0],{type:"directory",size:100})).toBe(false);
});

it("does not restore or rotate a filename with contradictory type or invalid size metadata",()=>{
  const name="TrivoAutoBackup-2026-11-01T01-20-30-000Z-00000000.tvc";
  const valid={name,type:"file",size:100};
  for(const bad of [{...valid,type:"directory"},{...valid,size:0},{...valid,size:1001}]){
    expect(listLocalBackupEntries([valid,bad,valid],1000)).toEqual([]);
    expect(listLocalBackupEntries([bad,valid],1000)).toEqual([]);
    expect(automaticBackupPruneCandidates([valid,bad],name,1000,1)).toEqual([]);
  }
});


it("does not prune a same-size archive modified after listing or an inconsistent timestamp",()=>{
  const name="TrivoAutoBackup-2026-11-01T01-20-30-000Z-00000000.tvc";
  const row={name,type:"file",size:100,mtime:1000};
  const candidate=listLocalBackupEntries([row],1000)[0];
  expect(matchesBackupPruneCandidate(candidate,{type:"file",size:100,mtime:1000})).toBe(true);
  expect(matchesBackupPruneCandidate(candidate,{type:"file",size:100,mtime:1001})).toBe(false);
  expect(matchesBackupPruneCandidate(candidate,{type:"file",size:100})).toBe(false);
  expect(listLocalBackupEntries([row,{...row,mtime:1001}],1000)).toEqual([]);
});


import { assertBackupReadUnchanged } from "../backup-files";
it("rejects a replaced native archive before restoring any data",()=>{
  const before={type:"file",size:100,mtime:1000};
  expect(()=>assertBackupReadUnchanged(before,{...before},90)).not.toThrow();
  for(const after of [{...before,size:99},{...before,mtime:1001},
    {type:"file",size:100},{...before,type:"directory"}])
    expect(()=>assertBackupReadUnchanged(before,after,90)).toThrow("changed");
  expect(()=>assertBackupReadUnchanged(before,before,101)).toThrow("changed");
  expect(()=>assertBackupReadUnchanged(before,before,0)).toThrow("changed");
  expect(()=>assertBackupReadUnchanged({type:"file",size:100},{type:"file",size:100},90)).not.toThrow();
});

import { assertSelectedBackupUnchanged, mayPruneAutomaticBackup } from "../backup-files";
it("binds explicit restore to the displayed archive rather than just its name", () => {
  const name="TrivoBackup-2026-11-01T01-20-30-000Z-00000000.tvc";
  const stat={type:"file",size:100,mtime:1000};
  const selection=listLocalBackupEntries([{name,...stat}],1000)[0];
  expect(()=>assertSelectedBackupUnchanged(selection,name,stat)).not.toThrow();
  expect(()=>assertSelectedBackupUnchanged(selection,"TrivoBackup.tvc",stat)).toThrow("changed");
  expect(()=>assertSelectedBackupUnchanged(selection,name,{...stat,mtime:1001})).toThrow("changed");
  expect(()=>assertSelectedBackupUnchanged(selection,name,{...stat,size:101})).toThrow("changed");
});
it("rechecks automatic rotation authority after the final saved-file stat",async()=>{
  let allowed=true, active=true;
  expect(await mayPruneAutomaticBackup(()=>active,async()=>{allowed=false;},async()=>allowed)).toBe(false);
  allowed=true;
  expect(await mayPruneAutomaticBackup(()=>active,async()=>{},async()=>{active=false;return true;})).toBe(false);
  active=true;
  expect(await mayPruneAutomaticBackup(()=>active,async()=>{},async()=>true)).toBe(true);
  await expect(mayPruneAutomaticBackup(()=>true,async()=>{throw Error("archive missing");},async()=>true)).rejects.toThrow("archive missing");
});

it("excludes impossible dated names from selection, publication and rotation",()=>{
  const invalid="TrivoAutoBackup-2026-02-30T00-00-00-000Z-00000000.tvc";
  const valid="TrivoAutoBackup-2026-02-28T00-00-00-000Z-00000000.tvc";
  expect(isSafeBackupFilename(invalid)).toBe(false);
  expect(isAutomaticBackupFilename(invalid)).toBe(false);
  expect(newestBackupFilename([invalid,valid])).toBe(valid);
  expect(automaticBackupsToPrune([invalid,valid,valid],1)).toEqual([]);
  expect(()=>pendingBackupFilename(invalid)).toThrow("Invalid backup filename");
});

it("does not delete a rotation candidate replaced during the final authority checks",async()=>{
  let unchanged=true;
  expect(await mayPruneAutomaticBackup(()=>true,async()=>{},async()=>{unchanged=false;return true;},
    async()=>unchanged)).toBe(false);
  expect(await mayPruneAutomaticBackup(()=>true,async()=>{},async()=>true,async()=>true)).toBe(true);
});

import { verifyEncryptedBackupContents } from "../backup-files";
it("verifies all encrypted bytes in bounded ranges including final short range",async()=>{
  const expected="abcdefghi";
  const read=vi.fn(async(offset:number,length:number)=>expected.slice(offset,offset+length));
  await verifyEncryptedBackupContents(expected,read,4);
  expect(read.mock.calls).toEqual([[0,4],[4,4],[8,1]]);
});
it("rejects same-size corruption, truncated ranges and a provider ignoring range options",async()=>{
  const expected="abcdefgh";
  for(const read of [
    async(offset:number,length:number)=>offset===4?"xxxx":expected.slice(offset,offset+length),
    async(offset:number,length:number)=>expected.slice(offset,offset+length-1),
    async()=>expected,
    async()=>null,
  ]) await expect(verifyEncryptedBackupContents(expected,read,4)).rejects.toThrow("verification failed");
});

import { readEncryptedBackupRanges } from "../backup-files";
it("reads exact binary ranges and preserves UTF-8 split across bridge responses",async()=>{
  const expected='{"data":"a😀қz"}';
  const bytes=new TextEncoder().encode(expected);
  const read=vi.fn(async(offset:number,length:number)=>btoa(String.fromCharCode(...bytes.subarray(offset,offset+length))));
  expect(await readEncryptedBackupRanges(bytes.length,read,3)).toBe(expected);
  expect(read.mock.calls[0]).toEqual([0,3]);
  expect(read.mock.calls.at(-1)).toEqual([Math.floor((bytes.length-1)/3)*3,(bytes.length-1)%3+1]);
});
it("rejects truncated, oversized, malformed or invalid UTF-8 native ranges",async()=>{
  for(const read of [async()=>"YQ==",async()=>"YWJjZA==",async()=>null,async()=>"!!!!",async()=>"/wAA"])
    await expect(readEncryptedBackupRanges(3,read,3)).rejects.toThrow();
});

import { writeEncryptedBackupRanges } from "../backup-files";
it("writes bounded encrypted chunks in exact order without changing the archive",async()=>{
  const parts:string[]=[];
  const first=vi.fn(async(data:string)=>{parts.push(data);});
  const append=vi.fn(async(data:string)=>{parts.push(data);});
  await writeEncryptedBackupRanges("abcdefghij",first,append,4);
  expect(first.mock.calls).toEqual([["abcd"]]);
  expect(append.mock.calls).toEqual([["efgh"],["ij"]]);
  expect(parts.join("")).toBe("abcdefghij");
});
it("stops writing on a failed range and rejects non-ASCII before writing",async()=>{
  const first=vi.fn(async(_data:string)=>{});
  const append=vi.fn(async(_data:string)=>{throw Error("disk");});
  await expect(writeEncryptedBackupRanges("abcdefghij",first,append,3)).rejects.toThrow("disk");
  expect(append).toHaveBeenCalledOnce();
  first.mockClear();
  await expect(writeEncryptedBackupRanges("abcқ",first,append,3)).rejects.toThrow();
  expect(first).not.toHaveBeenCalled();
});
