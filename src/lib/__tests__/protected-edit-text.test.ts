import { describe, expect, it } from "vitest";
import { importLocalRecordKey } from "../local-record-crypto";
import { prepareEditPatch, mergeStoredEdit, openStoredEdit, hasProtectedEditRow } from "../protected-edit-text";
import { decodePortableHistory } from "../backup-protected-history";
import type { LifecycleRecord } from "../dexie-db";

const row = (data: Record<string, unknown>): LifecycleRecord => ({
  key:"chat::m",chatKey:"chat",messageId:"m",updatedAt:100,data,
});
const key = (n: number) => importLocalRecordKey(new Uint8Array(32).fill(n));
describe("live encrypted edit text", () => {
  it("encrypts Unicode edit text, preserves pin state and exports portable content", async () => {
    const k = await key(1);
    const text = "Сәлем, private\ud800";
    const sealed = await prepareEditPatch("chat::m",{isEdited:true,editedText:text},async()=>k);
    expect(JSON.stringify(sealed)).not.toContain("private");
    const stored = row(mergeStoredEdit(sealed,{pinnedAt:101}));
    expect(hasProtectedEditRow(stored)).toBe(true);
    expect((await openStoredEdit(stored,async()=>k)).data).toEqual({isEdited:true,editedText:text,pinnedAt:101});
    expect((await decodePortableHistory([], [stored],async()=>k)).lifecycle[0].data.editedText).toBe(text);
  });
  it("denies foreign keys, transplanted ciphertext, ambiguous and damaged rows", async () => {
    const k = await key(2), wrong = await key(3);
    const sealed = await prepareEditPatch("chat::m",{isEdited:true,editedText:"secret"},async()=>k);
    await expect(openStoredEdit(row(sealed),async()=>wrong)).rejects.toThrow();
    await expect(openStoredEdit({...row(sealed),key:"chat::other",messageId:"other"},async()=>k)).rejects.toThrow();
    await expect(openStoredEdit(row({...sealed,editedText:"forged"}),async()=>k)).rejects.toThrow();
    await expect(openStoredEdit(row({...sealed,sealedEditedText:null}),async()=>k)).rejects.toThrow();
    await expect(openStoredEdit(row(sealed),async()=>null)).rejects.toThrow();
  });
  it("removes old plaintext on upgrade and both representations on deletion", async () => {
    const k = await key(4);
    const old = {isEdited:true,editedText:"old",pinnedAt:1};
    const sealed = await prepareEditPatch("chat::m",{isEdited:true,editedText:"new"},async()=>k);
    const merged = mergeStoredEdit(old,sealed);
    expect(merged.editedText).toBeUndefined();
    expect(merged.pinnedAt).toBe(1);
    const deleted = mergeStoredEdit(merged,{deletedForEveryone:true,isEdited:false});
    expect(hasProtectedEditRow(row(deleted))).toBe(false);
    expect(deleted.editedText).toBeUndefined();
    expect(deleted.deletedForEveryone).toBe(true);
  });
  it("retains web compatibility and rejects injected storage fields", async () => {
    const data = {isEdited:true,editedText:"web"};
    expect(await prepareEditPatch("chat::m",data,async()=>null)).toEqual(data);
    await expect(prepareEditPatch("chat::m",{sealedEditedText:null})).rejects.toThrow();
    expect(hasProtectedEditRow(row({sealedEditedText:null}))).toBe(true);
  });
});
