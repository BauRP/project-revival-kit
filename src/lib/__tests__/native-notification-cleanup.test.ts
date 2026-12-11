import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  checkPermissions: vi.fn(), schedule: vi.fn(), getPending: vi.fn(),
  cancel: vi.fn(), removeAllDeliveredNotifications: vi.fn(),
  getDeliveredNotifications: vi.fn(), removeDeliveredNotifications: vi.fn(),
}));
vi.mock("@capacitor/local-notifications", () => ({ LocalNotifications: calls }));
vi.mock("@capacitor-mlkit/translation", () => ({ Translation: { translate: vi.fn() } }));
vi.mock("@/lib/translation-config", () => ({
  detectLanguage: vi.fn(), getTranslationSettings: vi.fn(), translateWithBundledDictionary: vi.fn(),
}));
vi.mock("@/lib/platform", () => ({ isNative: () => true }));
vi.mock("@/lib/safe-storage", () => ({ isStorageAvailable: () => true }));

import { clearPrivateNotifications, notifyIncomingMessage, startNativeNotificationRecovery, closeNotificationsForAccountWipe } from "../notifications";
import { NATIVE_TRAY_CLEANUP_KEY, NATIVE_TRAY_OWNER_KEY } from "../notification-policy";
let cleanupMarker: string | null;
let ownerMarker: string | null;
function stubPreferences(read: (key: string) => string | null = () => "true") {
  vi.stubGlobal("localStorage", {
    getItem: (key:string) => key === NATIVE_TRAY_CLEANUP_KEY ? cleanupMarker : key===NATIVE_TRAY_OWNER_KEY ? ownerMarker : read(key),
    setItem: (key:string,value:string) => { if (key === NATIVE_TRAY_CLEANUP_KEY) cleanupMarker=value; if(key===NATIVE_TRAY_OWNER_KEY)ownerMarker=value; },
    removeItem: (key:string) => { if (key === NATIVE_TRAY_CLEANUP_KEY) cleanupMarker=null; if(key===NATIVE_TRAY_OWNER_KEY)ownerMarker=null; },
  });
}
beforeEach(()=>{ cleanupMarker=null; ownerMarker=null; stubPreferences(); });
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe("native notification cleanup", () => {
  it("clears pending and delivered notifications after a native schedule settles", async () => {
    stubPreferences();
    calls.checkPermissions.mockResolvedValue({ display: "granted" });
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    calls.schedule.mockImplementation(() => new Promise<void>(resolve => {
      release = resolve; started();
    }));
    calls.getPending.mockResolvedValue({ notifications: [{ id: 7 }] });
    calls.cancel.mockResolvedValue(undefined);
    calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
    const notification = notifyIncomingMessage("Peer", "Secret");
    await entered;
    const cleanup = clearPrivateNotifications();
    await Promise.resolve();
    expect(calls.removeAllDeliveredNotifications).not.toHaveBeenCalled();
    release();
    await Promise.all([notification, cleanup]);
    expect(calls.cancel).toHaveBeenCalledWith({ notifications: [{ id: 7 }] });
    expect(calls.removeAllDeliveredNotifications).toHaveBeenCalledOnce();
  });
  it("still attempts delivered cleanup when pending lookup fails", async () => {
    calls.getPending.mockRejectedValue(new Error("unavailable"));
    calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
    await expect(clearPrivateNotifications()).rejects.toThrow("Unable to clear");
    expect(calls.removeAllDeliveredNotifications).toHaveBeenCalledOnce();
    calls.getPending.mockResolvedValue({notifications:[]});
    await clearPrivateNotifications();
  });
});


describe("late per-message native notification withdrawal", () => {
  it("withdraws only the invalidated alert when native scheduling completes", async () => {
    stubPreferences();
    calls.checkPermissions.mockResolvedValue({ display: "granted" });
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    calls.schedule.mockImplementation(() => new Promise<void>(resolve => {
      release = resolve; entered();
    }));
    const recheck = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(null);
    const pending = notifyIncomingMessage("Peer","Secret",{},recheck);
    await started;
    const id = calls.schedule.mock.calls[0][0].notifications[0].id;
    const own = {id,title:"Own"}, other = {id:id === 1 ? 2 : 1,title:"Other"};
    calls.getDeliveredNotifications.mockResolvedValue({notifications:[own,other]});
    calls.cancel.mockResolvedValue(undefined);
    calls.removeDeliveredNotifications.mockResolvedValue(undefined);
    release();
    await pending;
    expect(calls.cancel).toHaveBeenCalledExactlyOnceWith({notifications:[{id}]});
    expect(calls.removeDeliveredNotifications).toHaveBeenCalledExactlyOnceWith({notifications:[own]});
    expect(calls.removeAllDeliveredNotifications).not.toHaveBeenCalled();
  });
  it("leaves an eligible alert alone and fails closed on a rejected final recheck", async () => {
    stubPreferences();
    calls.checkPermissions.mockResolvedValue({display:"granted"});
    calls.schedule.mockResolvedValue(undefined);
    calls.getDeliveredNotifications.mockResolvedValue({notifications:[]});
    calls.cancel.mockResolvedValue(undefined);
    await notifyIncomingMessage("Peer","Text",{},async()=>({}));
    expect(calls.cancel).not.toHaveBeenCalled();
    const recheck = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("storage unavailable"));
    await notifyIncomingMessage("Peer","Text",{},recheck);
    const id = calls.schedule.mock.calls[1][0].notifications[0].id;
    expect(calls.cancel).toHaveBeenCalledExactlyOnceWith({notifications:[{id}]});
  });
});


it("withdraws its own alert after native scheduling rejection",async()=>{
  stubPreferences();
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.schedule.mockRejectedValue(new Error("bridge response lost"));
  calls.cancel.mockResolvedValue(undefined);
  calls.getDeliveredNotifications.mockImplementation(async()=>{
    const id=calls.schedule.mock.calls[0][0].notifications[0].id;
    return {notifications:[{id,title:"Own"},{id:id===1?2:1,title:"Other"}]};
  });
  calls.removeDeliveredNotifications.mockResolvedValue(undefined);
  const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    await notifyIncomingMessage("Peer","Private");
    const id=calls.schedule.mock.calls[0][0].notifications[0].id;
    expect(calls.cancel).toHaveBeenCalledExactlyOnceWith({notifications:[{id}]});
    expect(calls.removeDeliveredNotifications).toHaveBeenCalledExactlyOnceWith({notifications:[{id,title:"Own"}]});
    expect(calls.removeAllDeliveredNotifications).not.toHaveBeenCalled();
  } finally {warn.mockRestore();}
});

it("withdraws a posted preview if Android permission or preview privacy changes", async () => {
  let hidden=false;
  stubPreferences((key:string)=>key==="trivo-hide-content"?String(hidden):"true");
  calls.checkPermissions.mockResolvedValueOnce({display:"granted"}).mockResolvedValueOnce({display:"denied"});
  calls.schedule.mockResolvedValue(undefined);
  calls.getDeliveredNotifications.mockResolvedValue({notifications:[]});
  calls.cancel.mockResolvedValue(undefined);
  await notifyIncomingMessage("Peer","Private");
  expect(calls.cancel).toHaveBeenCalledExactlyOnceWith({notifications:[{id:calls.schedule.mock.calls[0][0].notifications[0].id}]});
  calls.cancel.mockClear();
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.schedule.mockImplementation(async()=>{hidden=true;});
  await notifyIncomingMessage("Peer","Private");
  expect(calls.cancel).toHaveBeenCalledExactlyOnceWith({notifications:[{id:calls.schedule.mock.calls[1][0].notifications[0].id}]});
});


it("retries a transient per-alert withdrawal failure without clearing unrelated alerts",async()=>{
  stubPreferences();
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.schedule.mockResolvedValue(undefined);
  calls.cancel.mockRejectedValueOnce(Error("bridge busy")).mockResolvedValue(undefined);
  calls.getDeliveredNotifications.mockResolvedValue({notifications:[]});
  const recheck=vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(null);
  await notifyIncomingMessage("Peer","Private",{},recheck);
  const id=calls.schedule.mock.calls[0][0].notifications[0].id;
  expect(calls.cancel).toHaveBeenCalledTimes(2);
  expect(calls.cancel).toHaveBeenNthCalledWith(1,{notifications:[{id}]});
  expect(calls.cancel).toHaveBeenNthCalledWith(2,{notifications:[{id}]});
  expect(calls.removeAllDeliveredNotifications).not.toHaveBeenCalled();
});

it("requires successful tray recovery after repeated withdrawal failure before new alerts",async()=>{
  stubPreferences();
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.schedule.mockResolvedValue(undefined);
  calls.cancel.mockRejectedValue(Error("OS unavailable"));
  calls.getDeliveredNotifications.mockResolvedValue({notifications:[]});
  calls.getPending.mockRejectedValue(Error("OS unavailable"));
  calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    const recheck=vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(null);
    await notifyIncomingMessage("Peer","Private",{},recheck);
    expect(calls.cancel).toHaveBeenCalledTimes(2);
    await notifyIncomingMessage("Other","Second");
    expect(calls.schedule).toHaveBeenCalledTimes(1);
    calls.getPending.mockResolvedValue({notifications:[]});
    await notifyIncomingMessage("Other","Recovery event");
    expect(calls.schedule).toHaveBeenCalledTimes(1);
    await notifyIncomingMessage("Other","Fresh");
    expect(calls.schedule).toHaveBeenCalledTimes(2);
  } finally {
    calls.getPending.mockResolvedValue({notifications:[]});
    calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
    await clearPrivateNotifications();
    warn.mockRestore();
  }
});


it("recovers a failed tray cleanup on foreground return without another incoming message",async()=>{
  vi.useFakeTimers();
  const doc=Object.assign(new EventTarget(),{hidden:true});
  vi.stubGlobal("document",doc);
  calls.getPending.mockRejectedValueOnce(Error("bridge unavailable")).mockResolvedValue({notifications:[]});
  calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  const stop=startNativeNotificationRecovery();
  try {
    await expect(clearPrivateNotifications()).rejects.toThrow("Unable to clear");
    await vi.advanceTimersByTimeAsync(60000);
    expect(calls.getPending).toHaveBeenCalledOnce();
    doc.hidden=false;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.getPending).toHaveBeenCalledTimes(2);
    expect(calls.removeAllDeliveredNotifications).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(calls.getPending).toHaveBeenCalledTimes(2);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    stop();
    calls.getPending.mockResolvedValue({notifications:[]});
    await clearPrivateNotifications();
    vi.useRealTimers();
  }
});

it("withdraws another already-submitted alert when a concurrent withdrawal fails",async()=>{
  stubPreferences();
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.getDeliveredNotifications.mockResolvedValue({notifications:[]});
  calls.getPending.mockResolvedValue({notifications:[]});
  calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  calls.cancel.mockRejectedValueOnce(Error("busy")).mockRejectedValueOnce(Error("busy")).mockResolvedValue(undefined);
  let first!:()=>void,second!:()=>void,enteredFirst!:()=>void,enteredSecond!:()=>void;
  const a=new Promise<void>(resolve=>{enteredFirst=resolve;});
  const b=new Promise<void>(resolve=>{enteredSecond=resolve;});
  calls.schedule.mockImplementationOnce(()=>new Promise<void>(resolve=>{first=resolve;enteredFirst();}))
    .mockImplementationOnce(()=>new Promise<void>(resolve=>{second=resolve;enteredSecond();}));
  const warn=vi.spyOn(console,"warn").mockImplementation(()=>{});
  try {
    const invalid=notifyIncomingMessage("Peer","Private",{},vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(null));
    await a;
    const other=notifyIncomingMessage("Other","Private");
    await b;
    first();await invalid;
    second();await other;
    const id=calls.schedule.mock.calls[1][0].notifications[0].id;
    expect(calls.cancel).toHaveBeenCalledTimes(3);
    expect(calls.cancel).toHaveBeenLastCalledWith({notifications:[{id}]});
  } finally {
    await clearPrivateNotifications();
    warn.mockRestore();
  }
});


it("recovers a persisted cleanup intent before admitting a fresh alert",async()=>{
  cleanupMarker="pending"; // previous WebView stopped before OS cleanup
  calls.getPending.mockResolvedValue({notifications:[]});
  calls.removeAllDeliveredNotifications.mockRejectedValueOnce(Error("OS busy")).mockResolvedValue(undefined);
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.schedule.mockResolvedValue(undefined);
  await notifyIncomingMessage("Peer","old");
  expect(cleanupMarker).toBe("pending");
  expect(calls.schedule).not.toHaveBeenCalled();
  await notifyIncomingMessage("Peer","recovery event");
  expect(cleanupMarker).toBeNull();
  expect(calls.schedule).not.toHaveBeenCalled();
  await notifyIncomingMessage("Peer","fresh");
  expect(calls.schedule).toHaveBeenCalledOnce();
});

it("withdraws already posted alerts when their durable privacy changes without a new message",async()=>{
  vi.useFakeTimers();
  const doc=Object.assign(new EventTarget(),{hidden:false});
  vi.stubGlobal("document",doc);
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.schedule.mockResolvedValue(undefined);
  calls.getPending.mockResolvedValue({notifications:[]});
  calls.cancel.mockResolvedValue(undefined);
  calls.removeDeliveredNotifications.mockResolvedValue(undefined);
  calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  let valid=true;
  const stop=startNativeNotificationRecovery();
  try {
    await notifyIncomingMessage("Peer","Private",{},async()=>valid?{}:null);
    const id=calls.schedule.mock.calls[0][0].notifications[0].id;
    const own={id,title:"Own"},other={id:id===1?2:1,title:"Other"};
    calls.getDeliveredNotifications.mockResolvedValue({notifications:[own,other]});
    await vi.advanceTimersByTimeAsync(30000);
    expect(calls.cancel).not.toHaveBeenCalled();
    valid=false;
    await vi.advanceTimersByTimeAsync(30000);
    expect(calls.cancel).toHaveBeenCalledExactlyOnceWith({notifications:[{id}]});
    expect(calls.removeDeliveredNotifications).toHaveBeenCalledExactlyOnceWith({notifications:[own]});
    expect(calls.removeAllDeliveredNotifications).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30000);
    expect(calls.cancel).toHaveBeenCalledTimes(1);
  } finally {stop();await clearPrivateNotifications();vi.useRealTimers();}
});

it("clears an in-flight native alert when the last workspace owner exits",async()=>{
  const doc=Object.assign(new EventTarget(),{hidden:false});vi.stubGlobal("document",doc);
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.getPending.mockResolvedValue({notifications:[]});
  calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  let release!:()=>void,entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  calls.schedule.mockImplementationOnce(()=>new Promise<void>(resolve=>{release=resolve;entered();}));
  const stop=startNativeNotificationRecovery();
  try {
    const pending=notifyIncomingMessage("Peer","Private",{},async()=>({}));
    await started;stop();
    expect(cleanupMarker).toBe("pending");
    expect(calls.removeAllDeliveredNotifications).not.toHaveBeenCalled();
    release();await pending;await clearPrivateNotifications();
    expect(calls.removeAllDeliveredNotifications).toHaveBeenCalled();
  } finally {stop();await clearPrivateNotifications();}
});

it("clears the previous crashed workspace tray before a new notification is admitted",async()=>{
  vi.useFakeTimers();
  const doc=Object.assign(new EventTarget(),{hidden:false});vi.stubGlobal("document",doc);
  ownerMarker="owned";
  calls.getPending.mockResolvedValue({notifications:[]});
  calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  calls.checkPermissions.mockResolvedValue({display:"granted"});calls.schedule.mockResolvedValue(undefined);
  const stop=startNativeNotificationRecovery();
  try {
    await notifyIncomingMessage("Peer","Not before cleanup",{},async()=>({}));
    expect(calls.schedule).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);expect(ownerMarker).toBeNull();
    expect(calls.removeAllDeliveredNotifications).toHaveBeenCalledOnce();
    calls.schedule.mockImplementation(async()=>{expect(ownerMarker).toBe("owned");});
    await notifyIncomingMessage("Peer","Fresh",{},async()=>({}));
    expect(calls.schedule).toHaveBeenCalledOnce();expect(ownerMarker).toBe("owned");
  }finally{stop();await clearPrivateNotifications();vi.useRealTimers();}
});
it("keeps cleanup ownership through the final asynchronous posted-alert check",async()=>{
  const doc=Object.assign(new EventTarget(),{hidden:false});vi.stubGlobal("document",doc);
  calls.checkPermissions.mockResolvedValue({display:"granted"});calls.schedule.mockResolvedValue(undefined);
  calls.getPending.mockResolvedValue({notifications:[]});calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  let release!:(value:{})=>void,entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const check=vi.fn().mockResolvedValueOnce({}).mockImplementationOnce(()=>new Promise<{}>(resolve=>{release=resolve;entered();}));
  const stop=startNativeNotificationRecovery();
  try {
    const pending=notifyIncomingMessage("Peer","Private",{},check);await started;
    expect(ownerMarker).toBe("owned");stop();await clearPrivateNotifications();
    release({});await pending;
    expect(ownerMarker).toBeNull();expect(calls.removeAllDeliveredNotifications).toHaveBeenCalled();
  } finally {stop();await clearPrivateNotifications();}
});

import { publishPrivacyChange } from "../privacy-change-signal";
it("rechecks an existing Android alert immediately on committed preference invalidation",async()=>{
  vi.useFakeTimers();
  vi.stubGlobal("document",Object.assign(new EventTarget(),{hidden:false}));
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.schedule.mockResolvedValue(undefined);
  calls.getPending.mockResolvedValue({notifications:[]});
  calls.cancel.mockResolvedValue(undefined);
  calls.removeDeliveredNotifications.mockResolvedValue(undefined);
  calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  let valid=true;
  const stop=startNativeNotificationRecovery();
  try {
    await notifyIncomingMessage("Peer","Private",{},async()=>valid?{}:null);
    const id=calls.schedule.mock.calls[0][0].notifications[0].id;
    calls.getDeliveredNotifications.mockResolvedValue({notifications:[{id}]});
    valid=false;publishPrivacyChange();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.cancel).toHaveBeenCalledExactlyOnceWith({notifications:[{id}]});
  } finally {stop();await clearPrivateNotifications();vi.useRealTimers();}
});

it("withdraws an expiring Android alert before the periodic sweep",async()=>{
  vi.useFakeTimers();vi.setSystemTime(1000);
  vi.stubGlobal("document",Object.assign(new EventTarget(),{hidden:false}));
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.schedule.mockResolvedValue(undefined);
  calls.getPending.mockResolvedValue({notifications:[]});
  calls.cancel.mockResolvedValue(undefined);
  calls.removeDeliveredNotifications.mockResolvedValue(undefined);
  calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  const stop=startNativeNotificationRecovery();
  try {
    await notifyIncomingMessage("Peer","Private",{expiresAt:1500},async()=>({}));
    const id=calls.schedule.mock.calls[0][0].notifications[0].id;
    calls.getDeliveredNotifications.mockResolvedValue({notifications:[{id}]});
    await vi.advanceTimersByTimeAsync(499);expect(calls.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.cancel).toHaveBeenCalledExactlyOnceWith({notifications:[{id}]});
  } finally {stop();await clearPrivateNotifications();vi.useRealTimers();}
});

it("withdraws expiry without waiting for a stalled native tray snapshot",async()=>{
  vi.useFakeTimers();vi.setSystemTime(1000);
  vi.stubGlobal("document",Object.assign(new EventTarget(),{hidden:false}));
  calls.checkPermissions.mockResolvedValue({display:"granted"});calls.schedule.mockResolvedValue(undefined);
  calls.getPending.mockResolvedValue({notifications:[]});calls.cancel.mockResolvedValue(undefined);
  calls.removeDeliveredNotifications.mockResolvedValue(undefined);calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  let release!:(value:{notifications:{id:number}[]})=>void;
  const stop=startNativeNotificationRecovery();
  try{
    await notifyIncomingMessage("Peer","Private",{expiresAt:1500},async()=>({}));
    const id=calls.schedule.mock.calls[0][0].notifications[0].id;
    calls.getDeliveredNotifications.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}))
      .mockResolvedValue({notifications:[{id}]});
    publishPrivacyChange();await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(calls.cancel).toHaveBeenCalledExactlyOnceWith({notifications:[{id}]});
    release({notifications:[{id}]});await vi.advanceTimersByTimeAsync(0);
    expect(calls.cancel).toHaveBeenCalledOnce();
  }finally{stop();await clearPrivateNotifications();vi.useRealTimers();}
});

it("withdraws a newly posted alert when its final permission read stalls",async()=>{
  vi.useFakeTimers();
  try{
    calls.checkPermissions.mockResolvedValueOnce({display:"granted"})
      .mockImplementationOnce(()=>new Promise(()=>{}));
    calls.schedule.mockResolvedValue(undefined);
    calls.cancel.mockResolvedValue(undefined);
    calls.getDeliveredNotifications.mockResolvedValue({notifications:[]});
    const pending=notifyIncomingMessage("Peer","Private",{},async()=>({}));
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls.schedule).toHaveBeenCalledOnce();
    expect(calls.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(calls.cancel).toHaveBeenCalledExactlyOnceWith({notifications:[{id:calls.schedule.mock.calls[0][0].notifications[0].id}]});
  }finally{vi.useRealTimers();}
});

it("does not schedule after the initial Android permission read times out",async()=>{
  vi.useFakeTimers();
  try{
    let release!:(value:{display:string})=>void;
    calls.checkPermissions.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
    const pending=notifyIncomingMessage("Peer","Private");
    await vi.advanceTimersByTimeAsync(5000);await pending;
    release({display:"granted"});await vi.advanceTimersByTimeAsync(0);
    expect(calls.schedule).not.toHaveBeenCalled();
  }finally{vi.useRealTimers();}
});

it("attempts delivered cleanup even if the pending tray snapshot never settles",async()=>{
  vi.useFakeTimers();
  try{
    let release!:(value:{notifications:{id:number}[]})=>void;
    calls.getPending.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
    calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
    const cleanup=clearPrivateNotifications();
    const failed=expect(cleanup).rejects.toThrow("Unable to clear");
    await vi.advanceTimersByTimeAsync(5000);await failed;
    expect(calls.removeAllDeliveredNotifications).toHaveBeenCalledOnce();
    expect(cleanupMarker).not.toBeNull();
    release({notifications:[{id:9}]});
    await vi.advanceTimersByTimeAsync(0);expect(calls.cancel).not.toHaveBeenCalled();
    calls.getPending.mockResolvedValue({notifications:[]});
    await clearPrivateNotifications();expect(cleanupMarker).toBeNull();
  }finally{vi.useRealTimers();}
});

it("closes notification admission for account wipe and clears pending before removing privacy evidence",async()=>{
  calls.checkPermissions.mockResolvedValue({display:"granted"});
  calls.getPending.mockResolvedValue({notifications:[{id:7}]});calls.cancel.mockResolvedValue(undefined);
  calls.removeAllDeliveredNotifications.mockResolvedValue(undefined);
  await closeNotificationsForAccountWipe();
  expect(calls.cancel).toHaveBeenCalledWith({notifications:[{id:7}]});
  expect(calls.removeAllDeliveredNotifications).toHaveBeenCalledOnce();
  await notifyIncomingMessage("Old account","Private",{},async()=>({}));
  expect(calls.schedule).not.toHaveBeenCalled();
});
