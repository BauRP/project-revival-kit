import { describe, expect, it } from "vitest";
import { legacyReactionRows, legacyReactionKey, parseLegacyReactionSnapshot } from "../legacy-reaction-migration-policy";
import type { StoredMessage } from "../dexie-db";
const parent: StoredMessage = { id:"m",from:"alice",to:"bob",timestamp:100,text:"private",status:"read" };
describe("legacy reaction recovery without old network replay", () => {
  it("converts participants into canonical inert rows only", () => {
    const rows = legacyReactionRows("bob","m",{alice:"👍",bob:"❤️",other:"🔥"},parent,false,200);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({key:'["reaction","bob","m","alice"]',chatKey:"reaction::bob",messageId:"m",
      updatedAt:1,data:{reactorId:"alice",emoji:"👍",outboundPending:false}});
    expect(rows.every(row => !("outboundEventId" in row.data))).toBe(true);
  });
  it("rejects unrelated, missing, deleted and expired parents", () => {
    expect(legacyReactionRows("other","m",{alice:"👍"},parent,false,200)).toEqual([]);
    expect(legacyReactionRows("bob","other",{alice:"👍"},parent,false,200)).toEqual([]);
    expect(legacyReactionRows("bob","m",{alice:"👍"},undefined,false,200)).toEqual([]);
    expect(legacyReactionRows("bob","m",{alice:"👍"},parent,true,200)).toEqual([]);
    expect(legacyReactionRows("bob","m",{alice:"👍"},{...parent,deleteAt:150},false,200)).toEqual([]);
  });
  it("does not silently normalize malformed legacy maps into data loss", () => {
    expect(parseLegacyReactionSnapshot({m:{alice:"👍"}})).toEqual({m:{alice:"👍"}});
    for (const bad of [null,[],{m:[]},{m:{alice:""}},{"bad\nkey":{alice:"👍"}}])
      expect(() => parseLegacyReactionSnapshot(bad)).toThrow();
    expect(() => legacyReactionKey("bad\npeer")).toThrow();
  });
});
