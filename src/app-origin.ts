import { StoreError } from "./db";

export function requireAppOrigin(request: Request, setting: "FRONTEND_URL" | "ADMIN_URL") {
  const configuredUrl = process.env[setting]?.trim();
  const origin = request.headers.get("origin");
  if (!configuredUrl || origin === null) return;

  let configuredOrigin: string;
  try {
    const url = new URL(configuredUrl);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
      throw new Error("Invalid app URL.");
    }
    configuredOrigin = url.origin;
  } catch {
    throw new StoreError("The server's " + setting + " setting is invalid.", 503);
  }
  if (origin !== configuredOrigin) {
    throw new StoreError("This request must come from the configured Brasshouse app.", 403);
  }
}
