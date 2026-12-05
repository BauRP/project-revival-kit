import { describe, expect, it } from "vitest";
import { encryptBackupV2, decryptBackupV2 } from "../backup-crypto";

describe("portable offline backup V2", () => {
  const pass = "unique private recovery phrase 2026";
  it("encrypts and decrypts complete UTF-8 data", async () => {
    const source = JSON.stringify({ name: "Заметки", messages: ["Привет", "Сәлем", "こんにちは"] });
    const sealed = await encryptBackupV2(source, pass);
    expect(sealed.ciphertext).not.toContain("Привет");
    expect(await decryptBackupV2(sealed, pass)).toBe(source);
  });
  it("uses independent nonces and salts", async () => {
    const one = await encryptBackupV2("hello", pass);
    const two = await encryptBackupV2("hello", pass);
    expect(one.salt).not.toBe(two.salt);
    expect(one.iv).not.toBe(two.iv);
    expect(one.ciphertext).not.toBe(two.ciphertext);
  });
  it("rejects a wrong password, damaged ciphertext and weak passwords", async () => {
    const one = await encryptBackupV2("secret", pass);
    await expect(decryptBackupV2(one, "another secure recovery phrase")).rejects.toThrow();
    const altered = { ...one, ciphertext: one.ciphertext.slice(0, -4) + "AAAA" };
    await expect(decryptBackupV2(altered, pass)).rejects.toThrow();
    await expect(encryptBackupV2("secret", "short")).rejects.toThrow();
  });
});

import { assertBackupV2PlaintextSize } from "../backup-crypto";
it("enforces the same ciphertext ceiling before export as during restore", () => {
  const limit=256*1024*1024/4*3-16;
  expect(()=>assertBackupV2PlaintextSize(limit)).not.toThrow();
  for(const size of [limit+1,NaN,-1,Infinity]) expect(()=>assertBackupV2PlaintextSize(size)).toThrow();
});

it("rejects alternate noncanonical encodings of authenticated archive bytes",async()=>{
  const password="unique private recovery phrase 2026";
  const sealed=await encryptBackupV2("hello",password);
  const alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const salt=sealed.salt, i=alphabet.indexOf(salt[salt.length-2]);
  const modified=salt.slice(0,-2)+alphabet[i|1]+"=";
  expect(modified).not.toBe(salt);
  await expect(decryptBackupV2({...sealed,salt:modified},password)).rejects.toThrow("Invalid backup encoding");
  expect(await decryptBackupV2(sealed,password)).toBe("hello");
});
