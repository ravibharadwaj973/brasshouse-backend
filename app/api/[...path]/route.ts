import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { categories, orderStatuses, photoIdPattern, productImage, type Category, type Customer, type OrderStatus, type ProductInput } from "../../../src/contracts";
import { db, orders, placeOrder, productPhoto, products, saveProduct, setOrderStatus, StoreError } from "../../../src/db";
import { readProductPhoto } from "../../../src/product-photo";

export const runtime = "nodejs";
const sessionCookie = "pitalhouse_admin";
const sessionDuration = 8 * 60 * 60;
const hash = (value: string) => createHash("sha256").update(value).digest();

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new StoreError("Invalid request.");
  return value as Record<string, unknown>;
}
function field(value: unknown, label: string, max: number, min = 1) {
  if (typeof value !== "string" || value.trim().length < min || value.trim().length > max) {
    throw new StoreError("Enter a valid " + label + ".");
  }
  return value.trim();
}
function integer(value: unknown, label: string, min: number, max: number) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new StoreError("Enter a valid " + label + ".");
  }
  return value;
}
async function body(request: NextRequest) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") {
    throw new StoreError("Expected JSON.", 415);
  }
  const raw = await request.text();
  if (raw.length > 32_000) throw new StoreError("Request is too large.", 413);
  return parseObject(raw);
}
function parseObject(raw: string) {
  try { return object(JSON.parse(raw)); } catch { throw new StoreError("Invalid request."); }
}
async function productBody(request: NextRequest) {
  if (request.headers.get("content-type")?.startsWith("multipart/form-data;")) {
    const { data, photo, image } = await readProductPhoto(request);
    return { data: { ...parseObject(data), image } as Record<string, unknown>, photo };
  }
  return { data: await body(request) };
}
function productInput(data: Record<string, unknown>): ProductInput {
  const category = data.category as Category;
  if (!categories.includes(category)) throw new StoreError("Choose a category.");
  const image = field(data.image, "product image", 1000);
  if (!productImage(image)) throw new StoreError("Use an HTTPS image URL or a local /images/ path.");
  if (typeof data.active !== "boolean") throw new StoreError("Choose a visibility setting.");
  return {
    name: field(data.name, "product name", 90), category,
    description: field(data.description, "description", 1200),
    price: integer(data.price, "price in whole rupees", 1, 10_000_000),
    stock: integer(data.stock, "stock quantity", 0, 1_000_000),
    image, active: data.active,
  };
}
function checkout(data: Record<string, unknown>) {
  const address = object(data.customer);
  const customer: Customer = {
    name: field(address.name, "full name", 90, 2),
    phone: field(address.phone, "phone number", 18),
    address: field(address.address, "street address", 250, 5),
    city: field(address.city, "city", 80),
    state: field(address.state, "state", 80),
    pin: field(address.pin, "PIN code", 6),
  };
  if (!/^(?:\+91)?[6-9]\d{9}$/.test(customer.phone.replace(/[\s-]/g, ""))) {
    throw new StoreError("Enter a valid Indian mobile number.");
  }
  if (!/^[1-9]\d{5}$/.test(customer.pin)) throw new StoreError("Enter a valid six-digit PIN code.");
  if (!Array.isArray(data.items) || !data.items.length || data.items.length > 30) {
    throw new StoreError("Add between 1 and 30 products to your bag.");
  }
  const lines = new Map<string, number>();
  for (const value of data.items) {
    const item = object(value);
    const id = field(item.productId, "product ID", 60);
    const quantity = integer(item.quantity, "quantity", 1, 99);
    if (lines.has(id)) throw new StoreError("Send each product once.");
    lines.set(id, quantity);
  }
  const key = field(data.requestKey, "checkout reference", 36, 36);
  if (!/^[a-f0-9-]{36}$/i.test(key)) throw new StoreError("Invalid checkout reference.");
  const expectedTotal = integer(data.expectedTotal, "order total", 1, Number.MAX_SAFE_INTEGER);
  const { id, total, payment } = placeOrder(key, customer, lines, expectedTotal);
  return { id, total, payment };
}
function requireAdmin(request: NextRequest) {
  const value = request.cookies.get(sessionCookie)?.value;
  if (!value || !db().prepare("SELECT 1 FROM sessions WHERE token = ? AND expires > ?").get(hash(value).toString("hex"), Date.now())) {
    throw new StoreError("Sign in to continue.", 401);
  }
}
function reply(value: unknown, status = 200) {
  return NextResponse.json(value, { status, headers: { "Cache-Control": "no-store" } });
}
async function handle(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  try {
    const [area, section, id, ...rest] = (await params).path;
    const method = request.method;
    if (rest.length) throw new StoreError("Not found.", 404);
    if (area === "products" && !section && method === "GET") return reply(products());
    if (area === "product-photos" && section && !id && method === "GET" && photoIdPattern.test(section)) {
      const photo = productPhoto(section);
      if (!photo) throw new StoreError("Photo not found.", 404);
      return new NextResponse(new Uint8Array(photo), { headers: {
        "Content-Type": "image/webp", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff",
      } });
    }
    if (area === "orders" && !section && method === "POST") return reply(checkout(await body(request)), 201);
    if (area !== "admin") throw new StoreError("Not found.", 404);

    const secure = request.nextUrl.protocol === "https:" || process.env.ADMIN_SECURE_COOKIE === "true";
    const cookie = { httpOnly: true, sameSite: "strict" as const, secure, path: "/api/admin" };
    if (section === "session" && !id && method === "POST") {
      const password = process.env.ADMIN_PASSWORD;
      if (!password) throw new StoreError("Set ADMIN_PASSWORD in the backend environment to enable sign-in.", 503);
      const input = field((await body(request)).password, "password", 300);
      if (!timingSafeEqual(hash(input), hash(password))) throw new StoreError("Incorrect password.", 401);
      const token = randomBytes(32).toString("hex");
      const database = db();
      database.prepare("DELETE FROM sessions WHERE expires <= ?").run(Date.now());
      database.prepare("INSERT INTO sessions VALUES (?, ?)").run(hash(token).toString("hex"), Date.now() + sessionDuration * 1000);
      const response = reply({ signedIn: true });
      response.cookies.set(sessionCookie, token, { ...cookie, maxAge: sessionDuration });
      return response;
    }
    requireAdmin(request);
    if (section === "session" && !id && method === "DELETE") {
      const token = request.cookies.get(sessionCookie)!.value;
      db().prepare("DELETE FROM sessions WHERE token = ?").run(hash(token).toString("hex"));
      const response = reply({ signedIn: false });
      response.cookies.set(sessionCookie, "", { ...cookie, maxAge: 0 });
      return response;
    }
    if (section === "products" && !id && method === "GET") return reply(products(true));
    if (section === "products" && !id && method === "POST") {
      const { data, photo } = await productBody(request);
      return reply(saveProduct(productInput(data), undefined, undefined, photo), 201);
    }
    if (section === "products" && id && method === "PUT") {
      const { data, photo } = await productBody(request);
      return reply(saveProduct(productInput(data), id, integer(data.expectedStock, "previous stock", 0, Number.MAX_SAFE_INTEGER), photo));
    }
    if (section === "orders" && !id && method === "GET") return reply(orders());
    if (section === "orders" && id && method === "PATCH") {
      const status = (await body(request)).status as OrderStatus;
      if (!orderStatuses.includes(status)) throw new StoreError("Choose an order status.");
      return reply(setOrderStatus(id, status));
    }
    throw new StoreError("Not found.", 404);
  } catch (error) {
    if (error instanceof StoreError) return reply({ error: error.message }, error.status);
    console.error(error);
    return reply({ error: "Something went wrong. Please try again." }, 500);
  }
}
export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE };
