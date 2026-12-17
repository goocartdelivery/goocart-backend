import mongoose from "mongoose";
import { ComboOffer, Product } from "../models.js";

export type ComboOfferItemInput = {
  productId: string;
  price: number;
  quantity: number;
  unit?: string;
  variantKey?: string;
};

export function isComboOfferOpen(offer: {
  active?: boolean;
  endsAt?: Date | string | null;
}): boolean {
  if (!offer.active) return false;
  if (offer.endsAt && new Date(offer.endsAt).getTime() <= Date.now()) return false;
  return true;
}

function toObjectId(id: unknown): mongoose.Types.ObjectId | null {
  try {
    return new mongoose.Types.ObjectId(String(id));
  } catch {
    return null;
  }
}

export function parseComboOfferItems(raw: unknown): ComboOfferItemInput[] | { error: string } {
  if (!Array.isArray(raw) || !raw.length) {
    return { error: "Select at least one vegetable for this combo." };
  }
  const seen = new Set<string>();
  const items: ComboOfferItemInput[] = [];
  for (const entry of raw) {
    const productId = String(entry?.productId ?? "").trim();
    if (!productId || !toObjectId(productId)) return { error: "One or more product ids are invalid." };
    if (seen.has(productId)) return { error: "Each vegetable can only appear once in a combo." };
    seen.add(productId);
    const price = Number(entry?.price);
    const quantity = Math.floor(Number(entry?.quantity));
    if (!Number.isFinite(price) || price < 0) return { error: "Enter a valid price for every combo item." };
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
      return { error: "Combo item quantity must be between 1 and 20." };
    }
    items.push({
      productId,
      price: Math.round(price * 100) / 100,
      quantity,
      unit: String(entry?.unit ?? "").trim(),
      variantKey: String(entry?.variantKey ?? "").trim(),
    });
  }
  return items;
}

export function parseComboMaxItems(raw: unknown, poolSize: number): number | { error: string } {
  const maxItems = Math.floor(Number(raw));
  if (!Number.isInteger(maxItems) || maxItems < 1) {
    return { error: "Enter how many items the customer must pick (N)." };
  }
  if (maxItems > poolSize) {
    return { error: `N cannot be greater than the number of selected vegetables (${poolSize}).` };
  }
  if (maxItems > 50) return { error: "N cannot be more than 50." };
  return maxItems;
}

export function parseComboPrice(raw: unknown): number | { error: string } {
  const comboPrice = Number(raw);
  if (!Number.isFinite(comboPrice) || comboPrice <= 0) {
    return { error: "Enter a valid combo price greater than 0." };
  }
  return Math.round(comboPrice);
}

export async function assertVegetableProducts(productIds: string[]): Promise<string | null> {
  const ids = productIds.map(toObjectId).filter(Boolean) as mongoose.Types.ObjectId[];
  if (ids.length !== productIds.length) return "One or more product ids are invalid.";
  const found = await Product.find({ _id: { $in: ids }, service: "Vegetables" }, { _id: 1 }).lean();
  if (found.length !== ids.length) {
    return "Every combo item must be an existing Vegetables product.";
  }
  return null;
}

export function comboOfferDTO(offer: any, productsById?: Map<string, any>) {
  const endsAt = offer.endsAt ? new Date(offer.endsAt).toISOString() : null;
  const open = isComboOfferOpen(offer);
  return {
    id: String(offer._id),
    service: offer.service ?? "Vegetables",
    title: offer.title ?? "Combo Offer",
    subtitle: offer.subtitle ?? "",
    imageUrl: offer.imageUrl ?? null,
    comboPrice: Number(offer.comboPrice ?? 0),
    maxItems: Number(offer.maxItems ?? 0),
    items: (offer.items ?? []).map((item: any) => {
      const productId = String(item.productId);
      const product = productsById?.get(productId);
      return {
        productId,
        price: Number(item.price ?? 0),
        quantity: Number(item.quantity ?? 1),
        unit: item.unit || product?.unit || "",
        variantKey: item.variantKey || "",
        name: product?.name ?? "",
        description: product?.description ?? "",
        imageUrl: product?.imageUrl ?? null,
        stock: Number(product?.stock ?? 0),
        vendorId: product ? String(product.vendorId) : "",
        vendorName: product?.vendorName ?? "",
        category: product?.category ?? "",
        mrp: product?.mrp ?? null,
        variants: (product?.variants ?? []).map((v: any) => ({
          key: v.key,
          name: v.name,
          unit: v.unit ?? "",
          price: Number(v.price),
        })),
        prescriptionRequired: Boolean(product?.prescriptionRequired ?? false),
        rating: Number(product?.rating ?? 0),
        eta: product?.eta ?? "30–45 min",
      };
    }),
    active: Boolean(offer.active),
    sortOrder: Number(offer.sortOrder ?? 0),
    endsAt,
    offerOpen: open,
  };
}

export async function loadProductsForComboItems(items: { productId: unknown }[]) {
  const ids = items.map((item) => toObjectId(item.productId)).filter(Boolean) as mongoose.Types.ObjectId[];
  if (!ids.length) return new Map<string, any>();
  const rows = await Product.find({ _id: { $in: ids } }).lean();
  return new Map(rows.map((p: any) => [String(p._id), p]));
}

export async function loadComboOfferForCheckout(comboOfferId: string) {
  try {
    const offer: any = await ComboOffer.findById(comboOfferId).lean();
    if (!offer || !isComboOfferOpen(offer)) return null;
    return offer;
  } catch {
    return null;
  }
}

/**
 * Fixed-price Pick-N discount: customer must select exactly `maxItems`
 * distinct products from the offer pool; each line qty must match the
 * admin-configured quantity for that product.
 */
export function applyComboOfferDeal(
  offer: { comboPrice?: number; maxItems?: number; items?: { productId: unknown; price?: number; quantity?: number }[] },
  lines: { productId: string; unitPrice: number; quantity: number; lineTotal: number }[],
  selectedProductIds: string[],
): { discount: number; label: string } {
  const maxItems = Number(offer.maxItems ?? 0);
  const comboPrice = Math.round(Number(offer.comboPrice ?? 0));
  const pool = new Map(
    (offer.items ?? []).map((item) => [
      String(item.productId),
      { price: Number(item.price ?? 0), quantity: Math.max(1, Math.floor(Number(item.quantity ?? 1))) },
    ]),
  );
  const selected = [...new Set(selectedProductIds.map(String).filter((id) => pool.has(id)))];
  if (!maxItems || selected.length !== maxItems || comboPrice <= 0) {
    return { discount: 0, label: "" };
  }

  let gross = 0;
  for (const productId of selected) {
    const cfg = pool.get(productId)!;
    const line = lines.find((l) => String(l.productId) === productId);
    if (!line || line.quantity !== cfg.quantity) {
      return { discount: 0, label: "" };
    }
    gross += Math.round(cfg.price * cfg.quantity);
  }

  const discount = Math.max(0, gross - comboPrice);
  return {
    discount,
    label: `Pick ${maxItems} for ₹${comboPrice}`,
  };
}
