import { canScrubImageType, decodePrivateImage, inspectAttachmentFile } from "./security-scan";
import { isSafeProfileAvatar } from "./profile-wire";

export const MAX_PROFILE_PHOTO_BYTES = 20 * 1024 * 1024;
export const PROFILE_AVATAR_EDGES = [256, 192, 128, 96, 64] as const;

/** Avatar files are untrusted local input. Never decode active content or
 * upload an original photo (which may include GPS/EXIF metadata). */
export function validateProfilePhotoInput(file: Pick<File, "type" | "size">): void {
  if (!canScrubImageType(file.type) || !Number.isSafeInteger(file.size) ||
      file.size <= 0 || file.size > MAX_PROFILE_PHOTO_BYTES)
    throw new Error("Unsupported profile photo");
}
export function profileAvatarDimensions(width: number, height: number, edge: number) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width <= 0 || height <= 0 || width > 16384 || height > 16384 ||
      width * height > 64_000_000 ||
      !Number.isSafeInteger(edge) || edge < 1 || edge > 256)
    throw new Error("Unsupported profile photo dimensions");
  const scale = Math.min(1, edge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)) };
}

/** Only tiny canvases are encoded synchronously; never fall back to the raw
 * file. WebP/PNG preserve transparency; JPEG/BMP use a fresh JPEG encoding.
 * Browser MIME fallback is accepted only if it is a safe raster format. */
export function encodeProfileAvatar(
  image: Pick<HTMLImageElement, "naturalWidth" | "naturalHeight">,
  originalMime: string,
  render: (width: number, height: number, mime: string, quality: number) => string,
  active: () => boolean = () => true,
): string {
  const transparent = originalMime === "image/png" || originalMime === "image/webp";
  const formats = transparent ? ["image/webp", "image/png"] : ["image/jpeg"];
  for (const edge of PROFILE_AVATAR_EDGES) {
    const { width, height } = profileAvatarDimensions(image.naturalWidth, image.naturalHeight, edge);
    for (const mime of formats) {
      for (const quality of mime === "image/png" ? [1] : [0.85, 0.65]) {
        if (!active()) throw new Error("Profile photo selection cancelled");
        const encoded = render(width, height, mime, quality);
        if (typeof encoded === "string" && isSafeProfileAvatar(encoded) &&
            encoded.startsWith("data:image/") &&
            (transparent || encoded.startsWith("data:image/jpeg;")))
          return encoded;
      }
    }
  }
  throw new Error("Profile photo cannot fit the encrypted profile limit");
}

/** Fully local, bounded re-encode. Header inspection and decode use the
 * existing timeout helpers; original bytes are never persisted or shared. */
export async function prepareProfileAvatar(file: File, active: () => boolean = () => true): Promise<string> {
  validateProfilePhotoInput(file);
  if (!active()) throw new Error("Profile photo selection cancelled");
  if (!(await inspectAttachmentFile(file)).safe) throw new Error("Invalid profile photo format");
  if (!active()) throw new Error("Profile photo selection cancelled");
  const url = URL.createObjectURL(file);
  const image = new Image();
  let canvas: HTMLCanvasElement | undefined;
  try {
    await decodePrivateImage(image, url);
    if (!active()) throw new Error("Profile photo selection cancelled");
    canvas = document.createElement("canvas");
    const target = canvas;
    return encodeProfileAvatar(image, file.type, (width, height, mime, quality) => {
      target.width = width;
      target.height = height;
      const ctx = target.getContext("2d");
      if (!ctx) throw new Error("Profile image encoder unavailable");
      if (mime === "image/jpeg") {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, width, height);
      }
      ctx.drawImage(image, 0, 0, width, height);
      return target.toDataURL(mime, quality);
    }, active);
  } finally {
    if (canvas) { canvas.width = 0; canvas.height = 0; }
    image.src = "";
    URL.revokeObjectURL(url);
  }
}
