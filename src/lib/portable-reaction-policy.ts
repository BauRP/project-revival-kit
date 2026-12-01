/** A password backup contains historical reaction state, never authority to
 * generate a network event. Restore binds it to the actual committed parent. */
import type { LifecycleRecord, StoredMessage } from "./dexie-db";
import { isMessageWithinRetention } from "./message-retention";
const PREFIX = "reaction::";
function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(value);
}
export function isPortableReactionNamespace(row: {chatKey:string}): boolean {
  return row.chatKey.startsWith(PREFIX);
}
export function normalizePortableReaction(row: LifecycleRecord): LifecycleRecord {
  const peer = row.chatKey.slice(PREFIX.length), actor = row.data?.reactorId, emoji = row.data?.emoji;
  if (!isPortableReactionNamespace(row) || !id(peer) || !id(actor) || !id(row.messageId) ||
      row.key !== JSON.stringify(["reaction",peer,row.messageId,actor]) ||
      !Number.isSafeInteger(row.updatedAt) || row.updatedAt <= 0 ||
      !(emoji === null || (typeof emoji === "string" && emoji.length > 0 && emoji.length <= 24)))
    throw new Error("Invalid portable reaction");
  return { key:row.key, chatKey:row.chatKey, messageId:row.messageId, updatedAt:row.updatedAt,
    data:{reactorId:actor, emoji, outboundPending:false} };
}
export function portableReactionHasLiveParent(row: LifecycleRecord, parent: StoredMessage | undefined,
  deleted: boolean, now = Date.now()): boolean {
  if (!parent || deleted || parent.id !== row.messageId || !isMessageWithinRetention(parent, now) ||
      !id(parent.from) || !id(parent.to) || parent.from === parent.to) return false;
  const peer = row.chatKey.slice(PREFIX.length), actor = row.data.reactorId;
  return (parent.from === peer || parent.to === peer) &&
    (actor === parent.from || actor === parent.to);
}
export function portableReactionHistory(rows: readonly LifecycleRecord[], parents: readonly StoredMessage[],
  now = Date.now()): LifecycleRecord[] {
  const byId = new Map(parents.map(parent => [parent.id,parent]));
  const result: LifecycleRecord[] = [];
  for (const row of rows) {
    if (!isPortableReactionNamespace(row)) { result.push(row); continue; }
    const inert = normalizePortableReaction(row);
    if (portableReactionHasLiveParent(inert, byId.get(row.messageId), false, now)) result.push(inert);
  }
  return result;
}
