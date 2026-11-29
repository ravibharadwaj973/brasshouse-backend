import { pingDatabase } from "../../../src/db";
import { withAppCors } from "../../../src/app-origin";
import { rateLimit } from "../../../src/request-security";

export const runtime = "nodejs";

async function checkHealth() {
  const headers = { "Cache-Control": "no-store" };

  try {
    await pingDatabase();
    return Response.json({ status: "ok", database: "connected" }, { headers });
  } catch {
    return Response.json({ status: "unavailable", database: "unavailable" }, { status: 503, headers });
  }
}

function route(request: Request) {
  return withAppCors(request, "public", async () => rateLimit(request, "health") ?? checkHealth());
}

export { route as GET, route as OPTIONS };
