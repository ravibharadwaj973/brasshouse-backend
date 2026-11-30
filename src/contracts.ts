export type CatalogCategory = { name: string; subcategories: string[] };
export type ProductMedia = { kind: "image" | "video"; url: string };
export type ProductVariant = {
  id: string;
  size?: string;
  design?: string;
  image?: string | null;
  price: number;
  originalPrice?: number | null;
  stock: number;
};

export type ProductInput = {
  name: string;
  category: string;
  subcategory?: string;
  description: string;
  shortDescription?: string;
  size?: string;
  price: number;
  originalPrice?: number | null;
  bestseller?: boolean;
  stock: number;
  image: string;
  media?: ProductMedia[];
  variants?: ProductVariant[];
  displayPosition?: number | null;
  active: boolean;
};
export type Product = ProductInput & { id: string };
export type CheckoutLine = { productId: string; variantId?: string; quantity: number };
export const variantLimit = 50;
export const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function variantLabel(variant: ProductVariant) {
  return [variant.size && "Size: " + variant.size, variant.design && "Design: " + variant.design].filter(Boolean).join(" · ");
}

export function variantPricing(variants: readonly Pick<ProductVariant, "price" | "stock">[]) {
  const stocked = variants.filter(({ stock }) => stock > 0);
  return {
    price: Math.min(...(stocked.length ? stocked : variants).map(({ price }) => price)),
    stock: variants.reduce((total, variant) => total + variant.stock, 0),
    originalPrice: null,
  };
}

export const inventoryActions = ["hide", "show", "sellOut", "clearSoldOut", "trash", "restore"] as const;
export type InventoryAction = typeof inventoryActions[number];

export const orderStatuses = ["Placed", "Confirmed", "Shipped", "Delivered", "Cancelled"] as const;
export type OrderStatus = typeof orderStatuses[number];
export const transitions: Record<OrderStatus, readonly OrderStatus[]> = {
  Placed: ["Confirmed", "Cancelled"],
  Confirmed: ["Shipped", "Cancelled"],
  Shipped: ["Delivered"],
  Delivered: [],
  Cancelled: [],
};

export type DeliveryLocation = { latitude: number; longitude: number; accuracy: number };

export type Customer = {
  name: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  pin: string;
  location?: DeliveryLocation;
};

export type Order = {
  id: string;
  createdAt: string;
  status: OrderStatus;
  payment: "Cash on delivery";
  total: number;
  customer: Customer;
  items: { productId: string; variantId?: string; variantLabel?: string; name: string; price: number; quantity: number }[];
};

export const photoLimit = 8 * 1024 * 1024;

export const photoIdPattern = /^[a-f0-9]{64}\.webp$/;
const photoPrefix = "/api/product-photos/";
export function uploadedPhotoId(image: string) {
  const id = image.slice(photoPrefix.length);
  return image.startsWith(photoPrefix) && photoIdPattern.test(id) ? id : undefined;
}

export function productImage(image: string) {
  if (uploadedPhotoId(image)) return image;
  if (/^\/images\/(?:[\w-]+\/)*[\w.-]+\.(?:avif|gif|jpe?g|png|webp)$/i.test(image)) return image;
  try {
    const url = new URL(image);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}
