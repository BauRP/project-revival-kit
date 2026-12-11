import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  readFile: vi.fn(), stat: vi.fn(), readdir: vi.fn(), decrypt: vi.fn(), currentIdentity: vi.fn(),
  validateIdentity: vi.fn((x: unknown) => x),
  readPayload: vi.fn(), assertMatching: vi.fn(),
  importDump: vi.fn(), transfer: vi.fn(), purgeExpired: vi.fn(), restoreOrganization: vi.fn(), restorePreferences: vi.fn(), restoreProfile:vi.fn(),
  readCheckpoint:vi.fn(),writeCheckpoint:vi.fn(),deleteCheckpoint:vi.fn(),stopTransfer:vi.fn(),
}));

vi.mock("@capacitor/filesystem", () => ({
  Filesystem: { readFile: calls.readFile, stat: calls.stat, readdir: calls.readdir },
  Directory: { Documents: "DOCUMENTS" },
  Encoding: { UTF8: "utf8" },
}));
vi.mock("../platform", () => ({ isNative: () => true }));
vi.mock("../dexie-db", () => ({
  importDexieDump: calls.importDump,
}));
vi.mock("../crypto", () => ({
  getOrCreateIdentity: calls.currentIdentity,
  validateIdentityKeys: calls.validateIdentity,
}));
vi.mock("../backup-crypto", () => ({ decryptBackupV2: calls.decrypt }));
vi.mock("../identity-transfer", () => ({
  restoreIdentityOnFreshDevice: calls.transfer,stopIdentityTransferTransport:calls.stopTransfer,
}));
vi.mock("../storage",()=>({dbGetStrict:calls.readCheckpoint,dbPutIfUnchangedStrict:calls.writeCheckpoint,dbDeleteIfUnchangedStrict:calls.deleteCheckpoint}));
vi.mock("../p2p", () => ({ purgeExpiredLocalMessages: calls.purgeExpired }));
vi.mock("../profile",()=>({restoreMyProfileFromBackup:calls.restoreProfile,exportMyProfileForBackup:vi.fn()}));
vi.mock("../backup-organization", () => ({ restorePortableOrganization: calls.restoreOrganization }));
vi.mock("../backup-chat-preferences", () => ({ restorePortableChatPreferences: calls.restorePreferences }));
vi.mock("../backup-package", () => ({
  readPortableBackupPayload: calls.readPayload,
  assertMatchingBackupIdentity: calls.assertMatching,
}));

import { importBackup, exportBackup, hasPendingBackupTransfer, BackupTransferIncompleteError,preparePendingBackupRecovery } from "../backup";
import { encryptedArchiveFingerprint,transferIdentityFingerprint } from "../backup-transfer-retry";
const original={id:"current",signing:{publicKey:"original-sign"},exchange:{publicKey:"original-exchange"}};
const recovered={id:"recovered",signing:{publicKey:"recovered-sign"},exchange:{publicKey:"recovered-exchange"}};
let checkpoint:unknown;

const database = {
  schemaVersion: 3, createdAt: 1000,
  contacts: [], messages: [], outbox: [], lifecycle: [], blobs: [],
};

beforeEach(() => {
  vi.resetAllMocks();
  calls.stat.mockResolvedValue({ type: "file", size: 2048 });
  calls.readFile.mockResolvedValue({ data: JSON.stringify({ magic: "TRIVO-BACKUP-V2" }) });
  calls.decrypt.mockResolvedValue("{}");
  calls.currentIdentity.mockResolvedValue(original);
  calls.readPayload.mockReturnValue({ dump: database, identity: recovered });
  checkpoint=undefined;
  calls.readCheckpoint.mockImplementation(async()=>checkpoint);
  calls.writeCheckpoint.mockImplementation(async(_store,_key,expected,next)=>{
    if(JSON.stringify(expected)!==JSON.stringify(checkpoint))throw Error("Checkpoint conflict");
    checkpoint=next;
  });
  calls.deleteCheckpoint.mockImplementation(async(_store,_key,expected)=>{
    if(JSON.stringify(expected)!==JSON.stringify(checkpoint))throw Error("Checkpoint conflict");
    checkpoint=undefined;
  });
  calls.stopTransfer.mockResolvedValue(undefined);
  calls.assertMatching.mockImplementation(() => { throw new Error("Different identity"); });
  calls.importDump.mockResolvedValue(undefined);
  calls.transfer.mockImplementation(async(_identity,_dump,beforeInstall,restorePrivacy)=>{
    await beforeInstall(original);
    await restorePrivacy();
  });
  calls.purgeExpired.mockResolvedValue(undefined);
  calls.restoreOrganization.mockResolvedValue(undefined);
  calls.restorePreferences.mockResolvedValue(0);
  calls.restoreProfile.mockResolvedValue(true);
});

describe("encrypted backup identity restore and disappearing-message privacy", () => {
  it("purges already-expired messages after a successful fresh-device identity transfer", async () => {
    await expect(importBackup("password", "TrivoBackup.tvc", {
      allowEmptyDeviceIdentityTransfer: true,
    })).resolves.toEqual({ identityChanged: true });
    expect(calls.transfer).toHaveBeenCalledExactlyOnceWith(recovered,database,expect.any(Function),expect.any(Function),expect.any(Function));
    expect(calls.importDump).not.toHaveBeenCalled();
    expect(calls.purgeExpired).toHaveBeenCalledTimes(2);
    expect(calls.transfer.mock.invocationCallOrder[0])
      .toBeLessThan(calls.purgeExpired.mock.invocationCallOrder[0]);
  });

  it("continues to purge after ordinary same-identity restore", async () => {
    calls.assertMatching.mockImplementation(() => undefined);
    await expect(importBackup("password", "TrivoBackup.tvc"))
      .resolves.toEqual({ identityChanged: false });
    expect(calls.importDump).toHaveBeenCalledExactlyOnceWith(database,expect.any(Function));
    expect(calls.transfer).not.toHaveBeenCalled();
    expect(calls.purgeExpired).toHaveBeenCalledOnce();
    expect(calls.importDump.mock.invocationCallOrder[0])
      .toBeLessThan(calls.purgeExpired.mock.invocationCallOrder[0]);
  });

  it("refuses a foreign identity without explicit transfer authorization", async () => {
    await expect(importBackup("password", "TrivoBackup.tvc"))
      .rejects.toThrow("Different identity");
    expect(calls.transfer).not.toHaveBeenCalled();
    expect(calls.importDump).not.toHaveBeenCalled();
    expect(calls.purgeExpired).not.toHaveBeenCalled();
  });

  it("does not start cleanup if fresh-device transfer failed", async () => {
    calls.transfer.mockRejectedValueOnce(new Error("Recovery transaction aborted"));
    await expect(importBackup("password", "TrivoBackup.tvc", {
      allowEmptyDeviceIdentityTransfer: true,
    })).rejects.toThrow("Recovery transaction aborted");
    expect(calls.purgeExpired).not.toHaveBeenCalled();
  });

  it("resumes a committed identity after cleanup failure, only from the same authenticated archive", async () => {
    calls.purgeExpired.mockRejectedValueOnce(new Error("Cannot clean expired messages"));
    await expect(importBackup("password", "TrivoBackup.tvc", {
      allowEmptyDeviceIdentityTransfer: true,
    })).rejects.toBeInstanceOf(BackupTransferIncompleteError);
    expect(hasPendingBackupTransfer()).toBe(true);
    expect(checkpoint).toMatchObject({phase:"committed"});
    await expect(preparePendingBackupRecovery()).resolves.toBe(true);
    await expect(exportBackup("password","TrivoBackup.tvc")).rejects.toThrow("Finish the pending account restore");
    calls.readFile.mockResolvedValueOnce({data:JSON.stringify({magic:"TRIVO-BACKUP-V2",other:true})});
    await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("same encrypted backup");
    calls.decrypt.mockRejectedValueOnce(Error("Incorrect password"));
    await expect(importBackup("wrong","TrivoBackup.tvc")).rejects.toThrow("Incorrect password");
    // Refuse if the installed identity cannot be re-authenticated.
    await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("Different identity");
    expect(calls.transfer).toHaveBeenCalledOnce();
    expect(calls.importDump).not.toHaveBeenCalled();
    calls.assertMatching.mockImplementation(()=>undefined);
    await expect(importBackup("password","TrivoBackup.tvc")).resolves.toEqual({identityChanged:true});
    expect(hasPendingBackupTransfer()).toBe(false);
    expect(calls.transfer).toHaveBeenCalledOnce();
    expect(calls.importDump).not.toHaveBeenCalled();
    expect(calls.purgeExpired).toHaveBeenCalledTimes(3);
  });
});

describe("selected backup source safety", () => {
  it("rejects directories and empty files before reading or restoring", async () => {
    for (const stat of [{type:"directory",size:2048},{type:"file",size:0}]) {
      calls.stat.mockResolvedValueOnce(stat);
      await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow(/unavailable or empty/);
    }
    expect(calls.readFile).not.toHaveBeenCalled();
    expect(calls.importDump).not.toHaveBeenCalled();
    expect(calls.transfer).not.toHaveBeenCalled();
  });
  it("does not silently substitute the newest backup if the chosen file disappears", async () => {
    calls.stat.mockRejectedValueOnce(new Error("Selected file missing"));
    await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("Selected file missing");
    expect(calls.readFile).not.toHaveBeenCalled();
  });
});

it("rejects overlapping restore requests without reading or importing twice", async () => {
  let release!: (value: string) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered=resolve; });
  calls.assertMatching.mockImplementation(() => undefined);
  calls.decrypt.mockImplementationOnce(() => new Promise<string>(resolve => { release=resolve; entered(); }));
  const first = importBackup("password","TrivoBackup.tvc");
  await started;
  await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("Another backup operation");
  expect(calls.readFile).toHaveBeenCalledOnce();
  release("{}");
  await first;
  expect(calls.importDump).toHaveBeenCalledOnce();
});

it("restores organization only after the database and expiry cleanup commit", async () => {
  const organization = { folders: [], assignments: {}, favorites: {} };
  calls.readPayload.mockReturnValue({ dump: database, identity: { id: "recovered" }, organization });
  calls.assertMatching.mockImplementation(() => undefined);
  await importBackup("password", "TrivoBackup.tvc");
  expect(calls.restoreOrganization).toHaveBeenCalledExactlyOnceWith(organization,expect.objectContaining({key:"backup-transfer-checkpoint-v1",check:expect.any(Function)}));
  expect(calls.purgeExpired.mock.invocationCallOrder[0]).toBeLessThan(calls.restoreOrganization.mock.invocationCallOrder[0]);
});
it("does not restore organization when identity authorization fails", async () => {
  calls.readPayload.mockReturnValue({ dump: database, identity: { id: "recovered" }, organization: {} });
  await expect(importBackup("password", "TrivoBackup.tvc")).rejects.toThrow("Different identity");
  expect(calls.restoreOrganization).not.toHaveBeenCalled();
});

describe("restore privacy before exposing recovered history", () => {
  it("commits restrictive preferences before the same-identity history merge", async () => {
    const chatPreferences = [{chatId:"peer",state:{blocked:true}}];
    calls.readPayload.mockReturnValue({dump:database, identity:{id:"current"}, chatPreferences});
    calls.assertMatching.mockImplementation(() => undefined);
    await expect(importBackup("password","TrivoBackup.tvc")).resolves.toEqual({identityChanged:false});
    expect(calls.restorePreferences).toHaveBeenCalledExactlyOnceWith(chatPreferences,expect.any(Function),expect.objectContaining({key:"backup-transfer-checkpoint-v1",check:expect.any(Function)}));
    expect(calls.restorePreferences.mock.invocationCallOrder[0]).toBeLessThan(calls.importDump.mock.invocationCallOrder[0]);
  });
  it("does not expose restored history if a privacy preference cannot be saved", async () => {
    calls.assertMatching.mockImplementation(() => undefined);
    calls.restorePreferences.mockRejectedValueOnce(new Error("Protected storage unavailable"));
    await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("Protected storage unavailable");
    expect(calls.importDump).not.toHaveBeenCalled();
    expect(calls.purgeExpired).not.toHaveBeenCalled();
  });
  it("does not restore privacy settings for an unauthorized foreign identity", async () => {
    await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("Different identity");
    expect(calls.restorePreferences).not.toHaveBeenCalled();
  });
});

it("chooses the newest eligible completed archive rather than a newer directory or empty file",async()=>{
  const older="TrivoBackup-2026-11-01T00-00-00-000Z-00000000.tvc";
  calls.readdir.mockResolvedValueOnce({files:[
    {name:older,type:"file",size:2048},
    {name:"TrivoBackup-2026-11-02T00-00-00-000Z-00000000.tvc",type:"directory",size:2048},
    {name:"TrivoAutoBackup-2026-11-03T00-00-00-000Z-00000000.tvc",type:"file",size:0},
  ]});
  calls.assertMatching.mockImplementation(()=>undefined);
  await expect(importBackup("password")).resolves.toEqual({identityChanged:false});
  expect(calls.readFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({path:older}));
});

it("reads a large native archive in bounded binary ranges before decrypting",async()=>{
  const chunk=4*1024*1024;
  const archive=JSON.stringify({magic:"TRIVO-BACKUP-V2",padding:"a".repeat(chunk)});
  calls.stat.mockResolvedValue({type:"file",size:archive.length,mtime:1000});
  calls.readFile.mockImplementation(async({offset,length}:{offset:number;length:number})=>
    ({data:btoa(archive.slice(offset,offset+length))}));
  calls.assertMatching.mockImplementation(()=>undefined);
  await expect(importBackup("password","TrivoBackup.tvc")).resolves.toEqual({identityChanged:false});
  expect(calls.readFile).toHaveBeenCalledTimes(2);
  expect(calls.readFile.mock.calls[0][0]).toMatchObject({offset:0,length:chunk});
  expect(calls.readFile.mock.calls[1][0]).toMatchObject({offset:chunk,length:archive.length-chunk});
  expect(calls.decrypt).toHaveBeenCalledOnce();
});

it("resumes a prepared checkpoint with target identity installed without replacing it again",async()=>{
  checkpoint={version:1,archive:encryptedArchiveFingerprint(JSON.stringify({magic:"TRIVO-BACKUP-V2"})),
    original:transferIdentityFingerprint(original),phase:"prepared"};
  calls.currentIdentity.mockResolvedValue(recovered);calls.assertMatching.mockImplementation(()=>undefined);
  expect(await preparePendingBackupRecovery()).toBe(true);
  await expect(importBackup("password","TrivoBackup.tvc")).resolves.toEqual({identityChanged:true});
  expect(calls.transfer).not.toHaveBeenCalled();expect(calls.importDump).toHaveBeenCalledExactlyOnceWith(database,expect.any(Function));
  expect(calls.stopTransfer).toHaveBeenCalled();expect(checkpoint).toBeUndefined();
});
it("resumes a prepared checkpoint on the original identity through the pristine transfer gate",async()=>{
  checkpoint={version:1,archive:encryptedArchiveFingerprint(JSON.stringify({magic:"TRIVO-BACKUP-V2"})),
    original:transferIdentityFingerprint(original),phase:"prepared"};
  await expect(importBackup("password","TrivoBackup.tvc")).resolves.toEqual({identityChanged:true});
  expect(calls.transfer).toHaveBeenCalledExactlyOnceWith(recovered,database,expect.any(Function),expect.any(Function),expect.any(Function));
  expect(calls.importDump).not.toHaveBeenCalled();expect(checkpoint).toBeUndefined();
});
it("does not replace a third identity even with the exact authenticated archive",async()=>{
  checkpoint={version:1,archive:encryptedArchiveFingerprint(JSON.stringify({magic:"TRIVO-BACKUP-V2"})),
    original:transferIdentityFingerprint(original),phase:"prepared"};
  calls.currentIdentity.mockResolvedValue({signing:{publicKey:"other"},exchange:{publicKey:"other"}});
  await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("Different identity");
  expect(calls.transfer).not.toHaveBeenCalled();expect(calls.importDump).not.toHaveBeenCalled();
});
it("does not permit startup when durable recovery state is malformed",async()=>{
  checkpoint={version:1,phase:"prepared"};
  await expect(preparePendingBackupRecovery()).rejects.toThrow("Invalid account recovery checkpoint");
});

it("does not turn a stale recovery-only screen into an ordinary import",async()=>{
  calls.assertMatching.mockImplementation(()=>undefined);
  await expect(importBackup("password","TrivoBackup.tvc",{requirePendingTransfer:true}))
    .rejects.toThrow("Account recovery checkpoint changed");
  expect(calls.decrypt).not.toHaveBeenCalled();
  expect(calls.importDump).not.toHaveBeenCalled();
  expect(calls.transfer).not.toHaveBeenCalled();
});


it("keeps completed recovery closed until a fresh expiry sweep succeeds",async()=>{
  checkpoint={version:1,archive:encryptedArchiveFingerprint(JSON.stringify({magic:"TRIVO-BACKUP-V2"})),
    original:transferIdentityFingerprint(original),phase:"committed",nextStep:"complete"};
  calls.currentIdentity.mockResolvedValue(recovered);calls.assertMatching.mockImplementation(()=>undefined);
  calls.purgeExpired.mockRejectedValueOnce(Error("Expiry storage unavailable"));
  await expect(importBackup("password","TrivoBackup.tvc")).rejects.toBeInstanceOf(BackupTransferIncompleteError);
  expect(checkpoint).toMatchObject({nextStep:"complete"});
  expect(calls.deleteCheckpoint).not.toHaveBeenCalled();
  expect(calls.restorePreferences).not.toHaveBeenCalled();
  expect(calls.importDump).not.toHaveBeenCalled();
  await expect(importBackup("password","TrivoBackup.tvc")).resolves.toEqual({identityChanged:true});
  expect(calls.purgeExpired).toHaveBeenCalledTimes(2);
  expect(checkpoint).toBeUndefined();
});

it("rejects a checkpoint installed while the archive is being decrypted before any restore writes",async()=>{
  calls.assertMatching.mockImplementation(()=>undefined);
  calls.decrypt.mockImplementationOnce(async()=>{
    checkpoint={version:1,archive:encryptedArchiveFingerprint("another archive"),
      original:transferIdentityFingerprint(original),phase:"prepared"};
    return "{}";
  });
  await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("checkpoint changed");
  expect(calls.restorePreferences).not.toHaveBeenCalled();
  expect(calls.importDump).not.toHaveBeenCalled();
});
it("reports the current durable recovery stages without exposing archive or identity fingerprints",async()=>{
  checkpoint={version:1,archive:encryptedArchiveFingerprint(JSON.stringify({magic:"TRIVO-BACKUP-V2"})),
    original:transferIdentityFingerprint(original),phase:"committed",nextStep:"profile"};
  calls.currentIdentity.mockResolvedValue(recovered);calls.assertMatching.mockImplementation(()=>undefined);
  const stages:string[]=[];
  await expect(importBackup("password","TrivoBackup.tvc",{onRecoveryStage:stage=>stages.push(stage)}))
    .resolves.toEqual({identityChanged:true});
  expect(stages).toEqual(["profile","organization","complete"]);
});

it("restores fresh-transfer privacy before history and skips repeating the finished stage",async()=>{
  const chatPreferences=[{chatId:"peer",state:{blocked:true}}];
  calls.readPayload.mockReturnValue({dump:database,identity:recovered,chatPreferences});
  const order:string[]=[];
  calls.restorePreferences.mockImplementation(async()=>{order.push("privacy");return 1;});
  calls.transfer.mockImplementation(async(_identity,_dump,beforeInstall,restorePrivacy)=>{
    await beforeInstall(original);order.push("install");
    await restorePrivacy();order.push("history");
  });
  await expect(importBackup("password","TrivoBackup.tvc",{allowEmptyDeviceIdentityTransfer:true}))
    .resolves.toEqual({identityChanged:true});
  expect(order).toEqual(["install","privacy","history"]);
  expect(calls.restorePreferences).toHaveBeenCalledExactlyOnceWith(chatPreferences,expect.any(Function),expect.objectContaining({key:"backup-transfer-checkpoint-v1",check:expect.any(Function)}));
});
it("retries a failed fresh-transfer privacy stage on the installed identity without replacing it",async()=>{
  calls.transfer.mockImplementation(async(_identity,_dump,beforeInstall,restorePrivacy)=>{
    await beforeInstall(original);
    calls.currentIdentity.mockResolvedValue(recovered);
    await restorePrivacy();
  });
  calls.restorePreferences.mockRejectedValueOnce(Error("privacy storage unavailable"));
  await expect(importBackup("password","TrivoBackup.tvc",{allowEmptyDeviceIdentityTransfer:true}))
    .rejects.toThrow("privacy storage unavailable");
  expect(checkpoint).toMatchObject({phase:"prepared"});
  expect(calls.importDump).not.toHaveBeenCalled();
  calls.assertMatching.mockImplementation(()=>undefined);
  await expect(importBackup("password","TrivoBackup.tvc")).resolves.toEqual({identityChanged:true});
  expect(calls.transfer).toHaveBeenCalledOnce();
  expect(calls.importDump).toHaveBeenCalledExactlyOnceWith(database,expect.any(Function));
  expect(checkpoint).toBeUndefined();
});
it("never clears a different durable checkpoint installed during final expiry cleanup",async()=>{
  const initial={version:1,archive:encryptedArchiveFingerprint(JSON.stringify({magic:"TRIVO-BACKUP-V2"})),
    original:transferIdentityFingerprint(original),phase:"committed",nextStep:"complete"};
  checkpoint=initial;
  calls.currentIdentity.mockResolvedValue(recovered);calls.assertMatching.mockImplementation(()=>undefined);
  const replacement={...initial,archive:encryptedArchiveFingerprint("different archive")};
  calls.purgeExpired.mockImplementationOnce(async()=>{checkpoint=replacement;});
  await expect(importBackup("password","TrivoBackup.tvc")).rejects.toBeInstanceOf(BackupTransferIncompleteError);
  expect(checkpoint).toEqual(replacement);
  expect(calls.deleteCheckpoint).not.toHaveBeenCalled();
});

it("does not admit another restore preference group after recovery authority changes",async()=>{
  calls.assertMatching.mockImplementation(()=>undefined);
  calls.restorePreferences.mockImplementationOnce(async(_items,verify)=>{
    await verify();
    checkpoint={version:1,archive:encryptedArchiveFingerprint("foreign archive"),
      original:transferIdentityFingerprint(original),phase:"prepared"};
    await verify();
    throw Error("unreachable");
  });
  await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("checkpoint changed");
  expect(calls.importDump).not.toHaveBeenCalled();
  expect(calls.purgeExpired).not.toHaveBeenCalled();
});

it("passes exact checkpoint authority to the actual preference write, not only group admission",async()=>{
  calls.assertMatching.mockImplementation(()=>undefined);
  calls.restorePreferences.mockImplementationOnce(async(_items,verify,guard)=>{
    await verify();
    guard.check(undefined);
    const replacement={version:1,archive:encryptedArchiveFingerprint("new archive"),
      original:transferIdentityFingerprint(original),phase:"prepared"};
    checkpoint=replacement;
    guard.check(replacement);
    throw Error("unreachable");
  });
  await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("checkpoint changed");
  expect(calls.importDump).not.toHaveBeenCalled();
});

it("guards each ancillary restore stage against a replaced checkpoint",async()=>{
  checkpoint={version:1,archive:encryptedArchiveFingerprint(JSON.stringify({magic:"TRIVO-BACKUP-V2"})),
    original:transferIdentityFingerprint(original),phase:"committed",nextStep:"profile"};
  const profile={name:"fixture"},organization={folders:[]};
  calls.readPayload.mockReturnValue({dump:database,identity:recovered,localProfile:profile,organization});
  calls.currentIdentity.mockResolvedValue(recovered);calls.assertMatching.mockImplementation(()=>undefined);
  calls.restoreProfile.mockImplementationOnce(async(_profile,guard)=>{guard.check(checkpoint);return true;});
  calls.restoreOrganization.mockImplementationOnce(async(_organization,guard)=>{
    guard.check(checkpoint);
    checkpoint={...(checkpoint as object),archive:encryptedArchiveFingerprint("replacement")};
    guard.check(checkpoint);
  });
  await expect(importBackup("password","TrivoBackup.tvc")).rejects.toBeInstanceOf(BackupTransferIncompleteError);
  expect(calls.restoreProfile).toHaveBeenCalledOnce();expect(calls.restoreOrganization).toHaveBeenCalledOnce();
  expect(calls.deleteCheckpoint).not.toHaveBeenCalled();
});

it("rejects ordinary history restore if a different recovery begins during archive preparation",async()=>{
  calls.assertMatching.mockImplementation(()=>undefined);
  calls.importDump.mockImplementationOnce(async(_dump,verify)=>{
    await verify();
    checkpoint={version:1,archive:encryptedArchiveFingerprint("replacement"),
      original:transferIdentityFingerprint(original),phase:"prepared"};
    await verify();
  });
  await expect(importBackup("password","TrivoBackup.tvc")).rejects.toThrow("checkpoint changed");
  expect(calls.purgeExpired).not.toHaveBeenCalled();
  expect(calls.restoreProfile).not.toHaveBeenCalled();
  expect(calls.deleteCheckpoint).not.toHaveBeenCalled();
});
