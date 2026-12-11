import { dxdb, importDexieDump, type DexieDump } from "./dexie-db";
import { dbReadBatchStrict, dbHasKeyPrefixStrict, dbGetStrict } from "./storage";
import { LOCAL_PROFILE_ENCRYPTED_ID, LOCAL_PROFILE_LEGACY_ID } from "./protected-record-inventory";
import { countScheduledOutbox,suspendScheduledOutboxForTransfer } from "./outbox";
import { getOrCreateIdentity, installRecoveredIdentity, validateIdentityKeys, type IdentityKeys } from "./crypto";
import { onionStopForAccountDeletion } from "./onion-engine";
import { TorTransport, isTorNativeAvailable } from "./tor-native";
import { isNative } from "./platform";
import { closeNotificationsForAccountWipe } from "./notifications";
import { validateBackupStructure } from "./backup-validation";
import { isBuiltInWelcomeMessage, isBuiltInSupportContact } from "./transfer-pristine-policy";
import { hasCustomOrganization } from "./backup-organization-policy";
import { readOrganizationSnapshot } from "./protected-organization";

export interface TransferTargetCounts {
  contacts: number; messages: number; outbox: number; inbox: number;
  lifecycle: number; blobs: number; partialChunks: number;
  legacyMessages: number; legacyContacts: number; scheduledMessages: number; nativeFrames: number;
  chatPreferences: number;
}

/** A transfer must not overwrite an established identity with real user data. */
export function assertEmptyTransferTarget(counts: TransferTargetCounts): void {
  if (Object.values(counts).some((value) => !Number.isSafeInteger(value) || value !== 0))
    throw new Error("Identity transfer requires a fresh installation with no existing conversations or contacts");
}

/** Native installs cannot treat a missing bridge as empty journals. */
export function assertTransferBridgeAvailable(native:boolean, available:boolean):void {
  if(native && !available)throw new Error("Identity transfer requires the native Tor bridge to verify empty journals");
}

/** Each native journal must independently prove emptiness; invalid counts
 * cannot cancel each other out or be coerced by addition. */
export function assertEmptyNativeTransferJournals(inbound: unknown, acks: unknown): void {
  if (inbound !== 0 || acks !== 0)
    throw new Error("Identity transfer requires a fresh installation with empty native journals");
}

/** For identity safety we only need to know whether ANY non-fixture
 * legacy record exists. Avoid cloning the full plaintext history in RAM.
 * Fail closed on cursor errors or unsupported legacy record shapes.
 */
async function hasNonFixtureLegacyRecords(
  store: "messages" | "contacts",
  isFixture: (value: unknown) => boolean,
): Promise<boolean> {
  let lastKey: IDBValidKey | undefined;
  for (;;) {
    const rows = await dbReadBatchStrict<unknown>(store, lastKey, 128);
    if (rows.some(({ value }) => !isFixture(value))) return true;
    if (rows.length < 128) return false;
    lastKey = rows[rows.length - 1].key;
  }
}

async function assertPristineDevice(): Promise<void> {
  const [contacts, messages, outbox, inbox, lifecycle, blobs, partialChunks, legacy,
    legacyContacts, schedules, chatPreferences, legacyProfile, sealedProfile] = await Promise.all([
      dxdb.contacts.count(), dxdb.messages.filter((message) =>
        !isBuiltInWelcomeMessage(message)).count(), dxdb.outbox.count(),
      dxdb.inbox_raw.count(), dxdb.lifecycle.count(), dxdb.blobs.count(),
      dxdb.partial_chunks.count(), hasNonFixtureLegacyRecords("messages", isBuiltInWelcomeMessage),
      hasNonFixtureLegacyRecords("contacts", isBuiltInSupportContact), countScheduledOutbox(),
      // An apparently unused install with stored privacy preferences is NOT
      // safe for replacing the identity. Includes sealed Android rows.
      dbHasKeyPrefixStrict("settings", "chat-preferences-"),
      dbGetStrict<unknown>("settings", LOCAL_PROFILE_LEGACY_ID),
      dbGetStrict<unknown>("settings", LOCAL_PROFILE_ENCRYPTED_ID),
    ]);
  // A profile already bound to the temporary identity must not be orphaned
  // by installing a different signing key, even on a chat-empty device.
  if (legacyProfile !== undefined || sealedProfile !== undefined)
    throw new Error("Identity transfer requires a fresh installation without a saved profile");
  // A custom organization on the temporary identity is user data too.
  // Inspect the unfiltered assignment map so orphan memberships also block transfer.
  if (hasCustomOrganization(await readOrganizationSnapshot()))
    throw new Error("Identity transfer requires a fresh installation without saved chat organization");
  if (await dbHasKeyPrefixStrict("settings", "reactions-"))
    throw new Error("Identity transfer requires a fresh installation without legacy reactions");
  // Native count includes damaged frames which cannot be decoded by
  // pendingInbound(); do not let such frames survive a key replacement.
  const bridgeAvailable=isTorNativeAvailable();
  assertTransferBridgeAvailable(isNative(),bridgeAvailable);
  if (bridgeAvailable) {
    const [inbound,acks] = await Promise.all([TorTransport.inboundCount(),TorTransport.committedAckCount()]);
    assertEmptyNativeTransferJournals(inbound?.count,acks?.count);
  }
  const nativeFrames = 0;
  // First launch creates a local-only support welcome before the user can
  // open the restore screen. It is not another real identity/conversation.
  // Ignore ONLY that exact built-in fixture. Any user reply or real contact
  // still makes the target nonempty and forbids identity replacement.
  assertEmptyTransferTarget({
    contacts,
    messages,
    outbox, inbox, lifecycle, blobs,
    partialChunks,
    legacyMessages: legacy ? 1 : 0,
    legacyContacts: legacyContacts ? 1 : 0,
    scheduledMessages: schedules,
    nativeFrames,
    chatPreferences: chatPreferences ? 1 : 0,
  });
}

/** Install must succeed before any recovered private settings are written.
 * Once installed under a durable recovery checkpoint, do not roll back
 * the identity across separately committed settings/history stores. The
 * recovery-only workspace resumes the same authenticated archive instead. */
export async function installAndRestoreTransferHistory(
  install:()=>Promise<void>, rollback:()=>Promise<void>,
  restorePrivacy:()=>Promise<void>, restoreHistory:()=>Promise<void>,
):Promise<void>{
  try { await install(); }
  catch(error){
    try { await rollback(); }
    catch(rollbackError){
      throw new Error("Recovery failed and previous identity could not be restored",{cause:rollbackError});
    }
    throw error;
  }
  await restorePrivacy();
  await restoreHistory();
}

/** Explicit empty-device recovery with a durable intent before install.
 * The history merge is atomic within Dexie; other stores resume by checkpoint. */
export async function stopIdentityTransferTransport():Promise<void>{
  await suspendScheduledOutboxForTransfer();
  await onionStopForAccountDeletion();
  await closeNotificationsForAccountWipe();
}
export async function restoreIdentityOnFreshDevice(
  newIdentity: IdentityKeys, dump: DexieDump,
  beforeInstall: (original:IdentityKeys)=>Promise<void>,
  restorePrivacy:()=>Promise<void>,
  verify?:()=>Promise<void>,
): Promise<void> {
  validateBackupStructure(dump);
  validateIdentityKeys(newIdentity);
  await assertPristineDevice();
  await stopIdentityTransferTransport();
  await assertPristineDevice();
  const original = await getOrCreateIdentity();
  // Commit recovery intent before changing either identity location.
  await beforeInstall(original);
  if(verify)await verify();
  await installAndRestoreTransferHistory(
    ()=>installRecoveredIdentity(newIdentity),
    ()=>installRecoveredIdentity(original),
    restorePrivacy,
    ()=>importDexieDump(dump,verify),
  );
}
