/** Atomic in-place encryption of existing organization records. */
import { dbGetStrict, dbPutIfUnchangedStrict, ConcurrentProtectedWriteError } from "./storage";
import { platform } from "./platform";
import { sealLocalRecord, openLocalRecord, type SealedLocalRecord } from "./local-record-crypto";
import { waitForTransportTasks } from "./transport-startup";
import { FOLDER_ASSIGNMENTS_KEY, FAVORITES_KEY, isProtectedOrganizationRecord,
  parseFolderAssignments, parseFavoriteChoices, type OrganizationKey } from "./organization-record-policy";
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
      const key = native && (raw !== undefined || update)
        ? await (await import("./protected-record-inventory")).acquireLocalDataKey() : null;
      let current: T;
      if (encrypted) {
        const row = raw as { kind?: unknown; sealed: SealedLocalRecord };
        if (row.kind !== KIND || !key) throw new Error("Invalid protected organization record");
        current = parse(JSON.parse(await openLocalRecord(key, "settings", id, row.sealed)));
      } else current = parse(raw);
      if (!update && (!key || encrypted)) return current;
      const next = parse(update ? update(current) : current);
      const json = JSON.stringify(next);
      const sealed = key ? await sealLocalRecord(key, "settings", id, json) : null;
      if (sealed && key && await openLocalRecord(key, "settings", id, sealed) !== json)
        throw new Error("Organization encryption verification failed");
      try {
        await dbPutIfUnchangedStrict("settings", id, raw, sealed ? { kind: KIND, sealed } : next);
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
export async function migrateOrganizationSettings(): Promise<void> {
  if (platform() !== "android" || closed) return;
  await Promise.all([readFolderAssignments(), readFavoriteChoices()]);
}
