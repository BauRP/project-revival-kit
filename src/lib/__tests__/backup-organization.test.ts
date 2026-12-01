import { describe, expect, it } from "vitest";
import { defaultFolders } from "../organization-record-policy";
import { makePortableOrganization, validatePortableOrganization, mergeFolderCatalog,
  mergeFolderAssignments, mergeFavoriteChoices, hasCustomOrganization } from "../backup-organization-policy";
import { makePortableBackupPackage, readPortableBackupPayload } from "../backup-package";
import type { IdentityKeys } from "../crypto";
const group = (id: string, name: string) => ({ id, name, position: 1, is_system: false });
const folders = [...defaultFolders(), group("local-a", "WORK"), group("local-b", "HOME")];
const organization = makePortableOrganization(folders, { "local-a": ["alice"], "local-b": ["bob"], removed: ["charlie"] }, {alice: true, bob: false});
const identity: IdentityKeys = { createdAt: 1, signing: {publicKey:"fixture",secretKey:"fixture"},
  exchange:{publicKey:"fixture",secretKey:"fixture"} };
const dump = {schemaVersion:3 as const,createdAt:1000,contacts:[],messages:[],outbox:[],lifecycle:[],blobs:[]};
describe("portable protected chat organization", () => {
  it("round trips folder IDs and favorites without orphan or device-bound rows", () => {
    const pack = makePortableBackupPackage(identity, dump, undefined, undefined, organization);
    expect(readPortableBackupPayload(JSON.parse(JSON.stringify(pack))).organization).toEqual(organization);
    expect(organization.assignments).not.toHaveProperty("removed");
    expect(readPortableBackupPayload(dump).organization).toBeUndefined();
    expect(readPortableBackupPayload(makePortableBackupPackage(identity,dump)).organization).toBeUndefined();
  });
  it("rejects malformed, sealed, duplicate and unrelated folder records before import", () => {
    const pack = makePortableBackupPackage(identity,dump);
    for (const bad of [
      null, {...organization, sealed:{}},
      {...organization, folders:[...folders, folders[1]]},
      {...organization, assignments:{missing:["alice"]}},
      {...organization, favorites:{alice:"yes"}},
      {...organization, folders:[...folders,{...group("local-c","C"), sealed:{}}]},
    ]) expect(() => readPortableBackupPayload({...pack, organization:bad})).toThrow();
    expect(validatePortableOrganization(undefined)).toBeUndefined();
  });
  it("preserves local names, ordering, empty groups and explicit favorite removal", () => {
    const local = [...defaultFolders(), group("local-a","MY WORK")];
    const merged = mergeFolderCatalog(local, organization.folders);
    expect(merged.map(row => row.name)).toEqual(["ВСЕ","MY WORK","HOME"]);
    expect(mergeFolderAssignments({}, organization, new Set(local.map(r=>r.id)),
      new Set(merged.map(r=>r.id)))).toEqual({"local-b":["bob"]});
    expect(mergeFavoriteChoices({alice:false},organization.favorites)).toEqual({alice:false,bob:false});
  });
  it("restores all groups on a fresh device and recognizes saved organization", () => {
    const base = defaultFolders();
    const merged = mergeFolderCatalog(base, organization.folders);
    expect(mergeFolderAssignments({},organization,new Set(base.map(r=>r.id)),
      new Set(merged.map(r=>r.id)))).toEqual(organization.assignments);
    expect(hasCustomOrganization(makePortableOrganization(base,{},{}))).toBe(false);
    expect(hasCustomOrganization(organization)).toBe(true);
    expect(hasCustomOrganization({folders:base,assignments:{},favorites:{alice:false}})).toBe(true);
  });
});
