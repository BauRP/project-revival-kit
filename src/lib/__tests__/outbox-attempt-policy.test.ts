import { describe, expect, it } from "vitest";
import { shouldStopPeerDrain, textOutboxDisposition } from "../outbox-attempt-policy";
import type { StoredMessage } from "../dexie-db";

const row: StoredMessage = {
  id: "m", from: "self", to: "peer", text: "", timestamp: 1, status: "pending",
};
const frame = { id: "m", peer: "peer" };
describe("durable Tor retry eligibility", () => {
  it("retires terminal queue entries without changing history", () => {
    expect(textOutboxDisposition(undefined, frame, "self", false, 100)).toBe("retire");
    expect(textOutboxDisposition(row, frame, "self", true, 100)).toBe("retire");
    expect(textOutboxDisposition({ ...row, deleteAt: 100 }, frame, "self", false, 100)).toBe("retire");
    for (const status of ["delivered", "read"] as const)
      expect(textOutboxDisposition({ ...row, status }, frame, "self", false, 100)).toBe("retire");
    expect(row.status).toBe("pending");
  });
  it("defers on missing identity, conflicting route or damaged deadline", () => {
    expect(textOutboxDisposition(row, frame, null, false, 100)).toBe("defer");
    expect(textOutboxDisposition(row, { ...frame, peer: "other" }, "self", false, 100)).toBe("defer");
    expect(textOutboxDisposition({ ...row, deleteAt: "invalid" }, frame, "self", false, 100)).toBe("defer");
    expect(textOutboxDisposition(row, frame, "self", false, NaN)).toBe("defer");
  });
  it("keeps live pending and sent frames retryable until recipient ACK", () => {
    expect(textOutboxDisposition(row, frame, "self", false, 100)).toBe("send");
    expect(textOutboxDisposition({ ...row, status: "sent", deleteAt: 101 }, frame, "self", false, 100)).toBe("send");
  });
  it("does not let local skips block following control events", () => {
    expect(shouldStopPeerDrain("skipped")).toBe(false);
    expect(shouldStopPeerDrain("sent")).toBe(false);
    expect(shouldStopPeerDrain("failed")).toBe(true);
  });
});
