import { pingDatabase } from "../../../src/db";

export const runtime = "nodejs";

export async function GET() {
  const headers = { "Cache-Control": "no-store" };

  try {
    await pingDatabase();
    return Response.json({ status: "ok", database: "connected" }, { headers });
  } catch {
    return Response.json({ status: "unavailable", database: "unavailable" }, { status: 503, headers });
  }
}
