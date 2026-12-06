import { readFolderAssignments, updateOrganizationSnapshot } from "./protected-organization";
import { changeFolderMemberships, requireOrganizationId, type FolderAssignments } from "./organization-record-policy";
export type { FolderAssignments };
const listeners = new Set<() => void>();
export function getAssignments(): Promise<FolderAssignments> { return readFolderAssignments(); }
export async function getFoldersForChat(chatId: string): Promise<string[]> {
  requireOrganizationId(chatId);
  const data = await getAssignments();
  return Object.keys(data).filter(id => data[id].includes(chatId));
}
export async function getChatsInFolder(folderId: string): Promise<string[]> {
  requireOrganizationId(folderId);
  const data = await getAssignments();
  return [...(data[folderId] ?? [])];
}
export async function setChatFolders(chatId: string, folderIds: string[]): Promise<void> {
  await updateOrganizationSnapshot(current=>{
    const allowed=new Set(current.folders.filter(folder=>!folder.is_system).map(folder=>folder.id));
    if(folderIds.some(id=>!allowed.has(id)))
      throw new Error("Chat folder changed; reopen folder selection");
    return {...current,assignments:changeFolderMemberships(current.assignments,chatId,folderIds)};
  });
  publishFolderAssignmentsChange();
}
export function publishFolderAssignmentsChange(): void {
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* committed state remains authoritative */ }
  }
}
export function onAssignmentsChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
