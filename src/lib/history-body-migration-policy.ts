/** Pure compare-and-swap policy for incremental private history migration.
 * Crypto is performed before the database transaction. The current record
 * always supplies mutable flags, delivery state and attachment metadata.
 */
import type { StoredMessage, LifecycleRecord } from "./dexie-db";
import { hasProtectedMessageBody, sameMessageBody, sameMessagePrivacyBinding, sameMessageMediaTransition, needsProtectedBodyUpgrade, openMessageBody } from "./protected-message-body";
import { hasProtectedEdit, mergeStoredEdit } from "./protected-edit-text";
import { isBuiltInWelcomeMessage } from "./transfer-pristine-policy";
import { isMessageWithinRetention } from "./message-retention";
import { sameHistoryJson } from "./history-json-snapshot";

export function needsMessageBodyMigration(row: StoredMessage): boolean {
  return !hasProtectedMessageBody(row) &&
    !(isBuiltInWelcomeMessage(row) && row.caption === undefined && !row.media) &&
    typeof row.text === "string" && row.text.length <= 200_000 &&
    (row.caption === undefined || (typeof row.caption === "string" && row.caption.length <= 10_000)) &&
    (row.text.length > 0 || typeof row.caption === "string" || !!row.media) &&
    isMessageWithinRetention(row);
}
export function migratedMessageBody(
  snapshot: StoredMessage, prepared: StoredMessage, current: StoredMessage | undefined,
  deleted: boolean,
): StoredMessage | undefined {
  if (deleted || !current || !needsMessageBodyMigration(current) ||
      !sameMessageBody(snapshot, current) || !hasProtectedMessageBody(prepared) ||
      prepared.id !== snapshot.id || prepared.from !== snapshot.from ||
      prepared.to !== snapshot.to || prepared.timestamp !== snapshot.timestamp ||
      !sameMessagePrivacyBinding(prepared,current) || !sameMessageMediaTransition(prepared,current) ||
      prepared.text !== "" || "caption" in prepared) return undefined;
  const { caption: _caption, ...rest } = current;
  return { ...rest, text: "", sealedMessageBody: prepared.sealedMessageBody };
}
/** Commit only a previously authenticated upgrade of the exact old row. */
export function migratedProtectedBody(
  snapshot: StoredMessage, prepared: StoredMessage, current: StoredMessage | undefined,
  deleted: boolean,
): StoredMessage | undefined {
  if (deleted || !current || !isMessageWithinRetention(current) ||
      !needsProtectedBodyUpgrade(snapshot) || !sameMessageBody(snapshot,current) ||
      !hasProtectedMessageBody(prepared) || needsProtectedBodyUpgrade(prepared) ||
      prepared.id!==snapshot.id || prepared.from!==snapshot.from ||
      prepared.to!==snapshot.to || prepared.timestamp!==snapshot.timestamp ||
      !sameMessagePrivacyBinding(prepared,current) || !sameMessageMediaTransition(prepared,current) ||
      prepared.text!=="" || "caption" in prepared) return undefined;
  return {...current,sealedMessageBody:prepared.sealedMessageBody};
}
export function needsEditMigration(row: LifecycleRecord): boolean {
  return !!row.data && row.key === `${row.chatKey}::${row.messageId}` &&
    row.data.isEdited === true && typeof row.data.editedText === "string" &&
    row.data.editedText.length <= 200_000 &&
    !hasProtectedEdit(row.data) && row.data.deletedForEveryone !== true &&
    !(Array.isArray(row.data.deletedFor) && row.data.deletedFor.length > 0);
}
export function migratedEdit(
  snapshot: LifecycleRecord, prepared: Record<string, unknown>,
  current: LifecycleRecord | undefined, parent: StoredMessage | undefined, deleted: boolean,
): LifecycleRecord | undefined {
  if (deleted || !parent || !isMessageWithinRetention(parent) || !current ||
      !needsEditMigration(current) || !hasProtectedEdit(prepared) ||
      parent.id !== snapshot.messageId ||
      current.key !== snapshot.key || current.chatKey !== snapshot.chatKey ||
      current.messageId !== snapshot.messageId ||
      current.data.editedText !== snapshot.data.editedText) return undefined;
  return { ...current, data: mergeStoredEdit(current.data, prepared) };
}

/** Authenticate before preparing a child migration; never await crypto
 * inside the write transaction. Missing/expired parents are not authority. */
export async function authenticateHistoryMigrationParent(
  row:StoredMessage|undefined, messageId:string,
  open:(row:StoredMessage)=>Promise<StoredMessage>=openMessageBody,
):Promise<StoredMessage|undefined>{
  if(!row||row.id!==messageId||!isMessageWithinRetention(row))return undefined;
  await open(row);
  return isMessageWithinRetention(row)?row:undefined;
}
export function sameHistoryMigrationParent(
  snapshot:StoredMessage|undefined,current:StoredMessage|undefined,messageId:string,
):boolean{
  return !!snapshot && !!current && snapshot.id===messageId &&
    current.id===messageId && isMessageWithinRetention(current) &&
    sameMessageBody(snapshot,current);
}
export function editMigrationParentMatches(row:LifecycleRecord,parent:StoredMessage|undefined):boolean{
  return !!parent && parent.id===row.messageId && !!parent.from && !!parent.to &&
    parent.from!==parent.to && [parent.from,parent.to].sort().join("__")===row.chatKey;
}

/** Exact persisted edit/pin read snapshot. Explicit undefined is legitimate
 * for a cleared pin; compare the presence of every top-level data field
 * before comparing nested portable values (including sealed edit bytes). */
export function sameLifecycleReadSnapshot(a:LifecycleRecord,b:LifecycleRecord|undefined):boolean{
  if(!b||a.key!==b.key||a.chatKey!==b.chatKey||a.messageId!==b.messageId||a.updatedAt!==b.updatedAt||
    !a.data||!b.data||typeof a.data!=="object"||typeof b.data!=="object"||
    Array.isArray(a.data)||Array.isArray(b.data))return false;
  const keys=Object.keys(a.data);
  return keys.length===Object.keys(b.data).length&&keys.every(key=>
    Object.prototype.hasOwnProperty.call(b.data,key)&&
    (Object.is(a.data[key],b.data[key])||sameHistoryJson(a.data[key],b.data[key])));
}
export function mayExposeLifecycleSnapshot(row:LifecycleRecord,current:LifecycleRecord|undefined,
  parent:StoredMessage|undefined,latestParent:StoredMessage|undefined,deleted:unknown):boolean{
  return deleted===undefined&&editMigrationParentMatches(row,parent)&&
    sameHistoryMigrationParent(parent,latestParent,row.messageId)&&
    sameLifecycleReadSnapshot(row,current)&&current?.data.deletedForEveryone!==true&&
    !(Array.isArray(current?.data.deletedFor)&&current.data.deletedFor.length>0);
}
