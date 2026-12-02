/** Convert device-bound history to portable plaintext INSIDE the existing
 * password-encrypted backup path. Never export a device-bound envelope or
 * silently skip a damaged protected record. Does not enable live encryption.
 */
import type { StoredMessage, LifecycleRecord } from "./dexie-db";
import { looksLikeProtectedHistoryRow, openHistoryMessage, openHistoryLifecycle } from "./protected-history-record";
import { assertPortableBackupFits } from "./backup-budget";
import { hasProtectedEditRow, openStoredEdit } from "./protected-edit-text";
import { hasProtectedMessageBody, openMessageBody } from "./protected-message-body";
import { hasProtectedReaction, openStoredReaction } from "./protected-reaction";

export async function decodePortableHistory(
  messages: readonly StoredMessage[],
  lifecycle: readonly LifecycleRecord[],
  acquireKey: () => Promise<CryptoKey | null>,
): Promise<{ messages: StoredMessage[]; lifecycle: LifecycleRecord[] }> {
  const records = messages.length + lifecycle.length;
  assertPortableBackupFits({ mediaBytes: 0, textCodeUnits: 0, records });
  const protectedExists = messages.some(row => looksLikeProtectedHistoryRow(row) || hasProtectedMessageBody(row)) ||
    lifecycle.some(row => looksLikeProtectedHistoryRow(row) || hasProtectedEditRow(row) || hasProtectedReaction(row));
  if (!protectedExists) return { messages: [...messages], lifecycle: [...lifecycle] };
  const key = await acquireKey();
  if (!key) throw new Error("Cannot export encrypted history without Android key");

  // Decrypt sequentially, outside the consistent snapshot transaction.
  // Bound the decoded JSON before accumulating more private records in RAM.
  let textCodeUnits = 0;
  const account = (row: unknown) => {
    textCodeUnits += JSON.stringify(row).length;
    assertPortableBackupFits({ mediaBytes: 0, textCodeUnits, records });
  };
  const portableMessages: StoredMessage[] = [];
  const portableLifecycle: LifecycleRecord[] = [];
  for (const row of messages) {
    const opened = looksLikeProtectedHistoryRow(row) ? await openHistoryMessage(key, row) : row;
    const decoded = await openMessageBody(opened, async () => key);
    account(decoded);
    portableMessages.push(decoded);
  }
  for (const row of lifecycle) {
    const opened = looksLikeProtectedHistoryRow(row) ? await openHistoryLifecycle(key, row) : row;
    const decoded = await openStoredReaction(await openStoredEdit(opened, async () => key),async()=>key);
    account(decoded);
    portableLifecycle.push(decoded);
  }
  return { messages: portableMessages, lifecycle: portableLifecycle };
}
