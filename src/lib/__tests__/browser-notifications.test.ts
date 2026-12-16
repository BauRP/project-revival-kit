import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/local-notifications", () => ({
  LocalNotifications: { checkPermissions: vi.fn(), schedule: vi.fn() },
}));
vi.mock("@capacitor-mlkit/translation", () => ({
  Translation: { translate: vi.fn() },
}));
vi.mock("@/lib/translation-config", () => ({
  detectLanguage: vi.fn(), getTranslationSettings: vi.fn(),
  translateWithBundledDictionary: vi.fn(),
}));
vi.mock("@/lib/platform", () => ({ isNative: () => false }));
vi.mock("@/lib/safe-storage", () => ({ isStorageAvailable: () => true }));

import { clearPrivateNotifications, notifyIncomingMessage, saveNotificationPreference } from "../notifications";

afterEach(() => vi.unstubAllGlobals());

describe("browser notification failures must not break incoming messages", () => {
  it("ignores a browser notification constructor error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("window", { Notification: true });
    class FailingNotification {
      static permission = "granted";
      constructor() { throw new Error("Browser notification blocked"); }
    }
    vi.stubGlobal("Notification", FailingNotification);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => key === "trivo-hide-content" ? "false" : "true",
    });
    await expect(notifyIncomingMessage("Private peer", "Private message")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("does not show a notification when browser permission is revoked", async () => {
    const called = vi.fn();
    vi.stubGlobal("window", { Notification: true });
    class DeniedNotification {
      static permission = "denied";
      constructor(title: string) { called(title); }
    }
    vi.stubGlobal("Notification", DeniedNotification);
    vi.stubGlobal("localStorage", { getItem: () => null });
    await notifyIncomingMessage("Private peer", "Private message");
    expect(called).not.toHaveBeenCalled();
  });

  it("does not expose private sender or text when preview privacy is on", async () => {
    const shown: Array<{ title: string; body?: string }> = [];
    vi.stubGlobal("window", { Notification: true });
    class AllowedNotification {
      static permission = "granted";
      constructor(title: string, options: { body?: string }) {
        shown.push({ title, body: options.body });
      }
    }
    vi.stubGlobal("Notification", AllowedNotification);
    vi.stubGlobal("localStorage", { getItem: () => null });
    await notifyIncomingMessage("Hidden peer", "Secret chat text");
    expect(shown).toEqual([{ title: "Trivo Chat", body: "New message" }]);
  });
});

describe("current notification eligibility", () => {
  it("suppresses a late notification when the current message or chat is no longer eligible", async () => {
    const shown = vi.fn();
    vi.stubGlobal("window", { Notification: true });
    class AllowedNotification {
      static permission = "granted";
      constructor(title: string) { shown(title); }
    }
    vi.stubGlobal("Notification", AllowedNotification);
    vi.stubGlobal("localStorage", { getItem: () => null });
    for (const current of [null, {blocked:true}, {mutedUntil:Date.now()+60000}]) {
      await notifyIncomingMessage("Peer","Private",{},async () => current);
    }
    expect(shown).not.toHaveBeenCalled();
    await notifyIncomingMessage("Peer","Private",{},async () => ({}));
    expect(shown).toHaveBeenCalledOnce();
  });
});

describe("notification privacy changes", () => {
  it("closes already visible browser notifications and suppresses an outstanding recheck", async () => {
    const close = vi.fn(), shown = vi.fn();
    vi.stubGlobal("window", { Notification: true });
    class AllowedNotification {
      static permission = "granted";
      close = close;
      constructor(title: string) { shown(title); }
    }
    vi.stubGlobal("Notification", AllowedNotification);
    vi.stubGlobal("localStorage", { getItem: () => "true" });
    await notifyIncomingMessage("Peer", "Secret");
    let release!: (value: {}) => void;
    const delayed = notifyIncomingMessage("Peer", "Delayed", {},
      () => new Promise(resolve => { release = resolve; }));
    await clearPrivateNotifications();
    release({});
    await delayed;
    expect(close).toHaveBeenCalledOnce();
    expect(shown).toHaveBeenCalledOnce();
  });
  it("reports failed preference persistence instead of claiming a successful toggle", () => {
    vi.stubGlobal("localStorage", { setItem: vi.fn(), getItem: () => "false" });
    expect(() => saveNotificationPreference("trivo-hide-content", true)).toThrow("not saved");
    vi.stubGlobal("localStorage", { setItem: vi.fn(), getItem: () => "true" });
    expect(() => saveNotificationPreference("trivo-hide-content", true)).not.toThrow();
  });
});


it("withdraws a browser alert when the committed message is revoked after display",async()=>{
  const close=vi.fn();
  vi.stubGlobal("window",{Notification:true});
  class AllowedNotification {
    static permission="granted";
    close=close;
  }
  vi.stubGlobal("Notification",AllowedNotification);
  vi.stubGlobal("localStorage",{getItem:()=>null});
  const recheck=vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce(null);
  await notifyIncomingMessage("Peer","Private",{},recheck);
  expect(recheck).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledOnce();
});

it("withdraws a posted browser preview after a direct privacy preference change",async()=>{
  let hidden=false;
  const close=vi.fn();
  vi.stubGlobal("window",{Notification:true});
  class AllowedNotification {
    static permission="granted";
    close=close;
    constructor(){hidden=true;}
  }
  vi.stubGlobal("Notification",AllowedNotification);
  vi.stubGlobal("localStorage",{getItem:(key:string)=>key==="trivo-hide-content"?String(hidden):"true"});
  await notifyIncomingMessage("Peer","Private");
  expect(close).toHaveBeenCalledOnce();
});

import { startNativeNotificationRecovery } from "../notifications";
import { publishPrivacyChange } from "../privacy-change-signal";
it("withdraws an existing browser preview on a durable privacy change", async () => {
  vi.useFakeTimers();
  const close = vi.fn();
  vi.stubGlobal("document",new EventTarget());
  vi.stubGlobal("window",{Notification:true});
  class AllowedNotification { static permission="granted"; close=close; }
  vi.stubGlobal("Notification",AllowedNotification);
  vi.stubGlobal("localStorage",{getItem:()=>null});
  let valid=true;
  const stop=startNativeNotificationRecovery();
  try {
    await notifyIncomingMessage("Peer","Private",{},async()=>valid ? {} : null);
    expect(close).not.toHaveBeenCalled();
    valid=false;publishPrivacyChange();
    await vi.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalledOnce();
    stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {stop();await clearPrivateNotifications();vi.useRealTimers();}
});

it("withdraws an expiring browser notification before the periodic sweep",async()=>{
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const close=vi.fn();
  vi.stubGlobal("document",new EventTarget());
  vi.stubGlobal("window",{Notification:true});
  class AllowedNotification { static permission="granted"; close=close; }
  vi.stubGlobal("Notification",AllowedNotification);
  vi.stubGlobal("localStorage",{getItem:()=>null});
  const stop=startNativeNotificationRecovery();
  try {
    await notifyIncomingMessage("Peer","Private",{expiresAt:1500},async()=>({}));
    await vi.advanceTimersByTimeAsync(499);expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);expect(close).toHaveBeenCalledOnce();
  } finally {stop();await clearPrivateNotifications();vi.useRealTimers();}
});

it("closes an expired browser alert even while its privacy sweep is stalled",async()=>{
  vi.useFakeTimers();vi.setSystemTime(1000);
  const close=vi.fn();
  vi.stubGlobal("document",new EventTarget());vi.stubGlobal("window",{Notification:true});
  class AllowedNotification{static permission="granted";close=close;}
  vi.stubGlobal("Notification",AllowedNotification);vi.stubGlobal("localStorage",{getItem:()=>null});
  const recheck=vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({})
    .mockImplementation(()=>new Promise(()=>{}));
  const stop=startNativeNotificationRecovery();
  try{
    await notifyIncomingMessage("Peer","Private",{expiresAt:1500},recheck);
    publishPrivacyChange();await vi.advanceTimersByTimeAsync(0);
    expect(recheck).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(500);expect(close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);expect(close).toHaveBeenCalledOnce();
  }finally{stop();await clearPrivateNotifications();vi.useRealTimers();}
});

it("does not post a browser alert after its initial durable privacy read times out",async()=>{
  vi.useFakeTimers();
  try{
    const shown=vi.fn();
    vi.stubGlobal("window",{Notification:true});
    class AllowedNotification {
      static permission="granted";
      constructor(){shown();}
    }
    vi.stubGlobal("Notification",AllowedNotification);
    vi.stubGlobal("localStorage",{getItem:()=>null});
    let release!:(value:{})=>void;
    const pending=notifyIncomingMessage("Peer","Private",{},()=>new Promise(resolve=>{release=resolve;}));
    await vi.advanceTimersByTimeAsync(5000);await pending;
    release({});await vi.advanceTimersByTimeAsync(0);
    expect(shown).not.toHaveBeenCalled();
  }finally{vi.useRealTimers();}
});


it("withdraws a browser notification whose original retention expires during final admission despite clock rollback",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});
  vi.setSystemTime(10000);
  const close=vi.fn();
  vi.stubGlobal("window",{Notification:true});
  class AllowedNotification {static permission="granted";close=close;}
  vi.stubGlobal("Notification",AllowedNotification);
  vi.stubGlobal("localStorage",{getItem:()=>null});
  let finish!:(value:{})=>void;
  const recheck=vi.fn().mockResolvedValueOnce({}).mockImplementationOnce(()=>new Promise(done=>{finish=done;}));
  try{
    const pending=notifyIncomingMessage("Peer","Private",{expiresAt:11000},recheck);
    await vi.advanceTimersByTimeAsync(500);
    vi.setSystemTime(5000);
    await vi.advanceTimersByTimeAsync(500);
    finish({});await pending;
    expect(close).toHaveBeenCalledOnce();
  }finally{await clearPrivateNotifications();vi.useRealTimers();}
});


it("preserves the incoming event's original elapsed expiry in the posted browser alert",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});
  vi.setSystemTime(10000);
  const close=vi.fn();
  vi.stubGlobal("document",new EventTarget());vi.stubGlobal("window",{Notification:true});
  class AllowedNotification{static permission="granted";close=close;}
  vi.stubGlobal("Notification",AllowedNotification);vi.stubGlobal("localStorage",{getItem:()=>null});
  const stop=startNativeNotificationRecovery();
  try{
    const expires=performance.now()+1000;
    await vi.advanceTimersByTimeAsync(500);vi.setSystemTime(5000);
    await notifyIncomingMessage("Peer","Private",{expiresAt:11000,elapsedExpiresAt:expires},async()=>({}));
    await vi.advanceTimersByTimeAsync(499);expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);expect(close).toHaveBeenCalledOnce();
  }finally{stop();await clearPrivateNotifications();vi.useRealTimers();}
});
