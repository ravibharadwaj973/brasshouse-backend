import { NextRequest, NextResponse } from "next/server";
import { inventoryActions, orderStatuses, photoIdPattern, productImage, uuidPattern, variantLimit, variantPricing, type CheckoutLine, type Customer, type DeliveryLocation, type InventoryAction, type OrderStatus, type ProductInput, type ProductMedia, type ProductVariant } from "../../../src/contracts";
import { categories, createAdminSession, createCategory, deleteAdminSession, hasAdminSession, orders, placeOrder, productPhoto, products, reorderProducts, saveProduct, setOrderStatus, StoreError, updateProductAvailability } from "../../../src/db";
import { galleryLimit, mediaLimit, prepareMediaFile, readProductMedia } from "../../../src/product-photo";
import { uploadProductMedia } from "../../../src/cloudinary-photo";
import { withAppCors } from "../../../src/app-origin";
import { reverseGeocode } from "../../../src/reverse-geocode";
import { changeAdminPassword, isAdminPassword, newSessionToken, readAdminCredential, sessionCookie, sessionDuration, sessionTokenId, sessionTokenPattern, verifyAdminPassword } from "../../../src/admin-auth";
import { rateLimit, readRequestBytes } from "../../../src/request-security";
import { analyticsKinds, analyticsReport, recordAnalytics } from "../../../src/analytics";

export const runtime = "nodejs";
let activeUpload = false;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new StoreError("Invalid request.");
  return value as Record<string, unknown>;
}
function field(value: unknown, label: string, max: number, min = 1) {
  if (typeof value !== "string" || value.trim().length < min || value.trim().length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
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
function variantId(value: unknown) {
  if (typeof value !== "string" || !uuidPattern.test(value)) throw new StoreError("Invalid product variant.");
  return value.toLowerCase();
}
function variantsInput(value: unknown) {
  if (!Array.isArray(value) || value.length > variantLimit) throw new StoreError("Add up to 50 variants per product.");
  const ids = new Set<string>();
  const labels = new Set<string>();
  return value.map((entry) => {
    const row = object(entry);
    const id = variantId(row.id);
    const size = row.size === undefined ? "" : field(row.size, "variant size", 80, 0);
    const design = row.design === undefined ? "" : field(row.design, "variant design", 80, 0);
    if (!size && !design) throw new StoreError("Give every variant a size or design.");
    const label = JSON.stringify([size, design].map((part) => part.normalize("NFKC").replace(/\s+/g, " ").toLowerCase()));
    if (ids.has(id) || labels.has(label)) throw new StoreError("Use a unique size and design combination for each variant.");
    ids.add(id);
    labels.add(label);
    const price = integer(row.price, "variant price in whole rupees", 1, 10_000_000);
    const originalPrice = row.originalPrice == null ? null : integer(row.originalPrice, "variant original price", 1, 10_000_000);
    if (originalPrice !== null && originalPrice <= price) throw new StoreError("Variant original price must be higher than its current price.");
    return { id, ...(size ? { size } : {}), ...(design ? { design } : {}), price, originalPrice, image: row.image,
      stock: integer(row.stock, "variant stock quantity", 0, 1_000_000) };
  });
}
function variantSnapshot(value: unknown) {
  if (!Array.isArray(value) || value.length > variantLimit) throw new StoreError("Reopen the product before changing variants.", 409);
  const entries = value.map((entry) => {
    const row = object(entry);
    return [variantId(row.id), integer(row.stock, "previous variant stock", 0, Number.MAX_SAFE_INTEGER)] as const;
  });
  const snapshot = new Map(entries);
  if (snapshot.size !== entries.length) throw new StoreError("Invalid variant inventory snapshot.");
  return snapshot;
}
async function body(request: NextRequest, limit = 32_000) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new StoreError("Expected JSON.", 415);
  }
  const bytes = await readRequestBytes(request, limit);
  return parseObject(bytes);
}
function parseObject(raw: string | Uint8Array) {
  try {
    const text = typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw);
    return object(JSON.parse(text));
  } catch { throw new StoreError("Invalid request."); }
}
const isUpload = (request: Request) => request.headers.get("content-type")?.toLowerCase().startsWith("multipart/form-data;");
async function productBody(request: NextRequest) {
  if (isUpload(request)) {
    const { data, files, legacy } = await readProductMedia(request);
    const product = parseObject(data);
    return { data: legacy ? { ...product, media: [{ kind: "image", upload: 0 }] } : product, files };
  }
  return { data: await body(request) };
}
type PreparedMedia = ProductMedia | { kind: ProductMedia["kind"]; bytes: Buffer };
type PrepareUpload = (index: unknown, kind: ProductMedia["kind"]) => Promise<Buffer>;

async function productGallery(value: unknown, prepareUpload: PrepareUpload): Promise<PreparedMedia[]> {
  if (!Array.isArray(value) || !value.length || value.length > galleryLimit) {
    throw new StoreError("Add a photo and up to eight media items per product.");
  }
  const gallery: PreparedMedia[] = [];
  for (const item of value) {
    const { kind, upload, url } = object(item);
    if (kind !== "image" && kind !== "video") throw new StoreError("Choose a photo or video.");
    if (upload !== undefined) {
      gallery.push({ kind, bytes: await prepareUpload(upload, kind) });
    } else {
      const source = field(url, "media URL", 1000);
      const allowed = productImage(source);
      if (!allowed || (kind === "video" && !allowed.startsWith("https://"))) throw new StoreError("Choose a valid media URL.");
      gallery.push({ kind, url: allowed });
    }
  }
  if (!gallery.some(({ kind }) => kind === "image")) throw new StoreError("Add at least one photo for the product cover.");
  return gallery;
}

async function prepareVariantImage(value: unknown, prepareUpload: PrepareUpload) {
  if (value == null) return value;
  if (typeof value === "string") {
    const url = productImage(field(value, "variant photo URL", 1000));
    if (!url) throw new StoreError("Choose a valid variant photo.");
    return url;
  }
  return prepareUpload(object(value).upload, "image");
}
async function productInput(data: Record<string, unknown>, files: FormDataEntryValue[] = []): Promise<ProductInput> {
  const categoryName = field(data.category, "category", 60);
  const category = (await categories()).find((entry) => entry.name === categoryName);
  if (!category) throw new StoreError("Choose a category.");
  const subcategory = data.subcategory === undefined || data.subcategory === "" ? undefined : field(data.subcategory, "subcategory", 60);
  if (subcategory && !category.subcategories.includes(subcategory)) throw new StoreError("Choose a subcategory from the selected category.");
  if (typeof data.active !== "boolean") throw new StoreError("Choose a visibility setting.");
  const { bestseller } = data;
  if (bestseller !== undefined && typeof bestseller !== "boolean") throw new StoreError("Choose a valid bestseller setting.");
  const variants = data.variants === undefined ? undefined : variantsInput(data.variants);
  const pricing = variants?.length ? variantPricing(variants) : undefined;
  const price = pricing?.price ?? integer(data.price, "current price in whole rupees", 1, 10_000_000);
  const originalPrice = pricing ? null : data.originalPrice == null
    ? data.originalPrice
    : integer(data.originalPrice, "original price in whole rupees", 1, 10_000_000);
  if (typeof originalPrice === "number" && originalPrice <= price) {
    throw new StoreError("Original price must be higher than the current price.");
  }
  const input = {
    name: field(data.name, "product name", 90), category: category.name, ...(subcategory ? { subcategory } : {}),
    description: field(data.description, "description", 1200),
    ...(data.shortDescription === undefined ? {} : {
      shortDescription: field(data.shortDescription, "short storefront description", 160, 0).replace(/\s+/g, " "),
    }),
    ...(data.size === undefined ? {} : { size: field(data.size, "size", 120, 0) }),
    price,
    ...(originalPrice === undefined ? {} : { originalPrice }),
    ...(bestseller === undefined ? {} : { bestseller }),
    stock: pricing?.stock ?? integer(data.stock, "stock quantity", 0, 1_000_000),
    active: data.active,
    ...(data.displayPosition === undefined ? {} : {
      displayPosition: data.displayPosition === null ? null : integer(data.displayPosition, "display position", 1, 1_000_000),
    }),
  };
  if (files.reduce((size, file) => size + (typeof file === "string" ? 0 : file.size), 0) > mediaLimit) {
    throw new StoreError("Upload up to 40 MB at a time.", 413);
  }
  const used = new Set<number>();
  const prepareUpload: PrepareUpload = (value, kind) => {
    const index = integer(value, "media file reference", 0, files.length - 1);
    if (used.has(index)) throw new StoreError("Each media file must be assigned to one gallery entry or variant.");
    used.add(index);
    return prepareMediaFile(files[index], kind);
  };
  const gallery = data.media === undefined ? undefined : await productGallery(data.media, prepareUpload);
  const fallback = gallery ? "" : productImage(field(data.image, "product image", 1000));
  if (!gallery && !fallback) throw new StoreError("Use an HTTPS image URL or a local /images/ path.");
  const preparedVariants: (Omit<ProductVariant, "image"> & { image?: string | Buffer | null })[] = [];
  for (const { image, ...variant } of variants ?? []) {
    preparedVariants.push({ ...variant, image: await prepareVariantImage(image, prepareUpload) });
  }
  if (used.size !== files.length) throw new StoreError("Some media files are missing gallery or variant entries.");

  const media: ProductMedia[] = [];
  for (const item of gallery ?? []) {
    const url = "bytes" in item ? await uploadProductMedia(item.bytes, item.kind) : item.url;
    media.push({ kind: item.kind, url });
  }
  const savedVariants: ProductVariant[] = [];
  for (const { image: photo, ...variant } of preparedVariants) {
    const image = Buffer.isBuffer(photo) ? await uploadProductMedia(photo, "image") : photo;
    savedVariants.push({ ...variant, ...(image === undefined ? {} : { image }) });
  }
  const image = media.find(({ kind }) => kind === "image")?.url ?? fallback;
  return { ...input, image, ...(gallery ? { media } : {}), ...(variants ? { variants: savedVariants } : {}) };
}
function deliveryLocation(value: unknown): DeliveryLocation {
  const { latitude, longitude, accuracy } = object(value);
  if (typeof latitude !== "number" || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      typeof longitude !== "number" || !Number.isFinite(longitude) || Math.abs(longitude) > 180 ||
      typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0) {
    throw new StoreError("The delivery location is invalid. Try again or enter your address manually.");
  }
  return { latitude, longitude, accuracy };
}
async function checkout(data: Record<string, unknown>) {
  const address = object(data.customer);
  const customer: Customer = {
    name: field(address.name, "full name", 90, 2),
    phone: field(address.phone, "phone number", 18),
    address: field(address.address, "street address", 250, 5),
    city: field(address.city, "city", 80),
    state: field(address.state, "state", 80),
    pin: field(address.pin, "PIN code", 6),
  };
  if (address.location !== undefined) customer.location = deliveryLocation(address.location);
  if (!/^(?:\+91)?[6-9]\d{9}$/.test(customer.phone.replace(/[\s-]/g, ""))) {
    throw new StoreError("Enter a valid Indian mobile number.");
  }
  if (!/^[1-9]\d{5}$/.test(customer.pin)) throw new StoreError("Enter a valid six-digit PIN code.");
  if (!Array.isArray(data.items) || !data.items.length || data.items.length > 30) {
    throw new StoreError("Add between 1 and 30 items to your bag.");
  }
  const lines = new Map<string, CheckoutLine>();
  for (const value of data.items) {
    const item = object(value);
    const productId = field(item.productId, "product ID", 60);
    const option = item.variantId === undefined ? undefined : variantId(item.variantId);
    const quantity = integer(item.quantity, "quantity", 1, 99);
    const key = JSON.stringify([productId, option]);
    if (lines.has(key)) throw new StoreError("Send each product and variant combination once.");
    lines.set(key, { productId, variantId: option, quantity });
  }
  const key = field(data.requestKey, "checkout reference", 36, 36);
  if (!uuidPattern.test(key)) throw new StoreError("Invalid checkout reference.");
  const expectedTotal = integer(data.expectedTotal, "order total", 1, Number.MAX_SAFE_INTEGER);
  const { id, total, payment } = await placeOrder(key, customer, [...lines.values()], expectedTotal);
  return { id, total, payment };
}
async function requireAdmin(request: NextRequest) {
  const value = request.cookies.get(sessionCookie)?.value;
  if (!value || !sessionTokenPattern.test(value)) throw new StoreError("Sign in to continue.", 401);
  const credential = await readAdminCredential();
  const sessionId = sessionTokenId(value, credential);
  if (!await hasAdminSession(sessionId)) throw new StoreError("Sign in to continue.", 401);
  return { sessionId, credential };
}
async function collectAnalytics(request: NextRequest) {
  const data = await body(request, 1024);
  const { kind, productId, seconds } = data;
  const [eventId, visitor, session] = [data.eventId, data.visitor, data.session].map((id) => {
    if (typeof id !== "string" || !uuidPattern.test(id)) throw new StoreError("Invalid analytics event.");
    return id.toLowerCase();
  });
  const eventKind = analyticsKinds.find((entry) => entry === kind);
  if (!eventKind) throw new StoreError("Invalid analytics event.");
  const product = eventKind === "product" || eventKind === "cart" ? field(productId, "product ID", 60) : undefined;
  if (product && !/^[a-z0-9_-]+$/i.test(product)) throw new StoreError("Invalid product ID.");
  const duration = eventKind === "time" ? integer(seconds, "active seconds", 1, 30) : undefined;
  await recordAnalytics({
    _id: eventId, visitor, session,
    kind: eventKind, ...(product ? { productId: product } : {}), ...(duration ? { seconds: duration } : {}), at: new Date(),
  });
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
function reply(value: unknown, status = 200, headers?: Record<string, string>) {
  return NextResponse.json(value, { status, headers: { "Cache-Control": "no-store", ...headers } });
}
async function handle(request: NextRequest, path: string[]) {
  try {
    const [area, section, id, ...rest] = path;
    const method = request.method;
    if (rest.length) throw new StoreError("Not found.", 404);
    if (area === "categories" && !section && method === "GET") return reply(await categories());
    if (area === "products" && !section && method === "GET") return reply(await products());
    if (area === "product-photos" && section && !id && method === "GET" && photoIdPattern.test(section)) {
      const photo = await productPhoto(section);
      if (!photo) throw new StoreError("Photo not found.", 404);
      return new NextResponse(new Uint8Array(photo), { headers: {
        "Content-Type": "image/webp", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff",
      } });
    }
    if (area === "delivery-address" && !section && method === "POST") {
      return reply(await reverseGeocode(deliveryLocation(await body(request, 1024))));
    }
    if (area === "orders" && !section && method === "POST") {
      return reply(await checkout(await body(request)), 201);
    }
    if (area === "analytics" && !section && method === "POST") return await collectAnalytics(request);
    if (area !== "admin") throw new StoreError("Not found.", 404);

    if (method !== "GET" && request.headers.get("x-brasshouse-csrf") !== "1") {
      throw new StoreError("Refresh the admin page and try again.", 403);
    }
    const secure = process.env.NODE_ENV === "production" || request.nextUrl.protocol === "https:" || process.env.ADMIN_SECURE_COOKIE === "true";
    const cookie = { httpOnly: true, sameSite: "strict" as const, secure, path: "/api/admin" };
    if (section === "session" && !id && method === "POST") {
      const input = (await body(request, 4096)).password;
      if (!isAdminPassword(input)) throw new StoreError("Incorrect password.", 401);
      const credential = await readAdminCredential();
      const valid = await verifyAdminPassword(input, credential);
      if (valid === undefined) return reply({ error: "Sign-in is busy. Try again shortly." }, 429, { "Retry-After": "2" });
      if (!valid) throw new StoreError("Incorrect password.", 401);
      const token = newSessionToken();
      await createAdminSession(sessionTokenId(token, credential), new Date(Date.now() + sessionDuration * 1000));
      const response = reply({ signedIn: true });
      response.cookies.set(sessionCookie, token, { ...cookie, maxAge: sessionDuration });
      return response;
    }
    const session = await requireAdmin(request);
    if (section === "password" && !id && method === "PUT") {
      const { currentPassword, newPassword } = await body(request, 4096);
      if (!isAdminPassword(currentPassword)) throw new StoreError("Enter your current password.");
      if (!isAdminPassword(newPassword, 15) || !newPassword.trim()) {
        throw new StoreError("Enter a new password of 15 to 300 characters on one line.");
      }
      const changed = await changeAdminPassword(currentPassword, newPassword, session.credential);
      if (!changed) return reply({ error: "Password changes are busy. Try again shortly." }, 429, { "Retry-After": "2" });
      const response = reply({ changed: true });
      response.cookies.set(sessionCookie, "", { ...cookie, maxAge: 0 });
      return response;
    }
    if (section === "analytics" && !id && method === "GET") {
      const days = request.nextUrl.searchParams.get("days") ?? "30";
      if (!["7", "30", "90"].includes(days)) throw new StoreError("Choose 7, 30, or 90 days.");
      return reply(await analyticsReport(Number(days)));
    }
    if (section === "categories" && !id && method === "POST") {
      const data = await body(request);
      const name = field(data.name, "category name", 60).replace(/\s+/g, " ");
      const parent = data.parent === undefined ? undefined : field(data.parent, "parent category", 60);
      await createCategory(name, parent);
      return reply({ name }, 201);
    }
    if (section === "session" && !id && method === "DELETE") {
      await deleteAdminSession(session.sessionId);
      const response = reply({ signedIn: false });
      response.cookies.set(sessionCookie, "", { ...cookie, maxAge: 0 });
      return response;
    }
    if (section === "products" && !id && method === "GET") return reply(await products(true));
    if (section === "product-order" && !id && method === "PUT") {
      const { items } = await body(request, 1_000_000);
      if (!Array.isArray(items) || !items.length) throw new StoreError("Choose products to reorder.");
      const positions = items.map((value) => {
        const { id, previousPosition } = object(value);
        return {
          id: field(id, "product ID", 60),
          previousPosition: previousPosition === null ? null : integer(previousPosition, "previous position", 1, 1_000_000),
        };
      });
      if (new Set(positions.map(({ id }) => id)).size !== positions.length) {
        throw new StoreError("Each product must appear once.");
      }
      await reorderProducts(positions);
      return reply({ saved: true });
    }
    if (section === "products" && ((!id && method === "POST") || (id && method === "PUT"))) {
      const upload = isUpload(request);
      if (upload && activeUpload) return reply({ error: "An upload is already in progress. Try again shortly." }, 429, { "Retry-After": "5" });
      if (upload) activeUpload = true;
      try {
        const { data, files } = await productBody(request);
        const expectedStock = id ? integer(data.expectedStock, "previous stock", 0, Number.MAX_SAFE_INTEGER) : undefined;
        const expectedVariants = id && data.variants !== undefined ? variantSnapshot(data.expectedVariants) : undefined;
        return reply(await saveProduct(await productInput(data, files), id, expectedStock, expectedVariants), id ? 200 : 201);
      } finally {
        if (upload) activeUpload = false;
      }
    }
    if (section === "products" && id && method === "PATCH") {
      const action = (await body(request)).action as InventoryAction;
      if (!inventoryActions.includes(action)) throw new StoreError("Choose a product status action.");
      await updateProductAvailability(id, action);
      return reply({ saved: true });
    }
    if (section === "orders" && !id && method === "GET") return reply(await orders());
    if (section === "orders" && id && method === "PATCH") {
      const status = (await body(request)).status as OrderStatus;
      if (!orderStatuses.includes(status)) throw new StoreError("Choose an order status.");
      return reply(await setOrderStatus(id, status));
    }
    throw new StoreError("Not found.", 404);
  } catch (error) {
    if (error instanceof StoreError) return reply({ error: error.message }, error.status);
    console.error("Store API request failed.", error instanceof Error ? error.name : "Unknown error");
    return reply({ error: "Something went wrong. Please try again." }, 500);
  }
}
async function route(request: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const area = path[0];
  const scope = area === "admin" ? "admin" : ["orders", "delivery-address", "analytics"].includes(area) ? "storefront" : "public";
  const action = area === "admin"
    ? path[1] === "session" && request.method === "POST" ? "login"
      : path[1] === "password" && request.method === "PUT" ? "password"
        : isUpload(request) ? "upload" : "admin"
    : area === "orders" ? "order" : area === "delivery-address" ? "address" : area === "analytics" ? "analytics" : "read";
  return withAppCors(request, scope, async () => rateLimit(request, action) ?? handle(request, path));
}

export { route as GET, route as POST, route as PUT, route as PATCH, route as DELETE, route as OPTIONS };
