import { describe, expect, it } from "vitest";
import {
  validatePortableChatPreferences, mergePortableChatPreferenceState,
} from "../backup-chat-preferences";
import { makePortableBackupPackage, readPortableBackupPayload } from "../backup-package";
import type { IdentityKeys } from "../crypto";

const dump = () => ({
  schemaVersion: 3 as const, createdAt: 1000, contacts: [], messages: [],
  outbox: [], lifecycle: [], blobs: [],
});
const identity: IdentityKeys = {
  createdAt: 1000,
  signing: { publicKey: "signing-key", secretKey: "secret" },
  exchange: { publicKey: "exchange-key", secretKey: "secret" },
};

describe("password-encrypted portable chat preferences", () => {
  it("roundtrips block, disappearing, mute and attachment defaults with existing identity", () => {
    const settings = [
      { chatId: "friend", state: { blocked: true, oneTimeDefault: true,
        disappearingDuration: "1h" as const, mutedUntil: 1800000 } },
      { chatId: "another", state: { favorite: true, archived: true, silentDefault: true } },
    ];
    const pack = makePortableBackupPackage(identity, dump(), settings);
    expect(readPortableBackupPayload(JSON.parse(JSON.stringify(pack)))).toEqual({
      dump: dump(), identity, chatPreferences: settings,
    });
  });

  it("restores old packages and old database-only archives with no preferences", () => {
    const oldPackage = makePortableBackupPackage(identity, dump());
    expect(readPortableBackupPayload(oldPackage).chatPreferences).toEqual([]);
    expect(readPortableBackupPayload(dump()).chatPreferences).toEqual([]);
  });

  it("keeps blocked/one-time enabled on existing device despite older backup", () => {
    const local = { blocked: true, oneTimeDefault: true, favorite: false };
    const backup = { blocked: false, oneTimeDefault: false,
      disappearingDuration: "6h" as const, silentDefault: true };
    expect(mergePortableChatPreferenceState(local, backup)).toEqual({
      blocked: true, oneTimeDefault: true, favorite: false,
      disappearingDuration: "6h", silentDefault: true,
    });
  });

  it("restoring an old archive cannot lengthen expiry or unmute an active chat", () => {
    const merged = mergePortableChatPreferenceState({
      disappearingDuration: "1h", mutedUntil: 5000, silentDefault: true,
    }, {
      disappearingDuration: "off", mutedUntil: 1000, silentDefault: false,
    });
    expect(merged.disappearingDuration).toBe("1h");
    expect(merged.mutedUntil).toBe(5000);
    expect(merged.silentDefault).toBe(true);
    const restored = mergePortableChatPreferenceState({
      disappearingDuration: "off", mutedUntil: null,
    }, {
      disappearingDuration: "6h", mutedUntil: 8000,
    });
    expect(restored.disappearingDuration).toBe("6h");
    expect(restored.mutedUntil).toBe(8000);
  });

  it("never silently unblocks a peer but restores blocked if local was unblocked", () => {
    expect(mergePortableChatPreferenceState({ blocked: false }, { blocked: true }).blocked)
      .toBe(true);
    expect(mergePortableChatPreferenceState({}, { blocked: true }).blocked).toBe(true);
  });

  it("refuses duplicate identities, oversized or malformed portable state", () => {
    const good = {chatId:"peer",state:{blocked:true}};
    for (const bad of [
      [good,good],
      [{ chatId:"",state:{} }],
      [{ chatId:"sealed-peer",state:{} }],
      [{ chatId:"peer\nother",state:{} }],
      [{ chatId:"peer",state:{blocked:"true"} }],
      [{ chatId:"peer",state:{disappearingDuration:"2years"} }],
      [{ chatId:"peer",state:{__protoKey:"unexpected"} }],
      [{ chatId:"peer",state:[] }],
      new Array(20001).fill(good),
    ]) {
      expect(() => validatePortableChatPreferences(bad)).toThrow();
    }
  });

  it("rejects a forged extension even inside an authenticated backup package", () => {
    const p = makePortableBackupPackage(identity, dump());
    expect(() => readPortableBackupPayload({
      ...p, chatPreferences: [{ chatId: "peer", state: { blocked: "false" } }],
    })).toThrow();
  });
});

import { restorePreferenceGroups } from "../backup-chat-preferences";
it("restores independent preferences in bounded groups and waits for admitted writes on failure",async()=>{
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const started:number[]=[],committed:number[]=[];
  const task=restorePreferenceGroups([0,1,2,3,4,5,6],async value=>{
    started.push(value);
    if(value===1)await held;
    if(value===2)throw Error("storage");
    committed.push(value);
  },()=>{});
  const rejected=expect(task).rejects.toThrow("storage");
  await Promise.resolve();
  expect(started).toEqual([0,1,2,3,4]);
  release();await rejected;
  expect(started).toEqual([0,1,2,3,4]);
  expect(committed.sort()).toEqual([0,1,3,4]);
});

it("does not admit another preference write when the initial storage write fails",async()=>{
  const attempted:number[]=[],committed:number[]=[];
  await expect(restorePreferenceGroups([0,1,2],async value=>{
    attempted.push(value);throw Error("initial storage");
  },()=>{committed.push(1);})).rejects.toThrow("initial storage");
  expect(attempted).toEqual([0]);expect(committed).toEqual([]);
});

it("stops new preference groups after checkpoint revocation and waits for admitted writes",async()=>{
  let valid=true;
  const attempted:number[]=[],committed:number[]=[];
  const verify=async()=>{if(!valid)throw Error("checkpoint changed");};
  await expect(restorePreferenceGroups([0,1,2,3,4,5,6],async value=>{
    attempted.push(value);
    if(value===2)valid=false;
    committed.push(value);
  },()=>{},verify)).rejects.toThrow("checkpoint changed");
  expect(attempted).toEqual([0,1,2,3,4]);
  expect(committed).toEqual([0,1,2,3,4]);
  await expect(restorePreferenceGroups([7],async value=>{attempted.push(value);},()=>{},verify))
    .rejects.toThrow("checkpoint changed");
  expect(attempted).not.toContain(7);
});
