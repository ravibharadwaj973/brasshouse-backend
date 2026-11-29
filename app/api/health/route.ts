import { pingDatabase } from "../../../src/db";
import { withAppCors } from "../../../src/app-origin";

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
  return withAppCors(request, "public", checkHealth);
}

export { route as GET, route as OPTIONS };
