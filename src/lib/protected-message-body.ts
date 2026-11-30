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
export async function prepareMessageBody<T extends StoredMessage>(
  row: T, acquire = bodyKey,
): Promise<T> {
  if (hasProtectedMessageBody(row)) throw new Error("Local message envelope in plaintext input");
  // The built-in, non-private welcome fixture remains readable by the
  // pristine-device identity-transfer guard without unlocking any key.
  if (isBuiltInWelcomeMessage(row) && row.caption === undefined && !row.media) return row;
  if (typeof row.text !== "string" || row.text.length > 200_000 ||
      (row.caption !== undefined && (typeof row.caption !== "string" || row.caption.length > 10_000)))
    throw new Error("Invalid private message body");
  if (row.text === "" && row.caption === undefined) return row;
  const key = await acquire();
  if (!key) return row;
  const payload = JSON.stringify([row.from, row.to, row.timestamp,
    encodeText(row.text), row.caption === undefined ? null : encodeText(row.caption as string)]);
  const sealed = await sealLocalRecord(key, TABLE, row.id, payload);
  if (await openLocalRecord(key, TABLE, row.id, sealed) !== payload)
    throw new Error("Message body round-trip failed");
  const { caption: _caption, ...rest } = row;
  return { ...rest, text: "", [FIELD]: sealed } as T;
}
export async function openMessageBody<T extends StoredMessage>(
  row: T, acquire = bodyKey,
): Promise<T> {
  if (!hasProtectedMessageBody(row)) return row;
  if (row.text !== "" || "caption" in row) throw new Error("Ambiguous protected message body");
  const key = await acquire();
  if (!key) throw new Error("Protected message requires original local key");
  const payload: unknown = JSON.parse(await openLocalRecord(key, TABLE, row.id,
    row[FIELD] as SealedLocalRecord));
  if (!Array.isArray(payload) || payload.length !== 5 ||
      payload[0] !== row.from || payload[1] !== row.to || payload[2] !== row.timestamp)
    throw new Error("Protected message identity mismatch");
  const text = decodeText(payload[3], 200_000);
  const caption = payload[4] === null ? undefined : decodeText(payload[4], 10_000);
  const { [FIELD]: _sealed, ...rest } = row;
  return { ...rest, text, ...(caption === undefined ? {} : { caption }) } as T;
}
/** Compare the immutable private-body version, not mutable ACK or media
 * state. Only the exact pre-authenticated envelope may be reused inside tx.
 */
export function sameMessageBody(a: StoredMessage, b: StoredMessage): boolean {
  if (a.id !== b.id || a.from !== b.from || a.to !== b.to || a.timestamp !== b.timestamp ||
      a.text !== b.text || a.caption !== b.caption ||
      hasProtectedMessageBody(a) !== hasProtectedMessageBody(b)) return false;
  if (!hasProtectedMessageBody(a)) return true;
  const x = a[FIELD] as Partial<SealedLocalRecord> | null;
  const y = b[FIELD] as Partial<SealedLocalRecord> | null;
  return !!x && !!y && x.version === y.version && x.algorithm === y.algorithm &&
    x.nonce === y.nonce && x.ciphertext === y.ciphertext;
}
export function useAuthenticatedBody(current: StoredMessage, snapshot: StoredMessage | undefined,
  opened: StoredMessage | undefined): StoredMessage {
  if (!hasProtectedMessageBody(current)) return current;
  if (!snapshot || !opened || !sameMessageBody(current, snapshot))
    throw new Error("Message changed during authentication; retry");
  const { [FIELD]: _sealed, ...rest } = current;
  return { ...rest, text: opened.text,
    ...(opened.caption === undefined ? {} : { caption: opened.caption }) };
}
