import { describe, expect, it, vi } from "vitest";
import { encodeProfileAvatar, profileAvatarDimensions, validateProfilePhotoInput, MAX_PROFILE_PHOTO_BYTES } from "../profile-avatar";
const photo = { naturalWidth: 4000, naturalHeight: 3000 };
const safeJpeg = "data:image/jpeg;base64,/9j/AA==";
const safePng = "data:image/png;base64,iVBORw==";
describe("bounded private profile photo preparation", () => {
  it("accepts supported camera photos but rejects empty, oversized and active image formats", () => {
    expect(() => validateProfilePhotoInput({type:"image/jpeg",size:MAX_PROFILE_PHOTO_BYTES})).not.toThrow();
    for (const file of [{type:"image/svg+xml",size:10},{type:"image/jpeg",size:0},
      {type:"image/png",size:MAX_PROFILE_PHOTO_BYTES+1},{type:"image/webp",size:NaN}])
      expect(() => validateProfilePhotoInput(file)).toThrow();
  });
  it("preserves aspect ratio and does not enlarge tiny sources", () => {
    expect(profileAvatarDimensions(4000,3000,256)).toEqual({width:256,height:192});
    expect(profileAvatarDimensions(32,20,256)).toEqual({width:32,height:20});
    expect(() => profileAvatarDimensions(16384,16384,256)).toThrow();
    expect(() => profileAvatarDimensions(0,10,256)).toThrow();
  });
  it("tries smaller fresh encodings rather than returning an oversized original", () => {
    const render = vi.fn((width:number) => width > 192 ? "data:image/jpeg;base64,"+"A".repeat(65536) : safeJpeg);
    expect(encodeProfileAvatar(photo,"image/jpeg",render)).toBe(safeJpeg);
    expect(render.mock.calls.map(c=>c[0])).toEqual([256,256,192]);
  });
  it("preserves a supported transparent format and rejects invalid encoder output", () => {
    expect(encodeProfileAvatar(photo,"image/png",()=>safePng)).toBe(safePng);
    expect(() => encodeProfileAvatar(photo,"image/jpeg",()=>"data:,")).toThrow();
    expect(() => encodeProfileAvatar(photo,"image/jpeg",()=>safePng)).toThrow();
  });
  it("stops encoding when the profile screen no longer owns the selection", () => {
    const render=vi.fn(()=>safeJpeg);
    expect(()=>encodeProfileAvatar(photo,"image/jpeg",render,()=>false)).toThrow("cancelled");
    expect(render).not.toHaveBeenCalled();
  });
});
