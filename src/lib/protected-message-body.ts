/** Encrypt private message text/caption while retaining routing, expiry
 * and attachment references required by existing atomic privacy checks.
 * Only local storage uses this format; transport and backup remain portable.
 */
import type { StoredMessage } from "./dexie-db";
import { platform } from "./platform";
import { isBuiltInWelcomeMessage } from "./transfer-pristine-policy";
import { sealLocalRecord, openLocalRecord, type SealedLocalRecord } from "./local-record-crypto";
const TABLE = "history_message_body";
const FIELD = "sealedMessageBody";
const BODY_FORMAT = 2;
type BodyEnvelope = SealedLocalRecord & { bodyFormat?: number };
/** Migration hint only; actual opens verify authenticated payload too. */
export function needsProtectedBodyUpgrade(row: StoredMessage): boolean {
  const envelope=row[FIELD] as Partial<BodyEnvelope> | null | undefined;
  return hasProtectedMessageBody(row) && !!envelope &&
    envelope.bodyFormat===undefined && envelope.version===1 &&
    envelope.algorithm==="AES-256-GCM" && typeof envelope.ciphertext==="string";
}
export function protectedBodyMigrationCost(row: StoredMessage): number {
  const envelope=row[FIELD] as Partial<BodyEnvelope> | null | undefined;
  return typeof envelope?.ciphertext==="string" ? envelope.ciphertext.length : 0;
}
export function hasProtectedMessageBody(row: unknown): boolean {
  return !!row && typeof row === "object" && Object.prototype.hasOwnProperty.call(row, FIELD);
}
async function bodyKey(): Promise<CryptoKey | null> {
  if (platform() !== "android") return null;
  const { acquireLocalDataKey } = await import("./protected-record-inventory");
  return acquireLocalDataKey();
}
// Preserve every UTF-16 code unit (including lone surrogates) and bound
// worst-case encoding: 200k code units fit within the 1 MiB local cipher.
function encodeText(text: string): string {
  let binary = "";
  for (let j = 0; j < text.length; j++) {
    const c = text.charCodeAt(j);
    binary += String.fromCharCode(c & 255, c >>> 8);
  }
  return btoa(binary);
}
function decodeText(value: unknown, limit: number): string {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(limit * 2 / 3))
    throw new Error("Invalid authenticated message text");
  const binary = atob(value);
  if (binary.length % 2 || binary.length / 2 > limit || btoa(binary) !== value)
    throw new Error("Invalid authenticated message text");
  let text = "";
  for (let j = 0; j < binary.length; j += 2)
    text += String.fromCharCode(binary.charCodeAt(j) | (binary.charCodeAt(j + 1) << 8));
  return text;
}
/** Keep the fields needed by atomic expiry and preview checks readable,
 * but authenticate immutable privacy settings inside the AES-GCM payload.
 * Consumption and delivery state may legitimately advance independently. */
function privacyBinding(row: StoredMessage): string {
  const deadline=row.deleteAt;
  if (deadline!==undefined && deadline!==null &&
      (typeof deadline!=="number" || !Number.isSafeInteger(deadline) || deadline<=0))
    throw new Error("Invalid protected message retention");
  for (const flag of ["silent","oneTimeView","roundVideo"])
    if (row[flag]!==undefined && typeof row[flag]!=="boolean")
      throw new Error("Invalid protected message privacy flag");
  return JSON.stringify([deadline??null,row.silent===true,row.oneTimeView===true,row.roundVideo===true]);
}
export function sameMessagePrivacyBinding(a: StoredMessage,b: StoredMessage): boolean {
  try { return privacyBinding(a)===privacyBinding(b); }
  catch { return false; }
}
export async function prepareMessageBody(
  row: StoredMessage, acquire = bodyKey,
): Promise<StoredMessage> {
  if (hasProtectedMessageBody(row)) throw new Error("Local message envelope in plaintext input");
  // The built-in, non-private welcome fixture remains readable by the
  // pristine-device identity-transfer guard without unlocking any key.
  if (isBuiltInWelcomeMessage(row) && row.caption === undefined && !row.media) return row;
  if (typeof row.text !== "string" || row.text.length > 200_000 ||
      (row.caption !== undefined && (typeof row.caption !== "string" || row.caption.length > 10_000)))
    throw new Error("Invalid private message body");
  // An attachment-only message still has private retention/view policy.
  if (row.text === "" && row.caption === undefined && !row.media) return row;
  const key = await acquire();
  if (!key) return row;
  const payload = JSON.stringify([row.from, row.to, row.timestamp,
    encodeText(row.text), row.caption === undefined ? null : encodeText(row.caption as string),
    privacyBinding(row)]);
  const sealed = await sealLocalRecord(key, TABLE, row.id, payload);
  if (await openLocalRecord(key, TABLE, row.id, sealed) !== payload)
    throw new Error("Message body round-trip failed");
  const { caption: _caption, ...rest } = row;
  return { ...rest, text: "", [FIELD]: { ...sealed, bodyFormat: BODY_FORMAT } };
}
async function readProtectedBody(row: StoredMessage,key: CryptoKey): Promise<unknown[]> {
  if (row.text !== "" || "caption" in row) throw new Error("Ambiguous protected message body");
  const envelope=row[FIELD] as BodyEnvelope;
  const payload: unknown = JSON.parse(await openLocalRecord(key, TABLE, row.id,envelope));
  // Existing five-element ciphertext is intentionally readable. New
  // six-element envelopes also bind the privacy fields; changing the outer
  // metadata cannot change the authenticated original choice.
  if (!Array.isArray(payload) || (payload.length !== 5 && payload.length !== 6) ||
      payload[0] !== row.from || payload[1] !== row.to || payload[2] !== row.timestamp)
    throw new Error("Protected message identity mismatch");
  if ((envelope.bodyFormat!==undefined && (envelope.bodyFormat!==BODY_FORMAT || payload.length!==6)) ||
      (payload.length===6 && payload[5]!==privacyBinding(row)))
    throw new Error("Protected message privacy metadata mismatch");
  return payload;
}
export async function openMessageBody(
  row: StoredMessage, acquire = bodyKey,
): Promise<StoredMessage> {
  if (!hasProtectedMessageBody(row)) return row;
  const key = await acquire();
  if (!key) throw new Error("Protected message requires original local key");
  const payload=await readProtectedBody(row,key);
  const text = decodeText(payload[3], 200_000);
  const caption = payload[4] === null ? undefined : decodeText(payload[4], 10_000);
  const { [FIELD]: _sealed, ...rest } = row;
  return { ...rest, text, ...(caption === undefined ? {} : { caption }) };
}
/** Authenticate legacy ciphertext before upgrading. Old unbound privacy
 * settings cannot be retrospectively proven; bind their validated values. */
export async function prepareProtectedBodyUpgrade(
  row: StoredMessage, acquire=bodyKey,
): Promise<StoredMessage | undefined> {
  if (!needsProtectedBodyUpgrade(row)) return undefined;
  const key=await acquire();
  if (!key) throw new Error("Protected message requires original local key");
  const payload=await readProtectedBody(row,key);
  decodeText(payload[3],200_000);
  if (payload[4]!==null) decodeText(payload[4],10_000);
  const binding=privacyBinding(row);
  let envelope=row[FIELD] as BodyEnvelope;
  if (payload.length===5) {
    const next=JSON.stringify([...payload,binding]);
    envelope=await sealLocalRecord(key,TABLE,row.id,next);
    if (await openLocalRecord(key,TABLE,row.id,envelope)!==next)
      throw new Error("Message privacy upgrade round-trip failed");
  }
  return {...row,[FIELD]:{...envelope,bodyFormat:BODY_FORMAT}};
}
/** Compare the immutable private-body version, not mutable ACK or media
 * state. Only the exact pre-authenticated envelope may be reused inside tx.
 */
export function sameMessageBody(a: StoredMessage, b: StoredMessage): boolean {
  if (a.id !== b.id || a.from !== b.from || a.to !== b.to || a.timestamp !== b.timestamp ||
      a.text !== b.text || a.caption !== b.caption ||
      !sameMessagePrivacyBinding(a,b) ||
      hasProtectedMessageBody(a) !== hasProtectedMessageBody(b)) return false;
  if (!hasProtectedMessageBody(a)) return true;
  const x = a[FIELD] as Partial<BodyEnvelope> | null;
  const y = b[FIELD] as Partial<BodyEnvelope> | null;
  return !!x && !!y && x.version === y.version && x.algorithm === y.algorithm &&
    x.nonce === y.nonce && x.ciphertext === y.ciphertext && x.bodyFormat === y.bodyFormat;
}
export function useAuthenticatedBody(current: StoredMessage, snapshot: StoredMessage | undefined,
  opened: StoredMessage | undefined): StoredMessage {
  if (!hasProtectedMessageBody(current)) {
    // A concurrent plaintext replacement must not bypass authentication
    // of a protected row that existed when this dispatch began.
    if (snapshot && hasProtectedMessageBody(snapshot))
      throw new Error("Message protection changed during authentication; retry");
    return current;
  }
  if (!snapshot || !opened || !sameMessageBody(current, snapshot))
    throw new Error("Message changed during authentication; retry");
  const { [FIELD]: _sealed, ...rest } = current;
  return { ...rest, text: opened.text,
    ...(opened.caption === undefined ? {} : { caption: opened.caption }) };
}
