/** A legacy snapshot carries no trustworthy event timestamp or network
 * intent. Migrate only real participants, never invent a Tor dispatch. */
import type { LifecycleRecord, StoredMessage } from "./dexie-db";
import { isMessageWithinRetention } from "./message-retention";
import { normalizeLegacyReactions, visibleReactionActors } from "./reaction-policy";
export const LEGACY_REACTION_PREFIX = "reactions-";
export function legacyReactionKey(peer: string): string {
  if (!peer || peer.length > 128 || /[\u0000-\u001f\u007f]/.test(peer))
    throw new Error("Invalid reaction conversation");
  return LEGACY_REACTION_PREFIX + peer;
}
export function legacyReactionRows(peer: string, messageId: string, actors: Record<string,string>,
  parent: StoredMessage | undefined, deleted: boolean, now = Date.now()): LifecycleRecord[] {
  if (!parent || parent.id !== messageId) return [];
  const visible = visibleReactionActors(actors, parent, peer, deleted, isMessageWithinRetention(parent, now));
  return Object.entries(visible ?? {}).map(([reactorId, emoji]) => ({
    key: JSON.stringify(["reaction", peer, messageId, reactorId]),
    chatKey: "reaction::" + peer, messageId,
    // Lowest valid revision; a real signed change always takes precedence.
    updatedAt: 1, data: { reactorId, emoji, outboundPending: false },
  }));
}
/** Never silently delete malformed old data. A damaged snapshot is retained
 * for recovery rather than rewritten into an apparently empty collection. */
export function parseLegacyReactionSnapshot(raw: unknown): Record<string, Record<string,string>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid legacy reaction snapshot");
  const normalized = normalizeLegacyReactions(raw);
  const entries = Object.entries(raw);
  if (entries.length > 20_000 || Object.keys(normalized).length !== entries.length)
    throw new Error("Invalid or oversized legacy reaction snapshot");
  let count = 0;
  for (const [id, actors] of entries) {
    if (!actors || typeof actors !== "object" || Array.isArray(actors) ||
        Object.keys(actors).length !== Object.keys(normalized[id]).length ||
        (count += Object.keys(actors).length) > 40_000)
      throw new Error("Invalid or oversized legacy reaction snapshot");
  }
  return normalized;
}
