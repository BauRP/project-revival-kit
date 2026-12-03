/**
 * Android scheduled messages stay ciphertext-only in IndexedDB until their
 * due time. The hardware-backed Keystore is the authority for the key.
 * Browser preview has no native Keystore and cannot promise at-rest secrecy.
 */
import { registerPlugin } from "@capacitor/core";
import { isNative } from "./platform";
import { validateScheduledItem, canScheduleRecipient, hasScheduledCiphertextShape, SCHEDULED_STORAGE_PREFIX, BOUND_SCHEDULED_STORAGE_PREFIX, type ScheduledQueueSnapshot } from "./scheduled-policy";

const PREFIX = SCHEDULED_STORAGE_PREFIX;
// A third dot-separated segment makes older vault readers reject, not send ciphertext as text.
const BOUND_PREFIX = BOUND_SCHEDULED_STORAGE_PREFIX;
const vault = registerPlugin<{
  sealScheduledText(options: { plaintext: string }): Promise<{ sealed: string }>;
  openScheduledText(options: { sealed: string }): Promise<{ plaintext: string }>;
  sealBoundScheduledText(options: { plaintext: string; context: string }): Promise<{ sealed: string }>;
  openBoundScheduledText(options: { sealed: string; context: string }): Promise<{ plaintext: string }>;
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
      !hasScheduledCiphertextShape(PREFIX + sealed))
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
  if (typeof value !== "string") throw new Error("Invalid scheduled text");
  if (!value.startsWith(PREFIX)) return value; // legacy pre-encryption data
  if (!hasScheduledCiphertextShape(value) || value.startsWith(BOUND_PREFIX))
    throw new Error("Invalid legacy scheduled ciphertext");
  if (!isNative()) throw new Error("Android Keystore required for scheduled message");
  const { plaintext } = await vault.openScheduledText({ sealed: value.slice(PREFIX.length) });
  if (typeof plaintext !== "string") throw new Error("Cannot decrypt scheduled message");
  return plaintext;
}

/** The immutable routing and schedule fields are authenticated; mutable retry
 * state stays outside the binding so backoff never requires re-encryption. */
export function scheduledTextContext(item: ScheduledQueueSnapshot): string {
  validateScheduledItem({ ...item, text: "protected" });
  if (!canScheduleRecipient(item.chatId) || !Number.isSafeInteger(item.createdAt) || item.createdAt <= 0)
    throw new Error("Invalid protected schedule context");
  const legacy = ["trivo-schedule", 2, item.id, item.chatId, item.scheduledAt, item.createdAt, item.silent];
  // Preserve exact V2 AAD for existing schedules; adding/removing/changing an
  // explicit deadline changes authentication, so older readers fail closed.
  return JSON.stringify(item.deleteAt === undefined ? legacy : [...legacy, "expiry", item.deleteAt]);
}

export function isBoundScheduledText(text: string): boolean {
  return typeof text === "string" && text.startsWith(BOUND_PREFIX);
}

interface BoundScheduleVault {
  sealBoundScheduledText(options: { plaintext: string; context: string }): Promise<{ sealed: string }>;
  openBoundScheduledText(options: { sealed: string; context: string }): Promise<{ plaintext: string }>;
}

export async function sealBoundSchedule(item: ScheduledQueueSnapshot, io: BoundScheduleVault): Promise<string> {
  validateScheduledItem(item);
  const context = scheduledTextContext(item);
  const { sealed } = await io.sealBoundScheduledText({ plaintext: item.text, context });
  if (typeof sealed !== "string" || !sealed ||
      !hasScheduledCiphertextShape(BOUND_PREFIX + sealed))
    throw new Error("Cannot encrypt bound scheduled message");
  const opened = await io.openBoundScheduledText({ sealed, context });
  if (opened.plaintext !== item.text) throw new Error("Bound scheduled ciphertext verification failed");
  return BOUND_PREFIX + sealed;
}

export async function openBoundSchedule(item: ScheduledQueueSnapshot, io: BoundScheduleVault): Promise<string> {
  if (!isBoundScheduledText(item.text) || !hasScheduledCiphertextShape(item.text))
    throw new Error("Invalid bound scheduled ciphertext");
  const context = scheduledTextContext(item);
  const { plaintext } = await io.openBoundScheduledText({ sealed: item.text.slice(BOUND_PREFIX.length), context });
  validateScheduledItem({ ...item, text: plaintext });
  return plaintext;
}

export async function protectScheduledItem(item: ScheduledQueueSnapshot): Promise<string> {
  return isNative() ? sealBoundSchedule(item, vault) : item.text;
}

export async function revealScheduledItem(item: ScheduledQueueSnapshot): Promise<string> {
  if (!isBoundScheduledText(item.text)) return revealScheduledText(item.text);
  if (!isNative()) throw new Error("Android Keystore required for bound schedule");
  return openBoundSchedule(item, vault);
}
