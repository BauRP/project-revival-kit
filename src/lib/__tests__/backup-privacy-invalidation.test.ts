import { beforeEach, expect, it, vi } from "vitest";
const update=vi.hoisted(()=>vi.fn());
vi.mock("../platform",()=>({platform:()=>"web"}));
vi.mock("../storage",()=>({dbUpdateStrict:update}));
import { restorePortableChatPreferences } from "../backup-chat-preferences";
import { subscribePrivacyChanges, subscribeOutboundPermissionChanges } from "../privacy-change-signal";
const rows=[{chatId:"a",state:{blocked:true}},{chatId:"b",state:{mutedUntil:1000}}];
beforeEach(()=>update.mockReset().mockResolvedValue({}));
it("invalidates privacy once after committed restore, never emits an unblock wake",async()=>{
  const privacy=vi.fn(),outbound=vi.fn();
  const off=subscribePrivacyChanges(privacy),offOutbound=subscribeOutboundPermissionChanges(outbound);
  try {
    expect(await restorePortableChatPreferences(rows)).toBe(2);
    expect(update).toHaveBeenCalledTimes(2);
    expect(privacy).toHaveBeenCalledOnce();
    expect(update.mock.invocationCallOrder[1]).toBeLessThan(privacy.mock.invocationCallOrder[0]);
    expect(outbound).not.toHaveBeenCalled();
  } finally {off();offOutbound();}
});
it("notifies after partial commit, but never after a failed first write",async()=>{
  const privacy=vi.fn();const off=subscribePrivacyChanges(privacy);
  try {
    update.mockRejectedValueOnce(Error("first failed"));
    await expect(restorePortableChatPreferences(rows)).rejects.toThrow("first failed");
    expect(privacy).not.toHaveBeenCalled();
    update.mockResolvedValueOnce({}).mockRejectedValueOnce(Error("second failed"));
    await expect(restorePortableChatPreferences(rows)).rejects.toThrow("second failed");
    expect(privacy).toHaveBeenCalledOnce();
  } finally {off();}
});
