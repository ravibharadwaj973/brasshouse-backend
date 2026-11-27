import { createHash } from "node:crypto";
import sharp from "sharp";
import { photoLimit, uploadedPhotoPath } from "./contracts";
import { StoreError } from "./db";

export async function readProductPhoto(request: Request) {
  // The browser can only send this header cross-origin after a successful CORS preflight.
  if (request.headers.get("x-brasshouse-upload") !== "product-photo") {
    throw new StoreError("Invalid photo upload request.", 403);
  }
  const limit = photoLimit + 64 * 1024;
  if (Number(request.headers.get("content-length")) > limit) {
    throw new StoreError("Choose a photo that is 8 MB or smaller.", 413);
  }
  const reader = request.body?.getReader();
  if (!reader) throw new StoreError("Choose a product photo.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    length += chunk.value.byteLength;
    if (length > limit) {
      await reader.cancel().catch(() => {});
      throw new StoreError("Choose a photo that is 8 MB or smaller.", 413);
    }
    chunks.push(chunk.value);
  }

  let fields: FormData;
  try {
    fields = await new Response(new Uint8Array(Buffer.concat(chunks)), {
      headers: { "Content-Type": request.headers.get("content-type")! },
    }).formData();
  } catch {
    throw new StoreError("The photo upload could not be read. Choose the file again.");
  }
  const file = fields.get("photo");
  const data = fields.get("product");
  if (!file || typeof file === "string" || !file.size || typeof data !== "string") {
    throw new StoreError("Choose a product photo.");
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
  const id = createHash("sha256").update(photo).digest("hex") + ".webp";
  return { data, photo, image: uploadedPhotoPath(id) };
}
