import { readFolderCatalog, readFolderAssignments, readFavoriteChoices,
  updateFolderCatalog, updateFolderAssignments, updateFavoriteChoices } from "./protected-organization";
import { makePortableOrganization, validatePortableOrganization, mergeFolderCatalog,
  mergeFolderAssignments, mergeFavoriteChoices, type PortableOrganization } from "./backup-organization-policy";
import { publishFolderCatalogChange } from "./folder-catalog";
import { publishFolderAssignmentsChange } from "./folder-assignments";

export async function exportPortableOrganization(): Promise<PortableOrganization> {
  // These are independent committed reads, not an atomic database snapshot.
  // Filter orphan memberships against the captured catalog before export.
  const folders = await readFolderCatalog();
  const assignments = await readFolderAssignments();
  const favorites = await readFavoriteChoices();
  return makePortableOrganization(folders, assignments, favorites);
}
export async function restorePortableOrganization(value: unknown): Promise<void> {
  const incoming = validatePortableOrganization(value);
  if (!incoming) return;
  // Each setting is committed independently, as in the existing preference
  // restore path. Write memberships first; a failure cannot publish a new
  // folder with missing assignments. A retry preserves all committed data.
  const local = await readFolderCatalog();
  const existingIds = new Set(local.map(row => row.id));
  const merged = mergeFolderCatalog(local, incoming.folders);
  const allowed = new Set(merged.filter(row => !row.is_system).map(row => row.id));
  await updateFolderAssignments(current => mergeFolderAssignments(current, incoming, existingIds, allowed));
  publishFolderAssignmentsChange();
  await updateFolderCatalog(current => mergeFolderCatalog(current, incoming.folders));
  publishFolderCatalogChange();
  await updateFavoriteChoices(current => mergeFavoriteChoices(current, incoming.favorites));
}
