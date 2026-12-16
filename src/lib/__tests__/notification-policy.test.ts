import { describe, expect, it } from "vitest";
import { shouldNotifyChat, safeNotificationText, nextLocalNotificationId } from "../notification-policy";

describe("offline notification privacy", () => {
  it("suppresses disabled, muted, blocked and silent notifications", () => {
    expect(shouldNotifyChat({enabled:false})).toBe(false);
    expect(shouldNotifyChat({enabled:true,mutedUntil:200},100)).toBe(false);
    expect(shouldNotifyChat({enabled:true,blocked:true})).toBe(false);
    expect(shouldNotifyChat({enabled:true,silent:true})).toBe(false);
    expect(shouldNotifyChat({enabled:true,mutedUntil:99},100)).toBe(true);
  });
  it("hides sender and message text when preview privacy is enabled", () => {
    expect(safeNotificationText("Private contact","confidential",true)).toEqual({
      title:"Trivo Chat",body:"Новое сообщение",
    });
    expect(safeNotificationText("Peer","Hello",false)).toEqual({title:"Peer",body:"Hello"});
  });
  it("removes invisible controls and line breaks from untrusted remote names", () => {
    expect(safeNotificationText("Peer\nSystem", "Hello\r\nworld", false))
      .toEqual({title:"Peer System",body:"Hello world"});
    expect(safeNotificationText("", "", false)).toEqual({
      title:"Trivo Chat",body:"Новое сообщение",
    });
  });
  it("never replaces two consecutive messages due to the same Android ID", () => {
    const first=nextLocalNotificationId(), second=nextLocalNotificationId();
    expect(first).toBeGreaterThan(0);
    expect(second).not.toBe(first);
  });
});

import { notificationPreferenceUnavailable } from "../notification-policy";
describe("notification preference storage failures", () => {
  it("fails closed when notifications cannot be checked", () => {
    expect(notificationPreferenceUnavailable("trivo-notifications",true)).toBe(false);
    expect(notificationPreferenceUnavailable("trivo-hide-content",false)).toBe(true);
  });
});


describe("private notifications remain opaque when preview is disabled", () => {
  it("never embeds an arbitrary sender or long body in hidden mode", () => {
    const incoming = "private ".repeat(80);
    const payload = safeNotificationText("confidential contact", incoming, true);
    expect(JSON.stringify(payload)).not.toContain("confidential");
    expect(JSON.stringify(payload)).not.toContain("private");
  });
});

import { readNotificationPreference } from "../notification-policy";

describe("malformed notification settings cannot reveal private chat previews", () => {
  it("retains explicit user choices and defaults for missing settings", () => {
    expect(readNotificationPreference("trivo-hide-content", "false", true)).toBe(false);
    expect(readNotificationPreference("trivo-hide-content", "true", false)).toBe(true);
    expect(readNotificationPreference("trivo-hide-content", null, true)).toBe(true);
  });
  it("fails closed on corrupted settings without suppressing valid values", () => {
    for (const value of ["1", "0", "TRUE", "", "null", "undefined"]) {
      expect(readNotificationPreference("trivo-hide-content", value, false)).toBe(true);
      expect(readNotificationPreference("trivo-notifications", value, true)).toBe(false);
    }
  });
});

describe("damaged per-chat notification controls", () => {
  it("does not disclose notifications when a stored mute or block flag is corrupted", () => {
    for (const settings of [
      { mutedUntil: "tomorrow" },
      { mutedUntil: Number.NaN },
      { mutedUntil: Number.POSITIVE_INFINITY },
      { mutedUntil: -1 },
      { blocked: "true" },
      { silent: null },
    ]) {
      expect(shouldNotifyChat({ enabled: true, ...settings } as unknown as import("../notification-policy").NotificationPolicyInput))
        .toBe(false);
    }
    expect(shouldNotifyChat({ enabled: true, mutedUntil: null }, 100)).toBe(true);
    expect(shouldNotifyChat({ enabled: true, blocked: false, silent: false, mutedUntil: 0 }, 100)).toBe(true);
  });
});

describe("notification previews fail closed on malformed runtime values", () => {
  it("never exposes a private contact with corrupt privacy preference", () => {
    for (const privacy of [undefined, null, "false", 0, 1]) {
      expect(safeNotificationText("Secret name", "Private text", privacy)).toEqual({
        title: "Trivo Chat", body: "Новое сообщение",
      });
    }
  });
  it("handles invalid sender/body without crashing the notification dispatcher", () => {
    expect(safeNotificationText({ name: "hostile" }, ["secret"], false)).toEqual({
      title: "Trivo Chat", body: "Новое сообщение",
    });
  });
});


import { notificationLabels } from "../notification-policy";
it("localizes private previews without including sender or content", () => {
  for (const [language, body] of [["ru","Новое сообщение"],["kk","Жаңа хабарлама"],
    ["en","New message"],["invalid","New message"]]) {
    expect(safeNotificationText("Secret peer","Private text",true,language))
      .toEqual({title:"Trivo Chat",body});
    expect(safeNotificationText("","",false,language).body).toBe(body);
  }
  expect(notificationLabels("kk").once).toBe("Бір реттік тіркеме");
});

import { storedTrayCleanupRequired } from "../notification-policy";
it("does not admit private notifications when durable tray cleanup state cannot be read", () => {
  expect(storedTrayCleanupRequired({getItem: () => { throw new Error("storage unavailable"); }})).toBe(true);
  expect(storedTrayCleanupRequired({getItem: () => "pending"})).toBe(true);
  expect(storedTrayCleanupRequired({getItem: () => null})).toBe(false);
});

import { watchNotificationExpiry } from "../notification-policy";
import { vi } from "vitest";
it("rejects expired or malformed notification deadlines independently of mute",()=>{
  expect(shouldNotifyChat({enabled:true,expiresAt:101},100)).toBe(true);
  for(const expiresAt of [100,99,NaN,Infinity,-1,1.5])
    expect(shouldNotifyChat({enabled:true,expiresAt},100)).toBe(false);
});
it("wakes exactly at expiry and cancels an abandoned deadline",async()=>{
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1000);
    const wake=vi.fn();
    const stop=watchNotificationExpiry(1200,wake);
    await vi.advanceTimersByTimeAsync(199);expect(wake).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);expect(wake).toHaveBeenCalledOnce();
    stop();const abandon=watchNotificationExpiry(1400,wake);abandon();
    await vi.advanceTimersByTimeAsync(300);expect(wake).toHaveBeenCalledOnce();
  } finally {vi.useRealTimers();}
});

import { checkPostedNotificationPrivacy, POSTED_NOTIFICATION_CHECK_MS } from "../notification-policy";
it("fails closed on stalled posted-alert reads and ignores late permission",async()=>{
  vi.useFakeTimers();
  try{
    let release!:(value:boolean)=>void;
    const pending=checkPostedNotificationPrivacy(()=>new Promise(resolve=>{release=resolve;}));
    await vi.advanceTimersByTimeAsync(POSTED_NOTIFICATION_CHECK_MS);
    expect(await pending).toBe(false);release(true);
    expect(await checkPostedNotificationPrivacy(async()=>true)).toBe(true);
    expect(await checkPostedNotificationPrivacy(async()=>{throw Error("storage");})).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});


it("withdraws at original elapsed deadline after backwards clock correction",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});
  try{
    vi.setSystemTime(100_000);const wake=vi.fn();watchNotificationExpiry(101_000,wake);
    await vi.advanceTimersByTimeAsync(500);vi.setSystemTime(50_000);
    await vi.advanceTimersByTimeAsync(500);expect(wake).toHaveBeenCalledOnce();
  }finally{vi.useRealTimers();}
});
it("notices forward clock correction within bounded expiry recheck",async()=>{
  vi.useFakeTimers();
  try{
    vi.setSystemTime(100_000);const wake=vi.fn();watchNotificationExpiry(200_000,wake);
    vi.setSystemTime(210_000);await vi.advanceTimersByTimeAsync(30_000);
    expect(wake).toHaveBeenCalledOnce();
  }finally{vi.useRealTimers();}
});


it("bounds the initial posted check by the shorter remaining retention",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});
  try{
    vi.setSystemTime(1000);
    let release!:(value:boolean)=>void;
    const pending=checkPostedNotificationPrivacy(()=>new Promise(resolve=>{release=resolve;}),1200);
    await vi.advanceTimersByTimeAsync(199);
    vi.setSystemTime(500);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBe(false);release(true);
    expect(await checkPostedNotificationPrivacy(async()=>true,499)).toBe(false);
    expect(await checkPostedNotificationPrivacy(async()=>true,2000)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});

import { visitPostedAlerts } from "../notification-policy";
it("checks unrelated posted alerts while one read is stalled and waits for all owned work",async()=>{
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const seen:number[]=[];
  let finished=false;
  const task=visitPostedAlerts([1,2,3,4,5,6],()=>true,async id=>{
    if(id===1)await held;
    seen.push(id);
  }).then(()=>{finished=true;});
  for(let i=0;i<12;i++)await Promise.resolve();
  expect(seen).toContain(6);expect(seen).not.toContain(1);expect(finished).toBe(false);
  release();await task;expect(seen).toHaveLength(6);
});
it("does not release a sweep with live withdrawals after another worker fails",async()=>{
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  let done=false;
  const task=visitPostedAlerts([1,2],()=>true,async id=>{
    if(id===1)throw Error("OS failure");
    await held;done=true;
  });
  const failure=expect(task).rejects.toThrow("recovery incomplete");
  await Promise.resolve();expect(done).toBe(false);
  release();await failure;expect(done).toBe(true);
});

it("checks remaining alerts despite individual failed withdrawals while the owner remains active",async()=>{
  const seen:number[]=[];
  await expect(visitPostedAlerts([1,2,3,4,5,6],()=>true,async id=>{
    seen.push(id);
    if(id<=4)throw Error("individual withdrawal failed");
  })).rejects.toThrow("recovery incomplete");
  expect(seen.sort((a,b)=>a-b)).toEqual([1,2,3,4,5,6]);
});
it("stops admitting further withdrawals if the global cleanup owner revokes the sweep",async()=>{
  let active=true;
  const seen:number[]=[];
  await expect(visitPostedAlerts([1,2,3,4,5,6],()=>active,async id=>{
    seen.push(id);active=false;throw Error("global cleanup required");
  })).rejects.toThrow("recovery incomplete");
  expect(seen).toEqual([1]);
});

import { readNotificationSnapshot } from "../notification-policy";
it("bounds a stalled read-only native snapshot and rejects a late successful result",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","performance"]});
  try{
    let release!:(value:number)=>void;
    const pending=readNotificationSnapshot(()=>new Promise<number>(resolve=>{release=resolve;}));
    const rejected=expect(pending).rejects.toThrow("snapshot timed out");
    await vi.advanceTimersByTimeAsync(5000);await rejected;
    release(7);await Promise.resolve();
    expect(await readNotificationSnapshot(async()=>8)).toBe(8);
    expect(vi.getTimerCount()).toBe(0);
  }finally{vi.useRealTimers();}
});


it("bounds final notification checks by the original elapsed retention after clock rollback",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});
  try{
    vi.setSystemTime(10000);
    const check=vi.fn(()=>new Promise<boolean>(()=>{}));
    const expires=performance.now()+1000;
    await vi.advanceTimersByTimeAsync(500);vi.setSystemTime(5000);
    const pending=checkPostedNotificationPrivacy(check,11000,expires);
    await vi.advanceTimersByTimeAsync(500);
    expect(await pending).toBe(false);expect(check).toHaveBeenCalledOnce();
    expect(await checkPostedNotificationPrivacy(check,11000,expires)).toBe(false);
    expect(check).toHaveBeenCalledOnce();
  }finally{vi.useRealTimers();}
});
