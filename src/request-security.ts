import { isIP } from "node:net";
import { StoreError } from "./db";

export async function readRequestBytes(request: Request, limit: number, message = "Request is too large.") {
  if (Number(request.headers.get("content-length")) > limit) throw new StoreError(message, 413);
  const reader = request.body?.getReader();
  if (!reader) throw new StoreError("A request body is required.");

  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel().catch(() => {});
        throw new StoreError(message, 413);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw new StoreError("The request body could not be read.");
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

const minute = 60_000;
const limits = {
  analytics: { perIp: 300, total: 2400, window: minute },
  read: { perIp: 240, total: 3000, window: minute },
  health: { perIp: 60, total: 300, window: minute },
  login: { perIp: 10, total: 60, window: 15 * minute },
  password: { perIp: 6, total: 24, window: 15 * minute },
  order: { perIp: 10, total: 240, window: minute },
  address: { perIp: 20, total: 120, window: minute },
  admin: { perIp: 120, total: 360, window: minute },
  upload: { perIp: 6, total: 24, window: minute },
};

type Bucket = { used: number; resetAt: number };
const buckets = new Map<string, Bucket>();
let nextSweep = 0;

export function rateLimit(request: Request, action: keyof typeof limits) {
  const time = Date.now();
  if (time >= nextSweep) {
    for (const [key, bucket] of buckets) if (bucket.resetAt <= time) buckets.delete(key);
    nextSweep = time + minute;
  }

  const { perIp, total, window } = limits[action];
  const ip = process.env.TRUST_NGINX_CLIENT_IP === "true" ? request.headers.get("x-brasshouse-client-ip") : null;
  const keys: [string, number][] = [[action, total]];
  if (ip && isIP(ip)) keys.push([action + ":" + ip, perIp]);

  const current = keys.map(([key, max]) => {
    const existing = buckets.get(key);
    const bucket = existing && existing.resetAt > time ? existing : { used: 0, resetAt: time + window };
    return { key, max, bucket };
  });
  const blocked = current.find(({ bucket, max }) => bucket.used >= max);
  if (blocked || (buckets.size >= 20_000 && current.some(({ key }) => !buckets.has(key)))) {
    const retryAfter = blocked ? Math.ceil((blocked.bucket.resetAt - time) / 1000) : 60;
    return Response.json({ error: "Too many requests. Try again shortly." }, { status: 429, headers: {
      "Cache-Control": "no-store", "Retry-After": String(retryAfter),
    } });
  }
  for (const { key, bucket } of current) {
    bucket.used++;
    buckets.set(key, bucket);
  }
}
