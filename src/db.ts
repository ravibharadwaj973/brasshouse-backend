import { randomUUID } from "node:crypto";
import { MongoClient, MongoServerError, type Binary, type Db, type UpdateFilter } from "mongodb";
import { transitions, uploadedPhotoId, variantLabel, variantPricing, type CatalogCategory, type CheckoutLine, type Customer, type InventoryAction, type Order, type OrderStatus, type ProductInput } from "./contracts";

export class StoreError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const demo: ProductInput[] = [
  { name: "Hammered Brass Lota", category: "Home & gifting", description: "A rounded brass vessel with a hand-textured finish.", price: 1290, stock: 18, image: "/images/lota.webp", active: true },
  { name: "Everyday Diya", category: "Puja", description: "A small brass oil lamp for your daily rituals.", price: 490, stock: 30, image: "/images/diya.webp", active: true },
  { name: "Brass Serving Bowl", category: "Serveware", description: "A shallow, hammered bowl with a softly flared rim.", price: 1690, stock: 12, image: "/images/bowl.webp", active: true },
  { name: "Brass Tumbler Pair", category: "Drinkware", description: "Two straight-sided tumblers with a polished finish.", price: 1190, stock: 15, image: "/images/tumblers.webp", active: true },
];

type ProductDocument = ProductInput & { _id: string; addedAt: Date; soldOut?: boolean; archivedAt?: string };
type OrderDocument = Order & { _id: string };
type ProductSales = { _id: string; points: number; revenue: number };
type PhotoDocument = { _id: string; bytes: Binary };
type SessionDocument = { _id: string; expiresAt: Date };
type CategoryDocument = { _id: string; name: string; subcategories: { key: string; name: string }[] };
type Store = { client: MongoClient; database: Db };

const defaultCategories = ["Serveware", "Drinkware", "Puja", "Home & gifting", "Barware", "Clock", "Plant", "Tea Materials"];
const categoryKey = (name: string) => name.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const cache = globalThis as typeof globalThis & { brasshouseMongo?: Promise<Store> };

async function connect(): Promise<Store> {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new StoreError("The store database is not configured.", 503);
  let client: MongoClient | undefined;
  try {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
    const hasDatabase = /^mongodb(?:\+srv)?:\/\/[^/?]+\/[^?]+/.test(uri);
    const name = process.env.MONGODB_DB || (hasDatabase ? client.options.dbName : "brasshouse");
    await client.connect();
    const database = client.db(name);

    await Promise.all([
      database.collection<OrderDocument>("orders").createIndex({ id: 1 }, { unique: true }),
      database.collection<OrderDocument>("orders").createIndex({ status: 1 }),
      database.collection<OrderDocument>("orders").createIndex({ createdAt: 1 }),
      database.collection("store_analytics").createIndex({ at: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 }),
      database.collection<SessionDocument>("sessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]);

    const catalog = database.collection<ProductDocument>("products");
    if (!await catalog.findOne({}, { projection: { _id: 1 } })) {
      await catalog.bulkWrite(demo.map((product, index) => ({
        updateOne: {
          filter: { _id: "demo-" + (index + 1) },
          update: { $setOnInsert: { ...product, addedAt: new Date(index) } },
          upsert: true,
        },
      })));
    }
    return { client, database };
  } catch (error) {
    await client?.close().catch(() => {});
    console.error("MongoDB initialization failed.", error instanceof Error ? error.name : "Unknown error");
    throw new StoreError("The store database is temporarily unavailable.", 503);
  }
}

function store() {
  cache.brasshouseMongo ??= connect().catch((error) => {
    delete cache.brasshouseMongo;
    throw error;
  });
  return cache.brasshouseMongo;
}

export async function pingDatabase() {
  const { database } = await store();
  await database.command({ ping: 1 }, { timeoutMS: 3000 });
}

export async function getDatabase() {
  return (await store()).database;
}

export async function createAdminSession(token: string, expiresAt: Date) {
  const { database } = await store();
  await database.collection<SessionDocument>("sessions").insertOne({ _id: token, expiresAt });
}

export async function hasAdminSession(token: string) {
  const { database } = await store();
  return Boolean(await database.collection<SessionDocument>("sessions").findOne(
    { _id: token, expiresAt: { $gt: new Date() } },
    { projection: { _id: 1 } },
  ));
}

export async function deleteAdminSession(token: string) {
  const { database } = await store();
  await database.collection<SessionDocument>("sessions").deleteOne({ _id: token });
}

export async function products(includeHidden = false) {
  const { database } = await store();
  const catalog = database.collection<ProductDocument>("products");
  const [rows, sales] = await Promise.all([
    catalog.find(includeHidden ? {} : {
      active: true, stock: { $gt: 0 }, soldOut: { $ne: true }, archivedAt: { $exists: false },
    }).sort({ addedAt: 1, _id: 1 }).toArray(),
    database.collection<OrderDocument>("orders").aggregate<ProductSales>([
      { $match: { status: "Delivered" } },
      { $unwind: "$items" },
      { $group: {
        _id: "$items.productId",
        points: { $sum: "$items.quantity" },
        revenue: { $sum: { $multiply: ["$items.price", "$items.quantity"] } },
      } },
    ]).toArray(),
  ]);
  const byProduct = new Map(sales.map((row) => [row._id, row]));
  rows.sort((a, b) => (a.displayPosition ?? Number.MAX_SAFE_INTEGER) - (b.displayPosition ?? Number.MAX_SAFE_INTEGER));
  return rows.map(({ _id, addedAt, ...product }) => {
    const performance = byProduct.get(_id);
    return {
      ...product,
      ...(product.variants?.length ? variantPricing(product.variants) : {}),
      id: _id,
      addedAt: addedAt?.toISOString(),
      salesPoints: performance?.points ?? 0,
      ...(includeHidden ? { deliveredRevenue: performance?.revenue ?? 0 } : {}),
    };
  });
}

export async function reorderProducts(items: { id: string; previousPosition: number | null }[]) {
  const { client, database } = await store();
  const catalog = database.collection<ProductDocument>("products");
  await client.withSession((session) => session.withTransaction(async () => {
    const products = await catalog.find({ archivedAt: { $exists: false } }, { session, projection: { displayPosition: 1 } }).toArray();
    const positions = new Map(products.map(({ _id, displayPosition }) => [_id, displayPosition ?? null]));
    if (positions.size !== items.length || items.some(({ id, previousPosition }) => positions.get(id) !== previousPosition)) {
      throw new StoreError("The product list changed. Close the reorder panel and refresh before trying again.", 409);
    }

    const updates = items.flatMap(({ id, previousPosition }, index) => previousPosition === index + 1 ? [] : [{
      updateOne: { filter: { _id: id }, update: { $set: { displayPosition: index + 1 } } },
    }]);
    if (updates.length) await catalog.bulkWrite(updates, { session });
  }));
}

export async function updateProductAvailability(id: string, action: InventoryAction) {
  const { database } = await store();
  const catalog = database.collection<ProductDocument>("products");
  const changes: Record<InventoryAction, UpdateFilter<ProductDocument>> = {
    hide: { $set: { active: false } },
    show: { $set: { active: true } },
    sellOut: { $set: { soldOut: true } },
    clearSoldOut: { $unset: { soldOut: "" } },
    trash: { $set: { archivedAt: new Date().toISOString(), active: false } },
    restore: { $unset: { archivedAt: "" } },
  };
  const result = await catalog.updateOne(
    { _id: id, archivedAt: { $exists: action === "restore" } },
    changes[action],
  );
  if (result.matchedCount) return;
  if (!await catalog.findOne({ _id: id }, { projection: { _id: 1 } })) {
    throw new StoreError("Product not found.", 404);
  }
  throw new StoreError("The product status changed. Refresh and try again.", 409);
}

export async function productPhoto(id: string) {
  const { database } = await store();
  const row = await database.collection<PhotoDocument>("product_photos").findOne({ _id: id });
  return row?.bytes.value();
}

export async function categories(): Promise<CatalogCategory[]> {
  const { database } = await store();
  const rows = await database.collection<CategoryDocument>("categories").find().toArray();
  const catalog = new Map(defaultCategories.map((name) => [categoryKey(name), { name, subcategories: [] as string[] }]));
  for (const row of rows) {
    catalog.set(row._id, { name: row.name, subcategories: row.subcategories.map(({ name }) => name).sort((a, b) => a.localeCompare(b)) });
  }
  return [...catalog.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function createCategory(name: string, parent?: string) {
  const { database } = await store();
  const catalog = database.collection<CategoryDocument>("categories");
  const key = categoryKey(name);
  if (!key) throw new StoreError("Enter a category name.");
  if (!parent) {
    if (defaultCategories.some((category) => categoryKey(category) === key)) throw new StoreError("This category already exists.", 409);
    try {
      await catalog.insertOne({ _id: key, name, subcategories: [] });
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) throw new StoreError("This category already exists.", 409);
      throw error;
    }
    return;
  }

  const parentKey = categoryKey(parent);
  const defaultName = defaultCategories.find((category) => categoryKey(category) === parentKey);
  if (defaultName) {
    await catalog.updateOne({ _id: parentKey }, { $setOnInsert: { name: defaultName, subcategories: [] } }, { upsert: true });
  }
  const inserted = await catalog.updateOne(
    { _id: parentKey, "subcategories.key": { $ne: key } },
    { $push: { subcategories: { key, name } } },
  );
  if (inserted.modifiedCount) return;
  if (!await catalog.findOne({ _id: parentKey }, { projection: { _id: 1 } })) throw new StoreError("Choose an existing parent category.");
  throw new StoreError("This subcategory already exists under the chosen category.", 409);
}

export async function saveProduct(input: ProductInput, id: string = randomUUID(), expectedStock?: number, expectedVariants?: ReadonlyMap<string, number>) {
  const { client, database } = await store();
  const catalog = database.collection<ProductDocument>("products");
  const photos = database.collection<PhotoDocument>("product_photos");
  const imageUrls = [input.image, ...(input.media ?? []).filter(({ kind }) => kind === "image").map(({ url }) => url),
    ...(input.variants ?? []).flatMap(({ image }) => image ? [image] : [])];

  return client.withSession((session) => session.withTransaction(async () => {
    for (const url of new Set(imageUrls)) {
      const photoId = uploadedPhotoId(url);
      if (photoId && !await photos.findOne({ _id: photoId }, { session, projection: { _id: 1 } })) {
        throw new StoreError("A product photo is unavailable. Choose a photo again.");
      }
    }
    if (expectedStock !== undefined) {
      const existing = await catalog.findOne({ _id: id }, { session, projection: { stock: 1, variants: 1, archivedAt: 1 } });
      if (!existing) throw new StoreError("Product not found.", 404);
      if (existing.archivedAt) throw new StoreError("Restore this product from Trash before editing it.", 409);
      const current = existing.variants ?? [];
      const conflict = "Stock or variants changed while you were editing. Reopen the product before updating inventory.";
      let listing = input;
      if (input.variants !== undefined) {
        if (!expectedVariants || expectedVariants.size !== current.length ||
            current.some(({ id: variantId }) => !expectedVariants.has(variantId))) {
          throw new StoreError(conflict, 409);
        }
        const next = input.variants;
        const switching = Boolean(next.length) !== Boolean(current.length);
        const removed = current.filter((variant) => !next.some(({ id: variantId }) => variantId === variant.id));
        if (switching && existing.stock !== expectedStock) throw new StoreError(conflict, 409);
        if (removed.some((variant) => variant.stock !== expectedVariants.get(variant.id))) throw new StoreError(conflict, 409);
        if (removed.length || (switching && !current.length)) {
          const activeOrder = await database.collection<OrderDocument>("orders").findOne({
            status: { $in: ["Placed", "Confirmed"] },
            items: { $elemMatch: { productId: id, variantId: current.length ? { $in: removed.map((variant) => variant.id) } : { $exists: false } } },
          }, { session, projection: { _id: 1 } });
          if (activeOrder) throw new StoreError("Complete or cancel open orders for these options before changing the inventory setup.", 409);
        }
        if (next.length) {
          const variants = next.map((variant) => {
            const saved = current.find(({ id: variantId }) => variantId === variant.id);
            if (!saved) return variant;
            const photo = variant.image === undefined && saved.image !== undefined ? { image: saved.image } : {};
            const previous = expectedVariants.get(variant.id);
            if (variant.stock !== previous && saved.stock !== previous) throw new StoreError(conflict, 409);
            return { ...variant, ...photo, stock: variant.stock === previous ? saved.stock : variant.stock };
          });
          listing = { ...input, variants, ...variantPricing(variants) };
        }
      } else if (current.length) {
        // An older admin client can edit product details without replacing variant inventory.
        listing = { ...input, ...variantPricing(current) };
      }
      if (!listing.variants?.length && !current.length) {
        const stock = input.stock === expectedStock ? existing.stock : input.stock;
        if (stock !== existing.stock && existing.stock !== expectedStock) throw new StoreError(conflict, 409);
        listing = { ...listing, stock };
      }
      await catalog.updateOne({ _id: id }, {
        $set: listing,
        ...(input.subcategory ? {} : { $unset: { subcategory: "" as const } }),
      }, { session });
      return { ...listing, ...(listing.variants === undefined && current.length ? { variants: current } : {}), id };
    }
    await catalog.insertOne({ ...input, _id: id, addedAt: new Date() }, { session });
    return { ...input, id };
  }));
}

function publicOrder({ _id, ...order }: OrderDocument): Order {
  return order;
}

export async function placeOrder(requestKey: string, customer: Customer, requested: CheckoutLine[], expectedTotal: number): Promise<Order> {
  const { client, database } = await store();
  const catalog = database.collection<ProductDocument>("products");
  const orderList = database.collection<OrderDocument>("orders");

  try {
    return await client.withSession((session) => session.withTransaction(async () => {
      const existing = await orderList.findOne({ _id: requestKey }, { session });
      if (existing) return publicOrder(existing);

      const items: Order["items"] = [];
      for (const { productId, variantId, quantity } of requested) {
        const product = await catalog.findOne({ _id: productId }, { session });
        if (!product) throw new StoreError("An item in your bag is no longer available.", 409);
        const variant = product.variants?.find(({ id }) => id === variantId);
        const selection = product.variants?.length || variantId ? variant : product;
        if (!selection || !product.active || product.soldOut || product.archivedAt || selection.stock < quantity) {
          throw new StoreError("Stock has changed for " + product.name + ". Update your bag and try again.", 409);
        }
        if (variant) {
          await catalog.updateOne({ _id: productId, "variants.id": variant.id },
            { $inc: { stock: -quantity, "variants.$.stock": -quantity } }, { session });
        } else {
          await catalog.updateOne({ _id: productId }, { $inc: { stock: -quantity } }, { session });
        }
        items.push({ productId, ...(variant ? { variantId: variant.id, variantLabel: variantLabel(variant) } : {}),
          name: product.name, price: selection.price, quantity });
      }
      const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
      if (total !== expectedTotal) {
        throw new StoreError("A product price has changed. Review the updated total and try again.", 409);
      }
      const order: Order = {
        id: "PH-" + randomUUID().slice(0, 12).toUpperCase(),
        createdAt: new Date().toISOString(),
        status: "Placed",
        payment: "Cash on delivery",
        total,
        customer,
        items,
      };
      await orderList.insertOne({ ...order, _id: requestKey }, { session });
      return order;
    }));
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) {
      const existing = await orderList.findOne({ _id: requestKey });
      if (existing) return publicOrder(existing);
    }
    throw error;
  }
}

export async function orders() {
  const { database } = await store();
  const rows = await database.collection<OrderDocument>("orders").find().sort({ createdAt: -1, _id: -1 }).toArray();
  return rows.map(publicOrder);
}

export async function setOrderStatus(id: string, status: OrderStatus): Promise<Order> {
  const { client, database } = await store();
  const catalog = database.collection<ProductDocument>("products");
  const orderList = database.collection<OrderDocument>("orders");
  return client.withSession((session) => session.withTransaction(async () => {
    const order = await orderList.findOne({ id }, { session });
    if (!order) throw new StoreError("Order not found.", 404);
    if (order.status === status) return publicOrder(order);
    if (!transitions[order.status].includes(status)) throw new StoreError("This order status change is unavailable.", 409);
    if (status === "Cancelled") {
      for (const item of order.items) {
        if (item.variantId) {
          const restored = await catalog.updateOne({ _id: item.productId, "variants.id": item.variantId },
            { $inc: { stock: item.quantity, "variants.$.stock": item.quantity } }, { session });
          if (!restored.matchedCount) throw new StoreError("The order variant is unavailable for stock restoration.", 409);
        } else {
          await catalog.updateOne({ _id: item.productId }, { $inc: { stock: item.quantity } }, { session });
        }
      }
    }
    await orderList.updateOne({ _id: order._id }, { $set: { status } }, { session });
    return { ...publicOrder(order), status };
  }));
}
