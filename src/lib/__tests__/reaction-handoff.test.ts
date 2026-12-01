import { describe, expect, it } from "vitest";
import { planReactionHandoff } from "../reaction-policy";
const row = { key: JSON.stringify(["reaction","peer","m","self"]), chatKey:"reaction::peer",
  messageId:"m", updatedAt:10, data:{reactorId:"self",outboundEventId:"event",outboundPending:true,emoji:"👍"} };
const frame = {id:"event",peer:"peer",kind:"message_reaction"};
const plan = (r: typeof row | undefined = row, q?: typeof frame) =>
  planReactionHandoff(r,"peer","self","m","event","👍",10,q);
describe("atomic reaction handoff decisions", () => {
  it("inserts a new intent and reuses existing ciphertext after an old interrupted handoff", () => {
    expect(plan(row)).toBe("insert");
    expect(plan(row,frame)).toBe("reuse");
  });
  it("never generates a second frame after durable handoff and ACK", () => {
    const committed = {...row,data:{...row.data,outboundPending:false}};
    expect(plan(committed,frame)).toBe("reuse");
    expect(plan(committed)).toBe("complete");
  });
  it("rejects replaced reactions, mismatched actor, timestamp, emoji and frame routes", () => {
    expect(()=>plan({...row,data:{...row.data,outboundEventId:"new"}})).toThrow();
    expect(()=>plan({...row,data:{...row.data,reactorId:"other"}})).toThrow();
    expect(()=>plan({...row,updatedAt:11})).toThrow();
    expect(()=>plan({...row,data:{...row.data,emoji:"❤️"}})).toThrow();
    expect(()=>plan(row,{...frame,peer:"other"})).toThrow();
    expect(()=>plan(row,{...frame,kind:"profile_update"})).toThrow();
  });
});
