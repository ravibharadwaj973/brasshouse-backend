import { createHash } from "node:crypto";
import { v2 as cloudinary } from "cloudinary";
import { StoreError } from "./db";

export async function uploadProductMedia(bytes: Buffer, kind: "image" | "video"): Promise<string> {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || process.env.CLOUD_NAME;
  const key = process.env.CLOUDINARY_API_KEY || process.env.API_KEY;
  const secret = process.env.CLOUDINARY_API_SECRET || process.env.API_SECRET;
  if (process.env.CLOUDINARY_URL) {
    try {
      const url = new URL(process.env.CLOUDINARY_URL);
      if (url.protocol !== "cloudinary:" || !url.hostname || !url.username || !url.password) {
        throw new Error("Invalid Cloudinary URL.");
      }
      cloudinary.config({
        cloud_name: url.hostname,
        api_key: decodeURIComponent(url.username),
        api_secret: decodeURIComponent(url.password),
      });
    } catch {
      throw new StoreError("The Cloudinary media settings are invalid.", 503);
    }
  } else if (cloudName && key && secret) {
    cloudinary.config({ cloud_name: cloudName, api_key: key, api_secret: secret });
  } else {
    throw new StoreError("Cloudinary media uploads are not configured.", 503);
  }

  const hash = createHash("sha256").update(bytes).digest("hex");
  try {
    return await new Promise<string>((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({
        resource_type: kind,
        public_id: "brasshouse/products/" + hash,
        ...(kind === "image" ? { format: "webp" } : {}),
        overwrite: false,
        timeout: 60_000,
      }, (error, result) => {
        if (error || !result?.secure_url?.startsWith("https://")) {
          reject(error ?? new Error("Cloudinary did not return a secure URL."));
          return;
        }
        resolve(result.secure_url);
      });
      stream.on("error", reject);
      stream.end(bytes);
    });
  } catch {
    throw new StoreError("A " + (kind === "image" ? "photo" : "video") + " could not be uploaded to Cloudinary. Try again.", 502);
  }
}
