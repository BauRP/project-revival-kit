import { describe, expect, it } from "vitest";
import { importLocalRecordKey } from "../local-record-crypto";
import { hasSealedLegacyReactions, protectLegacyReactions, revealLegacyReactions } from "../protected-legacy-reactions";
describe("unresolved legacy reaction storage",()=>{
  it("encrypts the whole snapshot and authenticates its original peer",async()=>{
    const key=await importLocalRecordKey(new Uint8Array(32).fill(22));
    const raw={message:{alice:"👍"}};
    const sealed=await protectLegacyReactions(key,"bob",raw);
    expect(JSON.stringify(sealed)).not.toContain("alice");
    expect(await revealLegacyReactions(key,"bob",sealed)).toEqual(raw);
    await expect(revealLegacyReactions(key,"other",sealed)).rejects.toThrow("authentication");
    const wrong=await importLocalRecordKey(new Uint8Array(32).fill(23));
    await expect(revealLegacyReactions(wrong,"bob",sealed)).rejects.toThrow("authentication");
  });
  it("detects damaged envelopes and refuses mixed plaintext or invalid records",async()=>{
    const key=await importLocalRecordKey(new Uint8Array(32).fill(24));
    const sealed=await protectLegacyReactions(key,"bob",{m:{alice:"❤️"}});
    expect(hasSealedLegacyReactions({sealedLegacyReactions:null})).toBe(true);
    expect(hasSealedLegacyReactions({kind:"trivo-legacy-reactions-v1"})).toBe(true);
    expect(hasSealedLegacyReactions({m:{alice:"❤️"}})).toBe(false);
    await expect(revealLegacyReactions(key,"bob",{...sealed,extra:"plaintext"})).rejects.toThrow();
    await expect(protectLegacyReactions(key,"bob",{m:{alice:""}})).rejects.toThrow();
  });
});
