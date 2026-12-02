import { describe, expect, it, vi } from "vitest";
import { importLocalRecordKey } from "../local-record-crypto";
import { sealHistoryMessage, sealHistoryLifecycle } from "../protected-history-record";
import { decodePortableHistory } from "../backup-protected-history";
import { sanitizePortableExportPrivacy } from "../backup-export-privacy";
import { assertExportSnapshotSafe } from "../backup-snapshot-policy";
import { deletedMessageKey, LOCAL_DELETED_CHAT_KEY } from "../message-deletion-policy";
import type { StoredMessage, LifecycleRecord } from "../dexie-db";

const key = (n: number) => importLocalRecordKey(new Uint8Array(32).fill(n));
const message: StoredMessage = {
  id: "m", from: "peer1", to: "peer2", text: "private message",
  timestamp: 42, status: "sent", media: { fileId: "pic" },
};
const edit: LifecycleRecord = {
  key: "chat::m", chatKey: "chat", messageId: "m",
  updatedAt: 43, data: { editedText: "secret edit" },
};

describe("portable backup of protected history", () => {
  it("keeps legacy backup available without unlocking a device key", async () => {
    const acquire = vi.fn(async () => null);
    expect(await decodePortableHistory([message], [edit], acquire))
      .toEqual({ messages: [message], lifecycle: [edit] });
    expect(acquire).not.toHaveBeenCalled();
  });
  it("decrypts mixed history under one key before portable snapshot validation", async () => {
    const k = await key(19);
    const sealedMessage = await sealHistoryMessage(k, message);
    const sealedEdit = await sealHistoryLifecycle(k, edit);
    const acquire = vi.fn(async () => k);
    const history = await decodePortableHistory(
      [sealedMessage as unknown as StoredMessage, { ...message, id: "other" }],
      [sealedEdit as unknown as LifecycleRecord], acquire,
    );
    expect(acquire).toHaveBeenCalledOnce();
    expect(history.messages).toEqual([message, { ...message, id: "other" }]);
    expect(history.lifecycle).toEqual([edit]);
    expect(() => assertExportSnapshotSafe({ ...history, contacts: [], outbox: [], blobs: [] }))
      .not.toThrow();
  });
  it("rejects missing keys, wrong keys and corrupt encrypted records", async () => {
    const k = await key(20);
    const protectedRow = await sealHistoryMessage(k, message);
    const stored = protectedRow as unknown as StoredMessage;
    await expect(decodePortableHistory([stored], [], async () => null)).rejects.toThrow("Android key");
    await expect(decodePortableHistory([stored], [], () => key(21))).rejects.toThrow();
    await expect(decodePortableHistory([{ ...stored, from: "other" }], [], async () => k)).rejects.toThrow();
  });
  it("applies irreversible deletion AFTER decrypting a stale private message", async () => {
    const k = await key(22);
    const sealed = await sealHistoryMessage(k, message);
    const marker: LifecycleRecord = { key: deletedMessageKey("m"), chatKey: LOCAL_DELETED_CHAT_KEY,
      messageId: "m", updatedAt: 44, data: { deleted: true } };
    const history = await decodePortableHistory([sealed as unknown as StoredMessage], [marker], async () => k);
    const safe = sanitizePortableExportPrivacy(history.messages, history.lifecycle, []);
    expect(safe.messages).toEqual([]);
    expect(safe.lifecycle).toEqual([marker]);
  });
});


it("enforces the history budget even for plaintext-only legacy archives before key acquisition", async () => {
  const acquire = vi.fn(async () => null);
  const oversized = {...message,text:"x".repeat(46 * 1024 * 1024)};
  await expect(decodePortableHistory([oversized],[],acquire)).rejects.toThrow(/too large/);
  expect(acquire).not.toHaveBeenCalled();
});
