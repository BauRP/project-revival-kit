// Ed25519 + X25519 + XSalsa20-Poly1305 encryption layer using tweetnacl
import nacl from "tweetnacl";
import { encodeBase64, decodeBase64, encodeUTF8, decodeUTF8 } from "tweetnacl-util";
import { dbGetStrict, dbPutStrict, dbCountStrict, dbHasKeyPrefixStrict } from "./storage";
import { assertCanGenerateNewIdentity, assertNoPriorIdentityEvidence, IdentityAccessGate, assertInstalledIdentityCopies } from "./identity-bootstrap-policy";
import { TRANSFER_CHECKPOINT_KEY } from "./backup-transfer-retry";
import { registerPlugin } from "@capacitor/core";
import { isNative } from "./platform";

const vault = registerPlugin<{
  sealIdentity(p: { plaintext: string }): Promise<{ sealed: string }>;
  openIdentity(p: { sealed: string }): Promise<{ plaintext: string }>;
  saveIdentity(p: { sealed: string }): Promise<void>;
  loadIdentity(): Promise<{ sealed: string | null }>;
  clearIdentity(): Promise<void>;
}>("SecureVault");

/** Verify the exact keypair bytes before either durable identity location
 * can be replaced. Native saveIdentity separately verifies its disk write. */
export async function sealVerifiedIdentity(identity: IdentityKeys,
  seal: (plaintext:string)=>Promise<{sealed:string}>,
  open: (sealed:string)=>Promise<{plaintext:string}>): Promise<{sealed:string}> {
  const expected=JSON.stringify(validateIdentityKeys(identity));
  const wrapped=await seal(expected);
  if(typeof wrapped?.sealed!=="string" || !wrapped.sealed)throw new Error("Identity wrapper unavailable");
  const decoded=await open(wrapped.sealed);
  if(decoded?.plaintext!==expected)throw new Error("Identity wrapper verification failed");
  return {sealed:wrapped.sealed};
}
async function wrapIdentity(identity:IdentityKeys):Promise<{sealed:string}> {
  return sealVerifiedIdentity(identity,plaintext=>vault.sealIdentity({plaintext}),sealed=>vault.openIdentity({sealed}));
}

/** Persist a verified recovery identity in the same Android Keystore and
 * crash-recovery locations as normal first-run identity initialization.
 * Call only after explicit empty-device confirmation.
 */
export function installRecoveredIdentity(value: IdentityKeys): Promise<void> {
  return identityAccess.write(async()=>{
    const identity = validateIdentityKeys(value);
    if (isNative()) {
      const wrapped = await wrapIdentity(identity);
      await vault.saveIdentity({ sealed: wrapped.sealed });
      await dbPutStrict("identity", "keys", wrapped);
      const [primary,native]=await Promise.all([
        dbGetStrict("identity","keys"),vault.loadIdentity(),
      ]);
      assertInstalledIdentityCopies(wrapped.sealed,primary,native);
    } else {
      await dbPutStrict("identity", "keys", identity);
      const saved=validateIdentityKeys(await dbGetStrict<IdentityKeys>("identity","keys") as IdentityKeys);
      if(saved.signing.publicKey!==identity.signing.publicKey||
         saved.signing.secretKey!==identity.signing.secretKey||
         saved.exchange.publicKey!==identity.exchange.publicKey||
         saved.exchange.secretKey!==identity.exchange.secretKey||saved.createdAt!==identity.createdAt)
        throw new Error("Recovered identity could not be verified");
    }
  });
}

export function eraseIdentityVault(): Promise<void> {
  return identityAccess.write(async()=>{if(isNative())await vault.clearIdentity();});
}


export interface KeyPair {
  publicKey: string; // base64
  secretKey: string; // base64
}

export interface IdentityKeys {
  signing: KeyPair; // Ed25519 for identity
  exchange: KeyPair; // X25519 for key exchange / encryption
  createdAt: number;
}

/**
 * Synchronous keypair generation for explicit non-boot call sites only.
 */
export function generateIdentityKeysSync(): IdentityKeys {
  const signingKP = nacl.sign.keyPair();
  const exchangeKP = nacl.box.keyPair();
  return {
    signing: {
      publicKey: encodeBase64(signingKP.publicKey),
      secretKey: encodeBase64(signingKP.secretKey),
    },
    exchange: {
      publicKey: encodeBase64(exchangeKP.publicKey),
      secretKey: encodeBase64(exchangeKP.secretKey),
    },
    createdAt: Date.now(),
  };
}

/** Reject unbounded/noncanonical encodings before allocating decoded keys. */
function decodeIdentityKey(value: unknown, bytes: number): Uint8Array {
  if (typeof value !== "string" || value.length !== 4 * Math.ceil(bytes / 3))
    throw new Error("Invalid stored identity key length");
  const decoded = decodeBase64(value);
  if (decoded.length !== bytes || encodeBase64(decoded) !== value) {
    decoded.fill(0);
    throw new Error("Invalid stored identity key encoding");
  }
  return decoded;
}

/** Validate stored keypairs before they can be used or restored. */
export function validateIdentityKeys(value: IdentityKeys): IdentityKeys {
  if (!value || !value.signing || !value.exchange ||
      // The wall clock may change after key creation, especially on an
      // offline device with an incorrect clock. Never lock a verified keypair
      // merely because its creation timestamp appears to be in the future.
      !Number.isSafeInteger(value.createdAt) || value.createdAt < 0)
    throw new Error("Invalid stored identity structure");
  let signingSecret: Uint8Array | undefined;
  let exchangeSecret: Uint8Array | undefined;
  let derivedSigning: ReturnType<typeof nacl.sign.keyPair.fromSeed> | undefined;
  let derivedExchange: ReturnType<typeof nacl.box.keyPair.fromSecretKey> | undefined;
  try {
    signingSecret = decodeIdentityKey(value.signing.secretKey, nacl.sign.secretKeyLength);
    exchangeSecret = decodeIdentityKey(value.exchange.secretKey, nacl.box.secretKeyLength);
    const signingPublic = decodeIdentityKey(value.signing.publicKey, nacl.sign.publicKeyLength);
    const exchangePublic = decodeIdentityKey(value.exchange.publicKey, nacl.box.publicKeyLength);
    // TweetNaCl fromSecretKey only copies the Ed25519 public suffix.
    // Re-derive from the seed and check BOTH the suffix and public record.
    derivedSigning = nacl.sign.keyPair.fromSeed(signingSecret.subarray(0,nacl.sign.seedLength));
    derivedExchange = nacl.box.keyPair.fromSecretKey(exchangeSecret);
    if (!nacl.verify(derivedSigning.publicKey, signingPublic) ||
        !nacl.verify(derivedSigning.secretKey, signingSecret) ||
        !nacl.verify(derivedExchange.publicKey, exchangePublic))
      throw new Error("Stored identity public/private keys do not match");
    return value;
  } finally {
    signingSecret?.fill(0);
    exchangeSecret?.fill(0);
    derivedSigning?.secretKey.fill(0);
    derivedExchange?.secretKey.fill(0);
  }
}

/**
 * Generate or load the local Ed25519 + X25519 identity.
 * Generation is delegated to the crypto Web Worker so the UI thread stays free
 * during first launch; the dynamic import avoids a module cycle.
 */
// Single flight prevents two simultaneous first-launch callers from generating
// different identities and overwriting one another.
const identityAccess=new IdentityAccessGate<IdentityKeys>();
export function getOrCreateIdentity(): Promise<IdentityKeys> {
  return identityAccess.read(loadOrCreateIdentity);
}

async function loadOrCreateIdentity(): Promise<IdentityKeys> {
  const existing = await dbGetStrict<IdentityKeys | { sealed: string }>("identity", "keys");
  if (isNative()) {
    if (existing && "sealed" in existing) {
      let identity: IdentityKeys;
      try {
        const unlocked = await vault.openIdentity({ sealed: existing.sealed });
        identity = validateIdentityKeys(JSON.parse(unlocked.plaintext) as IdentityKeys);
      } catch (primaryError) {
        // Only an invalid/corrupted primary key wrapper permits recovery.
        // A failed backup WRITE must not silently replace a valid identity
        // with another (possibly older) protected copy.
        const recovery = await vault.loadIdentity();
        if (!recovery.sealed || recovery.sealed === existing.sealed)
          throw primaryError;
        const unlocked = await vault.openIdentity({ sealed: recovery.sealed });
        const recovered = validateIdentityKeys(JSON.parse(unlocked.plaintext) as IdentityKeys);
        await dbPutStrict("identity", "keys", { sealed: recovery.sealed });
        console.warn("[identity] recovered original identity from protected native copy");
        return recovered;
      }
      await vault.saveIdentity({ sealed: existing.sealed });
      return identity;
    }
    if (existing && "signing" in existing) {
      validateIdentityKeys(existing);
      // Crash-safe migration: encrypt and persist a device-recovery copy before
      // replacing the old unprotected IndexedDB record.
      const wrapped = await wrapIdentity(existing);
      await vault.saveIdentity({ sealed: wrapped.sealed });
      await dbPutStrict("identity", "keys", wrapped);
      return validateIdentityKeys(existing);
    }
    const recovery = await vault.loadIdentity();
    if (recovery.sealed) {
      const unlocked = await vault.openIdentity({ sealed: recovery.sealed });
      const identity = validateIdentityKeys(JSON.parse(unlocked.plaintext) as IdentityKeys);
      await dbPutStrict("identity", "keys", { sealed: recovery.sealed });
      return validateIdentityKeys(identity);
    }
  } else if (existing && "signing" in existing) {
    return validateIdentityKeys(existing);
  }
  // Do not treat a malformed primary identity record or independently
  // committed profile/privacy settings as a truly new installation.
  const [legacyProfile,sealedProfile,hasPrivacySettings,recoveryCheckpoint] = await Promise.all([
    dbGetStrict<unknown>("settings","my-profile-v1"),
    dbGetStrict<unknown>("settings","my-profile-sealed-v1"),
    dbHasKeyPrefixStrict("settings","chat-preferences-"),
    dbGetStrict<unknown>("settings",TRANSFER_CHECKPOINT_KEY),
  ]);
  assertNoPriorIdentityEvidence(existing,[legacyProfile,sealedProfile],hasPrivacySettings,recoveryCheckpoint);
  // A wiped identity record (or lost Android Keystore) is NOT a new user.
  // Only an actually empty installation may generate a fresh onion address.
  // Check both current Dexie and legacy stores without reading message text.
  const { dxdb } = await import("./dexie-db");
  const counts = await Promise.all([
    dxdb.contacts.count(), dxdb.messages.count(), dxdb.outbox.count(),
    dxdb.inbox_raw.count(), dxdb.lifecycle.count(), dxdb.blobs.count(),
    dxdb.partial_chunks.count(), dbCountStrict("contacts"), dbCountStrict("messages"),
  ]);
  // An orphaned scheduled message or a sealed Tor frame is proof that
  // this device already had an identity. Do not discard either by replacing
  // the keypair. Both checks propagate errors rather than treating them as 0.
  const { countScheduledOutbox } = await import("./outbox");
  const scheduledMessages = await countScheduledOutbox();
  let nativeFrames = 0, nativeAcks = 0;
  if (isNative()) {
    const { isTorNativeAvailable, TorTransport } = await import("./tor-native");
    if (!isTorNativeAvailable())
      throw new Error("Native Tor bridge unavailable; cannot verify prior identity state");
    const [inbound,acks]=await Promise.all([TorTransport.inboundCount(),TorTransport.committedAckCount()]);
    nativeFrames=inbound?.count;
    nativeAcks=acks?.count;
  }
  assertCanGenerateNewIdentity({
    contacts: counts[0], messages: counts[1], outbox: counts[2],
    inbound: counts[3], lifecycle: counts[4], blobs: counts[5],
    chunks: counts[6], legacyContacts: counts[7], legacyMessages: counts[8],
    scheduledMessages, nativeFrames, nativeAcks,
  });
  const { generateIdentityKeysAsync } = await import("./crypto-async");
  const identity = validateIdentityKeys(await generateIdentityKeysAsync());
  // Another bootstrap may have committed a key while the worker generated
  // this candidate. Never overwrite that key using a stale empty read.
  const [latestIdentity,latestRecovery]=await Promise.all([
    dbGetStrict<unknown>("identity","keys"),dbGetStrict<unknown>("settings",TRANSFER_CHECKPOINT_KEY),
  ]);
  if(latestIdentity!==undefined||latestRecovery!==undefined)
    throw new Error("Identity or recovery state changed during bootstrap; retry");
  if (isNative()) {
    const wrapped = await wrapIdentity(identity);
    await vault.saveIdentity({ sealed: wrapped.sealed });
    await dbPutStrict("identity", "keys", wrapped);
  } else {
    await dbPutStrict("identity", "keys", identity);
  }
  return validateIdentityKeys(identity);
}

/**
 * Encrypt a message for a recipient using X25519 + XSalsa20-Poly1305 (NaCl box).
 */
export function encryptMessage(
  plaintext: string,
  recipientPublicKey: string,
  senderSecretKey: string,
): { ciphertext: string; nonce: string } {
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const msgBytes = decodeUTF8(plaintext);
  const pubKey = decodeBase64(recipientPublicKey);
  const secKey = decodeBase64(senderSecretKey);

  const encrypted = nacl.box(msgBytes, nonce, pubKey, secKey);
  if (!encrypted) throw new Error("Encryption failed");

  return {
    ciphertext: encodeBase64(encrypted),
    nonce: encodeBase64(nonce),
  };
}

/**
 * Decrypt a message from a sender.
 */
export function decryptMessage(
  ciphertext: string,
  nonce: string,
  senderPublicKey: string,
  recipientSecretKey: string,
): string {
  const decrypted = nacl.box.open(
    decodeBase64(ciphertext),
    decodeBase64(nonce),
    decodeBase64(senderPublicKey),
    decodeBase64(recipientSecretKey),
  );
  if (!decrypted) throw new Error("Decryption failed — invalid key or tampered data");
  return encodeUTF8(decrypted);
}

/**
 * Sign data with Ed25519.
 */
export function signData(data: string, secretKey: string): string {
  const sig = nacl.sign.detached(decodeUTF8(data), decodeBase64(secretKey));
  return encodeBase64(sig);
}

/**
 * Verify Ed25519 signature.
 */
export function verifySignature(data: string, signature: string, publicKey: string): boolean {
  return nacl.sign.detached.verify(
    decodeUTF8(data),
    decodeBase64(signature),
    decodeBase64(publicKey),
  );
}

/**
 * БОСС: Новый алгоритм генерации уникального ID.
 * Мы используем SHA-256 и переводим его в HEX (цифры и буквы A-F),
 * чтобы ID был солидным и уникальным.
 */
export function getKeyFingerprint(publicKey: string): string {
  try {
    const bytes = decodeBase64(publicKey);
    // Используем SHA-512 через NaCl для более длинного хеша
    const hash = nacl.hash(bytes);

    // Превращаем байты в HEX-строку (0-9, A-F)
    const hex = Array.from(hash)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase();

    // Берем 12 символов и разбиваем их дефисом для удобства чтения
    // Например: 4A2D-8B1C-E9F0
    const part1 = hex.substring(0, 4);
    const part2 = hex.substring(4, 8);
    const part3 = hex.substring(8, 12);

    return `${part1}-${part2}-${part3}`;
  } catch (e) {
    // A random fingerprint would undermine identity verification. Fail closed.
    throw new Error("Cannot calculate the identity key fingerprint", { cause: e });
  }
}

/**
 * PQXDH is not implemented in this application.
 *
 * This fail-closed compatibility stub intentionally rejects calls rather
 * than mislabeling random padding plus classic NaCl as post-quantum crypto.
 * Implement a real, reviewed ML-KEM + authenticated hybrid handshake with
 * versioned wire formats before enabling a PQXDH capability flag.
 */
export function pqxdhEncrypt(
  _plaintext: string,
  _recipientPublicKey: string,
  _senderSecretKey: string,
): { ciphertext: string; nonce: string; pqEntropy: string } {
  throw new Error("PQXDH is not available: post-quantum key agreement is not implemented");
}

export function pqxdhDecrypt(
  _ciphertext: string,
  _nonce: string,
  _senderPublicKey: string,
  _recipientSecretKey: string,
): string {
  throw new Error("PQXDH is not available: post-quantum key agreement is not implemented");
}
