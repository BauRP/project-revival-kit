import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  checkPermissions: vi.fn(), schedule: vi.fn(), getPending: vi.fn(),
  cancel: vi.fn(), removeAllDeliveredNotifications: vi.fn(),
}));
vi.mock("@capacitor/local-notifications", () => ({ LocalNotifications: calls }));
vi.mock("@capacitor-mlkit/translation", () => ({ Translation: { translate: vi.fn() } }));
vi.mock("@/lib/translation-config", () => ({
  detectLanguage: vi.fn(), getTranslationSettings: vi.fn(), translateWithBundledDictionary: vi.fn(),
}));
vi.mock("@/lib/platform", () => ({ isNative: () => true }));
vi.mock("@/lib/safe-storage", () => ({ isStorageAvailable: () => true }));

import { clearPrivateNotifications, notifyIncomingMessage } from "../notifications";
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

describe("native notification cleanup", () => {
  it("clears pending and delivered notifications after a native schedule settles", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "true" });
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
  });
});
