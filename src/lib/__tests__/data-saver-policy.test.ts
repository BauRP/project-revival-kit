import { describe, expect, it } from "vitest";
import { allowsAutomaticMediaDownload } from "../data-saver";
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
