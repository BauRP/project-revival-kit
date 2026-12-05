import { describe, expect, it, vi } from "vitest";
import {
  acquireProtectedStorageKey, parsePersistedLocalKey,
} from "../local-record-key-store";

const sealed = (label: string) => ({ version: 1 as const, wrapped: label + "-ciphertext" });

describe("Keystore master key one-time durable bootstrap", () => {
  it("opens existing wrapped key without ever generating another", async () => {
    const create = vi.fn(async () => ({ key: "new", wrapped: "new-ciphertext" }));
    const ready = await acquireProtectedStorageKey({
      read: async () => sealed("old"),
      insert: vi.fn(async () => undefined),
      create, open: async (value) => value,
      isProtectedStoreEmpty: vi.fn(async () => false),
    });
    expect(ready).toBe("old-ciphertext");
    expect(create).not.toHaveBeenCalled();
  });
  it("persists wrapped material before returning its in-memory key", async () => {
    const steps: string[] = [];
    let stored: unknown;
    const key = await acquireProtectedStorageKey({
      read: async () => stored,
      isProtectedStoreEmpty: async () => true,
      create: async () => { steps.push("create"); return { key: "ephemeral", wrapped: "private-ciphertext" }; },
      insert: async (record) => { stored = record; steps.push("committed:" + record.wrapped); },
      open: async (wrapper) => { steps.push("opened:" + wrapper); return "reopened"; },
    });
    expect(key).toBe("reopened");
    expect(steps).toEqual(["create", "committed:private-ciphertext", "opened:private-ciphertext"]);
  });
  it("never regenerates a lost key if protected data is present", async () => {
    const create = vi.fn(async () => ({ key: "bad", wrapped: "new-ciphertext" }));
    await expect(acquireProtectedStorageKey({
      read: async () => undefined,
      isProtectedStoreEmpty: async () => false,
      create, insert: async () => undefined, open: async () => "bad",
    })).rejects.toThrow("Protected messages exist");
    expect(create).not.toHaveBeenCalled();
  });
  it("after concurrent insert collision opens winner instead of using discarded key", async () => {
    let reads = 0;
    const value = await acquireProtectedStorageKey({
      read: async () => (++reads <= 2 ? undefined : sealed("winner")),
      isProtectedStoreEmpty: async () => true,
      create: async () => ({ key: "loser", wrapped: "loser-ciphertext" }),
      insert: async () => { throw new Error("ConstraintError"); },
      open: async (wrapped) => "opened:" + wrapped,
    });
    expect(value).toBe("opened:winner-ciphertext");
  });
  it("fails closed on malformed or unreadable key and lost durable insert", async () => {
    expect(() => parsePersistedLocalKey({ version: 1, wrapped: "" })).toThrow();
    await expect(acquireProtectedStorageKey({
      read: async () => { throw new Error("IndexedDB temporarily unavailable"); },
      isProtectedStoreEmpty: async () => true,
      create: async () => ({ key: "bad", wrapped: "new-ciphertext" }),
      insert: async () => undefined, open: async () => "bad",
    })).rejects.toThrow("IndexedDB temporarily unavailable");
    await expect(acquireProtectedStorageKey({
      read: async () => undefined,
      isProtectedStoreEmpty: async () => true,
      create: async () => ({ key: "bad", wrapped: "new-ciphertext" }),
      insert: async () => { throw new Error("disk full"); },
      open: async () => "bad",
    })).rejects.toThrow("disk full");
  });
});

describe("durable key recovery across concurrent startup", () => {
  it("never returns a fresh key after a claimed insert with no durable record", async () => {
    const open = vi.fn(async () => "bad");
    await expect(acquireProtectedStorageKey({
      read: async () => undefined, isProtectedStoreEmpty: async () => true,
      create: async () => ({ key: "ephemeral", wrapped: "new-ciphertext" }),
      insert: async () => undefined, open,
    })).rejects.toThrow("not durably committed");
    expect(open).not.toHaveBeenCalled();
  });
  it("opens the winner if protected rows appear during a concurrent bootstrap", async () => {
    let reads = 0;
    const create = vi.fn(async () => ({ key: "bad", wrapped: "bad-ciphertext" }));
    const key = await acquireProtectedStorageKey({
      read: async () => (++reads === 1 ? undefined : sealed("winner")),
      isProtectedStoreEmpty: async () => false,
      insert: async () => undefined, create, open: async (wrapped) => wrapped,
    });
    expect(key).toBe("winner-ciphertext");
    expect(create).not.toHaveBeenCalled();
  });
  it("refuses to use even a committed wrapper when unlocking fails", async () => {
    let stored: unknown;
    await expect(acquireProtectedStorageKey({
      read: async () => stored, isProtectedStoreEmpty: async () => true,
      create: async () => ({ key: "ephemeral", wrapped: "new-ciphertext" }),
      insert: async (record) => { stored = record; },
      open: async () => { throw new Error("Keystore locked"); },
    })).rejects.toThrow("Keystore locked");
  });
});


import { LocalDataKeySession } from "../local-record-key-store";
describe("account-scoped local encryption key admission", () => {
  it("waits for pending bootstrap before allowing deletion and rejects late keys", async () => {
    const session = new LocalDataKeySession<string>();
    let finish!: (key: string) => void;
    const load = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const key = session.acquire(load);
    expect(session.acquire(load)).toBe(key);
    const revoked = expect(key).rejects.toThrow("session closed");
    await Promise.resolve();
    let closed = false;
    const wipe = session.close().then(() => { closed = true; });
    await expect(session.acquire(load)).rejects.toThrow("session closed");
    expect(closed).toBe(false);
    finish("old key");
    await Promise.all([revoked, wipe]);
    expect(closed).toBe(true);
    expect(load).toHaveBeenCalledOnce();
  });
  it("does not open a key when deletion closes admission before deferred work", async () => {
    const session = new LocalDataKeySession<string>();
    const load = vi.fn(async () => "key");
    const pending = expect(session.acquire(load)).rejects.toThrow("session closed");
    await session.close();
    await pending;
    expect(load).not.toHaveBeenCalled();
  });
  it("allows ordinary retry after unlock failure, but not after deletion", async () => {
    const session = new LocalDataKeySession<string>();
    await expect(session.acquire(async () => { throw Error("vault locked"); })).rejects.toThrow("vault locked");
    expect(await session.acquire(async () => "key")).toBe("key");
    await session.close();
    await expect(session.acquire(async () => "new")).rejects.toThrow("session closed");
  });
});

it("refuses to publish a freshly wrapped key when encrypted records appear during wrapping",async()=>{
  let checks=0;
  const insert=vi.fn(async()=>{}),open=vi.fn(async()=> "old");
  await expect(acquireProtectedStorageKey({read:async()=>undefined,insert,open,
    create:async()=>({key:"new",wrapped:"new-ciphertext"}),isProtectedStoreEmpty:async()=>++checks===1
  })).rejects.toThrow("Protected messages exist");
  expect(checks).toBe(2);expect(insert).not.toHaveBeenCalled();expect(open).not.toHaveBeenCalled();
});
it("uses a concurrently committed wrapper before attempting another insert",async()=>{
  let stored:unknown;
  const insert=vi.fn(async()=>{});
  const result=await acquireProtectedStorageKey({read:async()=>stored,insert,
    open:async wrapped=>wrapped,isProtectedStoreEmpty:async()=>true,
    create:async()=>{stored=sealed("winner");return {key:"unused",wrapped:"new-ciphertext"};}
  });
  expect(result).toBe("winner-ciphertext");expect(insert).not.toHaveBeenCalled();
});
