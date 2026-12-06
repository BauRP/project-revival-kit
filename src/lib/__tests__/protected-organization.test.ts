import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importLocalRecordKey } from "../local-record-crypto";
const mocks = vi.hoisted(() => {
  const data = new Map<string, unknown>();
  class Conflict extends Error {}
  return { data, Conflict, fail: false, groupFail:false, groupConflict:false,
    groupRead:vi.fn(async(ids:readonly string[])=>ids.map(id=>data.get(id))),
    groupCommit:vi.fn(async(ids:readonly string[],expected:readonly unknown[],next:readonly unknown[])=>{
      if(mocks.groupFail)throw Error("group commit failed");
      if(mocks.groupConflict){mocks.groupConflict=false;throw new Conflict();}
      if(ids.some((id,index)=>JSON.stringify(data.get(id))!==JSON.stringify(expected[index])))throw new Conflict();
      ids.forEach((id,index)=>data.set(id,next[index]));
    }),
    get: vi.fn(async (_: string, id: string) => data.get(id)),
    put: vi.fn(async (_: string, id: string, expected: unknown, value: unknown) => {
      if (mocks.fail) throw new Error("disk full");
      if (JSON.stringify(data.get(id)) !== JSON.stringify(expected)) throw new Conflict();
      data.set(id, value);
    }),
  };
});
vi.mock("../storage", () => ({
  dbGetStrict: mocks.get, dbPutIfUnchangedStrict: mocks.put,
  ConcurrentProtectedWriteError: mocks.Conflict,
  dbReadSettingsGroup:mocks.groupRead,dbCommitSettingsGroup:mocks.groupCommit,
}));
vi.mock("../platform", () => ({ platform: () => "android" }));
vi.mock("../protected-record-inventory", () => ({
  acquireLocalDataKey: () => importLocalRecordKey(new Uint8Array(32).fill(7)),
}));
import { readFolderAssignments, updateFolderAssignments, readFavoriteChoices, updateFavoriteChoices, readFolderCatalog, updateFolderCatalog } from "../protected-organization";
import { changeFolderMemberships, favoriteChoice, FOLDER_ASSIGNMENTS_KEY, FAVORITES_KEY, FOLDER_CATALOG_KEY, defaultFolders, parseFolderCatalog } from "../organization-record-policy";
beforeEach(() => { mocks.data.clear(); mocks.fail = false; mocks.groupFail=false;mocks.groupConflict=false; });
afterEach(() => vi.unstubAllGlobals());
describe("protected organization records", () => {
  it("migrates existing memberships in place and preserves unrelated contacts", async () => {
    mocks.data.set(FOLDER_ASSIGNMENTS_KEY, { group: ["alice", "bob"] });
    expect(await readFolderAssignments()).toEqual({ group: ["alice", "bob"] });
    expect(JSON.stringify(mocks.data.get(FOLDER_ASSIGNMENTS_KEY))).not.toContain("alice");
    await updateFolderAssignments(old => changeFolderMemberships(old, "alice", ["other"]));
    expect(await readFolderAssignments()).toEqual({ group: ["bob"], other: ["alice"] });
  });
  it("migrates old favorites and persists explicit removal over legacy true", async () => {
    mocks.data.set(FAVORITES_KEY, ["alice"]);
    expect(favoriteChoice(await readFavoriteChoices(), "alice")).toBe(true);
    await updateFavoriteChoices(old => ({ ...old, alice: false }));
    expect(favoriteChoice(await readFavoriteChoices(), "alice", true)).toBe(false);
    expect(favoriteChoice(await readFavoriteChoices(), "bob", true)).toBe(true);
  });
  it("preserves legacy data on write failure and rejects ciphertext substitution", async () => {
    const original = { group: ["alice"] };
    mocks.data.set(FOLDER_ASSIGNMENTS_KEY, original);
    mocks.fail = true;
    await expect(readFolderAssignments()).rejects.toThrow("disk full");
    expect(mocks.data.get(FOLDER_ASSIGNMENTS_KEY)).toEqual(original);
    mocks.fail = false;
    await readFolderAssignments();
    mocks.data.set(FAVORITES_KEY, mocks.data.get(FOLDER_ASSIGNMENTS_KEY));
    await expect(readFavoriteChoices()).rejects.toThrow(/authentication/);
  });
  it("merges concurrent edits without losing either favorite", async () => {
    await Promise.all([
      updateFavoriteChoices(old => ({ ...old, alice: true })),
      updateFavoriteChoices(old => ({ ...old, bob: true })),
    ]);
    expect(await readFavoriteChoices()).toEqual({ alice: true, bob: true });
  });
});

describe("legacy folder catalog migration", () => {
  const original = [...defaultFolders(), { id: "local-123", name: "PERSONAL", position: 2, is_system: false }];
  function legacyStorage() {
    const data = new Map([[FOLDER_CATALOG_KEY, JSON.stringify(original)]]);
    const removeItem = vi.fn((id: string) => { data.delete(id); });
    vi.stubGlobal("localStorage", { getItem: (id: string) => data.get(id) ?? null, removeItem });
    return { data, removeItem };
  }
  it("authenticates the committed migration before removing plaintext and preserves IDs", async () => {
    const storage = legacyStorage();
    expect(await readFolderCatalog()).toEqual(parseFolderCatalog(original));
    expect(storage.removeItem).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.data.get(FOLDER_CATALOG_KEY))).not.toContain("PERSONAL");
    expect(await readFolderCatalog()).toEqual(parseFolderCatalog(original));
  });
  it("preserves the old localStorage catalog when writing ciphertext fails", async () => {
    const storage = legacyStorage();
    mocks.fail = true;
    await expect(readFolderCatalog()).rejects.toThrow("disk full");
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(storage.data.get(FOLDER_CATALOG_KEY)).toBe(JSON.stringify(original));
  });
  it("finishes migration before applying a new edit", async () => {
    const storage = legacyStorage();
    await updateFolderCatalog(old => [...old, {id: "local-456", name: "NEW", position: 2, is_system: false}]);
    expect(storage.removeItem).toHaveBeenCalledOnce();
    expect((await readFolderCatalog()).map(row => row.id)).toEqual(["local-0-ВСЕ", "local-123", "local-456"]);
  });
  it("does not erase a conflicting legacy copy after a previous migration", async () => {
    const storage = legacyStorage();
    await readFolderCatalog();
    storage.data.set(FOLDER_CATALOG_KEY, JSON.stringify(defaultFolders()));
    await expect(readFolderCatalog()).rejects.toThrow(/Conflicting/);
    expect(storage.data.has(FOLDER_CATALOG_KEY)).toBe(true);
  });
  it("rejects duplicate and missing system folder records instead of resetting", () => {
    expect(() => parseFolderCatalog([original[1]])).toThrow();
    expect(() => parseFolderCatalog([...original, original[1]])).toThrow();
  });
});

import { readOrganizationSnapshot,updateOrganizationSnapshot } from "../protected-organization";
import { restorePortableOrganization,exportPortableOrganization } from "../backup-organization";
import { removeLocalFolder } from "../folder-catalog";
const groupFolder={id:"group",name:"WORK",position:1,is_system:false};
it("restores the three protected organization records together and retries a concurrent commit",async()=>{
  await updateFavoriteChoices(()=>({alice:false}));
  mocks.groupConflict=true;
  await restorePortableOrganization({folders:[...defaultFolders(),groupFolder],assignments:{group:["alice"]},favorites:{alice:true,bob:true}});
  expect(await exportPortableOrganization()).toEqual({folders:[...defaultFolders(),groupFolder],assignments:{group:["alice"]},favorites:{alice:false,bob:true}});
  for(const id of [FOLDER_CATALOG_KEY,FOLDER_ASSIGNMENTS_KEY,FAVORITES_KEY])
    expect(mocks.data.get(id)).toMatchObject({kind:"trivo-sealed-organization-v1"});
});
it("does not partially restore organization after a failed group commit",async()=>{
  const before=await readOrganizationSnapshot();
  mocks.groupFail=true;
  await expect(restorePortableOrganization({folders:[...defaultFolders(),groupFolder],assignments:{group:["alice"]},favorites:{alice:true}})).rejects.toThrow("group commit failed");
  expect(await readOrganizationSnapshot()).toEqual(before);
});
it("removes folder memberships in the same commit as folder deletion",async()=>{
  await updateOrganizationSnapshot(()=>({folders:[...defaultFolders(),groupFolder],assignments:{group:["alice"]},favorites:{alice:true}}));
  mocks.groupFail=true;
  await expect(removeLocalFolder("group")).rejects.toThrow("group commit failed");
  expect((await readOrganizationSnapshot()).assignments).toEqual({group:["alice"]});
  mocks.groupFail=false;await removeLocalFolder("group");
  expect(await readOrganizationSnapshot()).toEqual({folders:defaultFolders(),assignments:{},favorites:{alice:true}});
});

import { setChatFolders } from "../folder-assignments";
it("refuses stale folder selection after removal without losing other memberships",async()=>{
  const other={id:"other",name:"HOME",position:2,is_system:false};
  await updateOrganizationSnapshot(()=>({folders:[...defaultFolders(),groupFolder,other],assignments:{group:["alice"],other:["alice"]},favorites:{}}));
  await removeLocalFolder("group");
  await expect(setChatFolders("alice",["group"])).rejects.toThrow("folder changed");
  expect((await readOrganizationSnapshot()).assignments).toEqual({other:["alice"]});
  await setChatFolders("alice",[]);
  expect((await readOrganizationSnapshot()).assignments).toEqual({other:[]});
});
