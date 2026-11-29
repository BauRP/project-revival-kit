/**
 * Android scheduled messages stay ciphertext-only in IndexedDB until their
 * due time. The hardware-backed Keystore is the authority for the key.
 * Browser preview has no native Keystore and cannot promise at-rest secrecy.
 */
import { registerPlugin } from "@capacitor/core";
import { isNative } from "./platform";
import { MAX_SEALED_SCHEDULED_TEXT_LENGTH } from "./scheduled-policy";

const PREFIX = "TRIVO-SCHEDULED-V1:";
const vault = registerPlugin<{
  sealScheduledText(options: { plaintext: string }): Promise<{ sealed: string }>;
  openScheduledText(options: { sealed: string }): Promise<{ plaintext: string }>;
}>("SecureVault");

export function isSealedScheduledText(text: string): boolean {
  return typeof text === "string" && text.startsWith(PREFIX) && text.length > PREFIX.length;
}
/** Verify the native ciphertext before replacing legacy text or accepting a new
 * schedule. A malformed bridge result or lossy UTF-8 conversion cannot erase
 * the original. Do not log the private message or the vault payload.
 */
export async function sealVerifiedScheduledText(
  plaintext: string,
  io: {
    sealScheduledText(options: { plaintext: string }): Promise<{ sealed: string }>;
    openScheduledText(options: { sealed: string }): Promise<{ plaintext: string }>;
  },
): Promise<string> {
  const { sealed } = await io.sealScheduledText({ plaintext });
  if (typeof sealed !== "string" || !sealed ||
      PREFIX.length + sealed.length > MAX_SEALED_SCHEDULED_TEXT_LENGTH)
    throw new Error("Cannot encrypt scheduled message");
  const opened = await io.openScheduledText({ sealed });
  if (opened.plaintext !== plaintext)
    throw new Error("Scheduled ciphertext verification failed");
  return PREFIX + sealed;
}

export async function protectScheduledText(plaintext: string): Promise<string> {
  if (!isNative()) return plaintext;
  return sealVerifiedScheduledText(plaintext, vault);
}
export async function revealScheduledText(value: string): Promise<string> {
  if (!isSealedScheduledText(value)) return value; // legacy pre-encryption data
  if (!isNative()) throw new Error("Android Keystore required for scheduled message");
  const { plaintext } = await vault.openScheduledText({ sealed: value.slice(PREFIX.length) });
  if (typeof plaintext !== "string") throw new Error("Cannot decrypt scheduled message");
  return plaintext;
}
