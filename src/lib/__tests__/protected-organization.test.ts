import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importLocalRecordKey } from "../local-record-crypto";
const mocks = vi.hoisted(() => {
  const data = new Map<string, unknown>();
  class Conflict extends Error {}
  return { data, Conflict, fail: false,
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
}));
vi.mock("../platform", () => ({ platform: () => "android" }));
vi.mock("../protected-record-inventory", () => ({
  acquireLocalDataKey: () => importLocalRecordKey(new Uint8Array(32).fill(7)),
}));
import { readFolderAssignments, updateFolderAssignments, readFavoriteChoices, updateFavoriteChoices, readFolderCatalog, updateFolderCatalog } from "../protected-organization";
import { changeFolderMemberships, favoriteChoice, FOLDER_ASSIGNMENTS_KEY, FAVORITES_KEY, FOLDER_CATALOG_KEY, defaultFolders, parseFolderCatalog } from "../organization-record-policy";
beforeEach(() => { mocks.data.clear(); mocks.fail = false; });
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
