// ============================================================================
//  Messaging facade over the Tor onion engine.
//  Peers are addressed only by `.onion`. Messages live in Dexie `messages`;
//  the engine owns the sealed outbox and the DELIVERED_ACK lifecycle.
// ============================================================================

import { dbGetStrict, dbReadBatchStrict, dbPutStrict, dbClearStrict } from "./storage";
import { saveStoredChatMeta, readStoredChatMeta, readAllStoredChatMetas, mutateStoredChatMeta } from "./protected-chat-meta";
import { mergeIncomingChatSummary, mergeOutgoingChatSummary, mergeRecoveredScheduledSummary, isSummaryMessageId, summarySourceState, authenticateSummarySource, safeSummaryText, repairSummaryPreview, type IncomingChatSummary, type OutgoingChatSummary } from "./chat-meta-policy";
import { prepareMessageBody, openMessageBody, hasProtectedMessageBody, sameMessageBody, useAuthenticatedBody, matchesAuthenticatedExpiry } from "./protected-message-body";
import { migratedMessageBody, needsMessageBodyMigration } from "./history-body-migration-policy";
import { sanitizeRestoredOneTimeMessage, consumedMediaKey, hasStoredConsumedMediaMarker, preserveConsumedMediaOnWrite } from "./one-time-policy";
import { deletedMessageKey, isDeletedMessageRecord, hasStoredDeletedMessageMarker, LOCAL_DELETED_CHAT_KEY, messageMediaFileId, unreferencedFileIds, boundedRecordBatches, redactLocalMessage, deletedLifecycleShell, mayRedactLocalMessageForChat, isIndependentLifecycleRecord } from "./message-deletion-policy";
import { hasExpiredMessage, isMessageWithinRetention } from "./message-retention";
import { publishPrivacyChange } from "./privacy-change-signal";
import { dxdb, upsertContact, type StoredMessage } from "./dexie-db";
import { advanceDeliveryStatus } from "./delivery-status-policy";
import { assertTextHandoffAllowed, planLocalScheduledTextCommit } from "./dispatch-commit";
import { assertScheduledCommitDue } from "./dispatch-commit";
import { queuedReactionEventIds } from "./reaction-deletion-policy";
import { mergeConversationRows } from "./conversation-index-policy";
import {
  onionEnsureConnection,
  onionIsConnectedTo,
  onionOnConnectionChange,
  onionOnDelivery,
  onionRegisterIncomingListener,
  onionSendTextMessage,
} from "./onion-engine";
import { isCanonicalFriendOnion } from "./friend-request-policy";
import { isValidOnion } from "./onion-id";
import { isLocalSupportPeer } from "./local-only-peer-policy";
import { removedContactKey, hasStoredContactRevocation } from "./contact-removal-policy";

export interface P2PMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  timestamp: number;
  status: "pending" | "sent" | "delivered" | "read";
  media?: {
    id: string;
    fileId?: string;
    type: "image" | "audio" | "file";
    url: string;
    name: string;
    size: number;
    mimeType: string;
  };
  caption?: string;
  deleteAt?: number;
  silent?: boolean;
  oneTimeView?: boolean;
  oneTimeConsumed?: boolean;
  roundVideo?: boolean;
  scheduledAt?: number;
}

export interface ChatMeta {
  friendId: string;
  friendName: string;
  friendAvatar?: string | null;
  lastMessage: string;
  lastMessageTime: number;
  unread: number;
  started: boolean;
  lastMessageId?: string;
}

const messageListeners = new Set<(msg: P2PMessage) => void | Promise<void>>();

// Notify the UI ONLY with the validated record committed by the onion engine.
// The raw authenticated frame is still untrusted JSON and must not be spread
// into UI message objects (which could reintroduce spoofed URLs/status fields).
onionRegisterIncomingListener((payload) => {
  if (payload.type !== "text_message" ||
      typeof payload.id !== "string" || typeof payload.from !== "string") return;
  void (async () => {
    const stored = await dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
      const id = payload.id as string;
      const row = await dxdb.messages.get(id);
      if (!row || hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(id))))
        return undefined;
      return row;
    });
    if (!stored || stored.from !== payload.from || stored.to !== payload.to ||
        !isMessageWithinRetention(stored)) return;
    const opened = await openMessageBody(stored);
    const latest = await dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
      if (hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(stored.id))))
        return undefined;
      return dxdb.messages.get(stored.id);
    });
    if (!latest || !sameMessageBody(stored, latest) || !isMessageWithinRetention(latest)) return;
    const msg = { ...useAuthenticatedBody(latest, stored, opened) } as unknown as P2PMessage;
    messageListeners.forEach((cb) => {
      try {
        const pending = cb(msg);
        if (pending && typeof (pending as Promise<void>).then === "function")
          void Promise.resolve(pending).catch((error) =>
            console.warn("[p2p] async listener failed", error));
      } catch (error) {
        console.warn("[p2p] listener failed", error);
      }
    });
  })().catch((error) => console.warn("[p2p] failed to load verified incoming message", error));
});

// ─── Outbound ────────────────────────────────────────────────

/**
 * Store the message locally ('pending') and hand it to the sealed outbox.
 * Returns true when the peer's hidden service accepted the bytes ('sent');
 * 'delivered' arrives later via onDeliveryUpdate.
 */
export async function sendP2PMessage(toOnion: string, message: P2PMessage, queueOnly = false,
  beforeCommit?: () => Promise<boolean>): Promise<boolean> {
  const stored: P2PMessage = { ...message, to: toOnion, status: "pending" };
  if (!isMessageWithinRetention(stored)) throw new Error("Message retention deadline passed");
  // Local-only chats (built-in support bot) never touch the network.
  if (!isCanonicalFriendOnion(toOnion)) {
    if (!isLocalSupportPeer(toOnion))
      throw new Error("Message not sent: recipient must have a valid Tor .onion address");
    await saveLocalMessage({ ...stored, status: "delivered" }, beforeCommit);
    return false;
  }
  const { url: _u, ...mediaNoUrl } = stored.media || ({} as NonNullable<P2PMessage["media"]>);
  void _u;
  const wire = { ...stored, media: stored.media ? { ...mediaNoUrl, url: "" } : undefined };
  return beforeCommit
    ? onionSendTextMessage(stored as unknown as StoredMessage, { type: "text_message", ...wire }, queueOnly, beforeCommit)
    : onionSendTextMessage(stored as unknown as StoredMessage, { type: "text_message", ...wire }, queueOnly);
}

export function connectToPeer(onion: string): void {
  if (isCanonicalFriendOnion(onion)) void onionEnsureConnection(onion).catch(() => false);
}

// ─── Local persistence (Dexie) ───────────────────────────────

export async function saveLocalMessage(msg: P2PMessage, beforeCommit?: () => Promise<boolean>): Promise<void> {
  const prepared = await prepareMessageBody(msg as unknown as StoredMessage);
  // Authenticate an existing scheduled local record before entering the
  // transaction. Retry must not overwrite its private body or metadata.
  const snapshot = beforeCommit ? await dxdb.messages.get(msg.id) : undefined;
  const opened = snapshot ? await openMessageBody(snapshot) : undefined;
  await assertTextHandoffAllowed(beforeCommit);
  // Legacy/local-only callers must obey the same deletion tombstones as the
  // authenticated Tor ingress. A delayed save cannot resurrect erased data.
  await dxdb.transaction("rw", [dxdb.messages, dxdb.lifecycle], async () => {
    const erased = await dxdb.lifecycle.get(deletedMessageKey(msg.id));
    if (beforeCommit && !isMessageWithinRetention(msg))
      throw new Error("Scheduled message expired before local commit");
    if (hasStoredDeletedMessageMarker(erased))
      throw new Error("Cannot save a locally deleted message");
    const previous = await dxdb.messages.get(msg.id);
    if (beforeCommit) {
      if (!!snapshot !== !!previous || (snapshot && previous &&
          (!sameMessageBody(snapshot, previous) || !sameMessageBody(previous, snapshot))))
        throw new Error("Scheduled local history changed during authentication");
      const authenticated = previous ? useAuthenticatedBody(previous, snapshot, opened) : undefined;
      const decision = planLocalScheduledTextCommit(msg, authenticated, false);
      if (decision === "existing" && previous) {
        const status = advanceDeliveryStatus(previous.status, msg.status);
        if (status !== previous.status) await dxdb.messages.put({...previous,status});
        return;
      }
    }
    // A legacy or local-only writer must never overwrite another author's
    // message when reusing an existing ID. Edits retain their own update path.
    if (previous && (previous.from !== msg.from || previous.to !== msg.to))
      throw new Error("Local message ID belongs to another conversation");
    const fileId=messageMediaFileId(prepared);
    const marker=fileId ? await dxdb.lifecycle.get(consumedMediaKey(fileId)) : undefined;
    const safe=preserveConsumedMediaOnWrite(prepared,previous,marker);
    if (beforeCommit) {
      assertScheduledCommitDue(msg.timestamp);
      if (!isMessageWithinRetention(msg))
        throw new Error("Scheduled message expired before local commit");
    }
    await dxdb.messages.put(previous
      ? {...safe,status:advanceDeliveryStatus(previous.status,msg.status)}
      : safe);
  });
}

/**
 * One transactional erase for chat clear, expiry and individual deletion.
 * Preserve shared attachments referenced by other messages. Keep the tiny
 * deletion tombstones so old Tor deliveries and restores cannot resurrect
 * user-removed messages.
 */
async function eraseLocalMessages(
  shouldRemove: (message: StoredMessage) => boolean,
  forceTombstoneIds: readonly string[] = [],
): Promise<number> {
  // Validate outside the write transaction, before mutating the database.
  for (const id of forceTombstoneIds) deletedMessageKey(id);
  const orphaned = await dxdb.transaction("rw", [
    dxdb.messages, dxdb.outbox, dxdb.lifecycle, dxdb.blobs, dxdb.partial_chunks,
  ], async () => {
    // Read with a cursor rather than loading the entire message history,
    // including plaintext and large media metadata, into WebView memory.
    // Tombstoned IDs remain authoritative even if the row is absent.
    const forceIds = new Set(forceTombstoneIds);
    const removedIds: string[] = [];
    const removedFiles: (string | null)[] = [];
    const retainedFiles = new Set<string>();
    await dxdb.messages.each((message) => {
      const fileId = messageMediaFileId(message);
      if (forceIds.has(message.id) || shouldRemove(message)) {
        removedIds.push(message.id);
        removedFiles.push(fileId);
      } else if (fileId) {
        retainedFiles.add(fileId);
      }
    });
    const ids = [...new Set([...removedIds, ...forceTombstoneIds])];
    if (!ids.length) return { count: 0, fileIds: [] as string[] };
    const orphanedFiles = unreferencedFileIds(removedFiles, retainedFiles);
    const now = Date.now();
    for (const id of ids) {
      await dxdb.lifecycle.put({
        key: deletedMessageKey(id), chatKey: LOCAL_DELETED_CHAT_KEY,
        messageId: id, data: { deleted: true, deletedAt: now }, updatedAt: now,
      });
    }
    // Handle long chats in bounded groups while keeping ONE write transaction,
    // so all deletion markers, message bodies, sealed frames and attachments
    // commit or abort together.
    for (const batch of boundedRecordBatches(ids)) {
      await dxdb.messages.bulkDelete(batch);
      await dxdb.outbox.bulkDelete(batch);
      const related = await dxdb.lifecycle.where("messageId").anyOf(batch)
        .filter((row) => !isIndependentLifecycleRecord(row)).toArray();
      const reactionEvents = queuedReactionEventIds(related);
      for (const events of boundedRecordBatches(reactionEvents))
        await dxdb.outbox.bulkDelete(events);
      for (const keys of boundedRecordBatches(related.map((row) => row.key)))
        await dxdb.lifecycle.bulkDelete(keys);
    }
    for (const batch of boundedRecordBatches(orphanedFiles)) {
      await dxdb.blobs.bulkDelete(batch);
      await dxdb.partial_chunks.where("fileId").anyOf(batch).delete();
    }
    return { count: removedIds.length, fileIds: orphanedFiles };
  });
  // Only committed deletion/expiry markers revoke posted notifications.
  // A forced tombstone may exist even when its message row was absent.
  if(orphaned.count>0 || forceTombstoneIds.length>0)publishPrivacyChange();
  if (orphaned.fileIds.length) {
    // Import lazily outside the Dexie transaction; revoke previews already
    // resolved into this WebView's memory.
    const { revokeStoredMediaUrls } = await import("./media-store");
    revokeStoredMediaUrls(orphaned.fileIds);
  }
  return orphaned.count;
}

/**
 * "Delete for me" keeps the tiny message shell for a placeholder but erases
 * text, caption, edit history, queued ciphertext and orphaned attachment data.
 * Local history protection blocks REMOTE edits, never this local deletion.
 */
export async function redactMessageForMe(
  selfId: string, peerId: string, messageId: string,
): Promise<void> {
  if (!selfId || !peerId) throw new Error("Missing local message participants");
  const { chatKey } = await import("./sync/message-lifecycle");
  const key = chatKey(selfId, peerId) + "::" + messageId.replace(/\//g, "_");
  const deletedKey = deletedMessageKey(messageId);
  const removedFiles = await dxdb.transaction("rw", [
    dxdb.messages, dxdb.lifecycle, dxdb.outbox, dxdb.blobs, dxdb.partial_chunks,
  ], async () => {
    const message = await dxdb.messages.get(messageId);
    if (!mayRedactLocalMessageForChat(message, selfId, peerId))
      throw new Error("Message belongs to another conversation");
    const previous = await dxdb.lifecycle.get(key);
    // Count references in the cursor; do not allocate every other chat row
    // when deleting one message from a long conversation.
    const fileId = message ? messageMediaFileId(message) : null;
    const shared = fileId ? await dxdb.messages.filter((row) =>
      row.id !== messageId && messageMediaFileId(row) === fileId
    ).count() > 0 : false;
    const unused = fileId && !shared ? [fileId] : [];
    const now = Date.now();
    if (message) await dxdb.messages.put(redactLocalMessage(message));
    await dxdb.lifecycle.put({
      key, chatKey: chatKey(selfId, peerId), messageId: messageId.replace(/\//g, "_"),
      data: deletedLifecycleShell(previous?.data, messageId, selfId, now),
      updatedAt: now,
    });
    await dxdb.lifecycle.put({
      key: deletedKey, chatKey: LOCAL_DELETED_CHAT_KEY, messageId,
      data: { deleted: true, deletedAt: now }, updatedAt: now,
    });
    await dxdb.outbox.delete(messageId);
    // Delete-for-me is terminal: remove old per-message reactions and any
    // unshipped sealed reaction frames so later reconnection cannot replay
    // the user's reaction to a message they deliberately erased.
    const reactions = await dxdb.lifecycle.where("messageId").equals(messageId)
      .filter((row) => row.chatKey.startsWith("reaction::")).toArray();
    const outboundIds = queuedReactionEventIds(reactions);
    if (outboundIds.length) await dxdb.outbox.bulkDelete(outboundIds);
    if (reactions.length) await dxdb.lifecycle.bulkDelete(reactions.map((row) => row.key));
    if (unused.length) {
      await dxdb.blobs.bulkDelete(unused);
      await dxdb.partial_chunks.where("fileId").anyOf(unused).delete();
    }
    return unused;
  });
  publishPrivacyChange();
  if (removedFiles.length) {
    const { revokeStoredMediaUrls } = await import("./media-store");
    revokeStoredMediaUrls(removedFiles);
  }
}

export async function deleteLocalMessage(id: string): Promise<void> {
  // A user can delete a message before its delayed Tor delivery is persisted.
  // Always write the deletion tombstone and cancel its encrypted outbox entry
  // atomically, even when no message record exists yet.
  await eraseLocalMessages((m) => m.id === id, [id]);
}

export async function purgeExpiredLocalMessages(): Promise<number> {
  const now = Date.now();
  // Only candidate keys and authenticated ciphertext snapshots are held;
  // never decrypt the whole history or await crypto in a write transaction.
  const candidates=await dxdb.messages.filter(row=>
    hasProtectedMessageBody(row)&&hasExpiredMessage(row.deleteAt,now)).primaryKeys();
  const protectedIds=new Set(candidates);
  const verified=new Map<string,StoredMessage>();
  let incomplete=false;
  for(const batch of boundedRecordBatches(candidates,8)){
    const rows=await dxdb.messages.bulkGet(batch);
    await Promise.all(rows.map(async(row,index)=>{
      if(!row)return;
      if(!hasProtectedMessageBody(row)){incomplete=true;return;}
      if(!hasExpiredMessage(row.deleteAt,now))return;
      try{await openMessageBody(row);verified.set(batch[index],row);}
      catch{incomplete=true;}
    }));
  }
  const count=await eraseLocalMessages(row=>{
    if(!hasExpiredMessage(row.deleteAt,now))return false;
    const allowed=matchesAuthenticatedExpiry(row,verified.get(row.id),protectedIds.has(row.id));
    if(!allowed)incomplete=true;
    return allowed;
  });
  // Healthy rows commit independently of corrupt protected candidates.
  // Do not claim a complete expiry sweep at the backup release boundary.
  if(incomplete)throw new Error("Protected expiry verification incomplete; remaining records preserved");
  return count;
}

export async function clearMessagesForChat(peer: string): Promise<void> {
  await eraseLocalMessages((m) => m.from === peer || m.to === peer);
}

export async function getMessagesForChat(peer: string): Promise<P2PMessage[]> {
  const now = Date.now();
  // Indexed from/to queries avoid scanning unrelated chats on every opening.
  // Keep one read transaction so a new message cannot slip between scans.
  const [sent, received] = await dxdb.transaction("r", dxdb.messages, () =>
    Promise.all([
      dxdb.messages.where("to").equals(peer).toArray(),
      dxdb.messages.where("from").equals(peer).toArray(),
    ]),
  );
  const result: StoredMessage[] = [];
  let migrated = 0;
  const readLive = (id: string) => dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
    if (hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(id)))) return undefined;
    return dxdb.messages.get(id);
  });
  for (const row of mergeConversationRows(sent, received, now)) {
    let current = await readLive(row.id);
    if (!current || !isMessageWithinRetention(current) ||
        current.from !== row.from || current.to !== row.to || current.timestamp !== row.timestamp) continue;
    if (migrated < 16 && needsMessageBodyMigration(current)) {
      const snapshot = current;
      const prepared = await prepareMessageBody(snapshot);
      if (hasProtectedMessageBody(prepared)) {
        migrated++;
        current = await dxdb.transaction("rw", [dxdb.messages, dxdb.lifecycle], async () => {
          const live = await dxdb.messages.get(snapshot.id);
          const deleted = hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(snapshot.id)));
          const next = migratedMessageBody(snapshot, prepared, live, deleted);
          if (next) { await dxdb.messages.put(next); return next; }
          return deleted ? undefined : live;
        });
      }
    }
    if (!current || !isMessageWithinRetention(current) ||
        current.from !== row.from || current.to !== row.to || current.timestamp !== row.timestamp) continue;
    if (hasProtectedMessageBody(current)) {
      const snapshot = current;
      const opened = await openMessageBody(snapshot);
      const latest = await readLive(snapshot.id);
      if (!latest || !sameMessageBody(snapshot, latest) || !isMessageWithinRetention(latest)) continue;
      current = useAuthenticatedBody(latest, snapshot, opened);
    }
    result.push(current);
  }
  return result.filter(row => isMessageWithinRetention(row)) as unknown as P2PMessage[];
}

/** Reject a damaged legacy source instead of silently marking it migrated
 * and clearing the only remaining copy. Previously invalid IDs were skipped.
 * Do not impose recent network message schemas on old offline chat records.
 */
export function validateLegacyMigrationMessage(
  value: unknown, key: IDBValidKey,
): value is P2PMessage {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      typeof key !== "string") return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && row.id === key &&
    row.id.length > 0 && row.id.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(row.id) &&
    typeof row.from === "string" && row.from.length > 0 &&
    typeof row.to === "string" && row.to.length > 0 &&
    typeof row.text === "string" &&
    Number.isSafeInteger(row.timestamp) && (row.timestamp as number) >= 0;
}

/** One-time move of messages from the legacy key-value DB into Dexie. */
export async function migrateLegacyMessages(): Promise<void> {
  const migrated = await dbGetStrict<boolean>("settings", "messages-migrated-to-dexie");
  if (!migrated) {
    // Keyset migration: never allocate one giant legacy getAll() array.
    // Every 128-message batch commits to Dexie before the next is read. A
    // crash before the final marker retries safely without overwriting more
    // recent Dexie read receipts, consumed flags, or deletion tombstones.
    let afterKey: IDBValidKey | undefined;
    while (true) {
      const batch = await dbReadBatchStrict<P2PMessage>("messages", afterKey);
      if (!batch.length) break;
      for (const item of batch) {
        if (!validateLegacyMigrationMessage(item.value, item.key))
          throw new Error("Invalid legacy message: original history was preserved");
      }
      const prepared = new Map<string, StoredMessage>();
      for (const { value } of batch)
        prepared.set(value.id, await prepareMessageBody(value as unknown as StoredMessage));
      await dxdb.transaction("rw", [dxdb.messages, dxdb.lifecycle], async () => {
        for (const { value: msg } of batch) {
          if (await dxdb.messages.get(msg.id)) continue;
          if (hasStoredDeletedMessageMarker(
            await dxdb.lifecycle.get(deletedMessageKey(msg.id)),
          )) continue;
          const fileId = messageMediaFileId(msg);
          const revoked = new Set<string>();
          if (fileId) {
            const key = consumedMediaKey(fileId);
            if (hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(key)))
              revoked.add(key);
          }
          await dxdb.messages.add(
            sanitizeRestoredOneTimeMessage(prepared.get(msg.id)!, revoked),
          );
        }
      });
      afterKey = batch[batch.length - 1].key;
    }
    // Commit the migration marker BEFORE destroying the old records.
    // A failure here leaves the legacy store for a safe idempotent retry.
    await dbPutStrict("settings", "messages-migrated-to-dexie", true);
  }
  // Older releases set the marker but never wiped the original plaintext,
  // leaving recoverable copies even after "delete for me". Always retry the
  // cleanup after a crash; no current chat reads from this legacy table.
  await dbClearStrict("messages");
}

// ─── Chat metadata (display name → Dexie contacts) ───────────

export async function saveChatMeta(meta: ChatMeta): Promise<void> {
  // Chat metadata is user-visible state, not an optional debug cache.
  // A failed IndexedDB transaction must not be reported as a saved contact.
  await saveStoredChatMeta(meta);
  if (isValidOnion(meta.friendId))
    await upsertContact(meta.friendId, meta.friendName, "chat-summary");
}

/** Safe for concurrent chat updates; no stale read/save snapshot. */
export async function mutateChatMeta(
  friendId: string, transform: (prior: ChatMeta | undefined) => ChatMeta | undefined,
): Promise<ChatMeta | undefined> {
  const updated = await mutateStoredChatMeta(friendId, transform);
  if (updated && isValidOnion(friendId))
    await upsertContact(friendId, updated.friendName, "chat-summary");
  return updated;
}

async function readSummarySource(peer: string, id: unknown): Promise<ReturnType<typeof summarySourceState>> {
  if (!isSummaryMessageId(id)) return "unavailable";
  return authenticateSummarySource(() => dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
    const row = await dxdb.messages.get(id);
    const deleted = await dxdb.lifecycle.get(deletedMessageKey(id));
    const fileId = messageMediaFileId(row);
    const consumed = fileId ? await dxdb.lifecycle.get(consumedMediaKey(fileId)) : undefined;
    return {row, state: summarySourceState(peer, id, row, deleted, consumed)};
  }));
}

export async function recordIncomingChatSummary(input: IncomingChatSummary): Promise<void> {
  const state = await readSummarySource(input.friendId, input.messageId);
  if (state === "unavailable") return;
  await mutateChatMeta(input.friendId, (current) =>
    mergeIncomingChatSummary(current, { ...input, text: safeSummaryText(input.text, state) }));
}

export async function recordOutgoingChatSummary(input: OutgoingChatSummary): Promise<void> {
  const state = await readSummarySource(input.friendId, input.messageId);
  if (state === "unavailable") return;
  await mutateChatMeta(input.friendId, (current) =>
    mergeOutgoingChatSummary(current, { ...input, text: safeSummaryText(input.text, state) }));
}

/** Recovery of an already committed scheduled Tor message. Unlike a new
 * contact action, this only updates the protected preview cache. The
 * authoritative history and removal markers remain the final read guard. */
export async function recordScheduledChatSummary(
  input: OutgoingChatSummary, active: () => boolean,
): Promise<void> {
  if (!active() || (!isCanonicalFriendOnion(input.friendId) && !isLocalSupportPeer(input.friendId))) return;
  const state = await readSummarySource(input.friendId, input.messageId);
  if (state !== "visible" || !active() ||
      hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(input.friendId)))) return;
  if (!active()) return;
  await mutateStoredChatMeta(input.friendId, current =>
    active() ? mergeRecoveredScheduledSummary(current, input) : undefined);
}

/** A summary lives in a separate legacy DB. Revalidate it against the
 * authoritative message/tombstone before exposing a cached private preview.
 * CAS repairs the cached text without replacing newer summaries. A failed
 * storage read hides the preview for this read only, not a destructive write. */
async function guardStoredChatSummary(meta: ChatMeta): Promise<ChatMeta> {
  if (!meta.lastMessage) return meta;
  let safeText: string;
  try {
    safeText = safeSummaryText(meta.lastMessage, await readSummarySource(meta.friendId, meta.lastMessageId));
  } catch {
    return { ...meta, lastMessage: "" };
  }
  if (safeText === meta.lastMessage) return meta;
  try {
    await mutateStoredChatMeta(meta.friendId, current => repairSummaryPreview(current, meta, safeText));
  } catch {
    console.warn("[p2p] chat preview cleanup deferred");
  }
  return { ...meta, lastMessage: safeText };
}

export async function getChatMeta(friendId: string): Promise<ChatMeta | undefined> {
  const meta = await readStoredChatMeta(friendId);
  return meta ? guardStoredChatSummary(meta) : undefined;
}

export async function getAllChatMetas(): Promise<ChatMeta[]> {
  const metas = await readAllStoredChatMetas();
  const result: ChatMeta[] = [];
  for (let offset = 0; offset < metas.length; offset += 8)
    result.push(...await Promise.all(metas.slice(offset, offset + 8).map(guardStoredChatSummary)));
  return result;
}

// ─── Listener API ────────────────────────────────────────────

export function onP2PMessage(cb: (msg: P2PMessage) => void | Promise<void>): () => void {
  messageListeners.add(cb);
  return () => void messageListeners.delete(cb);
}

export function onConnectionChange(cb: (peer: string, connected: boolean) => void): () => void {
  return onionOnConnectionChange(cb);
}

/** 'sent' = remote socket accepted; 'delivered' = verified DELIVERED_ACK. */
export function onDeliveryUpdate(
  cb: (messageId: string, state: "sent" | "delivered") => void,
): () => void {
  return onionOnDelivery(cb);
}

export function isConnectedTo(peer: string): boolean {
  return onionIsConnectedTo(peer);
}
