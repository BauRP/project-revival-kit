import { beforeEach, describe, expect, it, vi } from "vitest";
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
import { readFolderAssignments, updateFolderAssignments, readFavoriteChoices, updateFavoriteChoices } from "../protected-organization";
import { changeFolderMemberships, favoriteChoice, FOLDER_ASSIGNMENTS_KEY, FAVORITES_KEY } from "../organization-record-policy";
beforeEach(() => { mocks.data.clear(); mocks.fail = false; });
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
