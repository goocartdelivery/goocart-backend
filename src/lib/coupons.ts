// Shared coupon load + eligibility for food orders, store carts, and rides.
// Clients may preview discounts; only server-side resolution is authoritative.

import { Coupon, FoodItem, Fresh365Subscription, Order, Product, ServiceOrder } from "../models.js";
import type { CouponRule } from "./pricing.js";

export const COUPON_SERVICES = ["Food", "Grocery", "Vegetables", "Mart", "Medicine", "Meat", "Bike Taxi", "Parcel", "Fresh365"] as const;
export type CouponService = (typeof COUPON_SERVICES)[number];

export const COUPON_TYPES = ["PERCENT", "FLAT", "FREE_DELIVERY", "FREE_ITEM", "FIXED_FARE", "FREE_SUBSCRIPTION"] as const;
export type CouponType = (typeof COUPON_TYPES)[number];

export const STORE_COUPON_SERVICES = new Set<CouponService>(["Grocery", "Vegetables", "Mart", "Medicine", "Meat"]);
export const RIDE_COUPON_SERVICES = new Set<CouponService>(["Bike Taxi", "Parcel"]);

export class CouponError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 409,
  ) {
    super(message);
    this.name = "CouponError";
  }
}

export type CouponDoc = {
  _id: unknown;
  code: string;
  title?: string;
  description?: string;
  service?: string;
  type: CouponType;
  value: number;
  minOrder: number;
  maxDiscount?: number | null;
  active?: boolean;
  firstOrderOnly?: boolean;
  maxDistanceKm?: number | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  targetRestaurantIds?: unknown[];
  targetFoodItemIds?: unknown[];
  targetProductIds?: unknown[];
  targetCustomerIds?: unknown[];
  triggerCategoryKeys?: string[];
  giftFoodItemIds?: unknown[];
  giftProductIds?: unknown[];
  giftLabel?: string;
  giftQuantity?: number;
  giftCategoryKey?: string;
  showOnHome?: boolean;
  tenantId?: string | null;
};

export type CartLineContext = {
  id: string;
  categoryKey?: string | null;
  lineTotal: number;
  restaurantId?: string | null;
};

export type EligibilityInput = {
  service: CouponService;
  userId?: string | null;
  subtotal: number;
  distanceKm?: number | null;
  restaurantId?: string | null;
  lines?: CartLineContext[];
};

export function couponServiceOf(doc: CouponDoc): CouponService {
  const service = String(doc.service || "Food");
  return (COUPON_SERVICES as readonly string[]).includes(service) ? (service as CouponService) : "Food";
}

export function isCouponInSchedule(doc: CouponDoc, now = new Date()): boolean {
  if (doc.startsAt && new Date(doc.startsAt).getTime() > now.getTime()) return false;
  if (doc.endsAt && new Date(doc.endsAt).getTime() < now.getTime()) return false;
  return true;
}

export async function loadActiveCoupon(code: string | null | undefined): Promise<CouponDoc> {
  if (!code || !String(code).trim()) throw new CouponError("INVALID_COUPON", "That coupon is not valid.");
  const c: any = await Coupon.findOne({ code: String(code).trim().toUpperCase(), active: true }).lean();
  if (!c) throw new CouponError("INVALID_COUPON", "That coupon is not valid.");
  if (!isCouponInSchedule(c)) throw new CouponError("COUPON_EXPIRED", "This offer is not available right now.");
  return c as CouponDoc;
}

async function hasPriorOrder(userId: string, service: CouponService): Promise<boolean> {
  if (service === "Food") {
    return Boolean(await Order.exists({ customerId: userId }));
  }
  if (RIDE_COUPON_SERVICES.has(service)) {
    return Boolean(await ServiceOrder.exists({ customerId: userId, service }));
  }
  if (service === "Fresh365") {
    return Boolean(await Fresh365Subscription.exists({ customerId: userId }));
  }
  return Boolean(await ServiceOrder.exists({ customerId: userId, service: { $in: [...STORE_COUPON_SERVICES] } }));
}

export function matchingLines(doc: CouponDoc, lines: CartLineContext[], restaurantId?: string | null): CartLineContext[] {
  const restaurantTargets = (doc.targetRestaurantIds ?? []).map(String);
  if (restaurantId && restaurantTargets.length && !restaurantTargets.includes(String(restaurantId))) {
    return [];
  }

  const foodTargets = new Set((doc.targetFoodItemIds ?? []).map(String));
  const productTargets = new Set((doc.targetProductIds ?? []).map(String));
  const categoryKeys = new Set((doc.triggerCategoryKeys ?? []).map((k) => String(k).trim()).filter(Boolean));

  const hasSkuTargets = foodTargets.size > 0 || productTargets.size > 0;
  const hasCategoryTargets = categoryKeys.size > 0;

  if (!hasSkuTargets && !hasCategoryTargets) {
    if (restaurantTargets.length && restaurantId) {
      return lines.filter((line) => !line.restaurantId || restaurantTargets.includes(String(line.restaurantId)));
    }
    return lines;
  }

  return lines.filter((line) => {
    if (hasSkuTargets && (foodTargets.has(line.id) || productTargets.has(line.id))) return true;
    if (hasCategoryTargets && line.categoryKey && categoryKeys.has(String(line.categoryKey))) return true;
    return false;
  });
}

export async function assertCouponEligible(doc: CouponDoc, input: EligibilityInput): Promise<{ eligibleLines: CartLineContext[]; eligibleSubtotal: number }> {
  const couponService = couponServiceOf(doc);
  if (couponService !== input.service) {
    throw new CouponError("COUPON_NOT_APPLICABLE", `This offer is for ${couponService}, not ${input.service}.`);
  }

  if (doc.firstOrderOnly) {
    if (!input.userId) throw new CouponError("COUPON_LOGIN_REQUIRED", "Sign in to use this first-order offer.");
    if (await hasPriorOrder(String(input.userId), couponService === "Food" || RIDE_COUPON_SERVICES.has(couponService) ? couponService : input.service)) {
      throw new CouponError("COUPON_NOT_APPLICABLE", "This offer is only for first-time users.");
    }
  }
  const targetedCustomers = (doc.targetCustomerIds ?? []).map(String);
  if (targetedCustomers.length && (!input.userId || !targetedCustomers.includes(String(input.userId)))) {
    throw new CouponError("COUPON_NOT_APPLICABLE", "This coupon is not assigned to this customer.");
  }

  if (doc.maxDistanceKm != null && Number.isFinite(Number(doc.maxDistanceKm))) {
    const distance = Number(input.distanceKm);
    if (!Number.isFinite(distance) || distance > Number(doc.maxDistanceKm)) {
      throw new CouponError("COUPON_NOT_APPLICABLE", `This offer applies only to trips up to ${doc.maxDistanceKm} km.`);
    }
  }

  const lines = input.lines ?? [];
  if (couponService === "Fresh365") {
    if (!(doc.type === "FREE_SUBSCRIPTION" || doc.type === "PERCENT" || doc.type === "FLAT")) throw new CouponError("COUPON_NOT_APPLICABLE", "This coupon cannot be used on a Fresh365 subscription.");
    if (Number(doc.minOrder || 0) > 0 && input.subtotal < Number(doc.minOrder)) throw new CouponError("COUPON_NOT_APPLICABLE", `This offer requires a plan value of at least ₹${doc.minOrder}.`);
    return { eligibleLines: [], eligibleSubtotal: input.subtotal };
  }
  const eligibleLines = RIDE_COUPON_SERVICES.has(couponService) ? lines : matchingLines(doc, lines, input.restaurantId);
  if (!RIDE_COUPON_SERVICES.has(couponService) && !eligibleLines.length) {
    throw new CouponError("COUPON_NOT_APPLICABLE", "Add an eligible item to use this offer.");
  }

  const eligibleSubtotal = eligibleLines.reduce((sum, line) => sum + Number(line.lineTotal || 0), 0);
  const subtotalForMin = RIDE_COUPON_SERVICES.has(couponService) ? input.subtotal : eligibleSubtotal;
  if (Number(doc.minOrder || 0) > 0 && subtotalForMin < Number(doc.minOrder)) {
    throw new CouponError("COUPON_NOT_APPLICABLE", `Add items worth at least ₹${doc.minOrder} to use this offer.`);
  }

  return { eligibleLines, eligibleSubtotal };
}

export function toCouponRule(doc: CouponDoc, eligibleSubtotal: number): CouponRule | null {
  if (doc.type === "FREE_ITEM" || doc.type === "FIXED_FARE" || doc.type === "FREE_SUBSCRIPTION") return null;
  return {
    code: doc.code,
    type: doc.type as CouponRule["type"],
    value: Number(doc.value) || 0,
    minOrder: Number(doc.minOrder) || 0,
    maxDiscount: doc.maxDiscount ?? null,
    eligibleSubtotal,
  };
}

export function computeAmountDiscount(doc: CouponDoc, base: number): number {
  if (doc.type === "FLAT") return Math.min(Number(doc.value) || 0, base);
  if (doc.type === "PERCENT") {
    const raw = (base * (Number(doc.value) || 0)) / 100;
    return Math.round(doc.maxDiscount != null ? Math.min(raw, Number(doc.maxDiscount)) : raw);
  }
  return 0;
}

export function applyRideCouponFare(doc: CouponDoc, regularTotal: number): { total: number; discount: number; label: string } {
  if (doc.type === "FIXED_FARE") {
    const fixed = Math.round(Number(doc.value) || 0);
    const total = Math.min(regularTotal, fixed);
    return { total, discount: Math.max(0, regularTotal - total), label: `${doc.code}: ₹${total} fare` };
  }
  if (doc.type === "FLAT") {
    const discount = Math.min(Number(doc.value) || 0, regularTotal);
    return { total: Math.max(0, regularTotal - discount), discount, label: `${doc.code}: ₹${discount} off` };
  }
  if (doc.type === "PERCENT") {
    const raw = (regularTotal * (Number(doc.value) || 0)) / 100;
    const discount = Math.round(doc.maxDiscount != null ? Math.min(raw, Number(doc.maxDiscount)) : raw);
    return { total: Math.max(0, regularTotal - discount), discount, label: `${doc.code}: ${doc.value}% off` };
  }
  throw new CouponError("COUPON_NOT_APPLICABLE", "This coupon cannot be used on rides.");
}

export type FreeGiftLine = {
  foodItemId?: unknown | null;
  productId?: unknown | null;
  name: string;
  imageUrl?: string | null;
  veg?: boolean;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  isFreeGift: true;
  service?: string;
  variant?: unknown;
  addons?: unknown[];
};

export async function resolveFoodGiftLines(doc: CouponDoc, restaurantId: string): Promise<FreeGiftLine[]> {
  if (doc.type !== "FREE_ITEM") return [];
  const qty = Math.max(1, Math.floor(Number(doc.giftQuantity) || 1));
  const gifts: FreeGiftLine[] = [];
  const giftIds = (doc.giftFoodItemIds ?? []).map(String).filter(Boolean);

  if (giftIds.length) {
    const items: any[] = await FoodItem.find({ _id: { $in: giftIds }, restaurantId, available: true }).lean();
    for (const item of items) {
      const hasRequiredAddons = (item.addonGroups ?? []).some((group: any) => group.required);
      if (hasRequiredAddons) continue;
      gifts.push({
        foodItemId: item._id,
        name: item.name,
        imageUrl: item.imageUrl ?? null,
        veg: item.veg,
        quantity: qty,
        unitPrice: 0,
        lineTotal: 0,
        variant: null,
        addons: [],
        isFreeGift: true,
      });
    }
    if (gifts.length) return gifts;
  }

  const label = String(doc.giftLabel || "").trim() || "Free gift";
  const categoryKey = String(doc.giftCategoryKey || "").trim();
  if (categoryKey) {
    const item: any = await FoodItem.findOne({ restaurantId, available: true, categoryKey }).lean();
    if (item) {
      const hasRequiredAddons = (item.addonGroups ?? []).some((group: any) => group.required);
      if (!hasRequiredAddons) {
        return [{
          foodItemId: item._id,
          name: item.name,
          imageUrl: item.imageUrl ?? null,
          veg: item.veg,
          quantity: qty,
          unitPrice: 0,
          lineTotal: 0,
          variant: null,
          addons: [],
          isFreeGift: true,
        }];
      }
    }
  }

  return [{
    foodItemId: null,
    name: label,
    imageUrl: null,
    veg: true,
    quantity: qty,
    unitPrice: 0,
    lineTotal: 0,
    variant: null,
    addons: [],
    isFreeGift: true,
  }];
}

export async function resolveStoreGiftLines(doc: CouponDoc, service: string): Promise<FreeGiftLine[]> {
  if (doc.type !== "FREE_ITEM") return [];
  const qty = Math.max(1, Math.floor(Number(doc.giftQuantity) || 1));
  const giftIds = (doc.giftProductIds ?? []).map(String).filter(Boolean);

  if (giftIds.length) {
    const products: any[] = await Product.find({ _id: { $in: giftIds }, stock: { $gte: qty } }).lean();
    return products.map((product) => ({
      productId: product._id,
      name: product.name,
      imageUrl: product.imageUrl ?? null,
      quantity: qty,
      unitPrice: 0,
      lineTotal: 0,
      isFreeGift: true,
      service: product.service,
    }));
  }

  const categoryKey = String(doc.giftCategoryKey || "").trim();
  if (categoryKey) {
    const product: any = await Product.findOne({
      service: STORE_COUPON_SERVICES.has(service as CouponService) ? service : { $in: [...STORE_COUPON_SERVICES] },
      category: categoryKey,
      stock: { $gte: qty },
    }).lean();
    if (product) {
      return [{
        productId: product._id,
        name: product.name,
        imageUrl: product.imageUrl ?? null,
        quantity: qty,
        unitPrice: 0,
        lineTotal: 0,
        isFreeGift: true,
        service: product.service,
      }];
    }
  }

  const label = String(doc.giftLabel || "").trim();
  if (!label) throw new CouponError("COUPON_NOT_APPLICABLE", "This free-item offer has no gift configured.");
  return [{
    productId: null,
    name: label,
    imageUrl: null,
    quantity: qty,
    unitPrice: 0,
    lineTotal: 0,
    isFreeGift: true,
    service,
  }];
}

export function publicCouponDTO(c: any) {
  return {
    code: c.code,
    title: c.title,
    description: c.description ?? "",
    service: couponServiceOf(c),
    type: c.type,
    value: c.value,
    minOrder: c.minOrder,
    maxDiscount: c.maxDiscount ?? null,
    firstOrderOnly: Boolean(c.firstOrderOnly),
    maxDistanceKm: c.maxDistanceKm ?? null,
    startsAt: c.startsAt ?? null,
    endsAt: c.endsAt ?? null,
    targetRestaurantIds: (c.targetRestaurantIds ?? []).map(String),
    targetFoodItemIds: (c.targetFoodItemIds ?? []).map(String),
    targetProductIds: (c.targetProductIds ?? []).map(String),
    triggerCategoryKeys: c.triggerCategoryKeys ?? [],
    giftFoodItemIds: (c.giftFoodItemIds ?? []).map(String),
    giftProductIds: (c.giftProductIds ?? []).map(String),
    giftLabel: c.giftLabel ?? "",
    giftQuantity: c.giftQuantity ?? 1,
    giftCategoryKey: c.giftCategoryKey ?? "",
    showOnHome: c.showOnHome !== false,
  };
}
