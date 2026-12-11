// Encrypted portable backup & restore.
// New files carry the database and the identity keys inside an authenticated
// PBKDF2-SHA256/AES-256-GCM envelope. Legacy NaCl V1 remains read-only.
// No identity keys are stored in plaintext backup files. Writes a .tvc file
// to the device's Documents directory via @capacitor/filesystem.
// On the web (no Capacitor runtime) we transparently fall back to a browser
// download / file input.

import nacl from "tweetnacl";
import { decodeBase64, encodeBase64, decodeUTF8, encodeUTF8 } from "tweetnacl-util";
import { Filesystem, Directory, Encoding } from "@capacitor/filesystem";
import { exportDexieDump, importDexieDump, type DexieDump } from "./dexie-db";
import { isNative } from "./platform";
import { encryptBackupV2, decryptBackupV2, type BackupEnvelopeV2 } from "./backup-crypto";
import { encryptedArchiveFingerprint, readTransferCheckpoint, transferIdentityFingerprint, resumeCommittedTransfer, assertCurrentTransferCheckpoint, transferRecoveryStage, TRANSFER_CHECKPOINT_KEY, type TransferCheckpoint, type TransferRecoveryStage } from "./backup-transfer-retry";
import { dbGetStrict, dbPutIfUnchangedStrict, dbDeleteIfUnchangedStrict } from "./storage";
import { getOrCreateIdentity, validateIdentityKeys } from "./crypto";
import { restoreIdentityOnFreshDevice, stopIdentityTransferTransport } from "./identity-transfer";
import { purgeExpiredLocalMessages } from "./p2p";
import { makePortableBackupPackage, readPortableBackupPayload, assertMatchingBackupIdentity } from "./backup-package";
import { createDatedBackupFilename, isSafeBackupFilename, publishVerifiedBackup, listLocalBackupEntries, assertBackupReadUnchanged, assertSelectedBackupUnchanged, verifyEncryptedBackupContents, readEncryptedBackupRanges, writeEncryptedBackupRanges, BACKUP_VERIFY_CHUNK_BYTES, type LocalBackupEntry } from "./backup-files";
import { validateLegacyBackupEnvelope } from "./legacy-backup-policy";
import { assertBackupFileSize, MAX_BACKUP_FILE_BYTES } from "./backup-input-policy";
import { pickBackupFileAsText } from "./backup-file-picker";
import { backupOperationGate } from "./backup-operation-gate";
import { exportPortableChatPreferences, restorePortableChatPreferences } from "./backup-chat-preferences";
import { onionFromPublicKey } from "./onion-id";
import { exportMyProfileForBackup, restoreMyProfileFromBackup } from "./profile";


const MAGIC = "TRIVO-BACKUP-V1";

interface EncryptedEnvelope {
  magic: typeof MAGIC;
  nonce: string; // base64
  ciphertext: string; // base64
  createdAt: number;
}

function deriveKey(password: string): Uint8Array {
  // LEGACY V1 format only. Password mandatory; V2 should use Argon2id + salt.
  // Do not use this function for new unattended backups.
  if (!password || !password.trim()) throw new Error("Backup password is required");
  const passwordBytes = decodeUTF8(password);
  try {
    const hash = nacl.hash(passwordBytes);
    try { return hash.slice(0, nacl.secretbox.keyLength); }
    finally { hash.fill(0); }
  } finally { passwordBytes.fill(0); }
}

function legacyEncryptDump(dump: DexieDump, password: string): EncryptedEnvelope {
  const key = deriveKey(password);
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const plaintext = decodeUTF8(JSON.stringify(dump));
  const ct = nacl.secretbox(plaintext, nonce, key);
  return {
    magic: MAGIC,
    nonce: encodeBase64(nonce),
    ciphertext: encodeBase64(ct),
    createdAt: Date.now(),
  };
}

function decryptDump(env: EncryptedEnvelope, password: string): DexieDump {
  // Validate malicious/corrupt legacy JSON BEFORE allocating ciphertext or
  // invoking its costly NaCl decryption. V1 support remains read-only.
  const safe = validateLegacyBackupEnvelope(env);
  const key = deriveKey(password);
  const nonce = decodeBase64(safe.nonce);
  const ct = decodeBase64(safe.ciphertext);
  try {
    const plain = nacl.secretbox.open(ct, nonce, key);
    if (!plain) throw new Error("Wrong password or corrupted backup");
    try { return JSON.parse(encodeUTF8(plain)) as DexieDump; }
    finally { plain.fill(0); }
  } finally { key.fill(0); }
}

/** Durable crash intent before identity install, advanced after history merge. */
let pendingTransfer:TransferCheckpoint|undefined;
export function hasPendingBackupTransfer():boolean{return pendingTransfer!==undefined;}
export function pendingBackupRecoveryStage():TransferRecoveryStage|undefined{return transferRecoveryStage(pendingTransfer);}
function recoveryWriteGuard(expected:TransferCheckpoint|undefined){
  return {key:TRANSFER_CHECKPOINT_KEY,check:(actual:unknown)=>assertCurrentTransferCheckpoint(expected,actual)};
}
async function verifyTransferCheckpoint(expected:TransferCheckpoint|undefined):Promise<void>{
  assertCurrentTransferCheckpoint(expected,await dbGetStrict("settings",TRANSFER_CHECKPOINT_KEY));
}
async function loadTransferCheckpoint():Promise<TransferCheckpoint|undefined>{
  pendingTransfer=readTransferCheckpoint(await dbGetStrict("settings",TRANSFER_CHECKPOINT_KEY));
  return pendingTransfer;
}
export async function preparePendingBackupRecovery():Promise<boolean>{
  if(!await loadTransferCheckpoint())return false;
  await stopIdentityTransferTransport();
  return true;
}
async function persistTransferCheckpoint(expected:TransferCheckpoint|undefined,next:TransferCheckpoint):Promise<void>{
  await dbPutIfUnchangedStrict("settings",TRANSFER_CHECKPOINT_KEY,expected,next);
  pendingTransfer=next;
}
async function clearTransferCheckpoint(expected:TransferCheckpoint):Promise<void>{
  await dbDeleteIfUnchangedStrict("settings",TRANSFER_CHECKPOINT_KEY,expected);
  pendingTransfer=undefined;
}
export class BackupTransferIncompleteError extends Error {
  constructor(cause: unknown) {
    super("Account and history recovered; finishing restore failed", { cause });
    this.name = "BackupTransferIncompleteError";
  }
}
export interface BackupExportResult {
  written: "native" | "download";
  path?: string;
  filename: string;
  sizeBytes: number;
}

/**
 * Export the local Dexie DB to an encrypted .tvc file in Documents.
 * Returns the path/filename of what was written.
 */
export async function exportBackup(
  password: string,
  filename: string = createDatedBackupFilename(),
): Promise<BackupExportResult> {
  return backupOperationGate.run(async () => {
    if (await loadTransferCheckpoint())
      throw new Error("Finish the pending account restore before creating a backup");
    return writeEncryptedBackup(password, filename);
  });
}
async function writeEncryptedBackup(password: string, filename: string): Promise<BackupExportResult> {
  if (!isSafeBackupFilename(filename)) throw new Error("Invalid backup filename");
  // Include both the message database and the validated signing/exchange keys
  // in the password-encrypted payload. Plaintext keys are never written to disk.
  const identity = validateIdentityKeys(await getOrCreateIdentity());
  const { migrateAllLegacyReactions } = await import("./legacy-reaction-migration");
  await migrateAllLegacyReactions();
  const dump = await exportDexieDump();
  // Keystore ciphertext is not portable; decrypt validated chat preferences
  // into the same existing password-encrypted package as the history.
  const chatPreferences = await exportPortableChatPreferences();
  const localProfile = await exportMyProfileForBackup(onionFromPublicKey(identity.signing.publicKey));
  const { exportPortableOrganization } = await import("./backup-organization");
  const organization = await exportPortableOrganization();
  const portable = makePortableBackupPackage(identity, dump, chatPreferences, localProfile, organization);
  const envelope = await encryptBackupV2(JSON.stringify(portable), password);
  const json = JSON.stringify(envelope);
  // The V2 envelope contains ASCII fields only. Never publish an archive
  // whose encoded size the existing importer would reject.
  assertBackupFileSize(json.length);

  if (isNative()) {
    // Never expose a partially written archive as the newest valid backup.
    // Same-directory rename publishes the file only after the encrypted
    // payload was fully written. A failed write leaves prior copies intact.
    await publishVerifiedBackup(filename,json.length,{
      write: async path => {
        await writeEncryptedBackupRanges(json,async data=>{
          await Filesystem.writeFile({path,data,directory:Directory.Documents,
            encoding:Encoding.UTF8,recursive:true});
        },async data=>{
          await Filesystem.appendFile({path,data,directory:Directory.Documents,encoding:Encoding.UTF8});
        });
      },
      stat: path => Filesystem.stat({path,directory:Directory.Documents}),
      verifyPending: path => verifyEncryptedBackupContents(json,async(offset,length) => {
        const result=await Filesystem.readFile({path,directory:Directory.Documents,
          encoding:Encoding.UTF8,offset,length});
        return result.data;
      }),
      rename: async (from,to) => {
        await Filesystem.rename({from,to,directory:Directory.Documents,toDirectory:Directory.Documents});
      },
      removePending: async path => { await Filesystem.deleteFile({path,directory:Directory.Documents}); },
    });
    const saved = await Filesystem.getUri({ path: filename, directory: Directory.Documents });
    return { written: "native", path: saved.uri, filename, sizeBytes: json.length };
  }

  // Browser fallback: trigger a download.
  const blob = new Blob([json], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { written: "download", filename, sizeBytes: json.length };
}

/**
 * Restore the local Dexie DB from a .tvc file. On native platforms we read
 * `filename` from Documents; on the web we open a file picker.
 */
export async function listAvailableBackups(): Promise<LocalBackupEntry[]> {
  if (!isNative()) return [];
  const { files } = await Filesystem.readdir({ path: "", directory: Directory.Documents });
  return listLocalBackupEntries(files, MAX_BACKUP_FILE_BYTES);
}

interface BackupRestoreOptions {
  /** Recovery-only UI must not silently become an ordinary import. */
  requirePendingTransfer?: boolean;
  allowEmptyDeviceIdentityTransfer?: boolean;
  source?: "documents" | "picker";
  /** Snapshot of the specific entry displayed to the user. */
  selection?: LocalBackupEntry;
  /** Metadata-only progress after verified durable checkpoints. */
  onRecoveryStage?: (stage:TransferRecoveryStage)=>void;
}

export async function importBackup(
  password: string,
  filename?: string,
  options: BackupRestoreOptions = {},
): Promise<{ identityChanged: boolean }> {
  return backupOperationGate.run(() => readEncryptedBackup(password, filename, options));
}
async function readEncryptedBackup(
  password: string, filename: string | undefined,
  options: BackupRestoreOptions,
): Promise<{ identityChanged: boolean }> {
  let json: string;

  if ((options.source === "picker" && (filename !== undefined || options.selection !== undefined)) ||
      (options.selection !== undefined && (!isNative() || options.selection.filename !== filename)))
    throw new Error("Conflicting backup sources");
  if (isNative() && options.source !== "picker") {
    const selected = options.selection ?? (filename === undefined ? (await listAvailableBackups())[0] : undefined);
    const fileToRead = filename ?? selected?.filename;
    if (!fileToRead) throw new Error("No local Trivo backup found");
    if (!isSafeBackupFilename(fileToRead)) throw new Error("Invalid backup filename");
    // Check the native Documents entry BEFORE readFile() materializes all
    // base64 / UTF-8 bytes in the Android WebView. The existing post-read
    // size check remains for a file replaced between stat and read.
    const stats = await Filesystem.stat({
      path: fileToRead, directory: Directory.Documents,
    });
    assertBackupFileSize(stats.size);
    if (stats.type !== "file" || stats.size === 0) throw new Error("Backup file is unavailable or empty");
    if (selected) assertSelectedBackupUnchanged(selected, fileToRead, stats);
    if(stats.size>BACKUP_VERIFY_CHUNK_BYTES){
      // Use binary ranges (base64 on Android), not UTF-8 slices that may
      // split code points. Never fall back to an unbounded bridge read.
      json=await readEncryptedBackupRanges(stats.size,async(offset,length)=>{
        const res=await Filesystem.readFile({path:fileToRead,directory:Directory.Documents,offset,length});
        return res.data;
      });
    }else{
      const res = await Filesystem.readFile({
        path: fileToRead,
        directory: Directory.Documents,
        encoding: Encoding.UTF8,
      });
      json = typeof res.data === "string" ? res.data : await (res.data as Blob).text();
    }
    const after = await Filesystem.stat({path:fileToRead,directory:Directory.Documents});
    assertBackupReadUnchanged(stats,after,json.length);
  } else {
    json = await pickBackupFileAsText();
  }

  // Reject abnormally large plaintext JSON BEFORE parsing; the V2 decryptor
  // has independent encrypted-field limits.
  if (json.length > MAX_BACKUP_FILE_BYTES)
    throw new Error("Backup file exceeds supported size");
  const retry=await loadTransferCheckpoint();
  if(options.requirePendingTransfer&&!retry)
    throw new Error("Account recovery checkpoint changed; restart the app");
  if (retry && encryptedArchiveFingerprint(json) !== retry.archive)
    throw new Error("Select the same encrypted backup to finish account recovery");
  const envelope = JSON.parse(json) as EncryptedEnvelope | BackupEnvelopeV2;
  const parsed = envelope.magic === "TRIVO-BACKUP-V2"
    ? JSON.parse(await decryptBackupV2(envelope as BackupEnvelopeV2, password)) as unknown
    : decryptDump(envelope as EncryptedEnvelope, password);
  const { dump, identity: backedUpIdentity, chatPreferences, localProfile, organization } = readPortableBackupPayload(parsed);
  // The encrypted archive may have taken a long time to open. Never start
  // restore with a checkpoint that another window replaced meanwhile.
  await verifyTransferCheckpoint(retry);
  const reportStage=(checkpoint:TransferCheckpoint|undefined)=>{
    const stage=transferRecoveryStage(checkpoint);
    if(stage)try{options.onRecoveryStage?.(stage);}catch{/* UI observer is not commit authority */}
  };
  reportStage(retry);
  const restoreOrganization = async (stage:TransferCheckpoint|undefined) => {
    if (organization === undefined) return;
    const { restorePortableOrganization } = await import("./backup-organization");
    await verifyTransferCheckpoint(stage);
    await restorePortableOrganization(organization,recoveryWriteGuard(stage));
  };
  const finishCommittedTransfer = async (expected:TransferCheckpoint): Promise<{identityChanged:true}> => {
    try {
      // Each completed ancillary stage advances the same durable CAS
      // checkpoint. A restart resumes the next unfinished stage instead of
      // repeating all previous private-settings and profile writes.
      const completed=await resumeCommittedTransfer(expected,{
        preferences:stage=>restorePortableChatPreferences(chatPreferences,()=>verifyTransferCheckpoint(stage),recoveryWriteGuard(stage)),
        expiry:()=>purgeExpiredLocalMessages(),
        profile:async stage=>{if(localProfile)await restoreMyProfileFromBackup(localProfile,recoveryWriteGuard(stage));},
        organization:restoreOrganization,
      },async(expected,next)=>{
        await persistTransferCheckpoint(expected,next);
        reportStage(next);
      },verifyTransferCheckpoint);
      // A completed stage may be hours or days old after interruption.
      // Before releasing the recovery-only workspace, enforce retention
      // again. A failure leaves the complete checkpoint for a safe retry.
      await verifyTransferCheckpoint(completed);
      await purgeExpiredLocalMessages();
      await verifyTransferCheckpoint(completed);
      await clearTransferCheckpoint(completed);
    } catch (error) {
      throw new BackupTransferIncompleteError(error);
    }
    return { identityChanged: true };
  };
  const restoreTransferPrivacy=async(expected:TransferCheckpoint)=>{
    await verifyTransferCheckpoint(expected);
    await restorePortableChatPreferences(chatPreferences,()=>verifyTransferCheckpoint(expected),recoveryWriteGuard(expected));
    await verifyTransferCheckpoint(expected);
  };
  const commitTransferHistory=async(expected:TransferCheckpoint)=>{
    // New prepared restores have already committed privacy before history.
    // Older committed V1 checkpoints still resume their preferences stage.
    const committed:TransferCheckpoint={...expected,phase:"committed",nextStep:"expiry"};
    await persistTransferCheckpoint(expected,committed);
    reportStage(committed);
    return committed;
  };
  if (retry) {
    if (!backedUpIdentity) throw new Error("Pending recovery archive has no identity");
    await stopIdentityTransferTransport();
    const target=validateIdentityKeys(backedUpIdentity);
    const current=validateIdentityKeys(await getOrCreateIdentity());
    let matches=true;
    try{assertMatchingBackupIdentity(target,current);}catch(error){
      matches=false;
      if(retry.phase!=="prepared"||transferIdentityFingerprint(current)!==retry.original)throw error;
    }
    if(retry.phase==="prepared"){
      await verifyTransferCheckpoint(retry);
      if(matches){
        // A crash may precede or follow history commit; the merge is monotonic.
        await restoreTransferPrivacy(retry);
        await importDexieDump(dump,()=>verifyTransferCheckpoint(retry));
      }else{
        await restoreIdentityOnFreshDevice(target,dump,async original=>{
          if(transferIdentityFingerprint(original)!==retry.original)
            throw new Error("Recovery identity changed");
          await verifyTransferCheckpoint(retry);
        },()=>restoreTransferPrivacy(retry),()=>verifyTransferCheckpoint(retry));
      }
      return finishCommittedTransfer(await commitTransferHistory(retry));
    }
    return finishCommittedTransfer(retry);
  }
  if (backedUpIdentity) {
    const validated = validateIdentityKeys(backedUpIdentity);
    const current = validateIdentityKeys(await getOrCreateIdentity());
    try {
      assertMatchingBackupIdentity(validated, current);
    } catch (error) {
      if (!options.allowEmptyDeviceIdentityTransfer) throw error;
      const checkpoint:TransferCheckpoint={version:1,archive:encryptedArchiveFingerprint(json),
        original:transferIdentityFingerprint(current),phase:"prepared"};
      await restoreIdentityOnFreshDevice(validated,dump,async original=>{
        if(transferIdentityFingerprint(original)!==checkpoint.original)
          throw new Error("Recovery identity changed");
        await persistTransferCheckpoint(undefined,checkpoint);
        reportStage(checkpoint);
      },()=>restoreTransferPrivacy(checkpoint),()=>verifyTransferCheckpoint(checkpoint));
      return finishCommittedTransfer(await commitTransferHistory(checkpoint));
    }
  }
  // Apply the archive's restrictive privacy choices before restored
  // messages and contacts become visible to a running transport. If a
  // preference cannot be protected, do not import the history yet.
  // Cross-database transactions are unavailable; already committed
  // stricter settings remain in place if a later history import fails.
  await verifyTransferCheckpoint(undefined);
  await restorePortableChatPreferences(chatPreferences,()=>verifyTransferCheckpoint(undefined),recoveryWriteGuard(undefined));
  await verifyTransferCheckpoint(undefined);
  await importDexieDump(dump,()=>verifyTransferCheckpoint(undefined));
  await verifyTransferCheckpoint(undefined);
  // An older archive must not make already-expired disappearing messages
  // visible again, even briefly after restore.
  await purgeExpiredLocalMessages();
  await verifyTransferCheckpoint(undefined);
  if (localProfile) await restoreMyProfileFromBackup(localProfile,recoveryWriteGuard(undefined));
  await restoreOrganization(undefined);
  await verifyTransferCheckpoint(undefined);
  return { identityChanged: false };
}

