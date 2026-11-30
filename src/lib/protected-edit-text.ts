/** Encrypt the edited text separately from lifecycle flags. Keeping flags
 * readable preserves existing delete/pin authorization and atomic tombstones.
 * Only the local persistence path sees this envelope; Tor and V3 do not.
 */
import { platform } from "./platform";
import { sealLocalRecord, openLocalRecord, type SealedLocalRecord } from "./local-record-crypto";
import type { LifecycleRecord } from "./dexie-db";

const TABLE = "history_edit_text";
export const SEALED_EDIT_FIELD = "sealedEditedText";

export function hasProtectedEdit(data: unknown): boolean {
  return !!data && typeof data === "object" && !Array.isArray(data) &&
    Object.prototype.hasOwnProperty.call(data, SEALED_EDIT_FIELD);
}
export function hasProtectedEditRow(row: unknown): boolean {
  return !!row && typeof row === "object" && hasProtectedEdit((row as { data?: unknown }).data);
}
export async function historyEditDataKey(): Promise<CryptoKey | null> {
  if (platform() !== "android") return null;
  const { acquireLocalDataKey } = await import("./protected-record-inventory");
  return acquireLocalDataKey();
}

export async function prepareEditPatch(
  key: string, patch: Record<string, unknown>, acquireKey = historyEditDataKey,
): Promise<Record<string, unknown>> {
  if (hasProtectedEdit(patch)) throw new Error("Private edit envelope cannot be supplied as plaintext");
  if (typeof patch.editedText !== "string") return { ...patch };
  if (patch.editedText.length > 200_000 || patch.isEdited !== true)
    throw new Error("Invalid edit text");
  const cryptoKey = await acquireKey();
  if (!cryptoKey) return { ...patch };
  // JSON string encoding preserves even lone UTF-16 surrogates.
  const text = JSON.stringify(patch.editedText);
  const sealed = await sealLocalRecord(cryptoKey, TABLE, key, text);
  if (await openLocalRecord(cryptoKey, TABLE, key, sealed) !== text)
    throw new Error("Edit round-trip failed");
  const { editedText: _text, ...rest } = patch;
  return { ...rest, [SEALED_EDIT_FIELD]: sealed };
}

/** Pins must not erase an existing edit; a fresh edit replaces the previous
 * representation and a terminal delete removes both representations.
 */
export function mergeStoredEdit(
  previous: Record<string, unknown>, patch: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...previous, ...patch };
  if (hasProtectedEdit(patch)) delete next.editedText;
  else if (typeof patch.editedText === "string") delete next[SEALED_EDIT_FIELD];
  if (patch.isEdited === false || patch.deletedForEveryone === true) {
    delete next.editedText;
    delete next[SEALED_EDIT_FIELD];
  }
  return next;
}

export async function openStoredEdit(
  row: LifecycleRecord, acquireKey = historyEditDataKey,
): Promise<LifecycleRecord> {
  if (!hasProtectedEdit(row.data)) return row;
  if (row.key !== `${row.chatKey}::${row.messageId}` ||
      row.data.isEdited !== true || "editedText" in row.data ||
      row.data.deletedForEveryone === true ||
      (Array.isArray(row.data.deletedFor) && row.data.deletedFor.length > 0))
    throw new Error("Invalid protected edit row");
  const key = await acquireKey();
  if (!key) throw new Error("Protected edit requires original local key");
  const text: unknown = JSON.parse(await openLocalRecord(
    key, TABLE, row.key, row.data[SEALED_EDIT_FIELD] as SealedLocalRecord,
  ));
  if (typeof text !== "string" || text.length > 200_000)
    throw new Error("Invalid authenticated edit text");
  const { [SEALED_EDIT_FIELD]: _sealed, ...data } = row.data;
  return { ...row, data: { ...data, editedText: text } };
}
