import { describe, expect, it } from "vitest";
import { assertCanGenerateNewIdentity, assertNoPriorIdentityEvidence, type IdentityBootstrapCounts } from "../identity-bootstrap-policy";
const fresh = (): IdentityBootstrapCounts => ({
  contacts:0,messages:0,outbox:0,inbound:0,lifecycle:0,blobs:0,
  chunks:0,legacyContacts:0,legacyMessages:0,scheduledMessages:0,nativeFrames:0,nativeAcks:0,
});
describe("identity bootstrap fail-closed policy", () => {
  it("permits true first install after checking every durable store", () => {
    expect(() => assertCanGenerateNewIdentity(fresh())).not.toThrow();
  });
  it("never regenerates a user identity over unread, queued or old contacts", () => {
    for (const key of Object.keys(fresh()) as Array<keyof IdentityBootstrapCounts>)
      expect(() => assertCanGenerateNewIdentity({...fresh(),[key]:1})).toThrow(/NOT generated/);
  });
  it("treats storage failures and unknown counts as nonempty", () => {
    expect(() => assertCanGenerateNewIdentity({...fresh(),messages:NaN})).toThrow();
    expect(() => assertCanGenerateNewIdentity({...fresh(),contacts:-1})).toThrow();
  });
});

it("blocks key replacement when damaged identity metadata or profile/privacy settings survive",()=>{
  expect(()=>assertNoPriorIdentityEvidence(undefined,[undefined,undefined],false)).not.toThrow();
  for(const identity of [null,{},false,"damaged"])expect(()=>assertNoPriorIdentityEvidence(identity,[],false)).toThrow("NOT generated");
  expect(()=>assertNoPriorIdentityEvidence(undefined,[undefined,{}],false)).toThrow("NOT generated");
  expect(()=>assertNoPriorIdentityEvidence(undefined,[],true)).toThrow("NOT generated");
  expect(()=>assertCanGenerateNewIdentity({...fresh(),nativeAcks:1})).toThrow("NOT generated");
});


it("never generates a replacement identity while any account recovery checkpoint survives",()=>{
  for(const checkpoint of [null,false,{}, {phase:"prepared"}, {phase:"committed",nextStep:"complete"}])
    expect(()=>assertNoPriorIdentityEvidence(undefined,[],false,checkpoint)).toThrow("NOT generated");
  expect(()=>assertNoPriorIdentityEvidence(undefined,[],false,undefined)).not.toThrow();
});
