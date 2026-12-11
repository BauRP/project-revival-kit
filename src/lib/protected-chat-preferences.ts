/**
 * Android-only AES-GCM protection for each chat's blocking, disappearing,
 * mute, archive and one-time preferences. Web preview stays on legacy storage.
 *
 * Ciphertext is authenticated before a single atomic compare-and-write
 * commits the encrypted record and removes legacy plaintext. Older
 * interrupted migrations are recovered only when both states agree.
 */
import {
  dbReadProtectedSettingsPair, dbCommitProtectedSettingsPair, sameProtectedSettingsPair,
  ConcurrentProtectedWriteError, type ProtectedSettingsPair, type SettingsWriteGuard,
} from "./storage";
import { acquireLocalDataKey } from "./protected-record-inventory";
import { sealLocalRecord, openLocalRecord, type SealedLocalRecord } from "./local-record-crypto";
import {
  validateChatPreferenceState, type ChatPreferenceState,
} from "./chat-preferences";

export const PROTECTED_CHAT_PREFS_PREFIX = "chat-preferences-sealed-";
const LEGACY_PREFIX = "chat-preferences-";
const TABLE = "settings";

interface ProtectedChatPreferences {
  version: 1;
  sealed: SealedLocalRecord;
}

function ids(chatId: string): { plain: string; secure: string } {
  if (typeof chatId !== "string" || !chatId || chatId.length > 128 || chatId.startsWith("sealed-") ||
      /[\u0000-\u001f\u007f]/.test(chatId))
    throw new Error("Invalid chat identity for protected preferences");
  return { plain: LEGACY_PREFIX + chatId, secure: PROTECTED_CHAT_PREFS_PREFIX + chatId };
}

function parseEnvelope(value: unknown): ProtectedChatPreferences {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      (value as ProtectedChatPreferences).version !== 1 ||
      !(value as ProtectedChatPreferences).sealed ||
      typeof (value as ProtectedChatPreferences).sealed !== "object")
    throw new Error("Invalid protected chat settings");
  return value as ProtectedChatPreferences;
}

async function decrypt(
  key: CryptoKey, secureId: string, record: unknown,
): Promise<ChatPreferenceState> {
  const envelope = parseEnvelope(record);
  const json = await openLocalRecord(key, TABLE, secureId, envelope.sealed);
  let value: unknown;
  try { value = JSON.parse(json); }
  catch { throw new Error("Invalid authenticated chat settings JSON"); }
  return validateChatPreferenceState(value);
}

async function encrypt(
  key: CryptoKey, secureId: string, value: ChatPreferenceState,
): Promise<ProtectedChatPreferences> {
  return { version: 1,
    sealed: await sealLocalRecord(key, TABLE, secureId,
      JSON.stringify(validateChatPreferenceState(value))) };
}

/** Resolve one coherent snapshot. A corrupt or conflicting companion is
 * never permission to replace the latest blocking or disappearing policy. */
async function openPair(pair: ProtectedSettingsPair, secureId: string): Promise<{
  state: ChatPreferenceState; key: CryptoKey;
}> {
  const legacy = pair.plain === undefined ? undefined : validateChatPreferenceState(pair.plain);
  const key = await acquireLocalDataKey();
  if (pair.secure === undefined) return { state: legacy ?? {}, key };
  const state = await decrypt(key, secureId, pair.secure);
  if (legacy !== undefined && JSON.stringify(legacy) !== JSON.stringify(state))
    throw new Error("Conflicting plaintext chat settings require recovery");
  return { state, key };
}

async function verifiedEnvelope(key: CryptoKey, secureId: string, state: ChatPreferenceState) {
  const encrypted = await encrypt(key, secureId, state);
  if (JSON.stringify(await decrypt(key, secureId, encrypted)) !== JSON.stringify(state))
    throw new Error("Encrypted chat settings verification failed");
  return encrypted;
}

export async function readProtectedChatPreferences(chatId: string): Promise<ChatPreferenceState> {
  const { plain, secure } = ids(chatId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const pair = await dbReadProtectedSettingsPair(plain, secure);
    if (pair.plain === undefined && pair.secure === undefined) return {};
    const { state, key } = await openPair(pair, secure);
    if (pair.plain === undefined) {
      // Crypto happens outside the transaction. Recheck before returning
      // the privacy decision to a caller that may be about to send data.
      if (sameProtectedSettingsPair(pair, await dbReadProtectedSettingsPair(plain, secure))) return state;
      continue;
    }
    const encrypted = pair.secure ?? await verifiedEnvelope(key, secure, state);
    try {
      await dbCommitProtectedSettingsPair(plain, secure, pair, encrypted);
      return state;
    } catch (error) {
      if (!(error instanceof ConcurrentProtectedWriteError)) throw error;
    }
  }
  throw new Error("Protected chat setting read exhausted retries");
}

export async function saveProtectedChatPreferences(
  chatId: string, next: ChatPreferenceState,
): Promise<void> {
  await updateProtectedChatPreferences(chatId, () => next);
}

/** Merge against the exact pair that was authenticated. Both migration
 * and the new preference are committed together, or neither is committed. */
export async function updateProtectedChatPreferences(
  chatId: string, update: (previous: ChatPreferenceState) => ChatPreferenceState,
  guard?:SettingsWriteGuard,
): Promise<ChatPreferenceState> {
  const { plain, secure } = ids(chatId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const pair = await dbReadProtectedSettingsPair(plain, secure);
    const { state, key } = await openPair(pair, secure);
    const next = validateChatPreferenceState(update(state));
    const encrypted = await verifiedEnvelope(key, secure, next);
    try {
      if(guard)await dbCommitProtectedSettingsPair(plain, secure, pair, encrypted,guard);
      else await dbCommitProtectedSettingsPair(plain, secure, pair, encrypted);
      return next;
    } catch (error) {
      if (!(error instanceof ConcurrentProtectedWriteError)) throw error;
    }
  }
  throw new Error("Protected chat setting update exhausted retries");
}
