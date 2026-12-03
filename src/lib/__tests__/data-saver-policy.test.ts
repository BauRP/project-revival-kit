import { describe, expect, it, vi } from "vitest";
import { allowsAutomaticMediaDownload, isSystemDataSaverEnabled } from "../data-saver";
describe("automatic media download consent", () => {
  it("honors default and explicit saver preferences", () => {
    expect(allowsAutomaticMediaDownload(null,"unknown",false)).toBe(true);
    expect(allowsAutomaticMediaDownload("false","cellular",false)).toBe(true);
    expect(allowsAutomaticMediaDownload("true","wifi",false)).toBe(true);
    expect(allowsAutomaticMediaDownload("true","unknown",false)).toBe(false);
    expect(allowsAutomaticMediaDownload("true","cellular",false)).toBe(false);
  });
  it("suppresses automatic transfers under system saver or invalid storage", () => {
    for (const mode of [null,"true","false"]) expect(allowsAutomaticMediaDownload(mode,"wifi",true)).toBe(false);
    for (const mode of [undefined,"bad",true,0]) expect(allowsAutomaticMediaDownload(mode,"wifi",false)).toBe(false);
  });
});

it("does not authorize optional network traffic on a damaged system data-saver hint",()=>{
  try {
    for (const hint of [true,"false",null,1]) {
      vi.stubGlobal("navigator",{connection:{saveData:hint}});
      expect(isSystemDataSaverEnabled()).toBe(true);
    }
    vi.stubGlobal("navigator",{connection:{get saveData(){throw Error("unavailable");}}});
    expect(isSystemDataSaverEnabled()).toBe(true);
    for (const connection of [{saveData:false},{},undefined]) {
      vi.stubGlobal("navigator",{connection});
      expect(isSystemDataSaverEnabled()).toBe(false);
    }
  } finally {vi.unstubAllGlobals();}
});
