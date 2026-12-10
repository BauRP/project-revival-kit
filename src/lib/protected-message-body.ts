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
const BODY_FORMAT = 3;
type BodyEnvelope = SealedLocalRecord & { bodyFormat?: number };
/** Migration hint only; actual opens verify authenticated payload too. */
export function needsProtectedBodyUpgrade(row: StoredMessage): boolean {
  const envelope=row[FIELD] as Partial<BodyEnvelope> | null | undefined;
  return hasProtectedMessageBody(row) && !!envelope &&
    (envelope.bodyFormat===undefined || envelope.bodyFormat===2) && envelope.version===1 &&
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
/** Bind the six portable attachment identity fields, not ephemeral URLs.
 * Older incomplete descriptors remain readable if present fields are
 * bounded scalars; never manufacture missing legacy metadata. */
function attachmentDescriptor(row: StoredMessage): string | null {
  const media=row.media;
  if (media==null) return null;
  if (typeof media!=="object" || Array.isArray(media)) throw new Error("Invalid protected attachment descriptor");
  const m=media as Record<string,unknown>;
  const values=["fileId","id","name","size","mimeType","type"].map(field=>{
    const value=m[field];
    if (value==null) return null;
    if (field==="size") {
      if (typeof value!=="number" || !Number.isSafeInteger(value) || value<0 || value>1024*1024*1024)
        throw new Error("Invalid protected attachment size");
    } else if (typeof value!=="string" || value.length>1024) {
      throw new Error("Invalid protected attachment metadata");
    }
    return value;
  });
  return JSON.stringify(values);
}
function consumedFlag(row: StoredMessage): boolean {
  if (row.oneTimeConsumed!==undefined && typeof row.oneTimeConsumed!=="boolean")
    throw new Error("Invalid protected attachment consumption");
  return row.oneTimeConsumed===true;
}
async function attachmentDigest(row: StoredMessage): Promise<string|null> {
  const descriptor=attachmentDescriptor(row);
  if (descriptor===null) return null;
  const bytes=new TextEncoder().encode(descriptor);
  try {
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),
      b=>b.toString(16).padStart(2,"0")).join("");
  } finally { bytes.fill(0); }
}
async function attachmentBinding(row: StoredMessage): Promise<[string|null,boolean]> {
  return [await attachmentDigest(row),consumedFlag(row)];
}
/** Directional snapshot check. A shared consumed-file tombstone may clear
 * media on other messages too, but cannot restore a previously cleared file. */
export function sameMessageMediaTransition(previous: StoredMessage,current: StoredMessage): boolean {
  try {
    const before=consumedFlag(previous), after=consumedFlag(current);
    const a=attachmentDescriptor(previous), b=attachmentDescriptor(current);
    if (before && !after) return false;
    if (after && b===null) return true;
    return before===after && a===b;
  } catch { return false; }
}
async function verifyAttachmentBinding(row: StoredMessage,value: unknown): Promise<void> {
  if (!Array.isArray(value) || value.length!==2 ||
      !(value[0]===null || (typeof value[0]==="string" && /^[a-f0-9]{64}$/.test(value[0]))) ||
      typeof value[1]!=="boolean")
    throw new Error("Invalid authenticated attachment binding");
  const [digest,consumed]=await attachmentBinding(row);
  if ((value[1] && !consumed) ||
      (!(consumed && digest===null) && (value[0]!==digest || value[1]!==consumed)))
    throw new Error("Protected message attachment metadata mismatch");
}

/** Empty consumed or retention-sensitive rows still carry authenticated
 * privacy authority even after their attachment has been cleared. */
export function hasPrivateMessageBodyFields(row:StoredMessage):boolean{
  return row.text!=="" || row.caption!==undefined || !!row.media ||
    row.deleteAt!=null || row.oneTimeConsumed===true || row.oneTimeView===true ||
    row.silent===true || row.roundVideo===true;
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
  if (!hasPrivateMessageBodyFields(row)) return row;
  const key = await acquire();
  if (!key) return row;
  const payload = JSON.stringify([row.from, row.to, row.timestamp,
    encodeText(row.text), row.caption === undefined ? null : encodeText(row.caption as string),
    privacyBinding(row), await attachmentBinding(row)]);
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
  // Formats 1/2 remain readable; format 3 binds attachment identity.
  if (!Array.isArray(payload) || ![5,6,7].includes(payload.length) ||
      payload[0] !== row.from || payload[1] !== row.to || payload[2] !== row.timestamp)
    throw new Error("Protected message identity mismatch");
  if ((envelope.bodyFormat!==undefined &&
      !((envelope.bodyFormat===2 && payload.length===6) ||
        (envelope.bodyFormat===BODY_FORMAT && payload.length===7))) ||
      (payload.length>=6 && payload[5]!==privacyBinding(row)))
    throw new Error("Protected message privacy metadata mismatch");
  if (payload.length===7) await verifyAttachmentBinding(row,payload[6]);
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
  if (payload.length<7) {
    const next=JSON.stringify([...payload.slice(0,5),binding,await attachmentBinding(row)]);
    envelope=await sealLocalRecord(key,TABLE,row.id,next);
    if (await openLocalRecord(key,TABLE,row.id,envelope)!==next)
      throw new Error("Message privacy upgrade round-trip failed");
  }
  return {...row,[FIELD]:{...envelope,bodyFormat:BODY_FORMAT}};
}
/** Compare snapshot to current, allowing ACK and monotonic consumed removal.
 * Only the exact pre-authenticated envelope may be reused inside tx.
 */
export function sameMessageBody(a: StoredMessage, b: StoredMessage): boolean {
  if (a.id !== b.id || a.from !== b.from || a.to !== b.to || a.timestamp !== b.timestamp ||
      a.text !== b.text || a.caption !== b.caption ||
      !sameMessagePrivacyBinding(a,b) || !sameMessageMediaTransition(a,b) ||
      hasProtectedMessageBody(a) !== hasProtectedMessageBody(b)) return false;
  if (!hasProtectedMessageBody(a)) return true;
  const x = a[FIELD] as Partial<BodyEnvelope> | null;
  const y = b[FIELD] as Partial<BodyEnvelope> | null;
  return !!x && !!y && x.version === y.version && x.algorithm === y.algorithm &&
    x.nonce === y.nonce && x.ciphertext === y.ciphertext && x.bodyFormat === y.bodyFormat;
}
/** Backup reaction import must use an authenticated exact parent, not a
 * mutable routing/index snapshot. Delivery status may advance as before. */
export function matchesRestoredReactionParent(current:StoredMessage|undefined,
  authenticated:StoredMessage|undefined):boolean{
  return !!current&&!!authenticated&&sameMessageBody(current,authenticated)&&sameMessageBody(authenticated,current);
}
/** Expiry cleanup must not erase a protected record from a mutable index
 * value alone. A previously protected ID cannot be downgraded during proof. */
export function matchesAuthenticatedExpiry(current:StoredMessage,snapshot:StoredMessage|undefined,
  wasProtected:boolean):boolean{
  if(!wasProtected&&!hasProtectedMessageBody(current))return true;
  return !!snapshot&&hasProtectedMessageBody(current)&&hasProtectedMessageBody(snapshot)&&
    sameMessageBody(snapshot,current)&&sameMessageBody(current,snapshot);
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
  if (!snapshot || !opened || !sameMessageBody(snapshot, current))
    throw new Error("Message changed during authentication; retry");
  const { [FIELD]: _sealed, ...rest } = current;
  return { ...rest, text: opened.text,
    ...(opened.caption === undefined ? {} : { caption: opened.caption }) };
}


/** A short-lived, transfer-owned proof of the exact message version.
 * Crypto happens outside transactions; a transaction may only compare a
 * previously authenticated snapshot, never trust mutable metadata alone.
 * Keep only a bounded number of snapshots, without opened message text. */
export class AttachmentParentProofs {
  private readonly snapshots = new Map<string, StoredMessage>();
  constructor(private readonly verify: (row: StoredMessage) => Promise<StoredMessage> = openMessageBody) {}
  matches(row: StoredMessage): boolean {
    const previous = this.snapshots.get(row.id);
    return !!previous && sameMessageBody(previous,row) && sameMessageBody(row,previous);
  }
  async authenticate(row: StoredMessage): Promise<boolean> {
    if (this.matches(row)) return true;
    // Never cache a caller-owned mutable object as proof. The exact fields
    // used by sameMessageBody are scalar or one-level descriptor/envelope.
    const media = row.media, envelope = row[FIELD];
    const snapshot: StoredMessage = {...row,
      ...(media && typeof media === "object" && !Array.isArray(media) ? {media:{...media}} : {}),
      ...(envelope && typeof envelope === "object" && !Array.isArray(envelope) ? {[FIELD]:{...envelope}} : {}),
    };
    try { await this.verify(snapshot); }
    catch { return false; }
    if (!sameMessageBody(snapshot,row) || !sameMessageBody(row,snapshot)) return false;
    this.snapshots.delete(snapshot.id);
    this.snapshots.set(snapshot.id,snapshot);
    if (this.snapshots.size > 16) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest !== undefined) this.snapshots.delete(oldest);
    }
    return true;
  }
}
