type AppOriginSetting = "FRONTEND_URL" | "ADMIN_URL";

const policies = {
  storefront: { settings: ["FRONTEND_URL"], methods: ["POST"] },
  admin: { settings: ["ADMIN_URL"], methods: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
  public: { settings: ["FRONTEND_URL", "ADMIN_URL"], methods: ["GET"] },
} satisfies Record<string, { settings: AppOriginSetting[]; methods: string[] }>;

function configuredOrigins(setting: AppOriginSetting) {
  const value = process.env[setting]?.trim();
  if (!value) return [];
  const urls = setting === "FRONTEND_URL" ? value.split(",") : [value];
  return urls.map((entry) => {
    const url = new URL(entry.trim());
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
      throw new Error("Invalid app URL.");
    }
    return url.origin;
  });
}

export async function withAppCors(request: Request, scope: keyof typeof policies, handle: () => Promise<Response>) {
  const origin = request.headers.get("Origin");
  const preflight = request.method === "OPTIONS";
  const vary = preflight ? "Origin, Access-Control-Request-Method, Access-Control-Request-Headers" : "Origin";
  const errorResponse = (message: string, status: number) => Response.json({ error: message }, {
    status, headers: { "Cache-Control": "no-store", Vary: vary },
  });

  const { settings, methods } = policies[scope];
  const allowed: string[] = [];
  if (origin !== null) {
    for (const setting of settings) {
      try {
        allowed.push(...configuredOrigins(setting));
      } catch {
        return errorResponse("The server's " + setting + " setting is invalid.", 503);
      }
    }
    if ((allowed.length > 0 || preflight) && !allowed.includes(origin)) {
      return errorResponse("This request must come from the configured Brasshouse app.", 403);
    }
  }

  let response: Response;
  if (preflight) {
    const method = request.headers.get("Access-Control-Request-Method");
    const headers = request.headers.get("Access-Control-Request-Headers")?.split(",") ?? [];
    if (origin !== null && (!method || !methods.includes(method) ||
        headers.some((header) => header.trim().toLowerCase() !== "content-type"))) {
      return errorResponse("This cross-origin request method or header is not allowed.", 403);
    }
    response = new Response(null, { status: 204, headers: { Allow: [...methods, "OPTIONS"].join(", ") } });
  } else {
    response = await handle();
  }

  response.headers.append("Vary", vary);
  if (origin !== null && allowed.includes(origin)) {
    response.headers.set("Access-Control-Allow-Origin", origin);
    if (scope === "admin") response.headers.set("Access-Control-Allow-Credentials", "true");
    if (preflight) {
      response.headers.set("Access-Control-Allow-Methods", methods.join(", "));
      response.headers.set("Access-Control-Allow-Headers", "Content-Type");
    }
  }
  return response;
}
