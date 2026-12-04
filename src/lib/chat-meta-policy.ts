/** Deterministic merge for peer chat summaries, safe for CAS retries. */
import type { ChatMeta } from "./p2p";
import type { StoredMessage } from "./dexie-db";
import { isMessageWithinRetention } from "./message-retention";
import { hasProtectedMessageBody, openMessageBody, sameMessageBody } from "./protected-message-body";
import { isPrivateOneTimeAttachment } from "./one-time-policy";

export interface IncomingChatSummary {
  friendId: string;
  messageId: string;
  text: string;
  timestamp: number;
}

export function mergeIncomingChatSummary(
  previous: ChatMeta | undefined, input: IncomingChatSummary,
): ChatMeta {
  if (!Number.isSafeInteger(input.timestamp) || input.timestamp < 0)
    throw new Error("Invalid incoming summary timestamp");
  if (typeof input.messageId !== "string" || input.messageId.length < 1 ||
      input.messageId.length > 256)
    throw new Error("Invalid incoming summary message ID");
  const newest = !previous || input.timestamp >= previous.lastMessageTime;
  const repeated = previous?.lastMessageId === input.messageId;
  return {
    friendId: input.friendId,
    friendName: previous?.friendName || input.friendId.slice(0, 8),
    friendAvatar: previous?.friendAvatar,
    lastMessage: newest ? input.text : previous!.lastMessage,
    lastMessageTime: newest ? input.timestamp : previous!.lastMessageTime,
    lastMessageId: newest ? input.messageId : previous?.lastMessageId,
    unread: repeated ? previous!.unread : Math.min(
      Number.MAX_SAFE_INTEGER, (previous?.unread ?? 0) + 1,
    ),
    started: true,
  };
}

export interface OutgoingChatSummary {
  friendId: string;
  friendName: string;
  text: string;
  timestamp: number;
  messageId?: string;
}

/** Do not reset unread or a newer incoming preview on an outgoing send. */
export function mergeOutgoingChatSummary(
  previous: ChatMeta | undefined, input: OutgoingChatSummary,
): ChatMeta {
  if (!Number.isSafeInteger(input.timestamp) || input.timestamp < 0)
    throw new Error("Invalid outgoing summary timestamp");
  if (input.messageId !== undefined &&
      (typeof input.messageId !== "string" || !input.messageId || input.messageId.length > 256))
    throw new Error("Invalid outgoing summary message ID");
  const newest = !previous || input.timestamp >= previous.lastMessageTime;
  return {
    friendId: input.friendId,
    friendName: previous?.friendName || input.friendName,
    friendAvatar: previous?.friendAvatar,
    lastMessage: newest ? input.text : previous!.lastMessage,
    lastMessageTime: newest ? input.timestamp : previous!.lastMessageTime,
    lastMessageId: newest ? input.messageId : previous?.lastMessageId,
    unread: previous?.unread ?? 0,
    started: true,
  };
}

/** A chat preview is only a cache, never authority to show erased content.
 * A valid source must still exist in this conversation. Unbound legacy
 * previews are not displayed; this does not erase the actual chat history. */
export function isSummaryMessageId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(value);
}
export function summarySourceState(
  peer: string, id: string, row: StoredMessage | undefined,
  deleted: unknown, consumed: unknown, now = Date.now(),
): "visible" | "private" | "unavailable" {
  if (!isSummaryMessageId(id) || !row || row.id !== id || deleted !== undefined ||
      row.from === row.to || (row.from !== peer && row.to !== peer) ||
      !isMessageWithinRetention(row, now)) return "unavailable";
  // Global/local redaction leaves only a routing/status shell.
  if (!hasProtectedMessageBody(row) && row.text === "" && !row.media)
    return "unavailable";
  if (consumed !== undefined || isPrivateOneTimeAttachment(row)) return "private";
  return "visible";
}
export function safeSummaryText(text: string, state: ReturnType<typeof summarySourceState>): string {
  return state === "visible" ? text : state === "private" ? "Одноразовое вложение" : "";
}
export function repairSummaryPreview(
  current: ChatMeta | undefined, snapshot: ChatMeta, safeText: string,
): ChatMeta | undefined {
  if (!current || current.friendId !== snapshot.friendId ||
      current.lastMessageId !== snapshot.lastMessageId ||
      current.lastMessageTime !== snapshot.lastMessageTime ||
      current.lastMessage !== snapshot.lastMessage ||
      current.lastMessage === safeText) return undefined;
  // Keep the ordering timestamp and event ID, unread count and concurrent
  // profile fields. Never overwrite a newer message with a stale cleanup.
  return { ...current, lastMessage: safeText };
}


type SummarySourceSnapshot = {
  row: StoredMessage | undefined;
  state: ReturnType<typeof summarySourceState>;
};
/** Do not authorize a cached preview from unreadable ciphertext or from
 * a replaced row. Transient failure throws so read callers hide the text
 * without permanently erasing an otherwise valid cached preview. */
export async function authenticateSummarySource(
  read: () => Promise<SummarySourceSnapshot>,
  authenticate: (row: StoredMessage) => Promise<StoredMessage> = openMessageBody,
): Promise<ReturnType<typeof summarySourceState>> {
  const initial = await read();
  if (!initial.row || initial.state === "unavailable") return "unavailable";
  if (!hasProtectedMessageBody(initial.row)) return initial.state;
  await authenticate(initial.row);
  const latest = await read();
  if (!latest.row || latest.state === "unavailable") return "unavailable";
  if (!sameMessageBody(initial.row,latest.row) || !sameMessageBody(latest.row,initial.row))
    throw new Error("Chat preview source changed during authentication");
  return latest.state;
}


/** An already committed scheduled text is only a repair of the preview
 * cache. Do not replace an equal-time/different event or a newer preview,
 * and do not churn encryption on an exact replay. */
export function mergeRecoveredScheduledSummary(
  previous: ChatMeta | undefined, input: OutgoingChatSummary,
): ChatMeta | undefined {
  if (previous && (previous.lastMessageId === input.messageId ||
      previous.lastMessageTime >= input.timestamp)) return undefined;
  return mergeOutgoingChatSummary(previous,input);
}
