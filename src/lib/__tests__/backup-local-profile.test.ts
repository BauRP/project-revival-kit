import { describe, expect, it } from "vitest";
import { encodeBase64 } from "tweetnacl-util";
import { onionFromPublicKey } from "../onion-id";
import { validatePortableLocalProfile, shouldRestorePortableProfile } from "../backup-profile-policy";
import { makePortableBackupPackage, readPortableBackupPayload } from "../backup-package";
import type { IdentityKeys } from "../crypto";
import type { UserProfile } from "../profile";

const signing = new Uint8Array(32).fill(3);
const owner = onionFromPublicKey(signing);
const identity: IdentityKeys = { createdAt: 1,
  signing: { publicKey: encodeBase64(signing), secretKey: "fixture" },
  exchange: { publicKey: "fixture", secretKey: "fixture" } };
const profile: UserProfile = { userId: owner, name:"Trivo", avatar:null,
  status:"custom", customStatus:"Привет", updatedAt:1000 };
const dump = () => ({ schemaVersion:3 as const, createdAt:1000,
  contacts:[], messages:[], outbox:[], lifecycle:[], blobs:[] });

describe("portable encrypted-backup profile", () => {
  it("round trips only portable profile fields and retains older package compatibility", () => {
    const pack = makePortableBackupPackage(identity,dump(),[],profile);
    expect(readPortableBackupPayload(JSON.parse(JSON.stringify(pack))).localProfile).toEqual(profile);
    expect(readPortableBackupPayload(makePortableBackupPackage(identity,dump())).localProfile).toBeUndefined();
    expect(readPortableBackupPayload(dump()).localProfile).toBeUndefined();
  });
  it("rejects a foreign profile or unsupported fields before restore", () => {
    const pack = makePortableBackupPackage(identity,dump(),[],profile);
    for (const bad of [null, {...profile,userId:onionFromPublicKey(new Uint8Array(32).fill(4))},
      {...profile,avatar:"https://example.com/image.png"},
      {...profile,updatedAt:NaN}, {...profile,status:"unknown"},
      {...profile,name:"bad\nname"}, {...profile,sealed:"device key"}]) {
      expect(() => readPortableBackupPayload({...pack,localProfile:bad})).toThrow();
    }
    expect(validatePortableLocalProfile(undefined,owner)).toBeUndefined();
  });
  it("preserves newer and equal-revision local profiles and permits new-device recovery", () => {
    expect(shouldRestorePortableProfile(undefined,profile)).toBe(true);
    expect(shouldRestorePortableProfile({...profile,updatedAt:999},profile)).toBe(true);
    expect(shouldRestorePortableProfile({...profile,updatedAt:1001},profile)).toBe(false);
    expect(shouldRestorePortableProfile({...profile,name:"local"},profile)).toBe(false);
    expect(() => shouldRestorePortableProfile({...profile,userId:"other"},profile)).toThrow();
  });
});
