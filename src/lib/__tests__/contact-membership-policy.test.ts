import { describe, expect, it } from "vitest";
import { mayCreateContact, hasProfileSharingMembership } from "../contact-membership-policy";
describe("private friend membership", () => {
  it("never enrolls an unknown message sender into profile sharing", () => {
    expect(mayCreateContact("chat-summary", false)).toBe(false);
  });
  it("can refresh an existing profile-sharing contact", () => {
    expect(mayCreateContact("chat-summary", true)).toBe(true);
  });
  it("permits only explicit user add or accept to create contact", () => {
    expect(mayCreateContact("explicit", false)).toBe(true);
    expect(mayCreateContact("explicit", true)).toBe(true);
  });
  it("does not allow unrecognized call sites to grant membership", () => {
    expect(() => mayCreateContact("backup" as never, false)).toThrow();
  });
});

describe("durable permission to share private profiles", () => {
  it("requires the actual matching contact, not merely absence of a revocation", () => {
    expect(hasProfileSharingMembership("peer", { onion: "peer" }, undefined)).toBe(true);
    for (const missing of [undefined, null, {}, { onion: "other" }])
      expect(hasProfileSharingMembership("peer", missing, undefined)).toBe(false);
  });
  it("fails closed for every existing revocation, even corrupted metadata", () => {
    for (const marker of [null, {}, { data: { removed: false } }])
      expect(hasProfileSharingMembership("peer", { onion: "peer" }, marker)).toBe(false);
  });
});

import { publishContactMembershipChange, subscribeContactMembershipChanges } from "../contact-membership-policy";
it("isolates committed contact invalidation and removes listeners",()=>{
  const seen:unknown[]=[];
  const bad=subscribeContactMembershipChanges(()=>{throw Error("observer");});
  const stop=subscribeContactMembershipChanges(change=>seen.push(change));
  try{
    publishContactMembershipChange("peer",false);
    publishContactMembershipChange("peer",true);
    stop();publishContactMembershipChange("other",true);
    expect(seen).toEqual([{peer:"peer",added:false},{peer:"peer",added:true}]);
  }finally{bad();stop();}
});
