import { getDatabase } from "./db";
import type { Order } from "./contracts";

export const analyticsKinds = ["page", "product", "cart", "time"] as const;
export type AnalyticsEvent = {
  _id: string;
  visitor: string;
  session: string;
  kind: typeof analyticsKinds[number];
  productId?: string;
  seconds?: number;
  at: Date;
};

type DayTraffic = { _id: string; visitors: number; pageViews: number; cartVisitors: number; cartAdds: number; activeSeconds: number };
type Traffic = {
  daily: DayTraffic[];
  visitors: { visitors: number; cartVisitors: number }[];
  sessions: { sessions: number; averageSeconds: number; longestSeconds: number }[];
  products: { _id: string; name: string; views: number; viewers: number; cartAdds: number }[];
};
type DayOrders = { _id: string; placed: number; delivered: number; cancelled: number };

export async function recordAnalytics(event: AnalyticsEvent) {
  const database = await getDatabase();
  await database.collection<AnalyticsEvent>("store_analytics").updateOne(
    { _id: event._id }, { $setOnInsert: event }, { upsert: true },
  );
}

const dayMs = 86_400_000;
const indiaOffsetMs = 330 * 60_000;
const dayInIndia = (date: string | object) => ({ $dateToString: { date, format: "%Y-%m-%d", timezone: "Asia/Kolkata" } });
const countEvent = (kind: AnalyticsEvent["kind"]) => ({ $sum: { $cond: [{ $eq: ["$kind", kind] }, 1, 0] } });

export async function analyticsReport(days: number, now = Date.now()) {
  const lastDay = Math.floor((now + indiaOffsetMs) / dayMs) * dayMs;
  const firstDay = lastDay - (days - 1) * dayMs;
  const start = new Date(firstDay - indiaOffsetMs);
  const stop = new Date(lastDay + dayMs - indiaOffsetMs);
  const database = await getDatabase();
  const [traffic, placed] = await Promise.all([
    database.collection<AnalyticsEvent>("store_analytics").aggregate<Traffic>([
      { $match: { at: { $gte: start, $lt: stop } } },
      { $facet: {
        daily: [
          { $group: {
            _id: { day: dayInIndia("$at"), visitor: "$visitor" },
            pageViews: countEvent("page"), cartAdds: countEvent("cart"), activeSeconds: { $sum: "$seconds" },
          } },
          { $group: {
            _id: "$_id.day", visitors: { $sum: 1 }, pageViews: { $sum: "$pageViews" },
            cartAdds: { $sum: "$cartAdds" }, cartVisitors: { $sum: { $cond: [{ $gt: ["$cartAdds", 0] }, 1, 0] } },
            activeSeconds: { $sum: "$activeSeconds" },
          } },
        ],
        visitors: [
          { $group: { _id: "$visitor", cartAdds: countEvent("cart") } },
          { $group: { _id: null, visitors: { $sum: 1 }, cartVisitors: { $sum: { $cond: [{ $gt: ["$cartAdds", 0] }, 1, 0] } } } },
          { $project: { _id: 0 } },
        ],
        sessions: [
          { $group: { _id: { visitor: "$visitor", session: "$session" }, seconds: { $sum: "$seconds" } } },
          { $group: { _id: null, sessions: { $sum: 1 }, averageSeconds: { $avg: "$seconds" }, longestSeconds: { $max: "$seconds" } } },
          { $project: { _id: 0 } },
        ],
        products: [
          { $match: { kind: { $in: ["product", "cart"] } } },
          { $group: { _id: { product: "$productId", visitor: "$visitor" }, views: countEvent("product"), cartAdds: countEvent("cart") } },
          { $group: { _id: "$_id.product", views: { $sum: "$views" }, viewers: { $sum: { $cond: [{ $gt: ["$views", 0] }, 1, 0] } }, cartAdds: { $sum: "$cartAdds" } } },
          { $sort: { views: -1, viewers: -1, cartAdds: -1, _id: 1 } },
          { $lookup: { from: "products", localField: "_id", foreignField: "_id", as: "listing" } },
          { $unwind: "$listing" },
          { $limit: 25 },
          { $project: { name: "$listing.name", views: 1, viewers: 1, cartAdds: 1 } },
        ],
      } },
    ], { maxTimeMS: 10_000 }).next(),
    database.collection<Order>("orders").aggregate<DayOrders>([
      { $match: { createdAt: { $gte: start.toISOString(), $lt: stop.toISOString() } } },
      { $group: {
        _id: dayInIndia({ $toDate: "$createdAt" }), placed: { $sum: 1 },
        delivered: { $sum: { $cond: [{ $eq: ["$status", "Delivered"] }, 1, 0] } },
        cancelled: { $sum: { $cond: [{ $eq: ["$status", "Cancelled"] }, 1, 0] } },
      } },
    ], { maxTimeMS: 10_000 }).toArray(),
  ]);
  const byDay = new Map(traffic?.daily.map((row) => [row._id, row]));
  const ordersByDay = new Map(placed.map((row) => [row._id, row]));
  const daily = Array.from({ length: days }, (_, index) => {
    const date = new Date(firstDay + index * dayMs).toISOString().slice(0, 10);
    const counts = byDay.get(date);
    const orders = ordersByDay.get(date);
    return {
      date, visitors: counts?.visitors ?? 0, pageViews: counts?.pageViews ?? 0,
      cartVisitors: counts?.cartVisitors ?? 0, cartAdds: counts?.cartAdds ?? 0,
      placed: orders?.placed ?? 0, delivered: orders?.delivered ?? 0, cancelled: orders?.cancelled ?? 0,
      activeSeconds: counts?.activeSeconds ?? 0,
    };
  });
  const total = (key: "pageViews" | "cartAdds" | "placed" | "delivered" | "cancelled") => daily.reduce((sum, row) => sum + row[key], 0);
  const { sessions = 0, averageSeconds = 0, longestSeconds = 0 } = traffic?.sessions[0] ?? {};
  return {
    daily, products: traffic?.products.map(({ _id, ...item }) => ({ id: _id, ...item })) ?? [],
    totals: {
      visitors: traffic?.visitors[0]?.visitors ?? 0, cartVisitors: traffic?.visitors[0]?.cartVisitors ?? 0,
      pageViews: total("pageViews"), cartAdds: total("cartAdds"), placed: total("placed"),
      delivered: total("delivered"), cancelled: total("cancelled"),
      sessions, averageSeconds: Math.round(averageSeconds), longestSeconds,
    },
  };
}
