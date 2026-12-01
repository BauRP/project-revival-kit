/**
 * Shared Android master key for protected local records.
 * Existing encrypted chunks AND the sealed local profile must be checked
 * before bootstrap: a lost key wrapper must NEVER cause a new data key.
 */
import { dbGetStrict, dbSomeStrict, dbHasKeyPrefixStrict } from "./storage";
import { dxdb } from "./dexie-db";
import { acquirePersistedLocalRecordKey } from "./local-record-key-store";
import { hasProtectedDexieContactName } from "./dexie-contact-protection";
import { hasEncryptedRemoteProfileRow } from "./protected-remote-profile";
import { looksLikeProtectedHistoryRow } from "./protected-history-record";
import { isProtectedBlobRow } from "./protected-blob-format";
import { hasProtectedEditRow } from "./protected-edit-text";
import { hasProtectedMessageBody } from "./protected-message-body";
import { ORGANIZATION_KEYS, isProtectedOrganizationRecord } from "./organization-record-policy";
import { hasSealedLegacyReactions } from "./protected-legacy-reactions";
import { hasProtectedReaction } from "./protected-reaction";

export const LOCAL_PROFILE_LEGACY_ID = "my-profile-v1";
export const LOCAL_PROFILE_ENCRYPTED_ID = "my-profile-sealed-v1";
export const ENCRYPTED_CHUNK_MIME = "application/x-trivo-encrypted-chunk";

/**
 * New chat-summary ciphertext has the same legacy contacts primary key.
 * A lost Keystore wrapper must not bootstrap a fresh master key while ANY
 * sealed chat-list row survives, including a damaged/unsupported envelope.
 */
export function isProtectedLegacyContactRow(row: unknown): boolean {
  return row !== null && typeof row === "object" &&
    !Array.isArray(row) && ("sealed" in row || "kind" in row);
}

export function protectedContactsContainCiphertext(rows: readonly unknown[]): boolean {
  return rows.some(isProtectedLegacyContactRow);
}

let current: Promise<CryptoKey> | null = null;

export async function protectedStorageHasNoCiphertext(): Promise<boolean> {
  const [
    profile, chunks, chatSummaries, sealedDexieContacts, sealedRemoteProfiles,
    sealedMessages, sealedLifecycle, sealedChatPreferences, sealedCompletedBlobs, organization, sealedLegacyReactions,
  ] = await Promise.all([
    dbGetStrict<unknown>("settings", LOCAL_PROFILE_ENCRYPTED_ID),
    dxdb.partial_chunks.filter((row) =>
      row.encrypted === 1 || row.data.type === ENCRYPTED_CHUNK_MIME).count(),
    dbSomeStrict<unknown>("contacts", isProtectedLegacyContactRow),
    // Also detect damaged/unsupported encrypted names before key bootstrap.
    dxdb.contacts.filter(hasProtectedDexieContactName).count(),
    dxdb.lifecycle.filter(hasEncryptedRemoteProfileRow).count(),
    // A missing wrapper must not bootstrap a different key even when a
    // future partial migration left a single authenticated history row.
    dxdb.messages.filter(row => looksLikeProtectedHistoryRow(row) || hasProtectedMessageBody(row)).count(),
    dxdb.lifecycle.filter(row => looksLikeProtectedHistoryRow(row) || hasProtectedEditRow(row) || hasProtectedReaction(row)).count(),
    // Even a damaged protected chat record blocks key regeneration.
    dbHasKeyPrefixStrict("settings", "chat-preferences-sealed-"),
    dxdb.blobs.filter(isProtectedBlobRow).count(),
    Promise.all(ORGANIZATION_KEYS.map(id => dbGetStrict<unknown>("settings", id))),
    dbSomeStrict<unknown>("settings", hasSealedLegacyReactions),
  ]);
  // Even a corrupt/unknown envelope at this key means a key may be needed.
  // The profile must never be silently reinitialized if its key is lost.
  return profile === undefined && chunks === 0 &&
    !chatSummaries &&
    sealedDexieContacts === 0 && sealedRemoteProfiles === 0 &&
    sealedMessages === 0 && sealedLifecycle === 0 && !sealedChatPreferences && sealedCompletedBlobs === 0 &&
    !organization.some(isProtectedOrganizationRecord) && !sealedLegacyReactions;
}

/** Reuse the native Keystore unlock inside this running app. */
export function acquireLocalDataKey(): Promise<CryptoKey> {
  if (!current) {
    current = acquirePersistedLocalRecordKey(protectedStorageHasNoCiphertext)
      .catch((error: unknown) => {
        current = null;
        throw error;
      });
  }
  return current;
}

/** Called after an explicit full-data wipe, never on ordinary navigation. */
export function forgetCachedLocalDataKey(): void {
  current = null;
}
