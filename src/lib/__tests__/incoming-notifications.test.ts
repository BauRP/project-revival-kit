import { beforeEach, describe, expect, it, vi } from "vitest";
import { onionFromPublicKey } from "../onion-id";
import type { P2PMessage } from "../p2p";

const calls = vi.hoisted(() => ({
  subscribe: vi.fn(), unsubscribe: vi.fn(), meta: vi.fn(), message: vi.fn(),
  marker: vi.fn(), preferences: vi.fn(), blocked: vi.fn(), notify: vi.fn(),
  recovery: vi.fn(), stopRecovery: vi.fn(),
}));
vi.mock("../p2p", () => ({ onP2PMessage: calls.subscribe, getChatMeta: calls.meta }));
vi.mock("../dexie-db", () => ({
  dxdb: {
    messages: { get: calls.message }, lifecycle: { get: calls.marker },
    transaction: async (_mode: unknown, _tables: unknown, work: () => Promise<unknown>) => work(),
  },
}));
vi.mock("../chat-preferences", () => ({ getChatPreferences: calls.preferences }));
vi.mock("../contacts-filter", () => ({ shouldBlockIncoming: calls.blocked }));
vi.mock("../notifications", () => ({ notifyIncomingMessage: calls.notify,
  startNativeNotificationRecovery: calls.recovery }));

import { startIncomingNotificationMonitor } from "../incoming-notifications";
const self = onionFromPublicKey(new Uint8Array(32).fill(1));
const peer = onionFromPublicKey(new Uint8Array(32).fill(2));
const message: P2PMessage = {
  id: "test-message", from: peer, to: self, text: "test text",
  timestamp: 100, status: "delivered",
};
type Receive = (message: P2PMessage) => Promise<void>;
let receive: Receive;
beforeEach(() => {
  vi.resetAllMocks();
  calls.subscribe.mockImplementation((callback: Receive) => {
    receive = callback;
    return calls.unsubscribe;
  });
  calls.recovery.mockReturnValue(calls.stopRecovery);
  calls.meta.mockResolvedValue({ friendName: "Test peer" });
  calls.message.mockResolvedValue(message);
  calls.marker.mockResolvedValue(undefined);
  calls.preferences.mockResolvedValue({});
  calls.blocked.mockReturnValue(false);
  calls.notify.mockImplementation(async (_title, _body, _policy, recheck) => {
    await recheck();
  });
});

describe("workspace-wide local notifications", () => {
  it("notifies without a mounted chat screen and unsubscribes on identity change", async () => {
    const stop = startIncomingNotificationMonitor(self);
    await receive(message);
    expect(calls.notify).toHaveBeenCalledExactlyOnceWith("Test peer", "test text",
      expect.any(Object), expect.any(Function));
    stop();
    await receive(message);
    expect(calls.notify).toHaveBeenCalledOnce();
    expect(calls.unsubscribe).toHaveBeenCalledOnce();
    expect(calls.recovery).toHaveBeenCalledOnce();
    expect(calls.stopRecovery).toHaveBeenCalledOnce();
  });
  it("ignores foreign, silent, blocked, muted, expired and deleted messages", async () => {
    const stop = startIncomingNotificationMonitor(self);
    await receive({ ...message, to: peer });
    await receive({ ...message, silent: true });
    await receive({ ...message, deleteAt: 1 });
    calls.blocked.mockReturnValue(true);
    await receive(message);
    calls.blocked.mockReturnValue(false);
    calls.preferences.mockResolvedValue({ mutedUntil: Date.now() + 60_000 });
    await receive(message);
    calls.preferences.mockResolvedValue({});
    calls.marker.mockResolvedValue({ data: { deleted: true } });
    await receive(message);
    expect(calls.notify).not.toHaveBeenCalled();
    stop();
  });
  it("rechecks deletion, mute and teardown before the actual system notification", async () => {
    const stop = startIncomingNotificationMonitor(self);
    calls.notify.mockImplementation(async (_title, _body, _policy, recheck) => {
      calls.marker.mockResolvedValueOnce({});
      expect(await recheck()).toBeNull();
      calls.preferences.mockResolvedValue({ blocked: true });
      expect(await recheck()).toMatchObject({ blocked: true });
      stop();
      expect(await recheck()).toBeNull();
    });
    await receive(message);
    expect(calls.notify).toHaveBeenCalledOnce();
  });
  it("does not disclose the filename or caption of a one-time attachment", async () => {
    const stop = startIncomingNotificationMonitor(self);
    const once = { ...message, text: "", oneTimeView: true,
      media: { id: "file", type: "image" as const, name: "private.png",
        url: "", size: 1, mimeType: "image/png" }, caption: "private caption" };
    calls.message.mockResolvedValue(once);
    await receive(once);
    expect(calls.notify).toHaveBeenCalledExactlyOnceWith("Test peer",
      "View-once attachment", expect.any(Object), expect.any(Function));
    stop();
  });
});

describe("late notification privacy changes", () => {
  it("suppresses a stale ordinary preview if the stored attachment is one-time", async () => {
    const stop = startIncomingNotificationMonitor(self);
    calls.message.mockResolvedValue({ ...message, oneTimeView: true });
    await receive(message);
    expect(calls.notify).not.toHaveBeenCalled();
    stop();
  });
  it("does not notify after one-time consumption or a changed message timestamp", async () => {
    const stop = startIncomingNotificationMonitor(self);
    calls.message.mockResolvedValue({ ...message, oneTimeConsumed: true });
    await receive(message);
    calls.message.mockResolvedValue({ ...message, timestamp: 101 });
    await receive(message);
    expect(calls.notify).not.toHaveBeenCalled();
    stop();
  });
  it("rechecks durable message state after reading asynchronous privacy preferences", async () => {
    const stop = startIncomingNotificationMonitor(self);
    calls.preferences.mockImplementation(async () => {
      calls.marker.mockResolvedValue({});
      return {};
    });
    await receive(message);
    expect(calls.notify).not.toHaveBeenCalled();
    stop();
  });
});

describe("bounded duplicate notification suppression", () => {
  it("coalesces concurrent events and later replays within one workspace session", async () => {
    const stop = startIncomingNotificationMonitor(self);
    await Promise.all([receive(message),receive(message)]);
    await receive(message);
    expect(calls.notify).toHaveBeenCalledOnce();
    const next = {...message,id:"next-message"};
    calls.message.mockResolvedValue(next);
    await receive(next);
    expect(calls.notify).toHaveBeenCalledTimes(2);
    stop();
  });
  it("does not mark an initially muted message as an attempted notification", async () => {
    const stop = startIncomingNotificationMonitor(self);
    calls.preferences.mockResolvedValue({mutedUntil:Date.now()+60_000});
    await receive(message);
    calls.preferences.mockResolvedValue({});
    await receive(message);
    expect(calls.notify).toHaveBeenCalledOnce();
    stop();
  });
});


describe("durable notification revocation", () => {
  it("suppresses an unsanitized consumed attachment even with a damaged marker", async () => {
    const stop = startIncomingNotificationMonitor(self);
    try {
      const once = {...message, oneTimeView:true, media:{id:"media",fileId:"private-file",type:"image" as const,url:"",name:"private.png",size:1,mimeType:"image/png"}};
      calls.message.mockResolvedValue(once);
      calls.marker.mockImplementation(async (key: string) =>
        key === "consumed-media::private-file" ? {} : undefined);
      await receive(once);
      expect(calls.notify).not.toHaveBeenCalled();
    } finally { stop(); }
  });
  it("rechecks contact revocation and attachment identity after notification admission", async () => {
    const stop = startIncomingNotificationMonitor(self);
    try {
      const media = {id:"media",fileId:"first",type:"image" as const,url:"",name:"photo.png",size:1,mimeType:"image/png"};
      const incoming = {...message,media};
      calls.message.mockResolvedValue(incoming);
      calls.notify.mockImplementation(async (_title, _body, _policy, recheck) => {
        calls.marker.mockImplementation(async (key: string) =>
          key === JSON.stringify(["removed-contact",peer]) ? {} : undefined);
        expect(await recheck()).toBeNull();
        calls.marker.mockResolvedValue(undefined);
        calls.message.mockResolvedValue({...incoming, media:{...media,fileId:"changed"}});
        expect(await recheck()).toBeNull();
      });
      await receive(incoming);
      expect(calls.notify).toHaveBeenCalledOnce();
    } finally { stop(); }
  });
});


describe("exact authenticated notification preview", () => {
  it("rejects a stale event when caption, privacy deadline or attachment descriptor changes", async () => {
    const stop = startIncomingNotificationMonitor(self);
    try {
      const media = {id:"media",fileId:"same-file",type:"image" as const,url:"",name:"photo.png",size:1,mimeType:"image/png"};
      const original = {...message,media,caption:"original",deleteAt:Date.now()+120_000};
      for (const current of [
        {...original,caption:"replacement"},
        {...original,deleteAt:original.deleteAt+1000},
        {...original,media:{...media,name:"replacement.png"}},
        {...original,roundVideo:true},
      ]) {
        calls.message.mockResolvedValue(current);
        await receive(original);
      }
      expect(calls.notify).not.toHaveBeenCalled();
      calls.message.mockResolvedValue({...original,status:"read"});
      await receive(original);
      expect(calls.notify).not.toHaveBeenCalled();
      calls.message.mockResolvedValue(original);
      await receive(original);
      expect(calls.notify).toHaveBeenCalledOnce();
    } finally { stop(); }
  });
});

it("does not show or retain a notification for an already read incoming message",async()=>{
  const stop=startIncomingNotificationMonitor(self);
  try {
    calls.message.mockResolvedValue({...message,status:"read"});
    await receive(message);expect(calls.notify).not.toHaveBeenCalled();
    calls.message.mockResolvedValue(message);
    calls.notify.mockImplementation(async (_title,_body,_policy,recheck)=>{
      calls.message.mockResolvedValue({...message,status:"read"});
      expect(await recheck()).toBeNull();
    });
    await receive(message);expect(calls.notify).toHaveBeenCalledOnce();
  }finally{stop();}
});


describe("bounded incoming notification admission", () => {
  it("never posts on a stalled initial privacy read or its late success", async () => {
    vi.useFakeTimers();
    const stop = startIncomingNotificationMonitor(self);
    let resolve!: (value: P2PMessage) => void;
    calls.message.mockImplementationOnce(() => new Promise<P2PMessage>(done => { resolve = done; }));
    try {
      const pending = receive(message);
      await vi.advanceTimersByTimeAsync(5000);
      await pending;
      expect(calls.notify).not.toHaveBeenCalled();
      resolve(message);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.notify).not.toHaveBeenCalled();
    } finally { stop(); vi.useRealTimers(); }
  });
  it("uses a generic name when optional contact metadata stalls and ignores its late reply", async () => {
    vi.useFakeTimers();
    const stop = startIncomingNotificationMonitor(self);
    let resolve!: (value: {friendName:string}) => void;
    calls.meta.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    try {
      const pending = receive(message);
      await vi.advanceTimersByTimeAsync(5000);
      await pending;
      expect(calls.notify).toHaveBeenCalledExactlyOnceWith("Trivo Chat", "test text", expect.any(Object), expect.any(Function));
      resolve({friendName:"Late private name"});
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.notify).toHaveBeenCalledOnce();
    } finally { stop(); vi.useRealTimers(); }
  });
  it("does not post an expired message after waiting for optional metadata", async () => {
    vi.useFakeTimers();
    const stop = startIncomingNotificationMonitor(self);
    try {
      const expiring = {...message, deleteAt: Date.now()+1000};
      calls.message.mockResolvedValue(expiring);
      calls.meta.mockImplementationOnce(() => new Promise(() => {}));
      const pending = receive(expiring);
      await vi.advanceTimersByTimeAsync(5000);
      await pending;
      expect(calls.notify).not.toHaveBeenCalled();
    } finally { stop(); vi.useRealTimers(); }
  });
});


it("does not extend incoming message notification retention during a backwards clock change",async()=>{
  vi.useFakeTimers({toFake:["setTimeout","clearTimeout","Date","performance"]});
  const stop=startIncomingNotificationMonitor(self);
  try{
    vi.setSystemTime(10000);
    const expiring={...message,deleteAt:11000};
    calls.message.mockResolvedValue(expiring);
    let finish!:(value:{friendName:string})=>void;
    calls.meta.mockImplementationOnce(()=>new Promise(done=>{finish=done;}));
    const pending=receive(expiring);
    await vi.advanceTimersByTimeAsync(500);
    vi.setSystemTime(5000);
    await vi.advanceTimersByTimeAsync(500);
    finish({friendName:"Old peer"});
    await pending;
    expect(calls.notify).not.toHaveBeenCalled();
  }finally{stop();vi.useRealTimers();}
});
