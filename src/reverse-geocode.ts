import type { DeliveryLocation } from "./contracts";
import { StoreError } from "./db";

type ReverseResult = {
  country_code?: string;
  address_line1?: string;
  street?: string;
  housenumber?: string;
  city?: string;
  town?: string;
  village?: string;
  municipality?: string;
  state?: string;
  postcode?: string;
  result_type?: string;
};

function text(value: string | undefined, maxLength: number) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

export async function reverseGeocode({ latitude, longitude }: DeliveryLocation) {
  const key = process.env.GEOAPIFY_API_KEY?.trim();
  if (!key) throw new StoreError("Automatic address lookup is unavailable. Enter your delivery address manually.", 503);

  const url = new URL("https://api.geoapify.com/v1/geocode/reverse");
  url.search = new URLSearchParams({
    lat: String(latitude), lon: String(longitude), apiKey: key, format: "json", lang: "en", limit: "1",
  }).toString();

  let result: ReverseResult | undefined;
  try {
    const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error("Reverse geocoding request failed.");
    const data = await response.json() as { results?: ReverseResult[] };
    result = data.results?.[0];
  } catch {
    throw new StoreError("We couldn’t look up your address. You can enter it manually.", 502);
  }
  if (result?.country_code?.toLowerCase() !== "in") {
    throw new StoreError("We couldn’t find an Indian delivery address for this location.", 404);
  }

  const street = text(result.street, 200);
  const house = text(result.housenumber, 40);
  const address = street ? [house, street].filter(Boolean).join(", ")
    : ["building", "street", "amenity"].includes(result.result_type ?? "") ? text(result.address_line1, 250) : "";
  const city = text(result.city || result.town || result.village || result.municipality, 80);
  const state = text(result.state, 80);
  const postcode = text(result.postcode, 20);
  const pin = /^[1-9]\d{5}$/.test(postcode) ? postcode : "";
  if (!address && !city && !state && !pin) {
    throw new StoreError("We couldn’t find enough address details for this location.", 404);
  }
  return { address, city, state, pin };
}
