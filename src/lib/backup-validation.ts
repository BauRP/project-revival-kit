/**
 * A decrypted portable backup is still untrusted input. Validate it completely
 * before opening the Dexie write transaction. Legacy backups use this check too.
 */
import { isIrreversiblePrivacyMarker, assertPortableLifecycleAuthority } from "./backup-merge-policy";
import { LOCAL_DELETED_CHAT_KEY } from "./message-deletion-policy";
import { REMOVED_CONTACT_CHAT_KEY, isRemovedContactMarker } from "./contact-removal-policy";
import { validateSharedProfile } from "./profile-wire";
import { validBlobFileId } from "./blob-request-policy";
import { normalizePortableReaction } from "./portable-reaction-policy";
import type { LifecycleRecord } from "./dexie-db";
import { looksLikeProtectedHistoryRow } from "./protected-history-record";

const MAX_RECORDS_PER_TABLE = 250_000;
const MAX_TOTAL_RECORDS = 300_000;
// V2 ciphertext is limited to 256 MiB; reject pathological arrays before
// decoding every media field into an additional in-memory Blob.
const MAX_TOTAL_MEDIA_BASE64 = 256 * 1024 * 1024;
const MAX_BLOB_SIZE = 1024 * 1024 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_RECORDS_PER_TABLE)
    throw new Error("Invalid backup " + label);
  return value;
}

function id(value: unknown, max = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

/** Legacy V3 rows may omit optional metadata, but corrupt values must not
 * become IndexedDB index keys or affect restoration decisions. */
function optionalNonnegativeTimestamp(value: unknown): boolean {
  return value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

/** Check the decoded size without allocating or decoding untrusted base64. */
function validMediaBase64(value: unknown, expectedBytes: number): value is string {
  if (typeof value !== "string") return false;
  if (expectedBytes === 0) return value.length === 0;
  if (value.length !== 4 * Math.ceil(expectedBytes / 3)) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const padding = (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  if (padding !== (3 - (expectedBytes % 3)) % 3) return false;
  // atob tolerates non-zero unused pad bits (e.g. AR== for 0x01).
  // Accept only the one canonical encoding that the exporter writes.
  if (padding > 0) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const last = alphabet.indexOf(value[value.length - padding - 1]);
    if (last < 0 || (padding === 2 ? (last & 15) : (last & 3)) !== 0)
      return false;
  }
  return true;
}

export function validateBackupStructure(dump: unknown): void {
  if (!record(dump) || dump.schemaVersion !== 3 ||
      !Number.isSafeInteger(dump.createdAt) ||
      (dump.createdAt as number) <= 0 ||
      (dump.createdAt as number) > Date.now() + 600_000)
    throw new Error("Backup schema version mismatch");

  const contacts = array(dump.contacts, "contacts");
  const messages = array(dump.messages, "messages");
  const outbox = array(dump.outbox, "outbox");
  const lifecycle = array(dump.lifecycle, "lifecycle");
  const blobs = array(dump.blobs, "blobs");
  if (contacts.length + messages.length + outbox.length + lifecycle.length + blobs.length > MAX_TOTAL_RECORDS)
    throw new Error("Backup contains too many records");

  const contactIds = new Set<string>();
  for (const x of contacts) {
    if (!record(x) || !id(x.onion, 128) ||
        !optionalNonnegativeTimestamp(x.addedAt) ||
        !optionalNonnegativeTimestamp(x.lastSeen) ||
        (x.displayName !== undefined &&
          (typeof x.displayName !== "string" || x.displayName.length > 4096)))
      throw new Error("Invalid backup contact");
    if (contactIds.has(x.onion)) throw new Error("Duplicate backup contact");
    contactIds.add(x.onion);
  }

  const messageIds = new Set<string>();
  for (const x of messages) {
    if (!record(x) || !id(x.id, 128) || !id(x.from, 128) ||
        !id(x.to, 128) || "sealedMessageBody" in x || looksLikeProtectedHistoryRow(x) || typeof x.text !== "string" ||
        x.text.length > 200_000 || !Number.isSafeInteger(x.timestamp) ||
        (x.timestamp as number) < 0 ||
        (x.status !== undefined &&
          !["pending", "sent", "delivered", "read"].includes(x.status as string)) ||
        (x.caption !== undefined &&
          (typeof x.caption !== "string" || x.caption.length > 10_000)))
      throw new Error("Invalid backup message");
    // A malformed privacy flag or deadline cannot be imported as a normal
    // visible message or an unlimited-retention attachment.
    if (x.deleteAt !== undefined && x.deleteAt !== null &&
        (!Number.isSafeInteger(x.deleteAt) || (x.deleteAt as number) <= 0))
      throw new Error("Invalid backup message retention");
    for (const flag of ["silent", "oneTimeView", "oneTimeConsumed", "roundVideo"])
      if (x[flag] !== undefined && typeof x[flag] !== "boolean")
        throw new Error("Invalid backup message privacy flag");
    if (messageIds.has(x.id)) throw new Error("Duplicate backup message");
    messageIds.add(x.id);
    if (x.media !== undefined) {
      if (!record(x.media) || !validBlobFileId(x.media.fileId) ||
          typeof x.media.type !== "string" ||
          !["image", "audio", "file", "video"].includes(x.media.type) ||
          (x.media.id !== undefined && !id(x.media.id, 128)) ||
          !id(x.media.name, 255) || /[\\/\u202a-\u202e\u2066-\u2069]/.test(x.media.name as string) ||
          typeof x.media.mimeType !== "string" || x.media.mimeType.length > 128 ||
          /[\u0000-\u001f\u007f]/.test(x.media.mimeType) ||
          !Number.isSafeInteger(x.media.size) ||
          (x.media.size as number) < 0 || (x.media.size as number) > MAX_BLOB_SIZE)
        throw new Error("Invalid backup message attachment");
    }
  }

  // Outgoing ciphertext in a backup is inert after restore, but is still
  // untrusted input. Avoid accepting executable shapes or multi-megabyte
  // "frame" fields into a database that may be inspected later.
  const queuedIds = new Set<string>();
  for (const x of outbox) {
    if (!record(x) || !id(x.id, 128) || !id(x.peer, 128) ||
        typeof x.kind !== "string" || !id(x.kind, 64) ||
        typeof x.frame !== "string" || x.frame.length < 1 ||
        x.frame.length > 12 * 1024 * 1024 ||
        !(typeof x.status === "string" && ["pending", "sent", "failed"].includes(x.status)) ||
        !Number.isSafeInteger(x.attempts) || (x.attempts as number) < 0 ||
        (x.attempts as number) > 1_000_000 ||
        !Number.isSafeInteger(x.createdAt) || (x.createdAt as number) <= 0 ||
        !Number.isSafeInteger(x.updatedAt) || (x.updatedAt as number) <= 0 ||
        !Number.isSafeInteger(x.nextAttemptAt) || (x.nextAttemptAt as number) < 0)
      throw new Error("Invalid backup outbox record");
    if (queuedIds.has(x.id)) throw new Error("Duplicate backup outbox record");
    queuedIds.add(x.id);
  }

  const lifecycleKeys = new Set<string>();
  for (const x of lifecycle) {
    if (!record(x) || !id(x.key, 1024) || !id(x.chatKey, 256) ||
        !id(x.messageId, 256) || !record(x.data) || looksLikeProtectedHistoryRow(x) ||
        !optionalNonnegativeTimestamp(x.updatedAt) || "sealedEditedText" in x.data || "sealedReactionEmoji" in x.data)
      throw new Error("Invalid backup lifecycle");
    if (lifecycleKeys.has(x.key)) throw new Error("Duplicate backup lifecycle key");
    lifecycleKeys.add(x.key);
    assertPortableLifecycleAuthority(x as unknown as LifecycleRecord);
    if ((x.chatKey as string).startsWith("reaction::")) normalizePortableReaction(x as unknown as LifecycleRecord);
    if (x.chatKey === REMOVED_CONTACT_CHAT_KEY && !isRemovedContactMarker(x))
      throw new Error("Invalid backup friend-removal marker");
    // No unportable Android Keystore ciphertext in password backups.
    if (x.chatKey === "remote-profile" &&
        (x.key !== `profile::${x.messageId}` ||
         !validateSharedProfile(x.data, x.messageId) ||
         x.updatedAt !== x.data.updatedAt))
      throw new Error("Invalid portable remote profile");
    // Never accept privacy deletion flags under a forged/mismatched key.
    // A valid exported record always uses the canonical key for its ID.
    // An archive cannot undo a deletion by writing consumed:false/deleted:false
    // under a reserved lifecycle namespace. Validate before touching Dexie.
    if ((x.chatKey === "consumed-media" || x.chatKey === LOCAL_DELETED_CHAT_KEY) &&
        !isIrreversiblePrivacyMarker({
          key: x.key, chatKey: x.chatKey, messageId: x.messageId, data: x.data,
        })) throw new Error("Invalid backup privacy marker");
  }

  let encodedMediaBytes = 0;
  const blobIds = new Set<string>();
  for (const x of blobs) {
    if (!record(x) || "encrypted" in x || "storageId" in x || "legacyMigrationToken" in x ||
        x.mimeType === "application/x-trivo-protected-blob-v1" ||
        !validBlobFileId(x.fileId) || !id(x.name, 255) ||
        /[\\/\u202a-\u202e\u2066-\u2069]/.test(x.name as string) ||
        typeof x.mimeType !== "string" || x.mimeType.length > 128 ||
        /[\u0000-\u001f\u007f]/.test(x.mimeType) ||
        !Number.isSafeInteger(x.size) || (x.size as number) < 0 ||
        (x.size as number) > MAX_BLOB_SIZE ||
        !optionalNonnegativeTimestamp(x.storedAt) ||
        !validMediaBase64(x.dataB64, x.size as number))
      throw new Error("Invalid backup attachment");
    if (blobIds.has(x.fileId)) throw new Error("Duplicate backup attachment");
    blobIds.add(x.fileId);
    encodedMediaBytes += (x.dataB64 as string).length;
    if (encodedMediaBytes > MAX_TOTAL_MEDIA_BASE64)
      throw new Error("Backup media exceeds the current portable format limit");
  }
}
