import sharp from "sharp";
import { photoLimit, variantLimit, type ProductMedia } from "./contracts";
import { StoreError } from "./db";
import { readRequestBytes } from "./request-security";

export const galleryLimit = 8;
export const videoLimit = 20 * 1024 * 1024;
export const mediaLimit = 40 * 1024 * 1024;

export async function readProductMedia(request: Request) {
  // The browser can only send this header cross-origin after a successful CORS preflight.
  if (request.headers.get("x-brasshouse-upload") !== "product-photo") {
    throw new StoreError("Invalid photo upload request.", 403);
  }
  const limit = mediaLimit + 64 * 1024;
  const bytes = await readRequestBytes(request, limit, "Upload up to 40 MB at a time.");

  let fields: FormData;
  try {
    fields = await new Response(new Uint8Array(bytes), {
      headers: { "Content-Type": request.headers.get("content-type")! },
    }).formData();
  } catch {
    throw new StoreError("The photo upload could not be read. Choose the file again.");
  }
  const data = fields.get("product");
  const legacy = fields.get("photo");
  const files = fields.getAll("mediaFiles");
  if (typeof data !== "string" || Buffer.byteLength(data) > 32_000 || fields.getAll("product").length !== 1 ||
      fields.getAll("photo").length > 1 || [...fields.keys()].some((key) => !["product", "photo", "mediaFiles"].includes(key)) ||
      (legacy !== null && (typeof legacy === "string" || files.length > 0)) ||
      files.length > galleryLimit + variantLimit || files.some((file) => typeof file === "string")) {
    throw new StoreError("Review the product media and try again.");
  }
  return { data, files: legacy ? [legacy] : files, legacy: Boolean(legacy) };
}

export async function prepareMediaFile(file: FormDataEntryValue | undefined, kind: ProductMedia["kind"]) {
  if (!file || typeof file === "string" || !file.size) throw new StoreError("Choose a valid media file.");
  if (kind === "video") {
    if (file.size > videoLimit) throw new StoreError("Choose a video that is 20 MB or smaller.", 413);
    const video = Buffer.from(await file.arrayBuffer());
    const isMp4 = file.type === "video/mp4" && video.toString("ascii", 4, 8) === "ftyp";
    const isWebm = file.type === "video/webm" && video.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    if (!isMp4 && !isWebm) throw new StoreError("Choose a valid MP4 or WebM video.", 415);
    return video;
  }
  if (file.size > photoLimit) throw new StoreError("Choose a photo that is 8 MB or smaller.", 413);

  let photo: Buffer;
  try {
    const source = sharp(await file.arrayBuffer(), { limitInputPixels: 40_000_000, failOn: "warning" });
    const { format } = await source.metadata();
    if (format !== "jpeg" && format !== "png" && format !== "webp") throw new Error("Unsupported photo format.");
    photo = await source.rotate().resize(1600, 1600, { fit: "inside", withoutEnlargement: true }).webp({ quality: 86 }).toBuffer();
  } catch {
    throw new StoreError("Choose a valid JPEG, PNG or WebP photo under 40 megapixels.", 415);
  }
  return photo;
}
