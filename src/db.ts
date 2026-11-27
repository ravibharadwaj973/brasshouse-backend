import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { transitions, uploadedPhotoId, type Customer, type Order, type OrderStatus, type Product, type ProductInput } from "./contracts";

export class StoreError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const demo: ProductInput[] = [
  { name: "Hammered Brass Lota", category: "Home & gifting", description: "A rounded brass vessel with a hand-textured finish.", price: 1290, stock: 18, image: "/images/lota.webp", active: true },
  { name: "Everyday Diya", category: "Puja", description: "A small brass oil lamp for your daily rituals.", price: 490, stock: 30, image: "/images/diya.webp", active: true },
  { name: "Brass Serving Bowl", category: "Serveware", description: "A shallow, hammered bowl with a softly flared rim.", price: 1690, stock: 12, image: "/images/bowl.webp", active: true },
  { name: "Brass Tumbler Pair", category: "Drinkware", description: "Two straight-sided tumblers with a polished finish.", price: 1190, stock: 15, image: "/images/tumblers.webp", active: true },
];

let connection: DatabaseSync | undefined;
export function db() {
  if (connection) return connection;
  const path = resolve(/* turbopackIgnore: true */ process.env.PITALHOUSE_DB_PATH || ".pitalhouse/store.sqlite");
  mkdirSync(dirname(path), { recursive: true });
  const database = new DatabaseSync(path);
  database.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, stock INTEGER NOT NULL CHECK (stock >= 0)
    );
    CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, request_key TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS product_photos (id TEXT PRIMARY KEY, bytes BLOB NOT NULL);
  `);
  transaction(database, () => {
    if (!database.prepare("INSERT OR IGNORE INTO settings VALUES ('seeded')").run().changes) return;
    const insert = database.prepare("INSERT INTO products VALUES (?, ?, ?)");
    for (const [index, product] of demo.entries()) {
      insert.run("demo-" + (index + 1), JSON.stringify(product), product.stock);
    }
  });
  connection = database;
  return database;
}

function transaction<T>(database: DatabaseSync, work: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    database.exec("COMMIT");
    return value;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function readProduct(row: Record<string, unknown>): Product {
  return { ...JSON.parse(String(row.payload)), id: String(row.id), stock: Number(row.stock) };
}
export function products(includeHidden = false) {
  const all = db().prepare("SELECT * FROM products ORDER BY rowid").all().map(readProduct);
  return includeHidden ? all : all.filter((product) => product.active);
}
export function productPhoto(id: string) {
  const row = db().prepare("SELECT bytes FROM product_photos WHERE id = ?").get(id);
  return row?.bytes as Uint8Array | undefined;
}

export function saveProduct(input: ProductInput, id: string = randomUUID(), expectedStock?: number, photo?: Uint8Array): Product {
  const database = db();
  const payload = JSON.stringify(input);
  return transaction(database, () => {
    const photoId = uploadedPhotoId(input.image);
    if (photoId && photo) {
      database.prepare("INSERT OR IGNORE INTO product_photos VALUES (?, ?)").run(photoId, photo);
    } else if (photoId && !database.prepare("SELECT 1 FROM product_photos WHERE id = ?").get(photoId)) {
      throw new StoreError("The product photo is unavailable. Choose a photo again.");
    }
    if (expectedStock !== undefined) {
      const existing = database.prepare("SELECT stock FROM products WHERE id = ?").get(id);
      if (!existing) throw new StoreError("Product not found.", 404);
      const currentStock = Number(existing.stock);
      const stock = input.stock === expectedStock ? currentStock : input.stock;
      if (stock !== currentStock && currentStock !== expectedStock) {
        throw new StoreError("Stock changed while you were editing. Refresh and reopen the product to update stock.", 409);
      }
      database.prepare("UPDATE products SET payload = ?, stock = ? WHERE id = ?").run(payload, stock, id);
      return { ...input, id, stock };
    }
    database.prepare("INSERT INTO products VALUES (?, ?, ?)").run(id, payload, input.stock);
    return { ...input, id };
  });
}

export function placeOrder(requestKey: string, customer: Customer, requested: Map<string, number>, expectedTotal: number): Order {
  const database = db();
  return transaction(database, () => {
    const existing = database.prepare("SELECT payload FROM orders WHERE request_key = ?").get(requestKey);
    if (existing) return JSON.parse(String(existing.payload)) as Order;

    const find = database.prepare("SELECT * FROM products WHERE id = ?");
    const reserve = database.prepare("UPDATE products SET stock = stock - ? WHERE id = ?");
    const items = [...requested].map(([productId, quantity]) => {
      const row = find.get(productId);
      if (!row) throw new StoreError("An item in your bag is no longer available.", 409);
      const product = readProduct(row);
      if (!product.active || product.stock < quantity) {
        throw new StoreError("Stock has changed for " + product.name + ". Update your bag and try again.", 409);
      }
      reserve.run(quantity, productId);
      return { productId, name: product.name, price: product.price, quantity };
    });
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
    database.prepare("INSERT INTO orders VALUES (?, ?, ?)").run(order.id, requestKey, JSON.stringify(order));
    return order;
  });
}
export function orders(): Order[] {
  return db().prepare("SELECT payload FROM orders ORDER BY rowid DESC").all().map((row) => JSON.parse(String(row.payload)));
}
export function setOrderStatus(id: string, status: OrderStatus): Order {
  const database = db();
  return transaction(database, () => {
    const row = database.prepare("SELECT payload FROM orders WHERE id = ?").get(id);
    if (!row) throw new StoreError("Order not found.", 404);
    const order = JSON.parse(String(row.payload)) as Order;
    if (order.status === status) return order;
    if (!transitions[order.status].includes(status)) throw new StoreError("This order status change is unavailable.", 409);
    if (status === "Cancelled") {
      const restore = database.prepare("UPDATE products SET stock = stock + ? WHERE id = ?");
      for (const item of order.items) restore.run(item.quantity, item.productId);
    }
    order.status = status;
    database.prepare("UPDATE orders SET payload = ? WHERE id = ?").run(JSON.stringify(order), id);
    return order;
  });
}
