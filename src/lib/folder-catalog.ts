import { readFolderCatalog, updateFolderCatalog } from "./protected-organization";
import { parseFolderCatalog, type ChatFolder } from "./organization-record-policy";
export { readFolderCatalog };
export type { ChatFolder };
const listeners = new Set<() => void>();
export function subscribeFolderCatalog(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
async function change(update: (current: ChatFolder[]) => ChatFolder[]): Promise<void> {
  await updateFolderCatalog(current => parseFolderCatalog(update(current)));
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* observers cannot undo a committed edit */ }
  }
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
  await change(current => current.filter(folder => folder.is_system || folder.id !== id));
}
