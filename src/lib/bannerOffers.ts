import mongoose from "mongoose";
import { Banner, FoodItem, Product, Restaurant } from "../models.js";

/** Banner service key → Product.service title used in the catalog. */
export const BANNER_TO_PRODUCT_SERVICE: Record<string, string> = {
  GROCERY: "Grocery",
  VEGETABLES: "Vegetables",
  MART: "Mart",
  MEDICINE: "Medicine",
  MEAT: "Meat",
};

export function productServiceForBanner(service: string): string | null {
  return BANNER_TO_PRODUCT_SERVICE[String(service).toUpperCase()] ?? null;
}

export function isFoodBannerService(service: string): boolean {
  return String(service).toUpperCase() === "FOOD";
}

function toObjectIds(ids: unknown[]): mongoose.Types.ObjectId[] {
  return (ids ?? [])
    .map((id) => {
      try {
        return new mongoose.Types.ObjectId(String(id));
      } catch {
        return null;
      }
    })
    .filter(Boolean) as mongoose.Types.ObjectId[];
}

export function isBannerOfferOpen(b: {
  active?: boolean;
  maxCustomers?: number;
  claimsCount?: number;
  endsAt?: Date | string | null;
}): boolean {
  if (!b.active) return false;
  if (b.endsAt && new Date(b.endsAt).getTime() <= Date.now()) return false;
  const max = Number(b.maxCustomers ?? 0);
  if (max > 0 && Number(b.claimsCount ?? 0) >= max) return false;
  return true;
}

export function remainingClaims(b: { maxCustomers?: number; claimsCount?: number }): number | null {
  const max = Number(b.maxCustomers ?? 0);
  if (max <= 0) return null;
  return Math.max(0, max - Number(b.claimsCount ?? 0));
}

/** Store-catalog products (Grocery / Mart / …) for a PRODUCTS banner. */
export async function loadOfferProducts(productIds: unknown[]) {
  const ids = toObjectIds(productIds);
  if (!ids.length) return [];
  const rows = await Product.find({ _id: { $in: ids }, stock: { $gt: 0 } }).lean();
  const byId = new Map(rows.map((p: any) => [String(p._id), p]));
  return ids.map((id) => byId.get(String(id))).filter(Boolean);
}

/**
 * Food menu items for a FOOD PRODUCTS banner, shaped like store products so
 * the customer offer screen can render one list. Includes restaurantId/name.
 */
export async function loadOfferFoodItems(productIds: unknown[]) {
  const ids = toObjectIds(productIds);
  if (!ids.length) return [];
  const rows = await FoodItem.find({ _id: { $in: ids }, available: true }).lean();
  const restaurantIds = [...new Set(rows.map((r: any) => String(r.restaurantId)))];
  const restaurants = restaurantIds.length
    ? await Restaurant.find({ _id: { $in: restaurantIds } }, { name: 1 }).lean()
    : [];
  const restaurantName = new Map(restaurants.map((r: any) => [String(r._id), r.name as string]));
  const byId = new Map(rows.map((f: any) => [String(f._id), f]));

  return ids
    .map((id) => byId.get(String(id)))
    .filter(Boolean)
    .map((f: any) => ({
      id: String(f._id),
      service: "Food",
      kind: "food" as const,
      vendorId: String(f.restaurantId),
      vendorName: restaurantName.get(String(f.restaurantId)) ?? "Restaurant",
      restaurantId: String(f.restaurantId),
      restaurantName: restaurantName.get(String(f.restaurantId)) ?? "Restaurant",
      name: f.name,
      description: f.description ?? "",
      imageUrl: f.imageUrl ?? null,
      price: f.price,
      mrp: null,
      unit: null,
      category: f.categoryKey ?? "",
      prescriptionRequired: false,
      stock: f.available === false ? 0 : 99,
      rating: f.rating ?? 0,
      eta: "30–45 min",
      veg: Boolean(f.veg),
    }));
}

export async function loadBannerOfferItems(banner: { service?: string; productIds?: unknown[]; offerItems?: { productId: unknown; price: number; quantity: number; unit?: string }[] }) {
  if (isFoodBannerService(String(banner.service ?? ""))) {
    return loadOfferFoodItems(banner.productIds ?? []);
  }
  const products = await loadOfferProducts(banner.productIds ?? []);
  const offerByProductId = new Map((banner.offerItems ?? []).map((item) => [String(item.productId), item]));
  return products.map((p: any) => {
    const offer = offerByProductId.get(String(p._id));
    return ({
    id: String(p._id),
    service: p.service,
    kind: "store" as const,
    vendorId: String(p.vendorId),
    vendorName: p.vendorName,
    restaurantId: null,
    restaurantName: null,
    name: p.name,
    description: p.description ?? "",
    imageUrl: p.imageUrl ?? null,
    price: offer ? Number(offer.price) : p.price,
    basePrice: offer ? Number(offer.price) : p.price,
    mrp: p.mrp ?? null,
    unit: offer ? `${Number(offer.quantity)} ${offer.unit}`.trim() : p.unit || null,
    offerQuantity: offer ? Number(offer.quantity) : null,
    variants: offer ? [] : (p.variants ?? []).map((v: any) => ({ key: v.key, name: v.name, unit: v.unit ?? "", price: Number(v.price) })),
    category: p.category ?? "",
    prescriptionRequired: Boolean(p.prescriptionRequired ?? false),
    stock: p.stock,
    rating: p.rating ?? 0,
    eta: p.eta ?? "30–45 min",
    veg: null,
  });
  });
}

/**
 * Record a unique customer claim when they place an order that includes at
 * least one product from the banner offer. No-op when unlimited, already
 * claimed, or the offer is exhausted.
 */
export async function recordBannerClaim(opts: {
  bannerId: string;
  customerId: unknown;
  orderedProductIds: string[];
}): Promise<boolean> {
  const { bannerId, customerId, orderedProductIds } = opts;
  if (!bannerId || !customerId || !orderedProductIds.length) return false;

  let oid: mongoose.Types.ObjectId;
  try {
    oid = new mongoose.Types.ObjectId(bannerId);
  } catch {
    return false;
  }

  const banner: any = await Banner.findById(oid).lean();
  if (!banner || banner.linkType !== "PRODUCTS") return false;
  if (!isBannerOfferOpen(banner)) return false;

  const offerIds = new Set<string>((banner.productIds ?? []).map((id: unknown) => String(id)));
  if (!orderedProductIds.some((id) => offerIds.has(id))) return false;

  const max = Number(banner.maxCustomers ?? 0);
  const filter: Record<string, unknown> = {
    _id: oid,
    linkType: "PRODUCTS",
    active: true,
    claimedBy: { $ne: customerId },
    $and: [
      { $or: [{ endsAt: null }, { endsAt: { $exists: false } }, { endsAt: { $gt: new Date() } }] },
      max > 0 ? { $expr: { $lt: ["$claimsCount", "$maxCustomers"] } } : {},
    ],
  };

  const updated = await Banner.findOneAndUpdate(
    filter,
    { $inc: { claimsCount: 1 }, $addToSet: { claimedBy: customerId } },
    { new: true },
  );
  return Boolean(updated);
}

export const BANNER_DEAL_TYPES = ["NONE", "PERCENT_OFF", "FLAT_OFF", "FIXED_PRICE", "FREE_DELIVERY", "BUY_X_GET_Y", "FOOD_GIFT_TIERS"] as const;
export type BannerDealType = (typeof BANNER_DEAL_TYPES)[number];

export type BannerDeal = {
  dealType: BannerDealType;
  dealValue: number;
  buyQty: number;
  getQty: number;
};

export function parseBannerDeal(body: {
  dealType?: unknown;
  dealValue?: unknown;
  buyQty?: unknown;
  getQty?: unknown;
}): BannerDeal | { error: string } {
  const dealType = String(body.dealType ?? "NONE").toUpperCase() as BannerDealType;
  if (!BANNER_DEAL_TYPES.includes(dealType)) {
    return { error: "Pick a valid offer type." };
  }
  let dealValue = Math.max(0, Number(body.dealValue) || 0);
  let buyQty = Math.max(1, Math.floor(Number(body.buyQty) || 1));
  let getQty = Math.max(1, Math.floor(Number(body.getQty) || 1));

  if (dealType === "PERCENT_OFF") {
    if (dealValue <= 0 || dealValue > 100) return { error: "Percent off must be between 1 and 100." };
    dealValue = Math.min(100, Math.round(dealValue));
  } else if (dealType === "FLAT_OFF") {
    if (dealValue <= 0) return { error: "Enter how much ₹ off this offer gives." };
    dealValue = Math.round(dealValue);
  } else if (dealType === "FIXED_PRICE") {
    if (dealValue <= 0) return { error: "Enter the fixed combo price." };
    dealValue = Math.round(dealValue);
    buyQty = 15;
    getQty = 1;
  } else if (dealType === "FREE_DELIVERY" || dealType === "NONE" || dealType === "FOOD_GIFT_TIERS") {
    dealValue = 0;
    buyQty = 1;
    getQty = 1;
  } else if (dealType === "BUY_X_GET_Y") {
    dealValue = 0;
    if (buyQty > 20 || getQty > 20) return { error: "Buy/Get quantities must be 20 or less." };
  }

  return { dealType, dealValue, buyQty, getQty };
}

export function bannerDealLabel(deal: Partial<BannerDeal> | null | undefined): string {
  if (!deal?.dealType || deal.dealType === "NONE") return "No extra discount";
  if (deal.dealType === "FREE_DELIVERY") return "Free delivery";
  if (deal.dealType === "FOOD_GIFT_TIERS") return "Free drink on eligible food orders";
  if (deal.dealType === "PERCENT_OFF") return `${Number(deal.dealValue) || 0}% off`;
  if (deal.dealType === "FLAT_OFF") return `₹${Number(deal.dealValue) || 0} off`;
  if (deal.dealType === "FIXED_PRICE") return `15-item combo for ₹${Number(deal.dealValue) || 0}`;
  if (deal.dealType === "BUY_X_GET_Y") {
    const buy = Number(deal.buyQty) || 1;
    const get = Number(deal.getQty) || 1;
    if (buy === 1 && get === 1) return "Buy 1 Get 1";
    if (buy === 2 && get === 1) return "Buy 2 Get 1";
    return `Buy ${buy} Get ${get}`;
  }
  return "Offer";
}

export type BannerDealApplication = {
  discount: number;
  freeDelivery: boolean;
  label: string;
};

/**
 * Compute discount for lines that belong to the banner's offered product set.
 * lines: { productId, unitPrice, quantity, lineTotal }
 */
export function applyBannerDeal(
  deal: BannerDeal | null | undefined,
  lines: { productId: string; unitPrice: number; quantity: number; lineTotal: number }[],
  offeredProductIds: string[],
): BannerDealApplication {
  const empty: BannerDealApplication = { discount: 0, freeDelivery: false, label: "No extra discount" };
  if (!deal || deal.dealType === "NONE") return empty;
  const offerIds = new Set(offeredProductIds.map(String));
  const eligible = lines.filter((l) => offerIds.has(String(l.productId)));
  if (!eligible.length && deal.dealType !== "FREE_DELIVERY") return empty;

  const eligibleSubtotal = eligible.reduce((s, l) => s + l.lineTotal, 0);
  const label = bannerDealLabel(deal);

  if (deal.dealType === "FIXED_PRICE") {
    const uniqueEligibleIds = new Set(eligible.map((line) => String(line.productId)));
    const completePack = offerIds.size === 15 && eligible.length === 15 && uniqueEligibleIds.size === 15 && eligible.every((line) => line.quantity === 1);
    if (!completePack) return empty;
    const discount = Math.max(0, Math.round(eligibleSubtotal) - Math.round(deal.dealValue));
    return { discount, freeDelivery: false, label };
  }

  if (deal.dealType === "FREE_DELIVERY") {
    return { discount: 0, freeDelivery: true, label };
  }
  if (deal.dealType === "PERCENT_OFF") {
    return { discount: Math.min(eligibleSubtotal, Math.round((eligibleSubtotal * deal.dealValue) / 100)), freeDelivery: false, label };
  }
  if (deal.dealType === "FLAT_OFF") {
    return { discount: Math.min(eligibleSubtotal, Math.round(deal.dealValue)), freeDelivery: false, label };
  }
  if (deal.dealType === "BUY_X_GET_Y") {
    const units: number[] = [];
    for (const line of eligible) {
      for (let i = 0; i < line.quantity; i++) units.push(line.unitPrice);
    }
    units.sort((a, b) => a - b);
    const group = Math.max(1, deal.buyQty + deal.getQty);
    const freeUnits = Math.floor(units.length / group) * deal.getQty;
    const discount = Math.round(units.slice(0, freeUnits).reduce((s, p) => s + p, 0));
    return { discount: Math.min(eligibleSubtotal, discount), freeDelivery: false, label };
  }
  return empty;
}

export async function loadBannerForCheckout(bannerId: string) {
  try {
    const banner: any = await Banner.findById(bannerId).lean();
    if (!banner || banner.linkType !== "PRODUCTS" || !isBannerOfferOpen(banner)) return null;
    return banner;
  } catch {
    return null;
  }
}
