import { describe, expect, it, vi } from "vitest";
import { isSealedScheduledText, protectScheduledText, revealScheduledText, sealVerifiedScheduledText } from "../scheduled-encryption";
import { sameScheduledIdentity } from "../scheduled-policy";

describe("scheduled Android Keystore ciphertext policy", () => {
  it("distinguishes sealed records from legacy plaintext without false positives", () => {
    expect(isSealedScheduledText("hello world")).toBe(false);
    expect(isSealedScheduledText("TRIVO-SCHEDULED-V1:")).toBe(false);
    expect(isSealedScheduledText("TRIVO-SCHEDULED-V1:nonce.ciphertext")).toBe(true);
  });
  it("keeps the wire identity stable across sealed schedule retries", () => {
    const item = { id: "a", chatId: "peer", text: "TRIVO-SCHEDULED-V1:123",
      scheduledAt: 1000, createdAt: 400 };
    expect(sameScheduledIdentity(item, item)).toBe(true);
    expect(sameScheduledIdentity(item, { ...item, text: "TRIVO-SCHEDULED-V1:456" })).toBe(false);
  });
  it("keeps the browser development fallback readable only without native vault", async () => {
    expect(await protectScheduledText("hello")).toBe("hello");
    expect(await revealScheduledText("hello")).toBe("hello");
  });
});

describe("verified native encryption before scheduled text persistence", () => {
  it("returns the sealed value only after an exact round trip", async () => {
    const plaintext = "Қазақша 🔒 漢字";
    const sealScheduledText = vi.fn(async () => ({ sealed: "nonce.ciphertext" }));
    const openScheduledText = vi.fn(async () => ({ plaintext }));
    await expect(sealVerifiedScheduledText(plaintext, { sealScheduledText, openScheduledText }))
      .resolves.toBe("TRIVO-SCHEDULED-V1:nonce.ciphertext");
    expect(openScheduledText).toHaveBeenCalledWith({ sealed: "nonce.ciphertext" });
  });

  it("rejects lossy or unreadable ciphertext rather than discarding the source", async () => {
    const sealScheduledText = vi.fn(async () => ({ sealed: "nonce.ciphertext" }));
    await expect(sealVerifiedScheduledText("original", {
      sealScheduledText, openScheduledText: async () => ({ plaintext: "changed" }),
    })).rejects.toThrow("verification failed");
    await expect(sealVerifiedScheduledText("original", {
      sealScheduledText, openScheduledText: async () => { throw new Error("Keystore lost"); },
    })).rejects.toThrow("Keystore lost");
  });

  it("rejects invalid or oversized native payloads before attempting to open them", async () => {
    const openScheduledText = vi.fn(async () => ({ plaintext: "original" }));
    for (const sealed of ["", "A".repeat(900_000)]) {
      await expect(sealVerifiedScheduledText("original", {
        sealScheduledText: async () => ({ sealed }), openScheduledText,
      })).rejects.toThrow("Cannot encrypt");
    }
    expect(openScheduledText).not.toHaveBeenCalled();
  });
});

import { scheduledTextContext, sealBoundSchedule, openBoundSchedule, isBoundScheduledText } from "../scheduled-encryption";

describe("authenticated scheduled routing and time", () => {
  const item = { id: "scheduled-1", chatId: "TRIVO_MOCK_PEER_999", text: "Привет 🔒",
    createdAt: 100, scheduledAt: 200, silent: true, attempts: 0 };
  it("binds immutable fields but keeps retries compatible", () => {
    const binding = scheduledTextContext(item);
    expect(scheduledTextContext({ ...item, attempts: 3, nextAttemptAt: 400 })).toBe(binding);
    for (const changed of [
      { ...item, id: "other" }, { ...item, createdAt: 101 },
      { ...item, scheduledAt: 201 }, { ...item, silent: false },
    ]) expect(scheduledTextContext(changed)).not.toBe(binding);
    expect(() => scheduledTextContext({ ...item, chatId: "invalid" })).toThrow();
  });
  it("round trips via native bound methods and fails closed on context mismatch", async () => {
    let expected = "";
    const io = {
      sealBoundScheduledText: async ({ context }: { plaintext: string; context: string }) => {
        expected = context; return { sealed: "nonce.ciphertext" };
      },
      openBoundScheduledText: async ({ context }: { sealed: string; context: string }) => {
        if (context !== expected) throw new Error("authentication failed");
        return { plaintext: item.text };
      },
    };
    const text = await sealBoundSchedule(item, io);
    expect(isBoundScheduledText(text)).toBe(true);
    expect(isSealedScheduledText(text)).toBe(true);
    expect(text.slice("TRIVO-SCHEDULED-V1:".length).split(".")).toHaveLength(3);
    const persisted = { ...item, text };
    await expect(openBoundSchedule({ ...persisted, attempts: 2 }, io)).resolves.toBe(item.text);
    await expect(openBoundSchedule({ ...persisted, id: "other" }, io)).rejects.toThrow();
    await expect(openBoundSchedule({ ...persisted, silent: false }, io)).rejects.toThrow();
  });
  it("rejects a lossy bound encryption round trip", async () => {
    await expect(sealBoundSchedule(item, {
      sealBoundScheduledText: async () => ({ sealed: "nonce.ciphertext" }),
      openBoundScheduledText: async () => ({ plaintext: "wrong" }),
    })).rejects.toThrow("verification failed");
  });
});

describe("authenticated scheduled expiry compatibility", () => {
  const row={id:"retention",chatId:"TRIVO_MOCK_PEER_999",text:"private",createdAt:100,scheduledAt:200,silent:false};
  it("keeps legacy V2 binding byte-for-byte and binds optional new deadlines", () => {
    expect(scheduledTextContext(row)).toBe(JSON.stringify(["trivo-schedule",2,row.id,row.chatId,200,100,false]));
    expect(scheduledTextContext({...row,deleteAt:300})).not.toBe(scheduledTextContext(row));
    expect(scheduledTextContext({...row,deleteAt:300,attempts:2})).toBe(scheduledTextContext({...row,deleteAt:300}));
  });
  it("cannot remove or extend an authenticated deadline by altering plaintext metadata", async () => {
    let binding="";
    const io={sealBoundScheduledText:async ({context}:{context:string})=>{binding=context;return {sealed:"iv.ct"};},openBoundScheduledText:async ({context}:{context:string})=>{if(context!==binding)throw Error("authentication failed");return {plaintext:row.text};}};
    const withExpiry={...row,deleteAt:300};
    const text=await sealBoundSchedule(withExpiry,io);
    await expect(openBoundSchedule({...withExpiry,text},io)).resolves.toBe(row.text);
    await expect(openBoundSchedule({...withExpiry,text,deleteAt:400},io)).rejects.toThrow();
    await expect(openBoundSchedule({...row,text},io)).rejects.toThrow();
  });
});


it("never interprets an empty or truncated reserved marker as legacy plaintext", async () => {
  for (const value of ["TRIVO-SCHEDULED-V1:", "TRIVO-SCHEDULED-V1:iv.", "TRIVO-SCHEDULED-V1:V2."])
    await expect(revealScheduledText(value)).rejects.toThrow(/ciphertext/);
  const openScheduledText = vi.fn(async () => ({plaintext:"private"}));
  await expect(sealVerifiedScheduledText("private",{
    sealScheduledText:async()=>({sealed:"iv."}),openScheduledText,
  })).rejects.toThrow(/Cannot encrypt/);
  expect(openScheduledText).not.toHaveBeenCalled();
});
