/** Atomic in-place encryption of existing organization records. */
import { dbGetStrict, dbPutIfUnchangedStrict, ConcurrentProtectedWriteError } from "./storage";
import { platform } from "./platform";
import { acquireLocalDataKey } from "./protected-record-inventory";
import { sealLocalRecord, openLocalRecord, type SealedLocalRecord } from "./local-record-crypto";
import { waitForTransportTasks } from "./transport-startup";
import { FOLDER_ASSIGNMENTS_KEY, FAVORITES_KEY, FOLDER_CATALOG_KEY, isProtectedOrganizationRecord,
  parseFolderAssignments, parseFavoriteChoices, parseFolderCatalog, type OrganizationKey } from "./organization-record-policy";
const KIND = "trivo-sealed-organization-v1";
let closed = false;
const flights = new Set<Promise<unknown>>();
function track<T>(work: () => Promise<T>): Promise<T> {
  if (closed) return Promise.reject(new Error("Chat organization storage closed"));
  const task = Promise.resolve().then(work);
  flights.add(task);
  const finish = () => { flights.delete(task); };
  void task.then(finish, finish);
  return task;
}
export async function stopOrganizationForWipe(): Promise<void> {
  closed = true;
  await waitForTransportTasks([...flights]);
}
async function access<T>(id: OrganizationKey, parse: (value: unknown) => T, update?: (current: T) => T): Promise<T> {
  return track(async () => {
    const native = platform() === "android";
    for (let attempt = 0; attempt < 6; attempt++) {
      const raw = await dbGetStrict<unknown>("settings", id);
      const encrypted = isProtectedOrganizationRecord(raw);
      if (encrypted && !native) throw new Error("Protected organization requires Android");
      // The catalog previously lived in localStorage, unlike the two other
      // organization records. Do not discard it until a committed readback
      // authenticates exactly the same normalized catalog.
      const legacy = id === FOLDER_CATALOG_KEY && typeof localStorage !== "undefined"
        ? localStorage.getItem(FOLDER_CATALOG_KEY) : null;
      const key = native && (raw !== undefined || legacy !== null || update)
        ? await acquireLocalDataKey() : null;
      let current: T;
      if (encrypted) {
        const row = raw as { kind?: unknown; sealed: SealedLocalRecord };
        if (row.kind !== KIND || !key || Object.keys(row).some(field => field !== "kind" && field !== "sealed"))
          throw new Error("Invalid protected organization record");
        current = parse(JSON.parse(await openLocalRecord(key, "settings", id, row.sealed)));
      } else current = parse(raw === undefined && legacy !== null ? JSON.parse(legacy) : raw);
      if (legacy !== null && raw !== undefined) {
        const actual = localStorage.getItem(FOLDER_CATALOG_KEY);
        if (actual !== null) {
          if (actual !== legacy || JSON.stringify(parse(JSON.parse(actual))) !== JSON.stringify(current))
            throw new Error("Conflicting legacy folder catalog; original preserved");
          // Web retains plaintext in IndexedDB. Android must first seal any
          // old plaintext IndexedDB value before removing the localStorage copy.
          if (!native || encrypted) {
            localStorage.removeItem(FOLDER_CATALOG_KEY);
            if (localStorage.getItem(FOLDER_CATALOG_KEY) !== null)
              throw new Error("Legacy folder catalog cleanup failed");
          }
        }
      }
      const needsMigration = (native && !!key && !encrypted) || (raw === undefined && legacy !== null);
      if (!update && !needsMigration) return current;
      // Complete the migration/readback BEFORE applying a user's next edit.
      const migratingCatalog = id === FOLDER_CATALOG_KEY && legacy !== null && needsMigration;
      const next = parse(update && !migratingCatalog ? update(current) : current);
      const json = JSON.stringify(next);
      const sealed = key ? await sealLocalRecord(key, "settings", id, json) : null;
      if (sealed && key && await openLocalRecord(key, "settings", id, sealed) !== json)
        throw new Error("Organization encryption verification failed");
      try {
        await dbPutIfUnchangedStrict("settings", id, raw, sealed ? { kind: KIND, sealed } : next);
        if (migratingCatalog) continue; // authenticate the committed row, then clean up
        return next;
      } catch (error) {
        if (!(error instanceof ConcurrentProtectedWriteError) || attempt === 5) throw error;
      }
    }
    throw new Error("Chat organization update conflict");
  });
}
export function readFolderAssignments() { return access(FOLDER_ASSIGNMENTS_KEY, parseFolderAssignments); }
export function updateFolderAssignments(update: (current: ReturnType<typeof parseFolderAssignments>) => ReturnType<typeof parseFolderAssignments>) {
  return access(FOLDER_ASSIGNMENTS_KEY, parseFolderAssignments, update);
}
export function readFavoriteChoices() { return access(FAVORITES_KEY, parseFavoriteChoices); }
export function updateFavoriteChoices(update: (current: ReturnType<typeof parseFavoriteChoices>) => ReturnType<typeof parseFavoriteChoices>) {
  return access(FAVORITES_KEY, parseFavoriteChoices, update);
}
export function readFolderCatalog() { return access(FOLDER_CATALOG_KEY, parseFolderCatalog); }
export function updateFolderCatalog(update: (current: ReturnType<typeof parseFolderCatalog>) => ReturnType<typeof parseFolderCatalog>) {
  return access(FOLDER_CATALOG_KEY, parseFolderCatalog, update);
}
export async function migrateOrganizationSettings(): Promise<void> {
  if (platform() !== "android" || closed) return;
  await Promise.all([readFolderAssignments(), readFavoriteChoices(), readFolderCatalog()]);
}
