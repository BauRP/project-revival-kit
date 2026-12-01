export const FOLDER_ASSIGNMENTS_KEY = "folder-assignments-v1";
export const FAVORITES_KEY = "starred-chats";
export const ORGANIZATION_KEYS = [FOLDER_ASSIGNMENTS_KEY, FAVORITES_KEY] as const;
export type OrganizationKey = typeof ORGANIZATION_KEYS[number];
export function isProtectedOrganizationRecord(value: unknown): boolean {
  return !!value && typeof value === "object" && !Array.isArray(value) && ("sealed" in value || "kind" in value);
}
export function requireOrganizationId(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(value) ||
      ["__proto__", "constructor", "prototype", "sealed", "kind"].includes(value))
    throw new Error("Invalid organization identity");
}
function entries(value: unknown): [string, unknown][] {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid chat organization record");
  const pairs = Object.entries(value);
  if (pairs.length > 20_000) throw new Error("Chat organization record too large");
  return pairs;
}
export type FolderAssignments = Record<string, string[]>;
export type FavoriteChoices = Record<string, boolean>;
export function parseFolderAssignments(value: unknown): FolderAssignments {
  const result: FolderAssignments = Object.create(null);
  if (value === undefined) return result;
  let total = 0;
  for (const [folder, ids] of entries(value)) {
    requireOrganizationId(folder);
    if (!Array.isArray(ids) || (total += ids.length) > 20_000)
      throw new Error("Invalid folder memberships");
    for (const id of ids) requireOrganizationId(id);
    result[folder] = [...new Set(ids as string[])];
  }
  return result;
}
export function parseFavoriteChoices(value: unknown): FavoriteChoices {
  const result: FavoriteChoices = Object.create(null);
  if (value === undefined) return result;
  if (Array.isArray(value)) {
    if (value.length > 20_000) throw new Error("Too many favorites");
    for (const id of value) { requireOrganizationId(id); result[id] = true; }
    return result;
  }
  for (const [id, choice] of entries(value)) {
    requireOrganizationId(id);
    if (typeof choice !== "boolean") throw new Error("Invalid favorite choice");
    result[id] = choice;
  }
  return result;
}
export function favoriteChoice(choices: FavoriteChoices, id: string, legacyPreference?: boolean): boolean {
  return Object.prototype.hasOwnProperty.call(choices, id) ? choices[id] : legacyPreference === true;
}
export function changeFolderMemberships(prior: FolderAssignments, chatId: string, folderIds: readonly string[]): FolderAssignments {
  requireOrganizationId(chatId);
  const next = parseFolderAssignments(prior);
  for (const id of folderIds) requireOrganizationId(id);
  for (const id of Object.keys(next)) next[id] = next[id].filter(peer => peer !== chatId);
  for (const id of new Set(folderIds)) next[id] = [...(next[id] ?? []), chatId];
  return parseFolderAssignments(next);
}
