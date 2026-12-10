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

import { IdentityAccessGate, assertInstalledIdentityCopies } from "../identity-bootstrap-policy";
it("finishes old native-copy repair before recovery install and gives subsequent readers the new identity",async()=>{
  const gate=new IdentityAccessGate<string>();
  let finish!:()=>void;
  const held=new Promise<void>(resolve=>{finish=resolve;});
  let identity="original";
  const first=gate.read(async()=>{await held;return identity;});
  expect(gate.read(async()=>{throw Error("duplicate");})).toBe(first);
  const install=gate.write(async()=>{identity="recovered";});
  const latest=gate.read(async()=>identity);
  expect(latest).not.toBe(first);
  finish();expect(await first).toBe("original");
  await install;expect(await latest).toBe("recovered");
  await expect(gate.write(async()=>{throw Error("vault unavailable");})).rejects.toThrow();
  expect(await gate.read(async()=>identity)).toBe("recovered");
});
it("does not accept a recovered identity until both exact durable copies are present",()=>{
  const wrapped={sealed:"verified"};
  expect(()=>assertInstalledIdentityCopies("verified",wrapped,wrapped)).not.toThrow();
  for(const wrong of [undefined,null,{sealed:"old"},{sealed:null},{}]){
    expect(()=>assertInstalledIdentityCopies("verified",wrong,wrapped)).toThrow("could not be verified");
    expect(()=>assertInstalledIdentityCopies("verified",wrapped,wrong)).toThrow("could not be verified");
  }
});
