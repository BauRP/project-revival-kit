/**
 * Encrypted portable Trivo backup V2.
 *
 * No servers or network requests. WebCrypto PBKDF2-SHA256 with per-backup
 * 256-bit random salt and AES-256-GCM with a fresh 96-bit nonce.
 * The old NaCl/SHA512 V1 format stays read-only for compatibility.
 */
const MAGIC = "TRIVO-BACKUP-V2";
const ITERATIONS = 600_000;
const MAX_ENCODED_CIPHERTEXT = 256 * 1024 * 1024;
/** AES-GCM adds 16 bytes, Base64 rounds up to a group of four. */
export function assertBackupV2PlaintextSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > (MAX_ENCODED_CIPHERTEXT / 4) * 3 - 16)
    throw new Error("Backup is too large for the supported encrypted archive format");
}
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

export interface BackupEnvelopeV2 {
  magic: typeof MAGIC;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  salt: string;
  cipher: "AES-256-GCM";
  iv: string;
  ciphertext: string;
  createdAt: number;
}
const base64 = (input: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < input.length; i += 0x8000)
    binary += String.fromCharCode(...input.subarray(i, i + 0x8000));
  return btoa(binary);
};
const bytes = (value: string, maxChars: number): Uint8Array => {
  if (typeof value !== "string" || value.length > maxChars ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0)
    throw new Error("Invalid backup encoding");
  const padding=value.endsWith("==")?2:value.endsWith("=")?1:0;
  if (padding) {
    const index="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(value[value.length-padding-1]);
    if (index<0 || (index & (padding===2?15:3))!==0) throw new Error("Invalid backup encoding");
  }
  try { return Uint8Array.from(atob(value), (c) => c.charCodeAt(0)); }
  catch { throw new Error("Invalid backup encoding"); }
};

async function derive(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  if (typeof password !== "string" || password.trim().length < 12)
    throw new Error("Use a backup password of at least 12 characters");
  if (!globalThis.crypto?.subtle) throw new Error("Secure on-device cryptography is unavailable");
  const passwordBytes = enc.encode(password);
  let material: CryptoKey;
  try {
    material = await crypto.subtle.importKey("raw", passwordBytes, "PBKDF2", false, ["deriveKey"]);
  } finally { passwordBytes.fill(0); }
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: new Uint8Array(salt), iterations },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}
export async function encryptBackupV2(plaintext: string, password: string): Promise<BackupEnvelopeV2> {
  // Reject obviously oversized input before encoding, then enforce UTF-8
  // byte size before costly PBKDF2/encryption and Base64 expansion.
  assertBackupV2PlaintextSize(plaintext.length);
  const encoded = enc.encode(plaintext);
  try {
    assertBackupV2PlaintextSize(encoded.length);
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await derive(password, salt, ITERATIONS);
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
    return {
      magic: MAGIC, kdf: "PBKDF2-SHA256", iterations: ITERATIONS,
      salt: base64(salt), cipher: "AES-256-GCM", iv: base64(iv),
      ciphertext: base64(new Uint8Array(ciphertext)), createdAt: Date.now(),
    };
  } finally { encoded.fill(0); }
}
export async function decryptBackupV2(envelope: BackupEnvelopeV2, password: string): Promise<string> {
  if (!envelope || envelope.magic !== MAGIC || envelope.kdf !== "PBKDF2-SHA256" ||
      envelope.cipher !== "AES-256-GCM" || envelope.iterations !== ITERATIONS ||
      typeof envelope.createdAt !== "number" || !Number.isSafeInteger(envelope.createdAt) ||
      envelope.createdAt <= 0 || envelope.createdAt > Date.now() + 600_000)
    throw new Error("Unsupported or invalid encrypted backup");
  const salt = bytes(envelope.salt, 64);
  const iv = bytes(envelope.iv, 32);
  if (salt.length !== 32 || iv.length !== 12)
    throw new Error("Invalid backup salt or nonce");
  // Avoid allocating massive hostile base64 blobs before the size is checked.
  // Restrict untrusted uploads before decoding or deriving an expensive key.
  // The envelope is JSON/base64, so enforce the encoded size as well.
  const ciphertext = bytes(envelope.ciphertext, MAX_ENCODED_CIPHERTEXT);
  if (ciphertext.length < 16) throw new Error("Invalid backup ciphertext");
  try {
    const key = await derive(password, salt, envelope.iterations);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(iv) }, key, new Uint8Array(ciphertext),
    );
    const owned = new Uint8Array(plain);
    try { return dec.decode(owned); }
    finally { owned.fill(0); }
  } catch {
    throw new Error("Incorrect password or damaged backup file");
  } finally { ciphertext.fill(0); salt.fill(0); iv.fill(0); }
}
