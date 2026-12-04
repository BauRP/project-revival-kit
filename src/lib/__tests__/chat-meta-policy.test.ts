import { describe, expect, it } from "vitest";
import { mergeIncomingChatSummary, mergeOutgoingChatSummary } from "../chat-meta-policy";
import type { ChatMeta } from "../p2p";

const friendId = "a".repeat(56) + ".onion";
const initial = (): ChatMeta => ({
  friendId, friendName: "Friend", friendAvatar: "avatar",
  lastMessage: "recent", lastMessageTime: 300, lastMessageId: "m3",
  unread: 2, started: true,
});
describe("atomic chat summary merge", () => {
  it("increments unread without overwriting profile fields", () => {
    const a = mergeIncomingChatSummary(initial(), {
      friendId, messageId: "m4", text: "A", timestamp: 400,
    });
    const b = mergeIncomingChatSummary(a, {
      friendId, messageId: "m5", text: "B", timestamp: 500,
    });
    expect(b.unread).toBe(4);
    expect(b.friendName).toBe("Friend");
    expect(b.friendAvatar).toBe("avatar");
    expect(b.lastMessageId).toBe("m5");
  });
  it("does not replace newer preview with delayed message", () => {
    const result = mergeIncomingChatSummary(initial(), {
      friendId, messageId: "m2", text: "older", timestamp: 100,
    });
    expect(result.lastMessage).toBe("recent");
    expect(result.lastMessageTime).toBe(300);
    expect(result.unread).toBe(3);
  });
  it("does not count immediate replay of latest message", () => {
    const result = mergeIncomingChatSummary(initial(), {
      friendId, messageId: "m3", text: "recent", timestamp: 300,
    });
    expect(result.unread).toBe(2);
  });
  it("rejects invalid input", () => {
    expect(() => mergeIncomingChatSummary(undefined, {
      friendId, messageId: "", text: "x", timestamp: 1,
    })).toThrow();
    expect(() => mergeIncomingChatSummary(undefined, {
      friendId, messageId: "id", text: "x", timestamp: NaN,
    })).toThrow();
  });
});

describe("outgoing chat summary preservation", () => {
  it("keeps newer incoming message, avatar and unread count", () => {
    const next = mergeOutgoingChatSummary(initial(), {
      friendId, friendName: "Fallback", text: "sent late", timestamp: 100,
    });
    expect(next.lastMessage).toBe("recent");
    expect(next.unread).toBe(2);
    expect(next.friendAvatar).toBe("avatar");
    expect(next.friendName).toBe("Friend");
  });
  it("advances preview while retaining unread from other messages", () => {
    const next = mergeOutgoingChatSummary(initial(), {
      friendId, friendName: "Fallback", text: "new sent", timestamp: 400,
      messageId: "outgoing",
    });
    expect(next.unread).toBe(2);
    expect(next.lastMessage).toBe("new sent");
    expect(next.lastMessageId).toBe("outgoing");
  });
});

import { summarySourceState, safeSummaryText, repairSummaryPreview, isSummaryMessageId } from "../chat-meta-policy";
import type { StoredMessage } from "../dexie-db";
describe("chat previews respect durable message privacy", () => {
  const row: StoredMessage = { id:"m3", from:"self", to:friendId, timestamp:300, status:"delivered",text:"private" };
  it("requires a live source and hides deletion markers, expiry and unrelated conversations", () => {
    expect(summarySourceState(friendId,row.id,row,undefined,undefined,400)).toBe("visible");
    expect(summarySourceState(friendId,row.id,undefined,undefined,undefined,400)).toBe("unavailable");
    expect(summarySourceState(friendId,row.id,row,{},undefined,400)).toBe("unavailable");
    expect(summarySourceState(friendId,row.id,{...row,deleteAt:400},undefined,undefined,400)).toBe("unavailable");
    expect(summarySourceState(friendId,row.id,{...row,from:"other",to:"third"},undefined,undefined,400)).toBe("unavailable");
    expect(summarySourceState(friendId,row.id,{...row,text:""},undefined,undefined,400)).toBe("unavailable");
    expect(isSummaryMessageId(undefined)).toBe(false);
    expect(isSummaryMessageId("bad\nID")).toBe(false);
  });
  it("keeps one-time attachment names and captions out of ordinary previews", () => {
    const media = { ...row, text:"secret caption", media:{fileId:"private"}, oneTimeView:true };
    expect(safeSummaryText("secret caption",summarySourceState(friendId,row.id,media,undefined,undefined,400))).toBe("Одноразовое вложение");
    expect(summarySourceState(friendId,row.id,{...media,oneTimeView:false},undefined,{},400)).toBe("private");
    expect(safeSummaryText("secret","unavailable")).toBe("");
  });
  it("clears only the exact stale cached preview, retaining unread and concurrent profile changes", () => {
    const snapshot = initial();
    const live = {...snapshot,friendName:"updated",unread:5};
    expect(repairSummaryPreview(live,snapshot,"")).toEqual({...live,lastMessage:""});
    expect(repairSummaryPreview({...live,lastMessageId:"m4"},snapshot,"")).toBeUndefined();
    expect(repairSummaryPreview({...live,lastMessageTime:301},snapshot,"")).toBeUndefined();
    expect(repairSummaryPreview({...live,lastMessage:"new"},snapshot,"")).toBeUndefined();
    expect(repairSummaryPreview(undefined,snapshot,"")).toBeUndefined();
  });
});


import { authenticateSummarySource } from "../chat-meta-policy";
import { prepareMessageBody } from "../protected-message-body";
import { importLocalRecordKey } from "../local-record-crypto";
it("authenticates the exact protected preview source and refuses a changed or unreadable body",async()=>{
  const key=await importLocalRecordKey(new Uint8Array(32).fill(5));
  const row=await prepareMessageBody({id:"m",from:"self",to:friendId,timestamp:100,status:"sent",text:"private"},async()=>key);
  const state="visible" as const;
  const read=async()=>({row,state});
  await expect(authenticateSummarySource(read,async()=>{throw Error("key unavailable");})).rejects.toThrow("key unavailable");
  await expect(authenticateSummarySource(read,async r=>r)).resolves.toBe("visible");
  let count=0;
  await expect(authenticateSummarySource(async()=>({row:++count===1?row:{...row,to:"other"},state}),async r=>r)).rejects.toThrow("changed");
  count=0;
  await expect(authenticateSummarySource(async()=>++count===1?{row,state}:{row:undefined,state:"unavailable"},async r=>r)).resolves.toBe("unavailable");
});


import { mergeRecoveredScheduledSummary } from "../chat-meta-policy";
it("repairs a missing scheduled preview without replacing a newer or already committed one",()=>{
  const input={friendId,friendName:"Fallback",text:"scheduled",timestamp:400,messageId:"schedule"};
  const recovered=mergeRecoveredScheduledSummary(initial(),input)!;
  expect(recovered).toMatchObject({lastMessage:"scheduled",lastMessageId:"schedule",lastMessageTime:400,
    unread:2,friendName:"Friend",friendAvatar:"avatar"});
  expect(mergeRecoveredScheduledSummary(undefined,input)?.lastMessageId).toBe("schedule");
  expect(mergeRecoveredScheduledSummary(recovered,input)).toBeUndefined();
  expect(mergeRecoveredScheduledSummary({...initial(),lastMessageTime:400},input)).toBeUndefined();
  expect(mergeRecoveredScheduledSummary({...initial(),lastMessageTime:500},input)).toBeUndefined();
});
