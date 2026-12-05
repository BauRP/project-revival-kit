import { describe, expect, it } from "vitest";
import nacl from "tweetnacl";
import { encodeBase64, decodeBase64 } from "tweetnacl-util";
import { validateIdentityKeys, sealVerifiedIdentity, type IdentityKeys } from "../crypto";

const makeIdentity = (): IdentityKeys => {
  const signing = nacl.sign.keyPair();
  const exchange = nacl.box.keyPair();
  return {
    signing: { publicKey: encodeBase64(signing.publicKey), secretKey: encodeBase64(signing.secretKey) },
    exchange: { publicKey: encodeBase64(exchange.publicKey), secretKey: encodeBase64(exchange.secretKey) },
    createdAt: Date.now(),
  };
};

describe("identity recovery validation", () => {
  it("accepts a matching Ed25519 and X25519 identity", () => {
    const identity = makeIdentity();
    expect(validateIdentityKeys(identity)).toBe(identity);
  });

  it("rejects a signing public key substituted by a different identity", () => {
    const identity = makeIdentity();
    identity.signing.publicKey = makeIdentity().signing.publicKey;
    expect(() => validateIdentityKeys(identity)).toThrow();
  });

  it("rejects a mismatched X25519 key and truncated private keys", () => {
    const identity = makeIdentity();
    identity.exchange.publicKey = makeIdentity().exchange.publicKey;
    expect(() => validateIdentityKeys(identity)).toThrow();
    identity.exchange.secretKey = encodeBase64(new Uint8Array(8));
    expect(() => validateIdentityKeys(identity)).toThrow();
  });

  it("rejects incomplete identity records, preventing accidental identity replacement", () => {
    expect(() => validateIdentityKeys({} as IdentityKeys)).toThrow();
  });
});

describe("identity creation timestamp integrity", () => {
  it("rejects malformed timestamps without locking users after clock changes", () => {
    for (const createdAt of [-1, NaN, Infinity, 1.5])
      expect(() => validateIdentityKeys({ ...makeIdentity(), createdAt })).toThrow();
    for (const createdAt of [0, Date.now() + 700_000])
      expect(() => validateIdentityKeys({ ...makeIdentity(), createdAt })).not.toThrow();
  });
});

it("rejects a substituted Ed25519 seed even when its embedded public suffix matches",()=>{
  const identity=makeIdentity();
  const secret=decodeBase64(identity.signing.secretKey);
  secret[0]^=1;
  identity.signing.secretKey=encodeBase64(secret);
  expect(()=>validateIdentityKeys(identity)).toThrow(/public\/private keys/);
});
it("rejects oversized and noncanonical stored key encodings before derivation",()=>{
  const identity=makeIdentity();
  expect(()=>validateIdentityKeys({...identity,signing:{...identity.signing,secretKey:"A".repeat(10000)}})).toThrow();
  const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const original=identity.signing.publicKey;
  const index=alphabet.indexOf(original[42]);
  const noncanonical=original.slice(0,42)+alphabet[index|1]+"=";
  expect(()=>validateIdentityKeys({...identity,signing:{...identity.signing,publicKey:noncanonical}})).toThrow();
});

it("verifies a new wrapped identity before publishing either durable copy",async()=>{
  const identity=makeIdentity();
  const expected=JSON.stringify(identity);
  expect(await sealVerifiedIdentity(identity,async()=>({sealed:"wrapped"}),async()=>({plaintext:expected}))).toEqual({sealed:"wrapped"});
  await expect(sealVerifiedIdentity(identity,async()=>({sealed:"wrapped"}),async()=>({plaintext:JSON.stringify(makeIdentity())}))).rejects.toThrow("verification failed");
  await expect(sealVerifiedIdentity(identity,async()=>({sealed:"wrapped"}),async()=>{throw Error("vault locked");})).rejects.toThrow("vault locked");
});
