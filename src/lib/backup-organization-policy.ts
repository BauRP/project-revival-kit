/** Portable data belongs only inside the password-encrypted backup payload.
 * Never copy an Android Keystore-bound ciphertext into a portable archive. */
import { parseFolderCatalog, parseFolderAssignments, parseFavoriteChoices,
  type ChatFolder, type FolderAssignments, type FavoriteChoices } from "./organization-record-policy";

export interface PortableOrganization {
  folders: ChatFolder[];
  assignments: FolderAssignments;
  favorites: FavoriteChoices;
}
const MAX_RECORD_BYTES = 1024 * 1024;
function bounded<T>(value: T): T {
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_RECORD_BYTES)
    throw new Error("Portable organization record too large");
  return value;
}
function exactObject(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every(key => Object.prototype.hasOwnProperty.call(value, key));
}
export function validatePortableOrganization(value: unknown): PortableOrganization | undefined {
  if (value === undefined) return undefined;
  if (!exactObject(value, ["folders", "assignments", "favorites"]) ||
      !Array.isArray(value.folders) ||
      !value.folders.every(row => exactObject(row, ["id", "name", "position", "is_system"])) ||
      !value.assignments || typeof value.assignments !== "object" || Array.isArray(value.assignments) ||
      !value.favorites || typeof value.favorites !== "object" || Array.isArray(value.favorites))
    throw new Error("Invalid portable organization");
  const folders = bounded(parseFolderCatalog(value.folders));
  const assignments = bounded(parseFolderAssignments(value.assignments));
  const favorites = bounded(parseFavoriteChoices(value.favorites));
  const allowed = new Set(folders.filter(row => !row.is_system).map(row => row.id));
  if (Object.keys(assignments).some(id => !allowed.has(id)))
    throw new Error("Portable assignment refers to a missing or system folder");
  return { folders, assignments, favorites };
}
/** Deleted folder IDs can survive in old membership rows; do not export them. */
export function makePortableOrganization(folders: ChatFolder[], assignments: FolderAssignments,
  favorites: FavoriteChoices): PortableOrganization {
  const catalog = parseFolderCatalog(folders);
  const active = new Set(catalog.filter(row => !row.is_system).map(row => row.id));
  const filtered = Object.fromEntries(Object.entries(parseFolderAssignments(assignments))
    .filter(([id]) => active.has(id)));
  return validatePortableOrganization({ folders: catalog, assignments: filtered, favorites })!;
}
export function hasCustomOrganization(value: PortableOrganization): boolean {
  return value.folders.some(folder => !folder.is_system) ||
    Object.keys(value.assignments).length > 0 || Object.keys(value.favorites).length > 0;
}
/** Restore adds missing folders while retaining existing names and ordering.
 * A conflicting ID is never overwritten. */
export function mergeFolderCatalog(current: ChatFolder[], incoming: ChatFolder[]): ChatFolder[] {
  const local = parseFolderCatalog(current);
  const ids = new Set(local.map(row => row.id));
  return bounded(parseFolderCatalog([...local, ...incoming.filter(row => !ids.has(row.id))]));
}
/** On an existing device preserve current groups as authoritative, including
 * explicitly empty ones. Populate memberships only for new/restored folders. */
export function mergeFolderAssignments(current: FolderAssignments, incoming: PortableOrganization,
  existingFolderIds: ReadonlySet<string>, allowedFolderIds: ReadonlySet<string>): FolderAssignments {
  const next = parseFolderAssignments(current);
  for (const [id, members] of Object.entries(incoming.assignments)) {
    if (!allowedFolderIds.has(id) || existingFolderIds.has(id) ||
        Object.prototype.hasOwnProperty.call(next, id)) continue;
    next[id] = [...members];
  }
  return bounded(parseFolderAssignments(next));
}
export function mergeFavoriteChoices(current: FavoriteChoices, incoming: FavoriteChoices): FavoriteChoices {
  return bounded(parseFavoriteChoices({ ...incoming, ...current }));
}
