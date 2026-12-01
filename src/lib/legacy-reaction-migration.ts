import { dxdb } from "./dexie-db";
import { dbGetStrict, dbPutIfUnchangedStrict, dbDeleteIfUnchangedStrict, dbListKeysByPrefixStrict } from "./storage";
import { deletedMessageKey } from "./message-deletion-policy";
import { waitForTransportTasks } from "./transport-startup";
import { legacyReactionKey, legacyReactionRows, parseLegacyReactionSnapshot, LEGACY_REACTION_PREFIX } from "./legacy-reaction-migration-policy";
import { normalizeLegacyReactions } from "./reaction-policy";
import { platform } from "./platform";
import { acquireLocalDataKey } from "./protected-record-inventory";
import { hasSealedLegacyReactions, protectLegacyReactions, revealLegacyReactions } from "./protected-legacy-reactions";
import { prepareStoredReaction } from "./protected-reaction";

type ReactionMap = Record<string, Record<string,string>>;
let closed = false;
const flights = new Map<string, Promise<ReactionMap>>();
let sweep: Promise<void> | null = null;

/** Upgrade the old read-only fallback before rendering or archiving it.
 * Missing parents without a deletion marker remain recoverable. Newer
 * canonical reaction rows (including removals) always win. */
export function migrateLegacyReactions(peer: string): Promise<ReactionMap> {
  if (closed) return Promise.reject(new Error("Reaction migration closed"));
  const key = legacyReactionKey(peer);
  const existing = flights.get(peer);
  if (existing) return existing;
  const task = Promise.resolve().then(async () => {
    const raw = await dbGetStrict<unknown>("settings", key);
    if (raw === undefined) return Object.create(null) as ReactionMap;
    let normalized: ReactionMap;
    const encrypted = hasSealedLegacyReactions(raw);
    const android = platform() === "android";
    if (encrypted && !android) throw new Error("Protected reactions require Android");
    try {
      normalized = encrypted
        ? await revealLegacyReactions(await acquireLocalDataKey(), peer, raw)
        : parseLegacyReactionSnapshot(raw);
    }
    catch {
      // Retain the malformed original. Existing UI may still display its
      // valid subset, but a backup must not silently claim it migrated.
      throw new Error("Legacy reaction data requires recovery");
    }
    const pending: ReactionMap = Object.create(null);
    const entries = Object.entries(normalized);
    for (let offset = 0; offset < entries.length; offset += 64) {
      if (closed) throw new Error("Reaction migration closed");
      const batch = entries.slice(offset, offset + 64);
      const prepared = new Map<string, Awaited<ReturnType<typeof prepareStoredReaction>>>();
      for (const [id,actors] of batch) {
        const parent = await dxdb.messages.get(id);
        for (const row of legacyReactionRows(peer,id,actors,parent,false))
          prepared.set(row.key,await prepareStoredReaction(row));
      }
      await dxdb.transaction("rw", [dxdb.messages, dxdb.lifecycle], async () => {
        for (const [id, actors] of batch) {
          const [parent, tombstone] = await Promise.all([
            dxdb.messages.get(id), dxdb.lifecycle.get(deletedMessageKey(id)),
          ]);
          if (!parent && tombstone === undefined) { pending[id] = actors; continue; }
          const rows = legacyReactionRows(peer, id, actors, parent, tombstone !== undefined);
          for (const row of rows) {
            if (await dxdb.lifecycle.get(row.key) !== undefined) continue;
            const ready = prepared.get(row.key);
            if (ready) await dxdb.lifecycle.add(ready);
            else pending[id] = actors; // parent changed during preparation; retry
          }
        }
      });
    }
    // Compare original after ALL corresponding Dexie writes committed.
    // If an older app changed it, preserve that version and retry later.
    if (!Object.keys(pending).length) await dbDeleteIfUnchangedStrict("settings", key, raw);
    else if ((android && !encrypted) || JSON.stringify(pending) !== JSON.stringify(normalized)) {
      const next = android ? await protectLegacyReactions(await acquireLocalDataKey(), peer, pending) : pending;
      await dbPutIfUnchangedStrict("settings", key, raw, next);
    }
    return pending;
  });
  flights.set(peer, task);
  const finish = () => { if (flights.get(peer) === task) flights.delete(peer); };
  void task.then(finish, finish);
  return task;
}
/** Bounded key-only sweep. No eager loading of every historical emoji map. */
export function migrateAllLegacyReactions(): Promise<void> {
  if (closed) return Promise.reject(new Error("Reaction migration closed"));
  if (sweep) return sweep;
  const task = (async () => {
    let after: string | undefined;
    for (;;) {
      if (closed) throw new Error("Reaction migration closed");
      const keys = await dbListKeysByPrefixStrict("settings", LEGACY_REACTION_PREFIX, after, 32);
      if (!keys.length) return;
      for (const key of keys) await migrateLegacyReactions(key.slice(LEGACY_REACTION_PREFIX.length));
      after = keys[keys.length - 1];
      if (keys.length < 32) return;
    }
  })();
  sweep = task;
  const finish = () => { if (sweep === task) sweep = null; };
  void task.then(finish, finish);
  return task;
}
/** Preserve read behavior for damaged old data without mutating it. */
export async function readLegacyReactions(peer: string): Promise<ReactionMap> {
  try { return await migrateLegacyReactions(peer); }
  catch (error) {
    if (closed) throw error;
    const raw = await dbGetStrict<unknown>("settings", legacyReactionKey(peer));
    if (hasSealedLegacyReactions(raw)) throw error;
    return normalizeLegacyReactions(raw);
  }
}
export async function stopLegacyReactionMigrationForWipe(): Promise<void> {
  closed = true;
  await waitForTransportTasks([...flights.values(), ...(sweep ? [sweep] : [])]);
}
