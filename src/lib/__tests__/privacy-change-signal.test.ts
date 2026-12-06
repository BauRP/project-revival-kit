import { describe, expect, it, vi } from "vitest";
import { publishPrivacyChange, subscribePrivacyChanges, publishOutboundPermissionChange,
  subscribeOutboundPermissionChanges } from "../privacy-change-signal";
describe("local durable preference invalidation",()=>{
  it("isolates general privacy changes from explicit outbound permission wakes",()=>{
    const privacy=vi.fn(),unblock=vi.fn(),bad=vi.fn(()=>{throw Error("observer");});
    const off=[subscribePrivacyChanges(privacy),subscribeOutboundPermissionChanges(bad),
      subscribeOutboundPermissionChanges(unblock)];
    try {
      publishPrivacyChange();expect(privacy).toHaveBeenCalledOnce();expect(unblock).not.toHaveBeenCalled();
      publishOutboundPermissionChange();expect(bad).toHaveBeenCalledOnce();expect(unblock).toHaveBeenCalledOnce();
      expect(unblock).toHaveBeenCalledWith();
      off.forEach(stop=>stop());publishOutboundPermissionChange();expect(unblock).toHaveBeenCalledOnce();
    } finally {off.forEach(stop=>stop());}
  });
});
