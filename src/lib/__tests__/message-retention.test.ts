import { describe, expect, it } from "vitest";
import { hasExpiredMessage, isMessageWithinRetention } from "../message-retention";
import { mayShareOutgoingAttachment, matchesReceivedAttachmentMetadata, mayConsumeOneTimeMedia, matchesIncomingChunkManifest } from "../message-deletion-policy";
import { canReactToVisibleMessage } from "../reaction-deletion-policy";

describe("disappearing-message clock policy", () => {
  it("expires at the exact configured moment", () => {
    expect(hasExpiredMessage(1000, 999)).toBe(false);
    expect(hasExpiredMessage(1000, 1000)).toBe(true);
    expect(hasExpiredMessage(1000, 1001)).toBe(true);
  });
  it("rejects missing, malformed or nonpositive deadlines", () => {
    for (const value of [undefined, null, "1000", NaN, Infinity, -100, 0, 1.5])
      expect(hasExpiredMessage(value, 10000)).toBe(false);
  });
});

describe("retention at live use boundaries", () => {
  it("allows ordinary and unexpired messages, not expired or malformed deadlines", () => {
    expect(isMessageWithinRetention({}, 100)).toBe(true);
    expect(isMessageWithinRetention({ deleteAt: null }, 100)).toBe(true);
    expect(isMessageWithinRetention({ deleteAt: 101 }, 100)).toBe(true);
    for (const deleteAt of [100, 99, 0, -1, NaN, Infinity, "101", 100.5])
      expect(isMessageWithinRetention({ deleteAt }, 100)).toBe(false);
  });
  const media = { fileId: "file", name: "photo.png", mimeType: "image/png", size: 10 };
  const expired = { id: "message", from: "self", to: "peer", media, deleteAt: 1, oneTimeView: true };
  const live = { ...expired, deleteAt: Number.MAX_SAFE_INTEGER };
  it("denies outgoing and incoming attachment transfers before the purge runs", () => {
    for (const [message, allowed] of [[expired, false], [live, true]] as const) {
      expect(mayShareOutgoingAttachment(message, "self", "peer", "file", undefined, undefined, undefined)).toBe(allowed);
      expect(matchesReceivedAttachmentMetadata(message, "self", "peer", "file", "photo.png", "image/png", 10)).toBe(allowed);
      expect(matchesIncomingChunkManifest(message, "self", "peer", "file", "photo.png", "image/png", 1, 48 * 1024)).toBe(allowed);
    }
  });
  it("denies one-time viewing and new reactions after expiration", () => {
    expect(mayConsumeOneTimeMedia(expired, "file", "peer")).toBe(false);
    expect(mayConsumeOneTimeMedia(live, "file", "peer")).toBe(true);
    expect(canReactToVisibleMessage(expired, "peer", "self", undefined)).toBe(false);
    expect(canReactToVisibleMessage(live, "peer", "self", undefined)).toBe(true);
  });
});
