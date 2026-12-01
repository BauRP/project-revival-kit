import { getChatPreferences } from "./chat-preferences";
import { favoriteChoice, requireOrganizationId } from "./organization-record-policy";
import { readFavoriteChoices, updateFavoriteChoices } from "./protected-organization";
export { favoriteChoice, readFavoriteChoices };
export async function toggleChatFavorite(chatId: string): Promise<boolean> {
  requireOrganizationId(chatId);
  const preference = await getChatPreferences(chatId);
  const next = await updateFavoriteChoices(current => ({
    ...current, [chatId]: !favoriteChoice(current, chatId, preference.favorite),
  }));
  return next[chatId];
}
