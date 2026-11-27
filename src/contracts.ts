export const categories = ["Serveware", "Drinkware", "Puja", "Home & gifting"] as const;
export type Category = typeof categories[number];

export type ProductInput = {
  name: string;
  category: Category;
  description: string;
  price: number;
  stock: number;
  image: string;
  active: boolean;
};
export type Product = ProductInput & { id: string };

export const orderStatuses = ["Placed", "Confirmed", "Shipped", "Delivered", "Cancelled"] as const;
export type OrderStatus = typeof orderStatuses[number];
export const transitions: Record<OrderStatus, readonly OrderStatus[]> = {
  Placed: ["Confirmed", "Cancelled"],
  Confirmed: ["Shipped", "Cancelled"],
  Shipped: ["Delivered"],
  Delivered: [],
  Cancelled: [],
};

export type Customer = {
  name: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  pin: string;
};

export type Order = {
  id: string;
  createdAt: string;
  status: OrderStatus;
  payment: "Cash on delivery";
  total: number;
  customer: Customer;
  items: { productId: string; name: string; price: number; quantity: number }[];
};

export const photoLimit = 8 * 1024 * 1024;

export const photoIdPattern = /^[a-f0-9]{64}\.webp$/;
const photoPrefix = "/api/product-photos/";
export function uploadedPhotoId(image: string) {
  const id = image.slice(photoPrefix.length);
  return image.startsWith(photoPrefix) && photoIdPattern.test(id) ? id : undefined;
}

export function uploadedPhotoPath(id: string) {
  return photoPrefix + id;
}

export function productImage(image: string) {
  if (uploadedPhotoId(image)) return image;
  if (/^\/images\/(?:[\w-]+\/)*[\w.-]+\.(?:avif|gif|jpe?g|png|webp)$/i.test(image)) return image;
  try {
    const url = new URL(image);
    return url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}
