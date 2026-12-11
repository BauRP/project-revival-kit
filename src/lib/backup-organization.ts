import type { SettingsWriteGuard } from "./storage";
import { readOrganizationSnapshot, updateOrganizationSnapshot } from "./protected-organization";
import { makePortableOrganization, validatePortableOrganization, mergeFolderCatalog,
  mergeFolderAssignments, mergeFavoriteChoices, type PortableOrganization } from "./backup-organization-policy";
import { publishFolderCatalogChange } from "./folder-catalog";
import { publishFolderAssignmentsChange } from "./folder-assignments";

export async function exportPortableOrganization(): Promise<PortableOrganization> {
  const {folders,assignments,favorites}=await readOrganizationSnapshot();
  return makePortableOrganization(folders,assignments,favorites);
}
export async function restorePortableOrganization(value: unknown,guard?:SettingsWriteGuard): Promise<void> {
  const incoming=validatePortableOrganization(value);
  if(!incoming)return;
  await updateOrganizationSnapshot(current=>{
    const existingIds=new Set(current.folders.map(row=>row.id));
    const folders=mergeFolderCatalog(current.folders,incoming.folders);
    const allowed=new Set(folders.filter(row=>!row.is_system).map(row=>row.id));
    return {folders,
      assignments:mergeFolderAssignments(current.assignments,incoming,existingIds,allowed),
      favorites:mergeFavoriteChoices(current.favorites,incoming.favorites)};
  },guard);
  // Neither observer sees a partially restored organization.
  publishFolderAssignmentsChange();
  publishFolderCatalogChange();
}
