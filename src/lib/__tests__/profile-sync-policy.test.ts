import { describe, expect, it } from "vitest";
import { chooseProfileQueueAction, ProfileReconnectGate } from "../profile-sync-policy";

describe("profile queue compaction", () => {
  it("supersedes old and legacy queued versions only when a newer one is ready", () => {
    expect(chooseProfileQueueAction([{id:"legacy"},{id:"old",profileRevision:10}], 11))
      .toEqual({retireIds:["legacy","old"]});
  });
  it("reuses the exact pending revision instead of resealing on reconnect", () => {
    expect(chooseProfileQueueAction([{id:"same",profileRevision:12}],12))
      .toEqual({reuseId:"same",retireIds:[]});
  });
  it("never lets a slow older publication overwrite a newer queued profile", () => {
    expect(chooseProfileQueueAction([{id:"new",profileRevision:13},{id:"old",profileRevision:11}],12))
      .toEqual({reuseId:"new",retireIds:[]});
    expect(() => chooseProfileQueueAction([], NaN)).toThrow();
  });
});
describe("bounded profile reconnect publication", () => {
  it("suppresses repeated reconnects but permits new revisions and other peers", () => {
    const gate = new ProfileReconnectGate();
    expect(gate.begin("a",1,1000)).toBe(true);
    expect(gate.begin("a",1,2000)).toBe(false);
    expect(gate.begin("b",1,2000)).toBe(true);
    expect(gate.begin("a",2,3000)).toBe(true);
    gate.failed("a",1);
    expect(gate.begin("a",2,4000)).toBe(false);
    expect(gate.begin("a",2,63000)).toBe(true);
  });
  it("releases a failed revision and handles clock correction", () => {
    const gate = new ProfileReconnectGate();
    expect(gate.begin("a",1,1000)).toBe(true);
    gate.failed("a",1);
    expect(gate.begin("a",1,2000)).toBe(true);
    expect(gate.begin("a",1,500)).toBe(true);
    expect(gate.begin("a",0,500)).toBe(false);
  });
});
