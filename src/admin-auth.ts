import { createHash, randomBytes } from "node:crypto";
import { verify } from "@node-rs/argon2";
import { StoreError } from "./db";

export const sessionCookie = "pitalhouse_admin";
export const sessionDuration = 8 * 60 * 60;
export const sessionTokenPattern = /^[a-f0-9]{64}$/;

function passwordHash() {
  const encoded = process.env.ADMIN_PASSWORD_HASH?.trim();
  const hash = encoded && /^[\w-]{1,256}$/.test(encoded) ? Buffer.from(encoded, "base64url").toString("utf8") : "";
  if (!/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[\w+/]{22}\$[\w+/]{43}$/.test(hash)) {
    throw new StoreError("Admin sign-in is unavailable.", 503);
  }
  return hash;
}

let pending = 0;
export async function verifyAdminPassword(input: string) {
  if (pending >= 2) return undefined;
  const hash = passwordHash();
  pending++;
  try {
    return await verify(hash, input);
  } finally {
    pending--;
  }
}

export function newSessionToken() {
  return randomBytes(32).toString("hex");
}

export function sessionTokenId(token: string) {
  return createHash("sha256").update(passwordHash()).update("\0").update(token).digest("hex");
}
