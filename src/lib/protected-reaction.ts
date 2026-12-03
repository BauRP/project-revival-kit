/** Seal only private reaction content. Identity, revision and dispatch
 * bookkeeping remain readable for deletion, retry and atomic handoff. */
import type { LifecycleRecord, StoredMessage } from "./dexie-db";
import { openMessageBody, sameMessageBody } from "./protected-message-body";
import { platform } from "./platform";
import { openLocalRecord, sealLocalRecord, type SealedLocalRecord } from "./local-record-crypto";
import { sameHistoryJson } from "./history-json-snapshot";
const FIELD = "sealedReactionEmoji";
const TABLE = "reaction_emoji";
export function hasProtectedReaction(row: unknown): boolean {
  const data = (row as {data?: unknown} | undefined)?.data;
  return !!data && typeof data === "object" && Object.prototype.hasOwnProperty.call(data, FIELD);
}
function validId(value: unknown): value is string {
  return typeof value === "string" && !!value && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value);
}
function validEmoji(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length > 0 && value.length <= 24);
}
function assertIdentity(row: LifecycleRecord): void {
  const peer = row.chatKey.slice("reaction::".length), actor = row.data?.reactorId;
  if (!row.chatKey.startsWith("reaction::") || !validId(peer) || !validId(actor) ||
      !validId(row.messageId) || row.key !== JSON.stringify(["reaction",peer,row.messageId,actor]) ||
      !Number.isSafeInteger(row.updatedAt) || row.updatedAt <= 0)
    throw new Error("Invalid reaction identity");
}
async function binding(row: LifecycleRecord): Promise<string> {
  // Hash the complete identity and revision to accommodate long legacy IDs.
  // The mutable outbox handoff flags intentionally do not enter the AAD.
  const bytes = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([row.key,row.updatedAt])));
  return Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,"0")).join("");
}
export async function reactionDataKey(): Promise<CryptoKey | null> {
  if (platform() !== "android") return null;
  return (await import("./protected-record-inventory")).acquireLocalDataKey();
}
export async function prepareStoredReaction(row: LifecycleRecord, acquire = reactionDataKey): Promise<LifecycleRecord> {
  assertIdentity(row);
  if (hasProtectedReaction(row) || !validEmoji(row.data.emoji)) throw new Error("Invalid plaintext reaction");
  const key = await acquire();
  if (!key) return row;
  const id = await binding(row), json = JSON.stringify(row.data.emoji);
  const sealed = await sealLocalRecord(key,TABLE,id,json);
  if (await openLocalRecord(key,TABLE,id,sealed) !== json) throw new Error("Reaction encryption verification failed");
  const {emoji: _emoji,...data} = row.data;
  return {...row,data:{...data,[FIELD]:sealed}};
}
export async function openStoredReaction(row: LifecycleRecord, acquire = reactionDataKey): Promise<LifecycleRecord> {
  if (!hasProtectedReaction(row)) return row;
  assertIdentity(row);
  if ("emoji" in row.data) throw new Error("Mixed protected reaction");
  const key = await acquire();
  if (!key) throw new Error("Protected reaction requires original local key");
  const emoji: unknown = JSON.parse(await openLocalRecord(key,TABLE,await binding(row),row.data[FIELD] as SealedLocalRecord));
  if (!validEmoji(emoji)) throw new Error("Invalid authenticated reaction");
  const {[FIELD]:_sealed,...data} = row.data;
  return {...row,data:{...data,emoji}};
}
export function sameReactionSnapshot(a: LifecycleRecord | undefined,b: LifecycleRecord | undefined): boolean {
  return a === undefined || b === undefined ? a === b : sameHistoryJson(a,b);
}
export function needsReactionProtection(row: LifecycleRecord): boolean {
  if (hasProtectedReaction(row) || !row.chatKey.startsWith("reaction::") || !validEmoji(row.data?.emoji)) return false;
  try { assertIdentity(row); return true; } catch { return false; }
}


/** Authenticate the current parent outside IndexedDB. A changed parent must
 * retry, not authorize an unrelated reaction or retire its pending frame. */
export async function authenticateReactionParent(
  row: StoredMessage | undefined, open: (row: StoredMessage)=>Promise<StoredMessage> = openMessageBody,
): Promise<StoredMessage | undefined> {
  if (row) await open(row);
  return row;
}
export function sameReactionParent(
  snapshot: StoredMessage | undefined,current: StoredMessage | undefined,
): boolean {
  return snapshot === undefined || current === undefined ? snapshot === current :
    sameMessageBody(snapshot,current);
}
