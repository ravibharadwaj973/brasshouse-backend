import { createHash, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { MongoServerError } from "mongodb";
import { getDatabase, StoreError } from "./db";

export const sessionCookie = "pitalhouse_admin";
export const sessionDuration = 8 * 60 * 60;
export const sessionTokenPattern = /^[a-f0-9]{64}$/;

type AdminCredential = { encoded: string; hash: string };
const credentialId = "admin";
async function credentials() {
  return (await getDatabase()).collection<{ _id: string; passwordHash: string }>("admin_credentials");
}

export async function readAdminCredential(): Promise<AdminCredential> {
  const saved = await (await credentials()).findOne({ _id: credentialId });
  const encoded = saved ? saved.passwordHash : process.env.ADMIN_PASSWORD_HASH?.trim();
  const digest = typeof encoded === "string" && /^[\w-]{1,256}$/.test(encoded) ? Buffer.from(encoded, "base64url").toString("utf8") : "";
  if (!encoded || !/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[\w+/]{22}\$[\w+/]{43}$/.test(digest)) {
    throw new StoreError("Admin sign-in is unavailable.", 503);
  }
  return { encoded, hash: digest };
}

export function isAdminPassword(value: unknown, minimum = 1): value is string {
  return typeof value === "string" && value.length >= minimum && value.length <= 300 && !/[\r\n\0]/.test(value);
}

let pending = 0;
async function passwordWork<T>(work: () => Promise<T>): Promise<T | undefined> {
  if (pending >= 2) return undefined;
  pending++;
  try {
    return await work();
  } finally {
    pending--;
  }
}

export function verifyAdminPassword(input: string, credential: AdminCredential) {
  return passwordWork(() => verify(credential.hash, input));
}

export function changeAdminPassword(current: string, next: string, credential: AdminCredential) {
  return passwordWork(async () => {
    if (!await verify(credential.hash, current)) throw new StoreError("The current password is incorrect.");
    if (current === next) throw new StoreError("Choose a different new password.");
    const digest = await hash(next, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
    const passwordHash = Buffer.from(digest).toString("base64url");
    try {
      await (await credentials()).updateOne(
        { _id: credentialId, passwordHash: credential.encoded },
        { $set: { passwordHash } },
        { upsert: true },
      );
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) {
        throw new StoreError("The admin password has already changed. Sign in again.", 409);
      }
      throw error;
    }
    return true;
  });
}

export function newSessionToken() {
  return randomBytes(32).toString("hex");
}

export function sessionTokenId(token: string, credential: AdminCredential) {
  return createHash("sha256").update(credential.hash).update("\0").update(token).digest("hex");
}
