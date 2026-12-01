/** Encrypt unresolved legacy reactions without changing their storage key.
 * A missing original key or damaged ciphertext is never treated as empty. */
import { sealLocalRecord, openLocalRecord, type SealedLocalRecord } from "./local-record-crypto";
import { parseLegacyReactionSnapshot, legacyReactionKey } from "./legacy-reaction-migration-policy";
const KIND = "trivo-legacy-reactions-v1";
const TABLE = "legacy_reactions";
export function hasSealedLegacyReactions(value: unknown): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    ("sealedLegacyReactions" in value || (value as {kind?:unknown}).kind === KIND);
}
export async function protectLegacyReactions(key: CryptoKey, peer: string, value: unknown) {
  const json = JSON.stringify(parseLegacyReactionSnapshot(value));
  const sealed = await sealLocalRecord(key, TABLE, legacyReactionKey(peer), json);
  if (await openLocalRecord(key, TABLE, legacyReactionKey(peer), sealed) !== json)
    throw new Error("Legacy reaction encryption verification failed");
  return { kind: KIND, sealedLegacyReactions: sealed };
}
export async function revealLegacyReactions(key: CryptoKey, peer: string, value: unknown) {
  if (!hasSealedLegacyReactions(value)) throw new Error("Missing protected legacy reactions");
  const row = value as {kind?:unknown; sealedLegacyReactions:SealedLocalRecord};
  if (row.kind !== KIND || Object.keys(row).some(field => field !== "kind" && field !== "sealedLegacyReactions"))
    throw new Error("Invalid protected legacy reactions");
  return parseLegacyReactionSnapshot(JSON.parse(await openLocalRecord(key, TABLE, legacyReactionKey(peer), row.sealedLegacyReactions)));
}
