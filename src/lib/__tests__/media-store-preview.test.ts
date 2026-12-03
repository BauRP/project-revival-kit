import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({
  getBlobWithSnapshot: vi.fn(), isCurrentBlobSnapshot: vi.fn(),
  hasBlob: vi.fn(), getMarker: vi.fn(), request: vi.fn(),
  transaction: vi.fn(), getMessage: vi.fn(), putMarker: vi.fn(),
  updateMessage: vi.fn(), deleteBlob: vi.fn(), deleteChunks: vi.fn(),
}));
vi.mock("../dexie-db", () => ({
  getBlobWithSnapshot: calls.getBlobWithSnapshot,
  isCurrentBlobSnapshot: calls.isCurrentBlobSnapshot,
  hasBlob: calls.hasBlob, putBlob: vi.fn(), discardUnreferencedUpload: vi.fn(),
  dxdb: {
    transaction: calls.transaction,
    messages: { get: calls.getMessage, update: calls.updateMessage },
    lifecycle: { get: calls.getMarker, put: calls.putMarker },
    blobs: { delete: calls.deleteBlob },
    partial_chunks: { where: () => ({ equals: () => ({ delete: calls.deleteChunks }) }) },
  },
}));
vi.mock("../onion-engine", () => ({ onionRequestBlob: calls.request }));
import { downloadFromTrivo, ensureMediaUrl, registerStoredMediaUrl, revokeStoredMediaUrls } from "../media-store";
const record = { fileId:"preview-test", name:"note.txt", mimeType:"text/plain", data:new Blob(["hello"]), size:5, storedAt:10 };
beforeEach(() => {
  vi.resetAllMocks();
  calls.getBlobWithSnapshot.mockResolvedValue({ record, stored: record });
  calls.isCurrentBlobSnapshot.mockResolvedValue(true);
  calls.hasBlob.mockResolvedValue(true);
  calls.getMarker.mockResolvedValue(undefined);
});
afterEach(() => {
  revokeStoredMediaUrls([record.fileId]);
  vi.restoreAllMocks();
});
describe("media preview integration with real Blob inspection", () => {
  it("shares one ordinary preview and revokes sender URLs through the registry", async () => {
    const revoke = vi.spyOn(URL,"revokeObjectURL");
    const sender = registerStoredMediaUrl(record.fileId,record.data);
    const first = downloadFromTrivo(record.fileId);
    expect(downloadFromTrivo(record.fileId)).toBe(first);
    expect(await first).toBe(sender);
    revokeStoredMediaUrls([record.fileId]);
    expect(revoke).toHaveBeenCalledWith(sender);
    expect(await downloadFromTrivo(record.fileId)).not.toBe(sender);
  });
  it("does not recreate a preview after revocation during a delayed read", async () => {
    let finish!: (value: { record: typeof record; stored: typeof record }) => void;
    const started = new Promise<void>(resolve => {
      calls.getBlobWithSnapshot.mockImplementationOnce(() => new Promise(done => {finish=done;resolve();}));
    });
    const create = vi.spyOn(URL,"createObjectURL");
    const pending = downloadFromTrivo(record.fileId);
    const rejected = expect(pending).rejects.toThrow("revoked");
    await started;
    revokeStoredMediaUrls([record.fileId]);
    finish({ record, stored: record });
    await rejected;
    expect(create).not.toHaveBeenCalled();
  });
  it("does not trust an arbitrary object URL and hides consumed media", async () => {
    const media: {fileId:string;url?:string} = {fileId:record.fileId,url:"blob:foreign"};
    await ensureMediaUrl(media);
    expect(media.url).toMatch(/^blob:/);
    expect(media.url).not.toBe("blob:foreign");
    calls.getMarker.mockResolvedValue({data:{consumed:true}});
    await ensureMediaUrl(media);
    expect(media.url).toBeUndefined();
  });
  it("does not expose a missing file after a delayed successful read", async () => {
    calls.isCurrentBlobSnapshot.mockResolvedValue(false);
    const create = vi.spyOn(URL,"createObjectURL");
    await expect(downloadFromTrivo(record.fileId)).rejects.toThrow("removed");
    expect(calls.isCurrentBlobSnapshot).toHaveBeenCalledWith(record);
    expect(create).not.toHaveBeenCalled();
  });
});

it("passes the original stored snapshot, not the opened bytes, into the final preview guard", async () => {
  const stored = { ...record, encrypted: 1, storageId: "old-generation",
    data: new Blob(["encrypted bytes"]) };
  calls.getBlobWithSnapshot.mockResolvedValue({ record, stored });
  calls.isCurrentBlobSnapshot.mockResolvedValue(false);
  const create = vi.spyOn(URL, "createObjectURL");
  await expect(downloadFromTrivo(record.fileId)).rejects.toThrow("changed");
  expect(calls.isCurrentBlobSnapshot).toHaveBeenCalledWith(stored);
  expect(create).not.toHaveBeenCalled();
});
