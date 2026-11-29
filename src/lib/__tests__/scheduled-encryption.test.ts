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
