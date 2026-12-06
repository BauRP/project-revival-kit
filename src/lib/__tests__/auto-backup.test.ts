import { describe, expect, it } from "vitest";
import { AUTO_BACKUP_INTERVAL_MS, shouldRunAutomaticBackup, shouldDelayAutomaticBackupRetry, automaticBackupRetryDelay } from "../auto-backup";

describe("opt-in local backup schedule", () => {
  it("never performs repeated expensive exports before the daily interval", () => {
    const now = 1_800_000_000_000;
    expect(shouldRunAutomaticBackup(now, now)).toBe(false);
    expect(shouldRunAutomaticBackup(now, now + AUTO_BACKUP_INTERVAL_MS - 1)).toBe(false);
    expect(shouldRunAutomaticBackup(now, now + AUTO_BACKUP_INTERVAL_MS)).toBe(true);
  });
  it("rejects broken saved timestamps", () => {
    expect(shouldRunAutomaticBackup(NaN)).toBe(false);
    expect(shouldRunAutomaticBackup(-1)).toBe(false);
  });
});

describe("automatic backup across Android clock corrections", () => {
  it("resumes after an incorrect future system clock is corrected", () => {
    const now = 1_800_000_000_000;
    expect(shouldRunAutomaticBackup(now + 24 * 60 * 60_000, now)).toBe(true);
    expect(shouldRunAutomaticBackup(now + 30_000, now)).toBe(false);
    expect(shouldRunAutomaticBackup(now, NaN)).toBe(false);
  });
});

// Failure retry is not a substitute for the daily schedule; it only throttles
// repeated expensive attempts after a real error.
describe("automatic backup failure retry after clock changes", () => {
  it("throttles a recent failure but retries when the clock goes backwards", () => {
    const now=1_800_000_000_000;
    expect(shouldDelayAutomaticBackupRetry(now-1_000,now)).toBe(true);
    expect(shouldDelayAutomaticBackupRetry(now-20*60_000,now)).toBe(false);
    expect(shouldDelayAutomaticBackupRetry(now+24*60*60_000,now)).toBe(false);
    expect(shouldDelayAutomaticBackupRetry(NaN,now)).toBe(false);
  });
});


it("plans a real retry at the remaining cooldown rather than the hourly scan",()=>{
  const failed=1_800_000_000_000;
  expect(automaticBackupRetryDelay(failed,failed)).toBe(900000);
  expect(automaticBackupRetryDelay(failed,failed+120000)).toBe(780000);
  expect(automaticBackupRetryDelay(failed,failed+899999)).toBe(1);
  expect(automaticBackupRetryDelay(failed,failed+900000)).toBeNull();
  expect(automaticBackupRetryDelay(failed,failed-1)).toBeNull();
  expect(automaticBackupRetryDelay(0,failed)).toBeNull();
});

import { verifiedBackupCredential } from "../auto-backup";
it("does not enable unattended copies with an unreadable or substituted recovery credential",async()=>{
  const password="private backup password";
  expect(await verifiedBackupCredential(password,async()=>({sealed:"wrapped"}),async()=>({plaintext:password}))).toBe("wrapped");
  await expect(verifiedBackupCredential(password,async()=>({sealed:"wrapped"}),async()=>({plaintext:"different"}))).rejects.toThrow("verification failed");
  await expect(verifiedBackupCredential(password,async()=>({sealed:"wrapped"}),async()=>{throw Error("locked");})).rejects.toThrow("locked");
  await expect(verifiedBackupCredential(password,async()=>({sealed:""}),async()=>({plaintext:password}))).rejects.toThrow("did not seal");
});

import { automaticBackupStatusFromRecord } from "../auto-backup";
it("reports only committed automatic backup metadata without exposing the credential",()=>{
  expect(automaticBackupStatusFromRecord(null)).toEqual({enabled:false,lastSavedAt:null});
  expect(automaticBackupStatusFromRecord({sealed:"wrapped",lastSavedAt:0})).toEqual({enabled:true,lastSavedAt:null});
  expect(automaticBackupStatusFromRecord({sealed:"wrapped",lastSavedAt:123})).toEqual({enabled:true,lastSavedAt:123});
  for(const damaged of [{sealed:"",lastSavedAt:123},{sealed:"wrapped",lastSavedAt:-1},
    {sealed:"wrapped",lastSavedAt:Number.MAX_SAFE_INTEGER},true])
    expect(()=>automaticBackupStatusFromRecord(damaged)).toThrow("unavailable");
});
