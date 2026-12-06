import { readFolderCatalog, updateFolderCatalog, updateOrganizationSnapshot } from "./protected-organization";
import { publishFolderAssignmentsChange } from "./folder-assignments";
import { parseFolderCatalog, type ChatFolder } from "./organization-record-policy";
export { readFolderCatalog };
export type { ChatFolder };
const listeners = new Set<() => void>();
export function subscribeFolderCatalog(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function publishFolderCatalogChange(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* observers cannot undo a committed edit */ }
  }
}
async function change(update: (current: ChatFolder[]) => ChatFolder[]): Promise<void> {
  await updateFolderCatalog(current => parseFolderCatalog(update(current)));
  publishFolderCatalogChange();
}
function nameForFolder(value: string): string {
  const name = value.trim().toUpperCase();
  if (!name || name.length > 128 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error("Invalid folder name");
  return name;
}
export async function addLocalFolder(name: string): Promise<void> {
  const normalized = nameForFolder(name);
  const id = "local-" + crypto.randomUUID();
  await change(current => [...current, { id, name: normalized, position: current.length, is_system: false }]);
}
export async function renameLocalFolder(id: string, name: string): Promise<void> {
  const normalized = nameForFolder(name);
  await change(current => current.map(folder => folder.id === id && !folder.is_system ? { ...folder, name: normalized } : folder));
}
export async function removeLocalFolder(id: string): Promise<void> {
  await updateOrganizationSnapshot(current=>{
    if(!current.folders.some(folder=>folder.id===id && !folder.is_system))return current;
    const assignments={...current.assignments};delete assignments[id];
    return {...current,folders:current.folders.filter(folder=>folder.id!==id),assignments};
  });
  publishFolderAssignmentsChange();
  publishFolderCatalogChange();
}
