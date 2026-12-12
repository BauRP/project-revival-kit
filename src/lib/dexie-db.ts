// Dexie.js local database — the only persistent store for the Trivo P2P stack.
// Every peer is keyed by its full `.onion` address.
//   - contacts  : onion → local display name + last seen
//   - messages  : chat messages (single source of truth for message state)
//   - outbox    : sealed (ciphertext-only) frames awaiting a DELIVERED_ACK
//   - inbox_raw : sealed inbound frames not yet committed to `messages`
//   - blobs     : binary payloads keyed by fileId
//   - lifecycle : per-chat edit/delete/pin mirror

import Dexie, { type Table } from "dexie";
import { LocalMaintenanceGate } from "./local-maintenance-gate";
import { consumedMediaKey, consumedMediaFileIds, hasConsumedMediaReference, isConsumedMediaRecord, isProtectedByConsumedTombstone, sanitizeRestoredOneTimeMessage, hasStoredConsumedMediaMarker, isCanonicalConsumedMediaRow } from "./one-time-policy";
import { validateBackupStructure } from "./backup-validation";
import { stripSessionMediaUrl } from "./backup-media-policy";
import { lifecycleRowsForRestore, lifecycleRowsToPurgeForDeletedMessages, isIrreversiblePrivacyMarker, backupHistoryParentIds } from "./backup-merge-policy";
import { queuedReactionEventIds } from "./reaction-deletion-policy";
import { isPortableReactionNamespace, normalizePortableReaction, portableReactionHasLiveParent, portableReactionHistory } from "./portable-reaction-policy";
import { assertPortableBackupFits } from "./backup-budget";
import { assertExportSnapshotSafe } from "./backup-snapshot-policy";
import { sanitizePortableExportPrivacy, withExpiredBackupMarkers, withConsumedBackupMarkers, filterPrivateBackupOutbox } from "./backup-export-privacy";
import { decodePortableHistory } from "./backup-protected-history";
import { prepareMessageBody, hasProtectedMessageBody, needsProtectedBodyUpgrade, protectedBodyMigrationCost, prepareProtectedBodyUpgrade, AttachmentParentProofs, openMessageBody, matchesRestoredReactionParent } from "./protected-message-body";
import { isMessageWithinRetention } from "./message-retention";
import { needsMessageBodyMigration, migratedMessageBody, migratedProtectedBody, needsEditMigration, migratedEdit, authenticateHistoryMigrationParent, sameHistoryMigrationParent, editMigrationParentMatches, mayExposeLifecycleSnapshot } from "./history-body-migration-policy";
import { encodeStoredPortableMedia, decodePortableMedia } from "./backup-media-codec";
import { deletedMessageKey, isDeletedMessageRecord, LOCAL_DELETED_CHAT_KEY, unreferencedFileIds, messageMediaFileId, boundedRecordBatches, matchesReceivedAttachmentMetadata, hasStoredDeletedMessageMarker, isCanonicalDeletedMarkerRow } from "./message-deletion-policy";
import { canEvictUnreferencedMedia, isMatchingReceivedCache, verifiedBlobSize, canRepairReceivedCache, needsReceivedCacheRepair, mediaCacheAccounting } from "./media-cache-policy";
import { platform } from "./platform";
import { isProtectedBlobRow, sealCompletedBlob, openCompletedBlob, sameProtectedBlobGeneration, createCompletedBlobReader, newBlobGeneration, ProtectedBlobAuthenticationError, sameReadableBlobSnapshot } from "./protected-blob-format";
import { selectRestoreMedia, prepareRestoredMedia, sameClaimedLegacyBlob, type MediaReference } from "./protected-blob-migration";
import { sealDexieContact, openDexieContact, hasProtectedDexieContactName, sameStoredContact, type StoredContactRecord } from "./dexie-contact-protection";
import { removedContactKey, isRemovedContactMarker, hasStoredContactRevocation, createRemovedContactMarker, REMOVED_CONTACT_CHAT_KEY } from "./contact-removal-policy";
import { isValidOnion } from "./onion-id";
import { mayCreateContact, hasProfileSharingMembership, publishContactMembershipChange, type ContactMembershipOrigin } from "./contact-membership-policy";
import { publishPrivacyChange, publishOutboundPermissionChange, publishRestoredHistoryProtection } from "./privacy-change-signal";
import { remoteProfileDataKey, openRemoteProfile, sealRemoteProfile, looksLikeSealedRemoteProfile } from "./protected-remote-profile";
import { validateSharedProfile, canPublishProfileToPeer } from "./profile-wire";
import { prepareEditPatch, openStoredEdit, hasProtectedEdit, mergeStoredEdit } from "./protected-edit-text";
import { prepareStoredReaction, needsReactionProtection, sameReactionSnapshot, hasProtectedReaction } from "./protected-reaction";

export interface ContactRecord {
  onion: string;
  displayName?: string;
  lastSeen?: number;
  addedAt: number;
}

export type OutboxKind =
  | "text_message"
  | "friend_request"
  | "friend_request_status"
  | "message_status"
  | "message_lifecycle"
  | "message_reaction"
  | "history_protection"
  | "profile_update";

export interface OutboxRecord {
  /** Payload id — identical to the message id for text messages. */
  id: string;
  peer: string;
  kind: OutboxKind;
  /** Local-only version for coalescing profile updates; not part of wire format. */
  profileRevision?: number;
  /** Local-only identity of the protection choice for retry validation. */
  historyProtectionRevision?: number;
  historyProtectionEnabled?: boolean;
  /** Sealed frame JSON (ciphertext only). */
  frame: string;
  /** pending = never shipped, sent = reached remote socket, failed = last attempt failed. */
  status: "pending" | "sent" | "failed";
  attempts: number;
  nextAttemptAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface InboxRawRecord {
  id: string;
  raw: string;
  receivedAt: number;
}

export interface StoredMessage {
  id: string;
  from: string;
  to: string;
  text: string;
  timestamp: number;
  status: "pending" | "sent" | "delivered" | "read";
  [key: string]: unknown;
}

export interface BlobRecord {
  fileId: string;
  mimeType: string;
  name: string;
  size: number;
  data: Blob;
  storedAt: number;
  /**
   * Only verified received-cache files may be evicted. Locally uploaded or
   * old pre-origin-tag records may be the user's sole surviving copy.
   */
  origin?: "local" | "received";
  /** Android authenticated binary envelope; absent on legacy and web rows. */
  encrypted?: 1;
  storageId?: string;
  /** Temporary optimistic claim for crash-safe conversion of legacy binary. */
  legacyMigrationToken?: string;
}

export interface LifecycleRecord {
  key: string;
  chatKey: string;
  messageId: string;
  data: Record<string, unknown>;
  updatedAt: number;
}

/** Persistent incomplete chunks. Data is private app storage; cleanup on completion. */
export interface PartialBlobChunkRecord {
  key: string;
  fileId: string;
  from: string;
  index: number;
  totalChunks: number;
  name: string;
  mimeType: string;
  digest: string;
  data: Blob;
  /** Android AES-GCM sealed fragment; old records omit these fields. */
  encrypted?: 1;
  plaintextSize?: number;
  updatedAt: number;
}

class TrivoDexie extends Dexie {
  contacts!: Table<StoredContactRecord, string>;
  messages!: Table<StoredMessage, string>;
  outbox!: Table<OutboxRecord, string>;
  inbox_raw!: Table<InboxRawRecord, string>;
  blobs!: Table<BlobRecord, string>;
  lifecycle!: Table<LifecycleRecord, string>;
  partial_chunks!: Table<PartialBlobChunkRecord, string>;

  constructor() {
    super("trivo-p2p");
    this.version(3).stores({
      contacts: "&userId, updatedAt, lastSeen, onionAddress",
      pending_messages: "&id, targetUserId, status, createdAt",
      blobs: "&fileId, storedAt, size",
      lifecycle: "&key, chatKey, messageId, updatedAt",
    });
    // v4 drops the userId-keyed directory and the plaintext pending queue.
    this.version(4).stores({ contacts: null, pending_messages: null });
    // v5 re-creates contacts keyed by onion and adds the transactional tables.
    this.version(5).stores({
      contacts: "&onion, lastSeen",
      messages: "&id, from, to, timestamp",
      outbox: "&id, peer, status, nextAttemptAt, createdAt",
      inbox_raw: "&id, receivedAt",
      blobs: "&fileId, storedAt, size",
      lifecycle: "&key, chatKey, messageId, updatedAt",
    });
    // v6 adds incomplete media chunks without touching existing user records.
    this.version(6).stores({
      partial_chunks: "&key, fileId, from, updatedAt",
    });
  }
}

export const dxdb = new TrivoDexie();

// ─── Contacts (onion → display name) ──────────────────────────

/** Resolve the Android Keystore data key only after Dexie has initialized.
 * The inventory imports dxdb to find lost-key ciphertext, so a dynamic import
 * avoids importing this module cyclically at initialization time.
 */
async function dexieContactKey(): Promise<CryptoKey | null> {
  if (platform() !== "android") return null;
  const { acquireLocalDataKey } = await import("./protected-record-inventory");
  return acquireLocalDataKey();
}

/**
 * Migrate only the exact legacy version read, or retry with the winning row.
 * Encrypt outside IndexedDB; compare and put inside ONE Dexie transaction.
 */
async function updateContact(
  onion: string,
  change: (prior: ContactRecord | undefined) => ContactRecord,
  origin: ContactMembershipOrigin = "explicit",
): Promise<ContactRecord | undefined> {
  let key: CryptoKey | null | undefined;
  for (let attempt = 0; attempt < 6; attempt++) {
    const original = await dxdb.contacts.get(onion);
    if (!mayCreateContact(origin, original !== undefined)) return undefined;
    // Unknown chat senders must never trigger a Keystore unlock or bootstrap.
    if (key === undefined) key = await dexieContactKey();
    const opened = original
      ? (key ? await openDexieContact(key, original) : original as ContactRecord)
      : undefined;
    const next = change(opened);
    if (next.onion !== onion) throw new Error("Contact identity changed during update");
    const stored = key ? await sealDexieContact(key, next) : next;
    // Authentication before attempting a permanent ciphertext write.
    if (key) await openDexieContact(key, stored);
    let conflict = false;
    let revoked = false;
    await dxdb.transaction("rw", [dxdb.contacts, dxdb.lifecycle], async () => {
      if (isValidOnion(onion) && hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(onion)))) {
        revoked = true;
        return;
      }
      const latest = await dxdb.contacts.get(onion);
      if (!sameStoredContact(latest, original)) {
        conflict = true;
        return;
      }
      await dxdb.contacts.put(stored);
    });
    if (revoked) return undefined;
    if (!conflict) {
      // Only a newly committed explicit membership wakes profile/reaction
      // recovery. Chat summaries, last-seen and migrations cannot grant it.
      if(!original && origin==="explicit" && isValidOnion(onion)){
        publishContactMembershipChange(onion,true);
        publishOutboundPermissionChange();
      }
      return next;
    }
  }
  throw new Error("Dexie contact changed during protected migration");
}

export async function upsertContact(
  onion: string, displayName?: string,
  origin: ContactMembershipOrigin = "chat-summary",
): Promise<void> {
  if (!onion) return;
  await updateContact(onion, (prior) => ({
    onion,
    displayName: displayName ?? prior?.displayName,
    lastSeen: prior?.lastSeen,
    addedAt: prior?.addedAt ?? Date.now(),
  }), origin);
}

/** Durable privacy boundary: mark friend removed BEFORE legacy UI cleanup. */
export async function removePeerContact(onion: string): Promise<void> {
  if (!isValidOnion(onion)) return;
  await dxdb.transaction("rw", [dxdb.contacts, dxdb.lifecycle, dxdb.outbox], async () => {
    await dxdb.lifecycle.put(createRemovedContactMarker(onion, Date.now()));
    await dxdb.contacts.delete(onion);
    // No old sealed avatar/name updates may be delivered after revocation.
    await dxdb.outbox.where("peer").equals(onion)
      .filter((row) => row.kind === "profile_update").delete();
  });
  publishContactMembershipChange(onion,false);
  publishPrivacyChange();
}

/** Re-sharing a profile requires an explicit new add/accept action. */
export async function allowPeerContactAfterUserAction(onion: string): Promise<void> {
  if (!isValidOnion(onion)) return;
  await dxdb.transaction("rw", [dxdb.lifecycle], async () => {
    await dxdb.lifecycle.delete(removedContactKey(onion));
  });
}

export async function setContactLastSeen(onion: string, ts: number = Date.now()): Promise<void> {
  if (!onion) return;
  // A signed incoming frame proves the sender owns that .onion, NOT that
  // the user accepted them as a contact. Unknown senders must never acquire
  // contact privileges merely by pinging the transport.
  if (!Number.isSafeInteger(ts) || ts < 0) throw new Error("Invalid contact timestamp");
  await dxdb.contacts.where("onion").equals(onion).modify((contact) => {
    if (contact.lastSeen === undefined || ts > contact.lastSeen)
      contact.lastSeen = ts;
  });
}

/** Use inside a transaction containing contacts and lifecycle, including the
 * durable outbox transaction. Missing membership is not consent to publish.
 */
export async function hasActiveProfileContact(peer: string): Promise<boolean> {
  if (!canPublishProfileToPeer(peer)) return false;
  return dxdb.transaction("r", [dxdb.contacts, dxdb.lifecycle], async () => {
    const [contact, revoked] = await Promise.all([
      dxdb.contacts.get(peer), dxdb.lifecycle.get(removedContactKey(peer)),
    ]);
    return hasProfileSharingMembership(peer, contact, revoked);
  });
}

/** Only keys are required for broadcasting our profile; do not unlock or
 * migrate every contact's private name, or hold their encrypted rows in RAM.
 * Recheck individual membership when actually queuing each event.
 */
export async function getProfileSharingPeers(): Promise<string[]> {
  return dxdb.transaction("r", [dxdb.contacts, dxdb.lifecycle], async () => {
    const keys = await dxdb.contacts.toCollection().primaryKeys();
    const peers: string[] = [];
    for (let i = 0; i < keys.length; i += 128) {
      const batch = keys.slice(i, i + 128).filter(canPublishProfileToPeer);
      const markers = await dxdb.lifecycle.bulkGet(batch.map(removedContactKey));
      batch.forEach((peer, index) => {
        if (!hasStoredContactRevocation(markers[index])) peers.push(peer);
      });
    }
    return peers;
  });
}

/** Read all contacts and, on Android, migrate legacy cleartext names safely. */
export async function getAllContacts(): Promise<ContactRecord[]> {
  const stored = await dxdb.transaction("r", [dxdb.contacts, dxdb.lifecycle], async () => {
    const contacts = await dxdb.contacts.toArray();
    const candidates = contacts.filter((row) => isValidOnion(row.onion));
    const tombstones = candidates.length
      ? await dxdb.lifecycle.bulkGet(candidates.map((row) => removedContactKey(row.onion)))
      : [];
    const revoked = new Set(candidates.filter((_, i) =>
      hasStoredContactRevocation(tombstones[i])).map((row) => row.onion));
    return contacts.filter((row) => !revoked.has(row.onion));
  });
  if (!stored.length) return [];
  const key = await dexieContactKey();
  if (!key) {
    // Do not display ciphertext as a blank friend after importing a store
    // from Android into an unsupported browser preview.
    if (stored.some(hasProtectedDexieContactName))
      throw new Error("Encrypted contacts require the Android Keystore");
    return stored;
  }
  const result: ContactRecord[] = [];
  // Bounded migration; another WebView can modify lastSeen or name meanwhile.
  for (let i = 0; i < stored.length; i += 8) {
    const batch = await Promise.all(stored.slice(i, i + 8).map(async (row) => {
      if (hasProtectedDexieContactName(row) || row.displayName === undefined)
        return openDexieContact(key, row);
      // The row can change after the snapshot. Re-read and only replace the
      // current value inside the same transaction. Never discard newer data.
      return updateContact(row.onion, (prior) => {
        if (!prior) throw new Error("Contact vanished during encrypted migration");
        return prior;
      }, "chat-summary");
    }));
    for (const contact of batch) if (contact) result.push(contact);
  }
  return result;
}

export async function getContactLastSeen(onion: string): Promise<number | null> {
  const rec = await dxdb.contacts.get(onion);
  return rec?.lastSeen ?? null;
}

// ─── Blob store ───────────────────────────────────────────────

async function prepareCompletedBlob(
  row: BlobRecord, active: () => boolean = () => true,
): Promise<BlobRecord> {
  if (!active()) throw new Error("Attachment preparation cancelled");
  const key = await dexieContactKey();
  if (!active()) throw new Error("Attachment preparation cancelled");
  return key ? sealCompletedBlob(key, row, active) : row;
}
async function revealCompletedBlob(
  row: BlobRecord, active: () => boolean = () => true,
): Promise<BlobRecord> {
  return openCompletedBlob(isProtectedBlobRow(row) ? await dexieContactKey() : null, row, active);
}

export async function putBlob(
  fileId: string,
  data: Blob,
  name: string,
  mimeType: string,
  active: () => boolean = () => true,
): Promise<void> {
  const prepared = await prepareCompletedBlob({
    fileId, mimeType: mimeType || data.type || "application/octet-stream",
    name: name || `file-${fileId}`, size: data.size, data,
    storedAt: Date.now(), origin: "local",
  }, active);
  // Recheck revocation AFTER crypto, in the same transaction as the write.
  await dxdb.transaction("rw", [dxdb.lifecycle, dxdb.blobs], async () => {
    if (hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(consumedMediaKey(fileId))))
      throw new Error("One-time attachment already viewed");
    if (!active()) throw new Error("Attachment preparation cancelled");
    await dxdb.blobs.put(prepared);
  });
  // Opportunistic cache enforcement (non-blocking, errors swallowed).
  void enforceMediaCacheLimit().catch(() => undefined);
}

/**
 * Commit received Tor media only while a non-deleted message from that
 * authenticated peer still references it. This check shares one IndexedDB
 * transaction with the write: a deletion cannot race between the check and
 * the write and silently recreate an already removed attachment.
 */
export async function putReceivedBlob(
  fileId: string, data: Blob, name: string, mimeType: string,
  sender: string, recipient: string, active:()=>boolean=()=>true,
): Promise<boolean> {
  if (!active()) return false;
  const incomingMeta = {
    name: name || `file-${fileId}`,
    mimeType: mimeType || data.type || "application/octet-stream", size: data.size,
  };
  const proofs = new AttachmentParentProofs();
  const candidates = await dxdb.transaction("r", [dxdb.messages, dxdb.lifecycle], async () => {
    if (hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(sender))) ||
        hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(consumedMediaKey(fileId)))) return [];
    const rows = await dxdb.messages.where("from").equals(sender)
      .filter(msg => (msg.oneTimeConsumed===undefined || msg.oneTimeConsumed===false) &&
        matchesReceivedAttachmentMetadata(msg,sender,recipient,fileId,name,mimeType,data.size)).toArray();
    const live: StoredMessage[] = [];
    for (const row of rows)
      if (!hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(row.id)))) live.push(row);
    return live;
  });
  let authorized = false;
  for (const candidate of candidates) {
    if (!active()) return false;
    if (await proofs.authenticate(candidate)) { authorized = true; break; }
  }
  if (!authorized || !active()) return false;
  const prior = await dxdb.blobs.get(fileId);
  // Do not treat a same-length encrypted frame as authenticated merely
  // because it passed a structural check. Verify the duplicate outside tx.
  const priorMatching = !!prior && isMatchingReceivedCache(prior, incomingMeta);
  let failedAuthentication=false;
  if (prior && priorMatching && isProtectedBlobRow(prior)) {
    const reader = createCompletedBlobReader(await dexieContactKey(), prior);
    try {
      if (prior.size === 0) await reader.read(0, 0);
      for (let start = 0; start < prior.size; start += 1024 * 1024) {
        if (!active()) return false;
        const verified = await reader.read(start, Math.min(prior.size, start + 1024 * 1024));
        verified.fill(0);
      }
    } catch(error) {
      if (!(error instanceof ProtectedBlobAuthenticationError)) throw error;
      failedAuthentication=true;
    } finally { reader.close(); }
  }
  if (!active()) return false;
  const prepared = priorMatching && !failedAuthentication ? undefined : await prepareCompletedBlob({
    fileId, ...incomingMeta, data, storedAt: Date.now(), origin: "received",
  }, active);
  if (!active()) return false;
  let repaired = false;
  const saved = await dxdb.transaction("rw",
    [dxdb.messages, dxdb.lifecycle, dxdb.blobs], async () => {
      if (!active() || hasStoredContactRevocation(await dxdb.lifecycle.get(removedContactKey(sender))) ||
          hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(consumedMediaKey(fileId))))
        return false;
      // Stop at the first metadata-matching signed parent message rather
      // than materializing an entire peer's chat (including long text and
      // media objects) for each received attachment.
      const parents = await dxdb.messages.where("from").equals(sender)
        .filter((msg) => (msg.oneTimeConsumed===undefined || msg.oneTimeConsumed===false) &&
          matchesReceivedAttachmentMetadata(msg, sender, recipient, fileId, name, mimeType, data.size,
        )).toArray();
      // Multiple messages can reference the same attachment. An earlier
      // locally deleted reference must not prevent the live reference from
      // accepting its signed media. Only matching parents are materialized.
      for (const parent of parents) {
        if (!proofs.matches(parent) ||
            hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(parent.id))))
          continue;
        const existing = await dxdb.blobs.get(fileId);
        if (!active()) return false;
        if (existing) {
          // Signed peer media must never overwrite the user's local upload
          // (or an older unknown-origin blob). Duplicate received frames
          // may reuse only the same previously validated metadata.
          if (isMatchingReceivedCache(existing, incomingMeta)) {
            if (!isProtectedBlobRow(existing)) return true;
            if (!prior || !sameProtectedBlobGeneration(prior,existing)) return false;
            if (!failedAuthentication) return true;
            // Only replace the exact failed received generation, with
            // independently authenticated incoming data and live parent.
            if (!prepared || !active()) return false;
            await dxdb.blobs.put(prepared);
            repaired=true;
            return true;
          }
          if (!prepared || !canRepairReceivedCache(existing, incomingMeta, data)) return false;
          // Parent metadata and consumed/deleted tombstones were verified
          // inside this SAME transaction. Repair only the damaged received
          // binary, never a local upload, healthy file or unrelated identity.
          await dxdb.blobs.put(prepared);
          repaired = true;
          return true;
        }
        if (!prepared) return false;
        await dxdb.blobs.add(prepared);
        return true;
      }
      return false;
    });
  if (repaired) {
    // A previous preview URL may still point to the damaged Blob. Invalidate
    // it only after the replacement commits, never on rejected transfers.
    // A best-effort preview side-effect must not report a durable media
    // commit as failed after the record has already been persisted.
    try {
      const { revokeRepairedMediaPreview } = await import("./media-store");
      revokeRepairedMediaPreview(fileId);
    } catch (error) {
      console.warn("[media] repaired attachment preview cleanup unavailable", error);
    }
  }
  if (saved) void enforceMediaCacheLimit().catch(() => undefined);
  return saved;
}

async function readAvailableStoredBlob(fileId: string): Promise<BlobRecord | undefined> {
  // Read the revocation marker and file from one database snapshot. Older
  // cached attachments must not be served after a one-time view.
  return dxdb.transaction("r", [dxdb.lifecycle, dxdb.blobs], async () => {
    if (hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(consumedMediaKey(fileId))))
      return undefined;
    const row = await dxdb.blobs.get(fileId);
    if (row && needsReceivedCacheRepair(row)) return undefined;
    if (row) verifiedBlobSize(row);
    return row;
  });
}

export interface ReadableBlobSnapshot {
  record: BlobRecord;
  stored: BlobRecord;
}
export async function isCurrentBlobSnapshot(stored: BlobRecord): Promise<boolean> {
  const current = await readAvailableStoredBlob(stored.fileId);
  return sameReadableBlobSnapshot(stored, current);
}
export async function getBlobWithSnapshot(
  fileId: string, active: () => boolean = () => true,
): Promise<ReadableBlobSnapshot | undefined> {
  if (!active()) throw new Error("Attachment read cancelled");
  const stored = await readAvailableStoredBlob(fileId);
  if (!active()) throw new Error("Attachment read cancelled");
  if (!stored) return undefined;
  let opened: BlobRecord;
  try { opened = await revealCompletedBlob(stored, active); }
  catch (error) {
    if (!active()) throw new Error("Attachment read cancelled");
    // Keep damaged received data until an authenticated replacement commits.
    if (stored.origin === "received" && error instanceof ProtectedBlobAuthenticationError)
      return undefined;
    throw error;
  }
  const current = await isCurrentBlobSnapshot(stored);
  if (!active()) throw new Error("Attachment read cancelled");
  return current ? { record: opened, stored } : undefined;
}
export async function getBlob(fileId: string): Promise<BlobRecord | undefined> {
  return (await getBlobWithSnapshot(fileId))?.record;
}

/** Metadata-only lookup for transfer negotiation; actual reads authenticate
 * ciphertext and recheck the generation after any slow crypto operation.
 */
export async function getBlobTransferSize(fileId: string): Promise<number | undefined> {
  return (await readAvailableStoredBlob(fileId))?.size;
}
export async function getBlobTransferSource(fileId: string) {
  const stored = await readAvailableStoredBlob(fileId);
  if (!stored) return undefined;
  const protectedRow = isProtectedBlobRow(stored);
  const reader = createCompletedBlobReader(protectedRow ? await dexieContactKey() : null, stored);
  let closed = false;
  return {
    name: stored.name, mimeType: stored.mimeType, size: stored.size,
    async read(start: number, end: number): Promise<Uint8Array | undefined> {
      if (closed) return undefined;
      const bytes = await reader.read(start, end);
      let accepted = false;
      try {
        const current = await readAvailableStoredBlob(fileId);
        if (closed || !sameReadableBlobSnapshot(stored, current))
          return undefined;
        accepted = true;
        return bytes;
      } finally { if (!accepted) bytes.fill(0); }
    },
    close() { closed = true; reader.close(); },
  };
}

export async function hasBlob(fileId: string): Promise<boolean> {
  return dxdb.transaction("r", [dxdb.lifecycle, dxdb.blobs], async () => {
    if (hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(consumedMediaKey(fileId))))
      return false;
    const row = await dxdb.blobs.get(fileId);
    if (!row) return false;
    if (needsReceivedCacheRepair(row)) return false;
    verifiedBlobSize(row);
    return true;
  });
}

// ─── Lifecycle mirror ─────────────────────────────────────────

export async function putLifecycle(
  chatKey: string,
  messageId: string,
  data: Record<string, unknown>,
): Promise<void> {
  const key = `${chatKey}::${messageId}`;
  const prepared = await prepareEditPatch(key, data);
  await dxdb.lifecycle.put({
    key,
    chatKey,
    messageId,
    data: prepared,
    updatedAt: Date.now(),
  });
}

export async function getLifecycleMap(
  chatKey: string,
): Promise<Record<string, Record<string, unknown>>> {
  // Avoid duplicating every lifecycle row in a temporary array before
  // building the history map. A long chat may have many edits and pins.
  const out: Record<string, Record<string, unknown>> = Object.create(null);
  const rows: LifecycleRecord[] = [];
  await dxdb.lifecycle.where("chatKey").equals(chatKey).each((row) => {
    if (typeof row.messageId !== "string" || !row.messageId ||
        row.messageId.length > 128 ||
        /[\u0000-\u001f\u007f]/.test(row.messageId) ||
        !row.data || typeof row.data !== "object" || Array.isArray(row.data) ||
        row.key !== `${chatKey}::${row.messageId}`) return;
    rows.push(row);
  });
  // Crypto outside IndexedDB. Lazily upgrade a bounded number of legacy
  // edits; do not replace a concurrent pin/edit/deletion.
  let upgrades = 0;
  for (const row of rows) {
    const deleted = await dxdb.lifecycle.get(deletedMessageKey(row.messageId));
    if (hasStoredDeletedMessageMarker(deleted) || row.data.deletedForEveryone === true ||
        (Array.isArray(row.data.deletedFor) && row.data.deletedFor.length > 0)) {
      out[row.messageId] = mergeStoredEdit(row.data, { isEdited: false });
      continue;
    }
    // Authenticate the actual parent, not merely the lifecycle's index.
    // A valid encrypted edit must not become a cross-chat or orphan preview.
    let parent:StoredMessage|undefined;
    let opened:LifecycleRecord;
    try{
      parent=await authenticateHistoryMigrationParent(await dxdb.messages.get(row.messageId),row.messageId);
      if(!editMigrationParentMatches(row,parent))continue;
      opened=await openStoredEdit(row);
    }catch{console.warn("[vault] lifecycle read authentication failed");continue;}
    let viewSnapshot=row;
    if (platform() === "android" && upgrades < 8 && !hasProtectedEdit(row.data) &&
        row.data.isEdited === true && typeof row.data.editedText === "string") {
      upgrades++;
      try {
        const prepared=await prepareEditPatch(row.key,{isEdited:true,editedText:row.data.editedText});
        const migrated=await dxdb.transaction("rw",[dxdb.lifecycle,dxdb.messages],async()=>{
          const current=await dxdb.lifecycle.get(row.key);
          const latest=await dxdb.messages.get(row.messageId);
          const deleted=await dxdb.lifecycle.get(deletedMessageKey(row.messageId));
          if(!mayExposeLifecycleSnapshot(row,current,parent,latest,deleted))return undefined;
          const next=migratedEdit(row,prepared,current,latest,false);
          if(next)await dxdb.lifecycle.put(next);
          return next;
        });
        if(migrated)viewSnapshot=migrated;
      }catch{
        // Preserve the original legacy row; background migration may retry.
        console.warn("[vault] lazy edit migration deferred");
      }
    }
    // Read all current authority in one snapshot after crypto. A changed
    // edit, expired parent or new tombstone cannot publish the old text.
    const allowed=await dxdb.transaction("r",[dxdb.lifecycle,dxdb.messages],async()=>{
      const [current,latest,marker]=await Promise.all([
        dxdb.lifecycle.get(row.key),dxdb.messages.get(row.messageId),
        dxdb.lifecycle.get(deletedMessageKey(row.messageId))]);
      return mayExposeLifecycleSnapshot(viewSnapshot,current,parent,latest,marker);
    });
    if(allowed)out[row.messageId]=opened.data;
  }
  return out;
}

// ─── Smart media cache cleanup (3 GB ceiling) ────────────────

/** Hard ceiling: 3 GiB of stored media triggers truncation. */
export const MEDIA_CACHE_LIMIT_BYTES = 3 * 1024 * 1024 * 1024;

export async function getTotalBlobBytes(): Promise<number> {
  let total = 0;
  await dxdb.blobs.each((row) => {
    total += verifiedBlobSize(row);
  });
  return total;
}

/**
 * If stored media reaches the cache ceiling, reclaim oldest unreferenced
 * files until below the limit. Never evict a file still used by a message.
 * Returns the number of deleted files; if every blob is referenced the cache
 * may remain above the limit to avoid destructive data loss.
 */
export async function enforceMediaCacheLimit(
  limitBytes: number = MEDIA_CACHE_LIMIT_BYTES,
): Promise<number> {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 1)
    throw new Error("Invalid media cache limit");
  // A message can be attached between checking references and deleting a
  // previously unreferenced Blob. Both the reference snapshot and the delete
  // MUST share one IndexedDB transaction to prevent accidental data loss.
  return dxdb.transaction("rw", [dxdb.messages, dxdb.blobs], async () => {
    let total = 0;
    const referenced = new Set<string>();
    await dxdb.messages.each((message) => {
      const media = message.media as { fileId?: string } | undefined;
      if (typeof media?.fileId === "string") referenced.add(media.fileId);
    });
    await dxdb.blobs.each((record) => {
      total += mediaCacheAccounting(record).bytes;
    });
    if (total < limitBytes) return 0;

    const now = Date.now();
    const victims: string[] = [];
    let freed = 0;
    // Don't allocate all media payloads in a separate JS array. A cursor
    // exposes only one Blob at a time; collect small identifiers for deletion.
    await dxdb.blobs.orderBy("storedAt").each((record) => {
      if (total - freed < limitBytes ||
          !canEvictUnreferencedMedia(record, referenced, now)) return;
      const accounting = mediaCacheAccounting(record);
      if (!accounting.eligible) return;
      victims.push(record.fileId);
      freed += accounting.bytes;
    });
    if (victims.length) await dxdb.blobs.bulkDelete(victims);
    return victims.length;
  });
}

/**
 * An upload can be cancelled AFTER its durable Blob commit. Another task
 * could already have attached its fileId to a message. Removing that file
 * without checking references would corrupt a sent message. Serialize the
 * cancellation check with all message writes.
 */
export async function discardUnreferencedUpload(fileId: string): Promise<boolean> {
  if (!fileId) throw new Error("Missing uploaded file ID");
  return dxdb.transaction("rw", [dxdb.messages, dxdb.blobs], async () => {
    const references = await dxdb.messages.filter((message) => {
      const media = message.media as { fileId?: unknown } | undefined;
      return media?.fileId === fileId;
    }).count();
    if (references > 0) return false;
    await dxdb.blobs.delete(fileId);
    return true;
  });
}

let legacyBlobCursor: string | undefined;
let legacyBlobMigration: Promise<void> | null = null;
let mediaMonitorEpoch = 0;

/** Claim an exact legacy row, encrypt outside the transaction, then replace
 * it atomically only if no normal writer or deletion has won in the meantime.
 * A crash leaves the original Blob with a harmless claim, retried next sweep.
 */
async function migrateLegacyCompletedBlob(fileId: string, epoch: number): Promise<void> {
  if (platform() !== "android" || epoch !== mediaMonitorEpoch) return;
  const token = newBlobGeneration();
  const claimed = await dxdb.transaction("rw", [dxdb.blobs, dxdb.lifecycle], async () => {
    if (epoch !== mediaMonitorEpoch ||
        hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(consumedMediaKey(fileId)))) return undefined;
    const row = await dxdb.blobs.get(fileId);
    if (!row || isProtectedBlobRow(row)) return undefined;
    verifiedBlobSize(row);
    const next = { ...row, legacyMigrationToken: token };
    await dxdb.blobs.put(next);
    return next;
  });
  if (!claimed || epoch !== mediaMonitorEpoch) return;
  const prepared = await prepareCompletedBlob(claimed, () => epoch === mediaMonitorEpoch);
  if (!isProtectedBlobRow(prepared)) throw new Error("Legacy attachment encryption unavailable");
  await dxdb.transaction("rw", [dxdb.blobs, dxdb.lifecycle], async () => {
    if (epoch !== mediaMonitorEpoch ||
        hasStoredConsumedMediaMarker(await dxdb.lifecycle.get(consumedMediaKey(fileId)))) return;
    const latest = await dxdb.blobs.get(fileId);
    if (sameClaimedLegacyBlob(claimed, latest)) await dxdb.blobs.put(prepared);
  });
}

function migrateLegacyCompletedBlobs(): Promise<void> {
  if (platform() !== "android") return Promise.resolve();
  if (legacyBlobMigration) return legacyBlobMigration;
  const epoch = mediaMonitorEpoch;
  const work = (async () => {
    const keys = await (legacyBlobCursor === undefined
      ? dxdb.blobs.orderBy("fileId")
      : dxdb.blobs.where("fileId").above(legacyBlobCursor)).limit(128).primaryKeys();
    let converted = 0, bytes = 0;
    for (const fileId of keys) {
      if (epoch !== mediaMonitorEpoch) return;
      const row = await dxdb.blobs.get(fileId);
      if (row && !isProtectedBlobRow(row)) {
        if (converted >= 8 || (converted > 0 && bytes + row.size > 64 * 1024 * 1024)) return;
        try {
          await migrateLegacyCompletedBlob(fileId, epoch);
        } catch {
          // Original bytes stay committed. Retry the failed row on the next
          // full sweep without printing names, IDs or private content.
          console.warn("[vault] legacy attachment migration deferred");
        }
        converted++;
        bytes += row.size;
      }
      if (epoch !== mediaMonitorEpoch) return;
      legacyBlobCursor = fileId;
    }
    if (keys.length < 128) legacyBlobCursor = undefined;
  })();
  legacyBlobMigration = work;
  void work.finally(() => {
    if (legacyBlobMigration === work) legacyBlobMigration = null;
  }).catch(() => undefined);
  return work;
}

// A bounded, resumable sweep protects unopened chats too. No full-table
// plaintext snapshot and no crypto inside IndexedDB transactions.
let historyBodyCursor: string | undefined;
let historyEditCursor: string | undefined;
let historyReactionCursor: string | undefined;
let historyMigrationRunning = false;
let historyMigrationTimer: ReturnType<typeof setInterval> | null = null;
let stopHistoryResume: (()=>void)|null=null;

async function migratePrivateHistoryBatch(): Promise<void> {
  if (platform() !== "android" || historyMigrationRunning) return;
  historyMigrationRunning = true;
  const epoch = mediaMonitorEpoch;
  const active = () => epoch === mediaMonitorEpoch;
  try {
    // Invalid legacy bodies are retained for recovery but cannot stall the
    // cursor or prevent independent valid rows from being encrypted.
    const messageKeys = await (historyBodyCursor === undefined
      ? dxdb.messages.orderBy("id")
      : dxdb.messages.where("id").above(historyBodyCursor)).limit(128).primaryKeys();
    let converted = 0;
    let codeUnits = 0;
    for (const id of messageKeys) {
      if (!active()) return;
      const row = await dxdb.messages.get(id);
      if (row && (needsMessageBodyMigration(row) ||
          (isMessageWithinRetention(row) && needsProtectedBodyUpgrade(row)))) {
        const upgrade=needsProtectedBodyUpgrade(row);
        const size = upgrade ? protectedBodyMigrationCost(row) :
          row.text.length + (typeof row.caption === "string" ? row.caption.length : 0);
        if (converted >= 16 || (converted > 0 && codeUnits + size > 256_000)) break;
        try {
          const prepared = upgrade ? await prepareProtectedBodyUpgrade(row) : await prepareMessageBody(row);
          if (prepared) await dxdb.transaction("rw", [dxdb.messages, dxdb.lifecycle], async () => {
            const current = await dxdb.messages.get(id);
            const deleted = hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(id)));
            if (!active()) return;
            const next = upgrade ? migratedProtectedBody(row,prepared,current,deleted) :
              migratedMessageBody(row, prepared, current, deleted);
            if (next) await dxdb.messages.put(next);
          });
        } catch {
          // Keep original bytes on key/format/storage failure; retry next sweep.
          console.warn("[vault] message migration deferred");
        }
        converted++;
        codeUnits += size;
      }
      if (!active()) return;
      historyBodyCursor = id;
    }
    if (messageKeys.length === 0 || (messageKeys.length < 128 &&
        historyBodyCursor === messageKeys[messageKeys.length - 1])) historyBodyCursor = undefined;

    const editKeys = await (historyEditCursor === undefined
      ? dxdb.lifecycle.orderBy("key")
      : dxdb.lifecycle.where("key").above(historyEditCursor)).limit(128).primaryKeys();
    converted = 0;
    codeUnits = 0;
    for (const id of editKeys) {
      if (!active()) return;
      const row = await dxdb.lifecycle.get(id);
      if (row && needsEditMigration(row)) {
        const size = (row.data.editedText as string).length;
        if (converted >= 8 || (converted > 0 && codeUnits + size > 256_000)) break;
        try {
          const snapshot=await authenticateHistoryMigrationParent(await dxdb.messages.get(row.messageId),row.messageId);
          if(snapshot && editMigrationParentMatches(row,snapshot) && active()){
          const prepared = await prepareEditPatch(row.key, {
            isEdited: true, editedText: row.data.editedText,
          });
          await dxdb.transaction("rw", [dxdb.messages, dxdb.lifecycle], async () => {
            const current = await dxdb.lifecycle.get(id);
            const parent = await dxdb.messages.get(row.messageId);
            const deleted = hasStoredDeletedMessageMarker(
              await dxdb.lifecycle.get(deletedMessageKey(row.messageId)),
            );
            if (!active() || !sameHistoryMigrationParent(snapshot,parent,row.messageId)) return;
            const next = migratedEdit(row, prepared, current, parent, deleted);
            if (next) await dxdb.lifecycle.put(next);
          });
          }
        } catch {
          console.warn("[vault] edit migration deferred");
        }
        converted++;
        codeUnits += size;
      }
      if (!active()) return;
      historyEditCursor = id;
    }
    if (editKeys.length === 0 || (editKeys.length < 128 &&
        historyEditCursor === editKeys[editKeys.length - 1])) historyEditCursor = undefined;
    const reactionKeys = await (historyReactionCursor === undefined
      ? dxdb.lifecycle.orderBy("key")
      : dxdb.lifecycle.where("key").above(historyReactionCursor)).limit(128).primaryKeys();
    converted = 0;
    for (const id of reactionKeys) {
      if (!active()) return;
      const row = await dxdb.lifecycle.get(id);
      if (row && needsReactionProtection(row)) {
        if (converted >= 16) break;
        try {
          const snapshot=await authenticateHistoryMigrationParent(await dxdb.messages.get(row.messageId),row.messageId);
          if(snapshot && portableReactionHasLiveParent(row,snapshot,false) && active()){
          const prepared = await prepareStoredReaction(row);
          await dxdb.transaction("rw",[dxdb.messages,dxdb.lifecycle],async()=>{
            const current = await dxdb.lifecycle.get(id);
            const parent = await dxdb.messages.get(row.messageId);
            const deleted = hasStoredDeletedMessageMarker(await dxdb.lifecycle.get(deletedMessageKey(row.messageId)));
            if (active() && hasProtectedReaction(prepared) && sameReactionSnapshot(current,row) &&
                sameHistoryMigrationParent(snapshot,parent,row.messageId) &&
                portableReactionHasLiveParent(row,parent,deleted)) await dxdb.lifecycle.put(prepared);
          });
          }
        } catch { console.warn("[vault] reaction migration deferred"); }
        converted++;
      }
      if (!active()) return;
      historyReactionCursor = id;
    }
    if (!reactionKeys.length || (reactionKeys.length < 128 &&
        historyReactionCursor === reactionKeys[reactionKeys.length-1])) historyReactionCursor = undefined;
  } finally {
    historyMigrationRunning = false;
  }
}

let cacheMonitorTimer: ReturnType<typeof setInterval> | null = null;
const maintenanceGate = new LocalMaintenanceGate();

/** Start a background watchdog that re-checks the cache every 5 minutes. */
export function startMediaCacheMonitor(intervalMs: number = 5 * 60 * 1000): void {
  if (cacheMonitorTimer || maintenanceGate.isClosed) return;
  const migrateMedia = () => {
    void maintenanceGate.run("media", migrateLegacyCompletedBlobs)
      .catch(() => console.warn("[vault] media migration unavailable"));
  };
  if (platform() === "android") {
    const sweep = () => {
      void maintenanceGate.run("history", migratePrivateHistoryBatch)
        .catch(() => console.warn("[vault] history migration unavailable"));
    };
    sweep();
    historyMigrationTimer = setInterval(sweep, 15_000);
    if(typeof document!=="undefined" && typeof window!=="undefined"){
      const wake=()=>{if(!document.hidden)sweep();};
      document.addEventListener("visibilitychange",wake);
      window.addEventListener("pageshow",wake);
      stopHistoryResume=()=>{
        document.removeEventListener("visibilitychange",wake);
        window.removeEventListener("pageshow",wake);
      };
    }
  }
  migrateMedia();
  cacheMonitorTimer = setInterval(() => {
    void maintenanceGate.run("cache", enforceMediaCacheLimit).catch(() => undefined);
    migrateMedia();
  }, intervalMs);
}

export function stopMediaCacheMonitor(): void {
  mediaMonitorEpoch++;
  legacyBlobCursor = undefined;
  historyBodyCursor = undefined;
  historyEditCursor = undefined;
  historyReactionCursor = undefined;
  if (historyMigrationTimer) clearInterval(historyMigrationTimer);
  historyMigrationTimer = null;
  stopHistoryResume?.();stopHistoryResume=null;
  if (cacheMonitorTimer) {
    clearInterval(cacheMonitorTimer);
    cacheMonitorTimer = null;
  }
}

/** Do not delete DB/Keystore while a monitor still owns a migration or
 * cache transaction. The closed admission is permanent until app reload. */
export async function stopLocalMaintenanceForWipe(): Promise<void> {
  stopMediaCacheMonitor();
  await maintenanceGate.closeAndWait();
}

// ─── Backup / restore dumps ──────────────────────────────────

export interface DexieDump {
  schemaVersion: 3;
  createdAt: number;
  contacts: ContactRecord[];
  messages: StoredMessage[];
  outbox: OutboxRecord[];
  lifecycle: LifecycleRecord[];
  /** Blobs are base64-encoded so the dump can live as a single JSON string. */
  blobs: Array<Omit<BlobRecord, "data" | "encrypted" | "storageId" | "legacyMigrationToken"> & { dataB64: string }>;
}

// Preserve the existing portable archive schema while bounding the amount
// of binary media copied into WebView memory per encoding/decoding operation.

/**
 * The current JSON-based portable format cannot encode gigabyte blobs.
 * Estimate a conservative bound before loading or base64-encoding them.
 */
async function assertExportPreflight(): Promise<void> {
  const [contacts, messages, outbox, lifecycle, blobs] = await Promise.all([
    dxdb.contacts.count(), dxdb.messages.count(), dxdb.outbox.count(),
    dxdb.lifecycle.count(), dxdb.blobs.count(),
  ]);
  const records = contacts + messages + outbox + lifecycle + blobs;
  let mediaBytes = 0;
  let textCodeUnits = 0;
  const check = () => assertPortableBackupFits({ mediaBytes, textCodeUnits, records });
  check();
  // Stop the cursor at the first overflow rather than scanning the rest of
  // a database which cannot fit into the supported portable format.
  await dxdb.blobs.each((r) => { mediaBytes += r.data.size; check(); });
  await dxdb.messages.each((r) => {
    textCodeUnits += hasProtectedMessageBody(r) ? JSON.stringify(r.sealedMessageBody).length : (r.text?.length || 0);
    check();
  });
}

export async function exportDexieDump(): Promise<DexieDump> {
  // A portable archive must represent ONE committed database state. Reading
  // each table outside a transaction may mix a deleted message with its
  // previously live attachment, or miss a newly added privacy tombstone.
  // Capture references to all five tables in one read-only Dexie snapshot.
  // The expensive Blob->Base64 work remains OUTSIDE the transaction.
  const { contacts: storedContacts, messages, outbox, lifecycle, blobs } = await dxdb.transaction(
    "r", [dxdb.contacts, dxdb.messages, dxdb.outbox, dxdb.lifecycle, dxdb.blobs],
    async () => {
      // Budget and materialization use the same committed snapshot.
      await assertExportPreflight();
      const [contacts, messages, outbox, lifecycle, blobs] = await Promise.all([
        dxdb.contacts.toArray(),
        dxdb.messages.toArray(),
        dxdb.outbox.toArray(),
        dxdb.lifecycle.toArray(),
        dxdb.blobs.toArray(),
      ]);
      return { contacts, messages, outbox, lifecycle, blobs };
    },
  );
  // Backup remains portable: decrypted contact names are exported inside
  // the existing password-encrypted archive; device-only ciphertext cannot
  // be restored on a different Android Keystore.
  const contactKey = storedContacts.some(hasProtectedDexieContactName)
    ? await dexieContactKey() : null;
  if (storedContacts.some(hasProtectedDexieContactName) && !contactKey)
    throw new Error("Cannot export encrypted contacts without Android key");
  const contacts: ContactRecord[] = [];
  for (const row of storedContacts) {
    contacts.push(contactKey
      ? await openDexieContact(contactKey, row)
      : row);
  }
  // Remove Android device-bound encryption from the password-encrypted,
  // portable V3 backup; a new phone has a different Keystore key.
  const portableHistory = await decodePortableHistory(messages, lifecycle,
    async () => contactKey ?? await dexieContactKey());
  const protectedProfilesExist = portableHistory.lifecycle.some((row) =>
    row.chatKey === "remote-profile" && looksLikeSealedRemoteProfile(row.data));
  const remoteKey = protectedProfilesExist ? (contactKey ?? await remoteProfileDataKey()) : null;
  if (protectedProfilesExist && !remoteKey)
    throw new Error("Cannot export encrypted remote profiles without Keystore");
  const portableLifecycle: LifecycleRecord[] = [];
  for (const row of portableHistory.lifecycle) {
    if (row.chatKey !== "remote-profile") {
      portableLifecycle.push(row);
      continue;
    }
    if (row.key !== `profile::${row.messageId}`)
      throw new Error("Remote profile backup identity mismatch");
    const profile = await openRemoteProfile(remoteKey, row.messageId, row.data);
    if (profile.updatedAt !== row.updatedAt)
      throw new Error("Remote profile backup revision mismatch");
    portableLifecycle.push({ ...row, data: { ...profile } });
  }
  // A consumed one-time file may still have a stale Blob if the app was
  // killed between consumption and cleanup. Never put those private bytes
  // in a NEW portable archive; keep the irreversible tombstone and strip its
  // old message preview. Inputs come from the same consistent DB snapshot.
  const safe = sanitizePortableExportPrivacy(portableHistory.messages, portableLifecycle, blobs);
  const safeOutbox = filterPrivateBackupOutbox(outbox, portableLifecycle, safe.lifecycle);
  safe.lifecycle = portableReactionHistory(safe.lifecycle, safe.messages);
  // Recheck real committed Blob lengths and all textual metadata before
  // creating the extra Base64/JSON copies in the backup envelope.
  assertExportSnapshotSafe({
    contacts, messages: safe.messages, outbox: safeOutbox, lifecycle: safe.lifecycle, blobs: safe.blobs,
  }, true);
  // Avoid starting a separate multi-megabyte ArrayBuffer conversion for
  // every attachment at once. Sequential encoding limits peak native and
  // WebView memory while preserving the exact V3 portable archive format.
  const blobsEncoded: DexieDump["blobs"] = [];
  for (const b of safe.blobs) {
    blobsEncoded.push({
      fileId: b.fileId,
      mimeType: b.mimeType,
      name: b.name,
      size: b.size,
      storedAt: b.storedAt,
      dataB64: await encodeStoredPortableMedia(b,isProtectedBlobRow(b) ? await dexieContactKey() : null),
    });
  }
  return {
    schemaVersion: 3,
    createdAt: Date.now(),
    contacts,
    messages: safe.messages,
    outbox: safeOutbox,
    lifecycle: safe.lifecycle,
    blobs: blobsEncoded,
  };
}

/** Predict media eligibility from one local read snapshot without copying
 * the existing binary bodies. The final write transaction repeats the
 * original deletion/consumption logic; a stale prediction cannot authorize.
 */
async function prepareAndroidRestoreMedia(dump: DexieDump,verify?:()=>Promise<void>): Promise<Map<string, BlobRecord> | null> {
  if (!dump.blobs.length || platform() !== "android") return null;
  const selected = await dxdb.transaction("r", [dxdb.blobs, dxdb.lifecycle, dxdb.messages], async () => {
    const local: MediaReference[] = [];
    await dxdb.messages.each(m => { local.push({ id: m.id, fileId: messageMediaFileId(m) }); });
    const archive = dump.messages.map(m => ({ id: m.id, fileId: messageMediaFileId(m) }));
    const marked = withExpiredBackupMarkers(dump.messages, dump.lifecycle, Date.now());
    const deleted = new Set(marked.filter(isCanonicalDeletedMarkerRow).map(m => m.messageId));
    const consumed = new Set(marked.filter(isCanonicalConsumedMediaRow).map(m => m.key));
    const [localDeleted, localConsumed, existing] = await Promise.all([
      dxdb.lifecycle.where("chatKey").equals(LOCAL_DELETED_CHAT_KEY).toArray(),
      dxdb.lifecycle.where("chatKey").equals("consumed-media").toArray(),
      dxdb.blobs.toCollection().primaryKeys(),
    ]);
    for (const m of localDeleted.filter(isCanonicalDeletedMarkerRow)) deleted.add(m.messageId);
    for (const m of localConsumed.filter(isCanonicalConsumedMediaRow)) consumed.add(m.key);
    // Also check actual primary keys, including damaged marker payloads.
    const ids = [...new Set([...archive, ...local].map(m => m.id))];
    for (const batch of boundedRecordBatches(ids)) {
      const rows = await dxdb.lifecycle.bulkGet(batch.map(deletedMessageKey));
      batch.forEach((id, i) => { if (hasStoredDeletedMessageMarker(rows[i])) deleted.add(id); });
    }
    for (const batch of boundedRecordBatches(dump.blobs.map(b => b.fileId))) {
      const rows = await dxdb.lifecycle.bulkGet(batch.map(consumedMediaKey));
      batch.forEach((id, i) => { if (hasStoredConsumedMediaMarker(rows[i])) consumed.add(consumedMediaKey(id)); });
    }
    return selectRestoreMedia(archive, local, deleted, consumed, new Set(existing), dump.blobs);
  });
  if (!selected.size) return new Map();
  if(verify)await verify();
  const key = await dexieContactKey();
  if (!key) throw new Error("Android restore attachment key unavailable");
  return prepareRestoredMedia(dump.blobs, selected, key,verify);
}

export async function importDexieDump(dump: DexieDump,verify?:()=>Promise<void>): Promise<void> {
  validateBackupStructure(dump);
  if(verify)await verify();
  // Normalize old consumed flags BEFORE allocating recovered media or
  // opening the restore transaction. The synthesized canonical markers
  // are committed with the same irreversible merge as existing markers.
  dump = {...dump,lifecycle:withConsumedBackupMarkers(dump.messages,dump.lifecycle,Date.now())};
  const preparedMedia = await prepareAndroidRestoreMedia(dump,verify);
  const importedMessages: StoredMessage[] = [];
  for (let i=0;i<dump.messages.length;i++){
    if(verify&&i%32===0)await verify();
    importedMessages.push(await prepareMessageBody(stripSessionMediaUrl(dump.messages[i])));
  }
  // Prepare authenticated ciphertext BEFORE the write transaction; async
  // WebCrypto inside IndexedDB would allow the transaction to auto-close.
  // Browser backup/preview retains the original legacy plaintext representation.
  const contactKey = dump.contacts.length ? await dexieContactKey() : null;
  const importedContacts: StoredContactRecord[] = [];
  for (let i = 0; i < dump.contacts.length; i += 8) {
    if(verify)await verify();
    const rows = await Promise.all(dump.contacts.slice(i, i + 8).map(async (row) => {
      const stored = contactKey ? await sealDexieContact(contactKey, row) : row;
      if (contactKey) await openDexieContact(contactKey, stored);
      return stored;
    }));
    importedContacts.push(...rows);
  }
  // Encrypt portable remote profiles under THIS Android device before
  // starting the Dexie write transaction. No WebCrypto inside Dexie.
  const needsRemoteKey = dump.lifecycle.some((row) => row.chatKey === "remote-profile");
  const remoteKey = needsRemoteKey ? (contactKey ?? await remoteProfileDataKey()) : null;
  const importedLifecycle: LifecycleRecord[] = [];
  for (let i = 0; i < dump.lifecycle.length; i += 8) {
    if(verify)await verify();
    const batch = await Promise.all(dump.lifecycle.slice(i, i + 8).map(async (row) => {
      if (isPortableReactionNamespace(row)) return prepareStoredReaction(normalizePortableReaction(row));
      if (row.chatKey !== "remote-profile") {
        if (typeof row.data.editedText !== "string") return row;
        if (row.data.deletedForEveryone === true ||
            (Array.isArray(row.data.deletedFor) && row.data.deletedFor.length > 0) || row.data.isEdited !== true)
          return { ...row, data: mergeStoredEdit(row.data, { isEdited: false }) };
        return { ...row, data: await prepareEditPatch(row.key, row.data) };
      }
      if (row.key !== `profile::${row.messageId}`)
        throw new Error("Restored remote profile identity mismatch");
      const profile = validateSharedProfile(row.data, row.messageId);
      if (!profile) throw new Error("Invalid restored remote profile");
      if (!remoteKey) return { ...row, data: { ...profile } };
      const sealed = await sealRemoteProfile(remoteKey, profile);
      await openRemoteProfile(remoteKey, row.messageId, sealed);
      return { ...row, data: { ...sealed } };
    }));
    importedLifecycle.push(...batch);
  }
  // Authenticate existing reaction parents outside the merge transaction.
  // Archive parents have already been validated and round-trip sealed by
  // prepareMessageBody. Never substitute an archive parent for a live row.
  const reactionParentIds=new Set(importedLifecycle.filter(isPortableReactionNamespace).map(row=>row.messageId));
  const reactionParentProofs=new Map<string,StoredMessage>();
  for(const batch of boundedRecordBatches([...reactionParentIds],8)){
    if(verify)await verify();
    const parents=await dxdb.messages.bulkGet(batch);
    await Promise.all(parents.map(async row=>{
      if(!row)return;
      try{
        await openMessageBody(row);
        reactionParentProofs.set(row.id,row);
      }catch{/* A needed but unverified parent will abort the atomic merge. */}
    }));
  }
  // Separate settings and Dexie databases cannot share a write transaction.
  // Revalidate after all costly preparation, immediately before admission.
  if(verify)await verify();
  const restoredEffects = await dxdb.transaction(
    "rw",
    [dxdb.contacts, dxdb.messages, dxdb.outbox, dxdb.lifecycle, dxdb.blobs, dxdb.partial_chunks],
    async () => {
      // Non-destructive restore: current conversations, contacts and attachments
      // must never be erased just because an older backup was imported.
      // The local consumed-media tombstone is authoritative. An older backup
      // must never restore one-time files or their message previews.
      const currentTombstones = await dxdb.lifecycle.where("chatKey").equals("consumed-media").toArray();
      const restoredTombstones = (dump.lifecycle || []).filter((row) =>
        row?.chatKey === "consumed-media" && isConsumedMediaRecord(row.data) &&
        row.key === consumedMediaKey(row.messageId));
      const revoked = new Set([
        ...currentTombstones.filter(isCanonicalConsumedMediaRow).map((row) => row.key),
        ...restoredTombstones.map((row) => row.key),
      ]);
      // Canonical keys are authoritative even if damaged index fields
      // conceal a marker from the indexed query.
      const candidateMediaIds = new Set(dump.blobs.map(b => b.fileId));
      for (const message of dump.messages) {
        const fileId = messageMediaFileId(message);
        if (fileId) candidateMediaIds.add(fileId);
      }
      for (const batch of boundedRecordBatches([...candidateMediaIds])) {
        const rows = await dxdb.lifecycle.bulkGet(batch.map(consumedMediaKey));
        batch.forEach((id, i) => { if (hasStoredConsumedMediaMarker(rows[i])) revoked.add(consumedMediaKey(id)); });
      }
      // Preserve local removal decisions; a restored older archive must not
      // recreate a contact and silently restart sharing our profile.
      const [currentContactRows, localRemoved] = await Promise.all([
        dxdb.contacts.toArray(),
        dxdb.lifecycle.where("chatKey").equals(REMOVED_CONTACT_CHAT_KEY).toArray(),
      ]);
      const localIds = new Set(currentContactRows.map((c) => c.onion));
      const localAddedAt = new Map(currentContactRows.map((c) => [c.onion, c.addedAt]));
      // Check canonical primary keys as well as the index: an interrupted or
      // corrupted tombstone must never silently re-enable profile sharing.
      const candidateOnions = [...new Set([...currentContactRows, ...importedContacts]
        .map((row) => row.onion).filter(isValidOnion))];
      const possibleMarkers = candidateOnions.length
        ? await dxdb.lifecycle.bulkGet(candidateOnions.map(removedContactKey))
        : [];
      const revokedContacts = new Set([
        ...localRemoved.filter(isRemovedContactMarker).map((m) => m.messageId),
        ...candidateOnions.filter((_, i) => hasStoredContactRevocation(possibleMarkers[i])),
      ]);
      const restoredRemovalRows = (dump.lifecycle || []).filter((m) =>
        m?.chatKey === REMOVED_CONTACT_CHAT_KEY && isRemovedContactMarker(m));
      const obsoleteRestoredRemovals = new Set(restoredRemovalRows
        .filter((m) => (localAddedAt.get(m.messageId) ?? 0) > m.updatedAt)
        .map((m) => m.key));
      for (const row of restoredRemovalRows) {
        if (!obsoleteRestoredRemovals.has(row.key)) revokedContacts.add(row.messageId);
      }
      const addedContacts=importedContacts.filter(c=>!localIds.has(c.onion)&&!revokedContacts.has(c.onion));
      await dxdb.contacts.bulkPut(addedContacts);
      if (revokedContacts.size) {
        await dxdb.contacts.bulkDelete([...revokedContacts]);
        // A restored deletion also cancels sealed profile updates that were
        // already queued before the restore, in this very same transaction.
        await dxdb.outbox.filter((row) => revokedContacts.has(row.peer) &&
          row.kind === "profile_update").delete();
      }
      const presentIds = new Set(await dxdb.messages.toCollection().primaryKeys());
      const currentDeleted = await dxdb.lifecycle.where("chatKey").equals(LOCAL_DELETED_CHAT_KEY).toArray();
      // Evaluate expiry at commit time, after preparation. Mark the expired
      // backup rows before any message or media can be restored.
      const restoredHistory = withExpiredBackupMarkers(dump.messages, importedLifecycle, Date.now());
      const restoredDeleted = restoredHistory.filter((row) =>
        row?.chatKey === LOCAL_DELETED_CHAT_KEY && isDeletedMessageRecord(row.data) &&
        row.key === deletedMessageKey(row.messageId));
      const deletedIds = new Set([
        ...currentDeleted.filter(isCanonicalDeletedMarkerRow).map((r) => r.messageId),
        ...restoredDeleted.map((r) => r.messageId),
      ]);
      // Lifecycle-only archives may refer to a message already on this device.
      // Canonical deletion keys are authoritative even with a damaged index.
      const parentIds = backupHistoryParentIds(dump.messages, importedLifecycle);
      for (const batch of boundedRecordBatches(parentIds)) {
        const rows = await dxdb.lifecycle.bulkGet(batch.map(deletedMessageKey));
        batch.forEach((id, i) => { if (hasStoredDeletedMessageMarker(rows[i])) deletedIds.add(id); });
      }
      const newMessages=importedMessages.filter((m) =>
        !presentIds.has(m.id) && !deletedIds.has(m.id))
        .map((m) => sanitizeRestoredOneTimeMessage(m, revoked));
      await dxdb.messages.bulkPut(newMessages);
      for(const row of newMessages)
        if(reactionParentIds.has(row.id))reactionParentProofs.set(row.id,row);
      // Do NOT re-activate encrypted frames from an older backup. Those
      // ciphertexts may belong to a deleted identity, and automatically
      // resending them could replay an old message or privacy-sensitive edit.
      // The current live outbox is preserved by this merge operation.
      // Historic unsent frames remain in the encrypted backup for audit only.
      const lifecycleIds = new Set(await dxdb.lifecycle.toCollection().primaryKeys());
      // Restored irreversible tombstones take precedence over older local
      // lifecycle rows with the same key. Otherwise a consumed file could
      // reappear after restart despite being purged during this restore.
      const candidates = lifecycleRowsForRestore(
        restoredHistory.filter((row) => !obsoleteRestoredRemovals.has(row.key)),
        lifecycleIds,
      );
      const ordinaryRows = candidates.filter(row => !isPortableReactionNamespace(row));
      const reactionRows = candidates.filter(isPortableReactionNamespace);
      await dxdb.lifecycle.bulkPut(ordinaryRows);
      // Recheck against the actual merged history, not a parent supplied by
      // the archive. Never import a cross-chat or deleted reaction.
      for (let offset = 0; offset < reactionRows.length; offset += 128) {
        const batch = reactionRows.slice(offset, offset + 128);
        const [parents, markers] = await Promise.all([
          dxdb.messages.bulkGet(batch.map(row => row.messageId)),
          dxdb.lifecycle.bulkGet(batch.map(row => deletedMessageKey(row.messageId))),
        ]);
        const now = Date.now();
        const valid = batch.filter((row, index) => {
          const parent=parents[index];
          if(!portableReactionHasLiveParent(row,parent,markers[index]!==undefined,now))return false;
          if(!matchesRestoredReactionParent(parent,reactionParentProofs.get(row.messageId)))
            throw new Error("Restored reaction parent changed or failed authentication");
          return true;
        });
        if (valid.length) await dxdb.lifecycle.bulkPut(valid);
      }

      // A deleted-message tombstone restored from an older backup is still
      // authoritative against a message already present on this device.
      // The previous importer only filtered NEW backup rows; it could leave
      // an existing plaintext message visible despite a restored deletion.
      // Collect only candidate file IDs. In older restore code this built
      // TWO full copies of the entire surviving chat including private text.
      // Deletion and related reaction cleanup stay in the same transaction.
      const candidateFiles = new Set<string>();
      for (const m of dump.messages || []) {
        if (!deletedIds.has(m.id)) continue;
        const file = messageMediaFileId(m);
        if (file) candidateFiles.add(file);
      }
      for (const batch of boundedRecordBatches([...deletedIds])) {
        const existing = await dxdb.messages.bulkGet(batch);
        for (const message of existing) {
          if (!message) continue;
          const file = messageMediaFileId(message);
          if (file) candidateFiles.add(file);
        }
        await dxdb.messages.bulkDelete(batch);
        await dxdb.outbox.bulkDelete(batch);
        // A restored delete also cancels queued reaction frames and removes
        // obsolete edits; the original tombstones must never be removed.
        const lifecycleRows = await dxdb.lifecycle.where("messageId").anyOf(batch).toArray();
        const stale = lifecycleRowsToPurgeForDeletedMessages(
          lifecycleRows, deletedIds,
        );
        for (const reactionBatch of boundedRecordBatches(queuedReactionEventIds(stale)))
          await dxdb.outbox.bulkDelete(reactionBatch);
        for (const staleBatch of boundedRecordBatches(stale.map((row) => row.key)))
          await dxdb.lifecycle.bulkDelete(staleBatch);
      }
      // Scan only retained file REFERENCES using a cursor, never load every
      // message into JS memory. New and previously stored live messages both
      // protect shared attachments, even after an older archive is merged.
      const retainedFiles = new Set<string>();
      if (candidateFiles.size) await dxdb.messages.each((message) => {
        const file = messageMediaFileId(message);
        if (file && candidateFiles.has(file)) retainedFiles.add(file);
      });
      const deniedBackupMedia = new Set(
        unreferencedFileIds([...candidateFiles], retainedFiles),
      );
      for (const batch of boundedRecordBatches([...deniedBackupMedia])) {
        await dxdb.blobs.bulkDelete(batch);
        await dxdb.partial_chunks.where("fileId").anyOf(batch).delete();
      }
      // Filter BEFORE Base64 decoding. A removed 100 MB attachment should
      // never be recreated in memory merely to discard it after import.
      const existingBlobIds = new Set(await dxdb.blobs.toCollection().primaryKeys());
      // Decode and persist each attachment individually inside the SAME
      // atomic restore transaction. The former array map constructed every
      // recovered Blob at once, multiplying peak WebView memory use and
      // crashing some devices on otherwise valid medium-sized backups.
      for (const b of dump.blobs || []) {
        if (existingBlobIds.has(b.fileId) ||
            deniedBackupMedia.has(b.fileId) ||
            isProtectedByConsumedTombstone(b.fileId, revoked)) continue;
        if (preparedMedia) {
          const prepared = preparedMedia.get(b.fileId);
          // A concurrent change made a skipped file eligible. Roll back the
          // whole restore, not a partial plaintext or missing attachment.
          if (!prepared) throw new Error("Restore media eligibility changed; retry the backup");
          await dxdb.blobs.add(prepared);
        } else {
          await dxdb.blobs.add({
            fileId: b.fileId, mimeType: b.mimeType, name: b.name,
            size: b.size, storedAt: b.storedAt,
            data: decodePortableMedia(b.dataB64, b.mimeType),
          });
        }
      }
      // One-time tombstones win over any previously restored local records.
      // Formerly we scanned every message once PER tombstone, which could
      // stall WebView while restoring many previously consumed attachments.
      // Delete revoked media in bounded batches, then scan messages just once.
      const consumedIds = consumedMediaFileIds(revoked);
      const revokedFiles = [...consumedIds];
      for (let offset = 0; offset < revokedFiles.length; offset += 256) {
        const batch = revokedFiles.slice(offset, offset + 256);
        await dxdb.blobs.bulkDelete(batch);
        await dxdb.partial_chunks.where("fileId").anyOf(batch).delete();
      }
      if (consumedIds.size) {
        await dxdb.messages.filter((message) =>
          hasConsumedMediaReference(message, consumedIds)
        ).modify((message) => {
          message.media = undefined;
          message.oneTimeConsumed = true;
        });
      }
      return {
        revokedPreviewIds:[...new Set([...revokedFiles,...deniedBackupMedia])],
        revokedPeers:[...revokedContacts].filter(isValidOnion),
        addedPeers:addedContacts.map(c=>c.onion).filter(isValidOnion),
        restoredLocalProtection:ordinaryRows.some(row=>row.chatKey==="history-protection-local"),
      };
    },
  );
  // Notify current viewing leases and tray/privacy readers only after the
  // exact merge commits. No permission to send is granted by this signal.
  for(const peer of restoredEffects.revokedPeers)publishContactMembershipChange(peer,false);
  for(const peer of restoredEffects.addedPeers)publishContactMembershipChange(peer,true);
  publishPrivacyChange();
  if(restoredEffects.restoredLocalProtection)publishRestoredHistoryProtection();
  const {revokedPreviewIds}=restoredEffects;
  // A successful restore can revoke a file whose URL was already cached
  // by this WebView. Release those previews only AFTER durable commit.
  if (revokedPreviewIds.length) {
    try {
      const {revokeStoredMediaUrls} = await import("./media-store");
      revokeStoredMediaUrls(revokedPreviewIds);
    } catch { console.warn("[backup] cached preview cleanup deferred"); }
  }
}
