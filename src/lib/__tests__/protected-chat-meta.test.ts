import { describe, expect, it, vi } from "vitest";
import { importLocalRecordKey } from "../local-record-crypto";
import {
  assertValidChatMeta, sealChatMeta, openChatMeta, parseSealedChatMeta,
  isPotentialSealedChatMeta, commitSealedChatMeta, commitMigratedChatMeta,
  requireChatMetaPrimaryKey,
} from "../protected-chat-meta";
import { protectedContactsContainCiphertext } from "../protected-record-inventory";
import type { ChatMeta } from "../p2p";
import { ConcurrentProtectedWriteError } from "../storage";

const peer = "a".repeat(56) + ".onion";
const meta = (): ChatMeta => ({
  friendId: peer, friendName: "Секретный друг", friendAvatar: "data:image/png;base64,AQ==",
  lastMessage: "Құпия хабарлама", lastMessageTime: 123456789, unread: 2,
  started: true,
});
const key = (fill: number) => importLocalRecordKey(new Uint8Array(32).fill(fill));

describe("encrypted legacy chat-list metadata on Android", () => {
  it("hides friend name, avatar and last message while keeping only the lookup key", async () => {
    const k = await key(41);
    const original = meta();
    const record = await sealChatMeta(k, original);
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain(original.friendName);
    expect(serialized).not.toContain(original.lastMessage);
    expect(serialized).not.toContain(original.friendAvatar as string);
    expect(record.friendId).toBe(peer);
    expect(await openChatMeta(k, peer, record)).toEqual(original);
  });

  it("rejects row swaps, key loss, ciphertext corruption and unknown envelopes", async () => {
    const original = await sealChatMeta(await key(42), meta());
    await expect(openChatMeta(await key(43), peer, original)).rejects.toThrow();
    await expect(openChatMeta(await key(42), "different.onion", original))
      .rejects.toThrow("key mismatch");
    await expect(openChatMeta(await key(42), peer, {
      ...original, sealed: { ...original.sealed, ciphertext: "wrong==" },
    })).rejects.toThrow();
    await expect(openChatMeta(await key(42), peer, {
      ...original, kind: "unsupported-v2",
    })).rejects.toThrow("Invalid encrypted");
    expect(() => parseSealedChatMeta({ friendId: peer, sealed: {} })).toThrow();
    expect(isPotentialSealedChatMeta({ friendId: peer, sealed: {} })).toBe(true);
  });

  it("does not accept a malformed legacy contact or a mismatched identity", () => {
    expect(() => assertValidChatMeta(meta(), peer)).not.toThrow();
    expect(() => assertValidChatMeta({ ...meta(), friendId: "different" }, peer))
      .toThrow();
    for (const extra of [
      { unread: -1 }, { started: "true" }, { lastMessage: 123 },
      { lastMessageTime: Number.POSITIVE_INFINITY },
    ]) expect(() => assertValidChatMeta({ ...meta(), ...extra }, peer)).toThrow();
  });

  it("never marks an uncommitted or unauthenticated ciphertext as saved", async () => {
    const k = await key(44);
    const original = meta();
    const encrypted = await sealChatMeta(k, original);
    let disk: unknown = original;
    const compareAndPut = vi.fn(async (value: unknown) => { disk = value; });
    await commitSealedChatMeta(original, encrypted, {
      write: compareAndPut,
      read: async () => disk,
      decrypt: (raw) => openChatMeta(k, peer, raw),
    });
    expect(compareAndPut).toHaveBeenCalledOnce();
    const failure = vi.fn(async () => { throw new Error("quota exceeded"); });
    await expect(commitSealedChatMeta(original, encrypted, {
      write: failure,
      read: async () => encrypted,
      decrypt: (raw) => openChatMeta(k, peer, raw),
    })).rejects.toThrow("quota exceeded");
    await expect(commitSealedChatMeta(original, encrypted, {
      write: async () => undefined,
      read: async () => ({ ...encrypted, sealed: { ...encrypted.sealed, nonce: "broken" } }),
      decrypt: (raw) => openChatMeta(k, peer, raw),
    })).rejects.toThrow();
  });

  it("detects lost-key risk even for damaged sealed rows in contacts inventory", () => {
    expect(protectedContactsContainCiphertext([])).toBe(false);
    expect(protectedContactsContainCiphertext([meta()])).toBe(false);
    expect(protectedContactsContainCiphertext([
      meta(), { kind: "trivo-sealed-chat-meta", friendId: peer, sealed: {} },
    ])).toBe(true);
    expect(protectedContactsContainCiphertext([{ sealed: null }])).toBe(true);
    expect(protectedContactsContainCiphertext([{ kind: "unknown-encrypted-format" }]))
      .toBe(true);
  });
});

describe("safe chat summary migration and actual primary keys", () => {
  it("does not accept a swapped row or non-string physical key", async () => {
    const sealed = await sealChatMeta(await key(45), meta());
    expect(requireChatMetaPrimaryKey(peer, sealed)).toBe(peer);
    expect(() => requireChatMetaPrimaryKey("other.onion", sealed)).toThrow("primary key");
    expect(() => requireChatMetaPrimaryKey(7, meta())).toThrow("primary key");
    expect(() => requireChatMetaPrimaryKey("other.onion", meta())).toThrow("primary key");
  });

  it("rejects protected rows retaining unencrypted or unknown fields", async () => {
    const k = await key(46);
    const sealed = await sealChatMeta(k, meta());
    await expect(openChatMeta(k, peer, { ...sealed, lastMessage: "leaked" }))
      .rejects.toThrow("Invalid encrypted");
    await expect(openChatMeta(k, peer, { ...sealed, sealed: { ...sealed.sealed, text: "leaked" } }))
      .rejects.toThrow("Invalid encrypted");
  });

  it("authenticates the candidate before replacing the only original row", async () => {
    const k = await key(47);
    const original = meta();
    const wrong = await sealChatMeta(k, { ...original, unread: 9 });
    const write = vi.fn(async () => undefined);
    await expect(commitSealedChatMeta(original, wrong, {
      write, read: async () => wrong, decrypt: (raw) => openChatMeta(k, peer, raw),
    })).rejects.toThrow("Prepared encrypted chat metadata verification mismatch");
    expect(write).not.toHaveBeenCalled();
  });

  it("accepts only an authenticated identical winner of a migration race", async () => {
    const k = await key(48);
    const original = meta();
    const candidate = await sealChatMeta(k, original);
    const winner = await sealChatMeta(k, original);
    const write = vi.fn(async () => { throw new ConcurrentProtectedWriteError(); });
    const io = { write, read: async () => winner, decrypt: (raw: unknown) => openChatMeta(k, peer, raw) };
    await expect(commitMigratedChatMeta(original, candidate, io)).resolves.toEqual(original);
    expect(write).toHaveBeenCalledOnce();
    const different = await sealChatMeta(k, { ...original, unread: 5 });
    await expect(commitMigratedChatMeta(original, candidate, {
      ...io, read: async () => different,
    })).rejects.toThrow("Conflicting encrypted chat metadata");
    await expect(commitMigratedChatMeta(original, candidate, {
      ...io, read: async () => undefined,
    })).rejects.toBeInstanceOf(ConcurrentProtectedWriteError);
    const wrongKeyWinner = await sealChatMeta(await key(49), original);
    await expect(commitMigratedChatMeta(original, candidate, {
      ...io, read: async () => wrongKeyWinner,
    })).rejects.toThrow("authentication failed");
  });
});

import { repairSummaryPreview } from "../chat-meta-policy";
it("authenticates a cleaned preview before replacing the protected cache", async () => {
  const k = await key(52);
  const original = {...meta(),lastMessageId:"message-1"};
  const encrypted = await sealChatMeta(k,original);
  const snapshot = await openChatMeta(k,peer,encrypted);
  const repaired = repairSummaryPreview(snapshot,snapshot,"")!;
  const replacement = await sealChatMeta(k,repaired);
  let disk:unknown = encrypted;
  await commitSealedChatMeta(repaired,replacement,{
    write:async value=>{disk=value;},
    read:async()=>disk,
    decrypt:value=>openChatMeta(k,peer,value),
  });
  const verified=await openChatMeta(k,peer,disk);
  expect(verified.lastMessage).toBe("");
  expect(verified.lastMessageId).toBe("message-1");
  expect(verified.friendName).toBe(original.friendName);
  expect(verified.unread).toBe(original.unread);
});
