import { describe, it, expect } from "vitest";
import { normalizeLegacyReactions, isCurrentQueuedReaction, visibleReactionActors } from "../reaction-policy";

describe("bounded recovery of legacy reaction IDs", () => {
  it("does not load identifiers that exceed canonical message limits", () => {
    const legacy = {
      safe: { alice: "👍" },
      ["a".repeat(129)]: { attacker: "❤️" },
      ["bad\nname"]: { attacker: "❤️" },
    };
    const map = normalizeLegacyReactions(legacy);
    expect(Object.keys(map)).toEqual(["safe"]);
  });
});

describe("current durable reaction and conversation isolation", () => {
  const row = { key: JSON.stringify(["reaction","peer","m","self"]), chatKey:"reaction::peer",
    messageId:"m", updatedAt:10, data:{reactorId:"self",outboundEventId:"event",outboundPending:false,emoji:"👍"} };
  it("allows retry after durable enqueue but not a replaced event or wrong identity", () => {
    expect(isCurrentQueuedReaction(row,"peer","self","event")).toBe(true);
    expect(isCurrentQueuedReaction(row,"peer","self","old")).toBe(false);
    expect(isCurrentQueuedReaction(row,"peer","other","event")).toBe(false);
    expect(isCurrentQueuedReaction({...row,key:"wrong"},"peer","self","event")).toBe(false);
  });
  it("preserves removal events and rejects malformed or foreign records", () => {
    expect(isCurrentQueuedReaction({...row,data:{...row.data,emoji:null}},"peer","self","event")).toBe(true);
    expect(isCurrentQueuedReaction({...row,data:{...row.data,emoji:""}},"peer","self","event")).toBe(false);
    expect(isCurrentQueuedReaction({...row,updatedAt:NaN},"peer","self","event")).toBe(false);
  });
  it("only shows participants of the live message in this chat", () => {
    const actors = {self:"👍",peer:"❤️",other:"🔥"};
    const message = {from:"self",to:"peer"};
    expect(visibleReactionActors(actors,message,"peer",false,true)).toEqual({self:"👍",peer:"❤️"});
    expect(visibleReactionActors(actors,message,"other",false,true)).toBeUndefined();
    expect(visibleReactionActors(actors,message,"peer",true,true)).toBeUndefined();
    expect(visibleReactionActors(actors,message,"peer",false,false)).toBeUndefined();
    expect(visibleReactionActors(actors,undefined,"peer",false,true)).toBeUndefined();
  });
});

import { authenticateReactionParentBatch } from "../reaction-policy";
it("authenticates live reaction parents independently and preserves snapshot order", async () => {
  const first={id:"first"}, broken={id:"broken"}, last={id:"last"};
  const result=await authenticateReactionParentBatch([first,broken,undefined,last],async row=>{
    if(row===broken)throw new Error("Authentication failed");
    return row;
  });
  expect(result).toEqual([first,undefined,undefined,last]);
});


import { hydrateCanonicalReaction } from "../reaction-policy";
it("keeps healthy reactions visible while suppressing corrupt canonical legacy fallback",()=>{
  const map:Record<string,Record<string,string>>={m:{self:"old",peer:"❤️"},other:{self:"🔥"}};
  const key=JSON.stringify(["reaction","peer","m","self"]);
  hydrateCanonicalReaction(map,"peer",key,undefined);
  expect(map).toEqual({m:{peer:"❤️"},other:{self:"🔥"}});
  hydrateCanonicalReaction(map,"peer",key,{key,chatKey:"reaction::peer",messageId:"m",updatedAt:10,data:{reactorId:"self",emoji:"👍"}});
  expect(map.m).toEqual({peer:"❤️",self:"👍"});
  hydrateCanonicalReaction(map,"peer",key,{key,chatKey:"reaction::peer",messageId:"m",updatedAt:11,data:{reactorId:"self",emoji:null}});
  expect(map.m).toEqual({peer:"❤️"});
});
it("rejects foreign and noncanonical keys without suppressing legitimate actors",()=>{
  const map={m:{self:"👍",peer:"❤️"}};
  hydrateCanonicalReaction(map,"peer",JSON.stringify(["reaction","other","m","peer"]),undefined);
  hydrateCanonicalReaction(map,"peer",'["reaction", "peer", "m", "peer"]',undefined);
  expect(map.m).toEqual({self:"👍",peer:"❤️"});
  const key=JSON.stringify(["reaction","peer","m","self"]);
  hydrateCanonicalReaction(map,"peer",key,{key,chatKey:"reaction::peer",messageId:"m",updatedAt:12,data:{reactorId:"peer",emoji:"wrong"}});
  expect(map.m).toEqual({peer:"❤️"});
});


import { canonicalReactionKeyParts } from "../reaction-policy";
it("discovers only canonical message and actor keys for the requested chat",()=>{
  const key=JSON.stringify(["reaction","peer","message","actor"]);
  expect(canonicalReactionKeyParts(key,"peer")).toEqual(["message","actor"]);
  for(const wrong of [null,42,"broken",JSON.stringify(["reaction","other","message","actor"]),
    JSON.stringify(["reaction","peer","bad\nmessage","actor"]),JSON.stringify(["reaction","peer","message","a".repeat(129)]),
    '["reaction", "peer", "message", "actor"]'])
    expect(canonicalReactionKeyParts(wrong,"peer")).toBeUndefined();
});
