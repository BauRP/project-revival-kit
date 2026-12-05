import { describe, expect, it } from "vitest";
import { assertEmptyTransferTarget, assertEmptyNativeTransferJournals, assertTransferBridgeAvailable } from "../identity-transfer";

const empty = () => ({
  contacts: 0, messages: 0, outbox: 0, inbox: 0,
  lifecycle: 0, blobs: 0, partialChunks: 0, legacyMessages: 0,
  legacyContacts: 0, scheduledMessages: 0, nativeFrames: 0,
  chatPreferences: 0,
});
describe("fresh device identity migration safeguards", () => {
  it("permits a truly unused identity", () => {
    expect(() => assertEmptyTransferTarget(empty())).not.toThrow();
  });
  it("fails closed when a database count is invalid or unreadable", () => {
    for (const count of [-1, Number.NaN, Number.POSITIVE_INFINITY, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => assertEmptyTransferTarget({ ...empty(), scheduledMessages: count }))
        .toThrow(/fresh installation/);
      expect(() => assertEmptyTransferTarget({ ...empty(), messages: count }))
        .toThrow(/fresh installation/);
    }
  });
  it("rejects account transfer when an old or sealed chat privacy record survives", () => {
    expect(() => assertEmptyTransferTarget({
      ...empty(), chatPreferences: 1,
    })).toThrow(/fresh installation/);
  });
  it("rejects every local data store that could be orphaned", () => {
    for (const name of Object.keys(empty()) as Array<keyof ReturnType<typeof empty>>) {
      expect(() => assertEmptyTransferTarget({ ...empty(), [name]: 1 })).toThrow(/fresh installation/);
    }
  });
});

it("requires each native journal to be independently empty before replacing an identity",()=>{
  expect(()=>assertEmptyNativeTransferJournals(0,0)).not.toThrow();
  for(const [inbound,acks] of [[1,-1],[-1,1],[0,"0"],[undefined,0],[NaN,0],[0,1],[1,0]])
    expect(()=>assertEmptyNativeTransferJournals(inbound,acks)).toThrow(/empty native journals/);
});

it("cannot transfer an Android identity when native queue evidence is unavailable",()=>{
  expect(()=>assertTransferBridgeAvailable(true,false)).toThrow("native Tor bridge");
  expect(()=>assertTransferBridgeAvailable(true,true)).not.toThrow();
  expect(()=>assertTransferBridgeAvailable(false,false)).not.toThrow();
});
