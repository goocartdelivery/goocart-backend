import { Router } from "express";
import crypto from "node:crypto";
import { AuditLog, Banner, CatalogCategory, ComboOffer, Order, OrderRating, PricingRule, Product, Restaurant, Reservation, ServiceConfig, ServiceOrder, Setting, SupportTicket, User, nextSequence } from "../models.js";
import { requireAuth, type AuthedRequest } from "../lib/auth.js";
import { ok, fail } from "../lib/http.js";
import { haversineKm, isValidCoordinate } from "../lib/geo.js";
import { geocodeAddress } from "../lib/geocode.js";
import { autocompletePlaces, drivingDistanceKm, getDirections, getPlaceDetails } from "../lib/googlePlaces.js";
import { getOSRMDirections } from "../lib/osrm.js";
import { getPricingSnapshot, getPricingSnapshotForVendor, getServicePricing, isServiceEnabled } from "../lib/pricingSettings.js";
import { calculateDistanceDeliveryFee } from "../lib/pricing.js";
import {
  applyRideCouponFare,
  assertCouponEligible,
  computeAmountDiscount,
  CouponError,
  loadActiveCoupon,
  resolveStoreGiftLines,
  STORE_COUPON_SERVICES,
} from "../lib/coupons.js";
import { branchAccepts } from "../lib/branchSchedule.js";
import { reserveLines, consumeReservations, releaseReservations, type ReserveResult } from "../lib/inventory.js";
import { applyBannerDeal, isBannerOfferOpen, loadBannerForCheckout, recordBannerClaim } from "../lib/bannerOffers.js";
import {
  applyComboOfferDeal,
  comboOfferDTO,
  isComboOfferOpen,
  loadComboOfferForCheckout,
  loadProductsForComboItems,
} from "../lib/comboOffers.js";
import { getPartnerRatingSummaries } from "../lib/ratings.js";
import { CustomerLocationError, customerBranchScopeFilter, withCustomerLocationScope } from "../lib/customerLocationScope.js";
import { validServiceRadiusKm } from "../lib/serviceability.js";
import { customerLocationFromQuery } from "./catalog.js";
import { currentTenantScope, runWithTenantScope, type TenantRequestScope } from "../lib/tenantContext.js";
import { resolveNearestCustomerBranch } from "../lib/customerLocationScope.js";
import { notifyNearbyPartnersServiceJob } from "../lib/delivery.js";
import { notifyUser } from "../lib/push.js";
import { completeRazorpayIntent, createRazorpayPaymentIntent, findCompletedRazorpayIntent, findRazorpayIntent, findRazorpayIntentByKey, paymentIdempotencyKey, PAYMENT_RESERVATION_TTL_MS, RazorpayError, refundRazorpayPayment, verifyRazorpayPayment } from "../lib/razorpay.js";

export const customerRouter = Router();

const SUPPORT_REASONS = new Set(["Order delayed", "Missing item", "Wrong item", "Food quality issue", "Payment issue", "Delivery partner issue", "Refund issue", "Other"]);

async function activeBannerProductIdsForService(service: string): Promise<unknown[]> {
  const scope = customerBranchScopeFilter();
  const offers = await Banner.find(
    { ...scope, service: service.toUpperCase(), active: true, linkType: "PRODUCTS" },
    { active: 1, productIds: 1, maxCustomers: 1, claimsCount: 1, endsAt: 1 },
  ).lean();
  return offers.filter((banner: any) => isBannerOfferOpen(banner)).flatMap((banner: any) => banner.productIds ?? []);
}

async function activeScopedVendorIds(scope: { tenantId: string; branchId: { $in: string[] } }): Promise<unknown[]> {
  const rows = await User.find({ ...scope, status: "ACTIVE", role: { $in: ["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"] } }, { _id: 1 }).lean();
  return rows.map((row: any) => row._id);
}

// Addresses are looked up fresh from the user document (never trusted from
// the request) so a customer can only ever read or edit their own.
const addressDTO = (a: any) => ({
  id: String(a._id),
  label: a.label,
  house: a.house,
  street: a.street,
  landmark: a.landmark,
  area: a.area,
  city: a.city,
  pincode: a.pincode,
  latitude: a.latitude,
  longitude: a.longitude,
  contactName: a.contactName,
  contactPhone: a.contactPhone,
  isDefault: a.isDefault,
});

customerRouter.get("/addresses", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const user = await User.findById(req.user!._id, { addresses: 1 }).lean();
    res.json(ok({ addresses: (user?.addresses ?? []).map(addressDTO) }));
  } catch (e) {
    res.status(500).json(fail("ADDRESSES_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load your addresses"));
  }
});

const MAX_CUSTOMER_ADDRESSES = 4;

customerRouter.post("/addresses", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    // Latitude/longitude are mandatory: they drive delivery-partner
    // assignment and live tracking, so an address without them is useless
    // for anything but display.
    if (!isValidCoordinate(body.latitude, body.longitude)) {
      return res.status(400).json(fail("INVALID_LOCATION", "Use current location or search for an address so we can pin its exact location."));
    }
    const label = String(body.label ?? "Other").trim().slice(0, 40) || "Other";
    if (label.toLowerCase() === "current location") {
      return res.status(400).json(fail("INVALID_LABEL", "Give this place a name like Home, Work, or Other."));
    }

    const user = await User.findById(req.user!._id);
    if (!user) return res.status(404).json(fail("USER_NOT_FOUND", "Account not found"));

    if (user.addresses.length >= MAX_CUSTOMER_ADDRESSES) {
      return res.status(409).json(fail("ADDRESS_LIMIT", `You can save up to ${MAX_CUSTOMER_ADDRESSES} places. Remove one first.`));
    }

    const makeDefault = Boolean(body.isDefault) || user.addresses.length === 0;
    if (makeDefault) user.addresses.forEach((a: any) => (a.isDefault = false));

    user.addresses.push({
      label,
      house: body.house ?? "",
      street: body.street ?? "",
      landmark: body.landmark ?? "",
      area: body.area ?? "",
      city: body.city ?? "",
      pincode: body.pincode ?? "",
      latitude: body.latitude,
      longitude: body.longitude,
      contactName: body.contactName ?? user.name,
      contactPhone: body.contactPhone ?? user.phone ?? "",
      isDefault: makeDefault,
    } as any);
    await user.save();

    res.json(ok({ address: addressDTO(user.addresses[user.addresses.length - 1]) }, "Address added"));
  } catch (e) {
    res.status(500).json(fail("ADDRESS_CREATE_FAILED", e instanceof Error ? e.message : "Could not add this address"));
  }
});

customerRouter.patch("/addresses/:id", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const user = await User.findById(req.user!._id);
    if (!user) return res.status(404).json(fail("USER_NOT_FOUND", "Account not found"));

    const address = (user.addresses as any).id(req.params.id);
    if (!address) return res.status(404).json(fail("ADDRESS_NOT_FOUND", "Address not found"));

    const body = req.body ?? {};
    if (body.latitude !== undefined || body.longitude !== undefined) {
      const lat = body.latitude ?? address.latitude;
      const lng = body.longitude ?? address.longitude;
      if (!isValidCoordinate(lat, lng)) return res.status(400).json(fail("INVALID_LOCATION", "That location isn't valid."));
      address.latitude = lat;
      address.longitude = lng;
    }
    if (body.label !== undefined) {
      const label = String(body.label).trim().slice(0, 40) || "Other";
      if (label.toLowerCase() === "current location") {
        return res.status(400).json(fail("INVALID_LABEL", "Give this place a name like Home, Work, or Other."));
      }
      address.label = label;
    }
    for (const field of ["house", "street", "landmark", "area", "city", "pincode", "contactName", "contactPhone"]) {
      if (body[field] !== undefined) (address as any)[field] = body[field];
    }
    if (body.isDefault === true) {
      user.addresses.forEach((a: any) => (a.isDefault = String(a._id) === String(address._id)));
    }

    await user.save();
    res.json(ok({ address: addressDTO(address) }, "Address updated"));
  } catch (e) {
    res.status(500).json(fail("ADDRESS_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update this address"));
  }
});

customerRouter.delete("/addresses/:id", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const user = await User.findById(req.user!._id);
    if (!user) return res.status(404).json(fail("USER_NOT_FOUND", "Account not found"));

    const address = (user.addresses as any).id(req.params.id);
    if (!address) return res.status(404).json(fail("ADDRESS_NOT_FOUND", "Address not found"));

    const wasDefault = address.isDefault;
    address.deleteOne();
    if (wasDefault && user.addresses.length) user.addresses[0].isDefault = true;

    await user.save();
    res.json(ok(null, "Address removed"));
  } catch (e) {
    res.status(500).json(fail("ADDRESS_DELETE_FAILED", e instanceof Error ? e.message : "Could not remove this address"));
  }
});

customerRouter.post("/ratings", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const order: any = await Order.findOne({ _id: body.orderId, customerId: req.user!._id }).lean().catch(() => null);
    if (!order) return res.status(404).json(fail("ORDER_NOT_FOUND", "Order not found"));
    if (order.status !== "DELIVERED") return res.status(409).json(fail("ORDER_NOT_DELIVERED", "You can rate an order only after it is delivered."));

    const foodStars = Math.floor(Number(body.foodStars));
    const restaurantStars = Math.floor(Number(body.restaurantStars));
    const deliveryPartnerStars = Math.floor(Number(body.deliveryPartnerStars) || 0);
    if (![foodStars, restaurantStars].every((n) => Number.isInteger(n) && n >= 1 && n <= 5) || deliveryPartnerStars < 0 || deliveryPartnerStars > 5) {
      return res.status(400).json(fail("INVALID_RATING", "Ratings must be between 1 and 5 stars."));
    }

    const priorPartnerFeedback = order.partnerId ? await OrderRating.exists({ orderId: order._id, customerId: req.user!._id, deliveryPartnerStars: { $gte: 1 } }) : null;
    const rating: any = await OrderRating.findOneAndUpdate(
      { orderId: order._id, customerId: req.user!._id },
      {
        $set: {
          restaurantId: order.restaurantId,
          partnerId: order.partnerId ?? null,
          foodStars,
          restaurantStars,
          deliveryPartnerStars,
          comment: String(body.comment ?? "").trim().slice(0, 1000),
        },
      },
      { upsert: true, new: true },
    );

    const stats = await OrderRating.aggregate([
      { $match: { restaurantId: order.restaurantId } },
      {
        $group: {
          _id: "$restaurantId",
          rating: { $avg: "$restaurantStars" },
          ratingCount: { $sum: 1 },
          foodRating: { $avg: "$foodStars" },
          foodRatingCount: { $sum: 1 },
        },
      },
    ]);
    if (stats[0]) {
      await Restaurant.updateOne({ _id: order.restaurantId }, { $set: {
        rating: Math.round(stats[0].rating * 10) / 10,
        ratingCount: stats[0].ratingCount,
        foodRating: Math.round(stats[0].foodRating * 10) / 10,
        foodRatingCount: stats[0].foodRatingCount,
      } });
    }

    let partnerRatingSummary: { rating: number; ratingCount: number } | null = null;
    if (order.partnerId) {
      const partnerStats = await OrderRating.aggregate([
        { $match: { partnerId: order.partnerId, deliveryPartnerStars: { $gte: 1 } } },
        { $group: { _id: "$partnerId", rating: { $avg: "$deliveryPartnerStars" }, ratingCount: { $sum: 1 } } },
      ]);
      if (partnerStats[0]) {
        partnerRatingSummary = {
          rating: Math.round(partnerStats[0].rating * 10) / 10,
          ratingCount: partnerStats[0].ratingCount,
        };
        await User.updateOne(
          { _id: order.partnerId },
          { $set: { partnerRating: partnerRatingSummary.rating, partnerRatingCount: partnerRatingSummary.ratingCount } },
        );
      } else {
        partnerRatingSummary = { rating: 0, ratingCount: 0 };
        await User.updateOne({ _id: order.partnerId }, { $set: { partnerRating: 0, partnerRatingCount: 0 } });
      }
      if (!priorPartnerFeedback && deliveryPartnerStars >= 1) void notifyUser(order.partnerId, "New delivery feedback", "A customer rated your completed delivery.", { type: "DELIVERY_RATING_RECEIVED" }, "PARTNER");
    }

    res.json(
      ok(
        {
          rating: {
            orderId: String(rating.orderId),
            foodStars: rating.foodStars,
            restaurantStars: rating.restaurantStars,
            deliveryPartnerStars: rating.deliveryPartnerStars,
            comment: rating.comment || undefined,
            createdAt: rating.createdAt,
            restaurantAverage: Math.round(stats[0].rating * 10) / 10,
            restaurantRatingCount: stats[0].ratingCount,
            foodAverage: Math.round(stats[0].foodRating * 10) / 10,
            foodRatingCount: stats[0].foodRatingCount,
            partnerAverage: partnerRatingSummary?.ratingCount ? partnerRatingSummary.rating : null,
            partnerRatingCount: partnerRatingSummary?.ratingCount ?? 0,
          },
        },
        "Rating saved",
      ),
    );
  } catch (e) {
    res.status(500).json(fail("RATING_FAILED", e instanceof Error ? e.message : "Could not save rating"));
  }
});

customerRouter.get("/ratings", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const ratings = await OrderRating.find({ customerId: req.user!._id }).sort({ createdAt: -1 }).lean();
    res.json(
      ok({
        ratings: ratings.map((r: any) => ({
          orderId: String(r.orderId),
          foodStars: r.foodStars,
          restaurantStars: r.restaurantStars,
          deliveryPartnerStars: r.deliveryPartnerStars,
          comment: r.comment || undefined,
          createdAt: r.createdAt,
        })),
      }),
    );
  } catch (e) {
    res.status(500).json(fail("RATINGS_UNAVAILABLE", e instanceof Error ? e.message : "Could not load ratings"));
  }
});

customerRouter.post("/support-tickets", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const reason = String(req.body?.reason ?? "");
    if (!SUPPORT_REASONS.has(reason)) return res.status(400).json(fail("INVALID_SUPPORT_REASON", "Choose a valid support reason."));

    let orderId = null;
    if (req.body?.orderId) {
      const order = await Order.findOne({ _id: req.body.orderId, customerId: req.user!._id }, { _id: 1 }).lean().catch(() => null);
      if (!order) return res.status(404).json(fail("ORDER_NOT_FOUND", "Order not found"));
      orderId = order._id;
    }

    const seq = await nextSequence("supportTicketNumber");
    const ticketNumber = `SUP-${new Date().getFullYear()}-${String(seq).padStart(6, "0")}`;
    const message = String(req.body?.details ?? req.body?.message ?? "").trim().slice(0, 2000);
    const ticket: any = await SupportTicket.create({
      ticketNumber,
      customerId: req.user!._id,
      orderId,
      category: reason,
      subject: reason,
      message,
    });
    await AuditLog.create({ actorId: req.user!._id, actorRole: req.user!.role, action: "support_ticket.create", entityType: "support_ticket", entityId: String(ticket._id), after: { ticketNumber, category: reason } });
    res.json(ok({ ticket: { id: ticket.ticketNumber, orderId: ticket.orderId ? String(ticket.orderId) : null, reason: ticket.category, details: ticket.message || undefined, status: ticket.status, createdAt: ticket.createdAt } }, "Support ticket created"));
  } catch (e) {
    res.status(500).json(fail("SUPPORT_TICKET_FAILED", e instanceof Error ? e.message : "Could not create support ticket"));
  }
});

// --- Grocery, vegetables, mart, bike taxi and parcel ---------------------

const SERVICE_NAMES: Record<string, string> = {
  FOOD: "Food",
  GROCERY: "Grocery",
  VEGETABLES: "Vegetables",
  MART: "Mart",
  MEDICINE: "Medicine",
  MEAT: "Meat",
  BIKE_TAXI: "Bike Taxi",
  PARCEL: "Parcel",
};

// partnerMap is an optional batched lookup (one query for every distinct
// partner across the whole result set, not one per order) so the customer
// can see who's on their ride/delivery — photo, vehicle, rating — the same
// way food-order tracking already does.
const serviceOrderDTO = (o: any, partnerMap?: Map<string, any>) => {
  const partnerExtra = o.partnerId ? partnerMap?.get(String(o.partnerId)) : null;
  const trackingActive = !["DELIVERED", "RETURNED", "COMPLETED", "CANCELLED", "CANCELED", "REJECTED", "FAILED", "EXPIRED"].includes(String(o.status ?? "").toUpperCase());
  return {
    id: String(o._id), reference: o.reference, service: o.service, vendorName: o.vendorName, status: o.status,
    total: o.total, details: o.details ?? {}, paymentMethod: o.paymentMethod ?? "COD", paymentStatus: o.paymentStatus ?? "NOT_APPLICABLE",
    partner: o.partnerId
      ? {
          id: String(o.partnerId), name: o.partnerName ?? null,
          photoUrl: partnerExtra?.photoUrl ?? null,
          vehicleType: partnerExtra?.vehicleType ?? null,
          vehicleNumber: partnerExtra?.vehicleNumber ?? null,
          partnerRating: partnerExtra?.partnerRating ?? null,
          partnerRatingCount: partnerExtra?.partnerRatingCount ?? 0,
          latitude: trackingActive && isValidCoordinate(partnerExtra?.currentLatitude, partnerExtra?.currentLongitude) ? partnerExtra.currentLatitude : null,
          longitude: trackingActive && isValidCoordinate(partnerExtra?.currentLatitude, partnerExtra?.currentLongitude) ? partnerExtra.currentLongitude : null,
          locationUpdatedAt: trackingActive ? partnerExtra?.locationUpdatedAt ?? null : null,
        }
      : null,
    createdAt: o.createdAt, updatedAt: o.updatedAt,
  };
};

customerRouter.get("/services", async (_req, res) => {
  try {
    const [configs, pricing] = await Promise.all([ServiceConfig.find().lean(), PricingRule.find().lean()]);
    const pricingRows = await Promise.all((pricing as any[]).map(async (row) => ({ ...row, ...(await getServicePricing(row._id) ?? {}) })));
    const configuredFareServices = new Set(
      (await Promise.all(["Bike Taxi", "Parcel"].map(async (name) => (await getServicePricing(name)) ? name : null))).filter(Boolean),
    );
    const services = await Promise.all(Object.entries(SERVICE_NAMES).map(async ([key, name]) => {
      const platformEnabled = (configs as any[]).find((row) => row._id === name)?.enabled !== false;
      const fareConfigured = !["Bike Taxi", "Parcel"].includes(name) || configuredFareServices.has(name);
      return { key, name, enabled: fareConfigured && await isServiceEnabled(name, platformEnabled), pricingConfigured: fareConfigured };
    }));
    res.json(ok({
      services,
      pricing: pricingRows.map((row) => ({ service: row._id, baseFare: row.baseFare, perKm: row.perKm, platformFee: row.platformFee, partnerPayoutPercent: row.partnerPayoutPercent ?? 80, ...(row._id === "Bike Taxi" ? { firstRidePromoEnabled: row.firstRidePromoEnabled !== false, firstRidePromoTotal: row.firstRidePromoTotal ?? 9, firstRidePromoMaxKm: row.firstRidePromoMaxKm ?? 3 } : {}) })),
    }));
  } catch (e) {
    res.status(500).json(fail("SERVICES_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load services"));
  }
});

// Distance is always computed here, server-side, never trusted as a raw
// number from the client — so the fare a rider previews is the fare they're
// charged, and a client can't shortchange the partner payout by sending a
// smaller distance than the real trip. When the customer picked pickup/drop
// on the map (the normal path — see location-picker.tsx), the client already
// has exact coordinates and passes them directly, so this skips re-geocoding
// free text through Nominatim entirely — which is also what makes this
// reliable for addresses Nominatim's text search can't resolve on its own.
type GeocodedTrip = { distanceKm: number; pickup: { latitude: number; longitude: number }; drop: { latitude: number; longitude: number } };

async function geocodeTrip(
  pickup: string,
  drop: string,
  pickupCoords?: { latitude: number; longitude: number } | null,
  dropCoords?: { latitude: number; longitude: number } | null,
): Promise<GeocodedTrip | null> {
  const [pickupPoint, dropPoint] = await Promise.all([
    pickupCoords ?? geocodeAddress(pickup),
    dropCoords ?? geocodeAddress(drop),
  ]);
  if (!pickupPoint || !dropPoint) return null;
  // Real driving distance when Google's Distance Matrix is configured
  // (GOOGLE_PLACES_API_KEY — see googlePlaces.ts); a 35% padding over
  // straight-line distance approximates it otherwise, same as before.
  const googleKm = await drivingDistanceKm(pickupPoint, dropPoint);
  const roadKm = googleKm ?? Math.round(haversineKm(pickupPoint, dropPoint) * 1.35 * 10) / 10;
  const distanceKm = Math.min(50, Math.max(1, roadKm));
  return { distanceKm, pickup: pickupPoint, drop: dropPoint };
}

function coordsFromQuery(req: import("express").Request, prefix: "pickup" | "drop"): { latitude: number; longitude: number } | null {
  const latitude = Number(req.query[`${prefix}Lat`]);
  const longitude = Number(req.query[`${prefix}Lng`]);
  return isValidCoordinate(latitude, longitude) ? { latitude, longitude } : null;
}

customerRouter.get("/services/fare-preview", async (req: AuthedRequest, res) => {
  try {
    const service = SERVICE_NAMES[String(req.query.service ?? "").toUpperCase()];
    if (!["Bike Taxi", "Parcel"].includes(service)) return res.status(400).json(fail("INVALID_SERVICE", "Choose Bike Taxi or Parcel."));
    const pickup = String(req.query.pickup ?? "").trim();
    const drop = String(req.query.drop ?? "").trim();
    if (pickup.length < 3 || drop.length < 3) return res.status(400).json(fail("INVALID_LOCATION", "Enter a pickup and drop address."));

    const trip = await geocodeTrip(pickup, drop, coordsFromQuery(req, "pickup"), coordsFromQuery(req, "drop"));
    if (!trip) return res.status(400).json(fail("GEOCODE_FAILED", "Couldn't locate one of these addresses. Try being more specific."));
    const { distanceKm } = trip;

    if (!await isServiceEnabled(service)) return res.status(409).json(fail("SERVICE_UNAVAILABLE", `${service} is temporarily unavailable.`));
    const rule: any = await getServicePricing(service);
    if (!rule) return res.status(409).json(fail("PRICING_UNAVAILABLE", `${service} pricing has not been configured by admin.`));
    const fare = Math.round(rule.baseFare + rule.perKm * distanceKm);
    const regularTotal = Math.round(fare + rule.platformFee);
    const couponCode = String(req.query.couponCode ?? "").trim();

    if (couponCode) {
      try {
        const doc = await loadActiveCoupon(couponCode);
        await assertCouponEligible(doc, {
          service: service as "Bike Taxi" | "Parcel",
          userId: req.user ? String(req.user._id) : null,
          subtotal: regularTotal,
          distanceKm,
        });
        const applied = applyRideCouponFare(doc, regularTotal);
        return res.json(ok({
          distanceKm, baseFare: rule.baseFare, perKm: rule.perKm, platformFee: rule.platformFee, fare, regularTotal,
          total: applied.total,
          couponCode: doc.code,
          coupon: { applied: true, discount: applied.discount, label: applied.label, type: doc.type },
          firstRidePromo: { eligible: false, applied: false, total: null, maxDistanceKm: null, discount: 0, label: null },
        }));
      } catch (error) {
        if (error instanceof CouponError) return res.status(error.status).json(fail(error.code, error.message));
        throw error;
      }
    }

    const promoMaxKm = Number(rule.firstRidePromoMaxKm ?? 3);
    const promoTotal = Number(rule.firstRidePromoTotal ?? 9);
    const hasPreviousRide = req.user ? Boolean(await ServiceOrder.exists({ customerId: req.user._id, service: "Bike Taxi" })) : true;
    const firstRidePromoApplied = service === "Bike Taxi" && rule.firstRidePromoEnabled !== false && Boolean(req.user) && !hasPreviousRide && distanceKm <= promoMaxKm && regularTotal > Math.round(promoTotal);
    const total = firstRidePromoApplied ? Math.min(regularTotal, Math.round(promoTotal)) : regularTotal;
    res.json(ok({ distanceKm, baseFare: rule.baseFare, perKm: rule.perKm, platformFee: rule.platformFee, fare, regularTotal, total, couponCode: null, coupon: null, firstRidePromo: { eligible: firstRidePromoApplied, applied: firstRidePromoApplied, total: firstRidePromoApplied ? total : null, maxDistanceKm: promoMaxKm, discount: firstRidePromoApplied ? regularTotal - total : 0, label: firstRidePromoApplied ? `First ride offer: ₹${total} total` : null } }));
  } catch (e) {
    res.status(500).json(fail("FARE_PREVIEW_FAILED", e instanceof Error ? e.message : "Could not calculate a fare"));
  }
});

// Search-as-you-type suggestions for the pickup/drop map picker
// (location-picker.tsx). Falls back to an empty list if
// GOOGLE_PLACES_API_KEY isn't configured — the client's own Nominatim
// fallback (PlacesService.ts) still works either way.
customerRouter.get("/places/autocomplete", requireAuth, async (req, res) => {
  try {
    const input = String(req.query.input ?? "");
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const near = isValidCoordinate(lat, lng) ? { latitude: lat, longitude: lng } : undefined;
    const results = await autocompletePlaces(input, near);
    res.json(ok({ results }));
  } catch (e) {
    res.status(500).json(fail("PLACES_UNAVAILABLE", e instanceof Error ? e.message : "Could not search places"));
  }
});

customerRouter.get("/places/details", requireAuth, async (req, res) => {
  try {
    const placeId = String(req.query.placeId ?? "");
    if (!placeId) return res.status(400).json(fail("INVALID_PLACE", "placeId is required."));
    const details = await getPlaceDetails(placeId);
    if (!details) return res.status(404).json(fail("PLACE_NOT_FOUND", "Could not resolve this place."));
    res.json(ok(details));
  } catch (e) {
    res.status(500).json(fail("PLACE_DETAILS_FAILED", e instanceof Error ? e.message : "Could not load this place"));
  }
});

customerRouter.get("/directions", async (req, res) => {
  try {
    const originLat = Number(req.query.originLat);
    const originLng = Number(req.query.originLng);
    const destLat = Number(req.query.destLat);
    const destLng = Number(req.query.destLng);
    if (!isValidCoordinate(originLat, originLng) || !isValidCoordinate(destLat, destLng)) {
      return res.json(ok({ route: null }));
    }
    const origin = { latitude: originLat, longitude: originLng };
    const destination = { latitude: destLat, longitude: destLng };
    // Try Google Directions first, fall back to free OSRM
    const googleRoute = await getDirections(origin, destination);
    if (googleRoute) return res.json(ok({ route: googleRoute }));
    const osrmRoute = await getOSRMDirections(origin, destination);
    res.json(ok({ route: osrmRoute }));
  } catch {
    res.json(ok({ route: null }));
  }
});

customerRouter.get("/services/:key/products", async (req, res) => {
  try {
    const service = SERVICE_NAMES[String(req.params.key).toUpperCase()];
    if (!["Grocery", "Vegetables", "Mart", "Medicine", "Meat"].includes(service)) return res.status(400).json(fail("INVALID_SERVICE", "This service does not have a product catalog."));
    const customerLocation = customerLocationFromQuery(req.query as Record<string, unknown>);
    return await withCustomerLocationScope(service.toUpperCase(), customerLocation, async () => {
      const config: any = await ServiceConfig.findById(service).lean();
      if (!await isServiceEnabled(service, config?.enabled !== false)) return res.status(409).json(fail("SERVICE_UNAVAILABLE", `${service} is temporarily unavailable.`));
      const category = String(req.query.category ?? "").trim();
      const exactScope = customerBranchScopeFilter();
      const scopedVendorIds = await activeScopedVendorIds(exactScope);
      const filter: Record<string, unknown> = { ...exactScope, service, stock: { $gt: 0 }, vendorId: { $in: scopedVendorIds }, listingState: { $in: [null, "APPROVED"] } };
      if (category) filter.category = category;
      const offeredProductIds = await activeBannerProductIdsForService(service);
      if (offeredProductIds.length) filter._id = { $nin: offeredProductIds };
      const products = await Product.find(filter).sort({ vendorName: 1, name: 1 }).lean();
      const vendorIds = [...new Set((products as any[]).map((p) => String(p.vendorId)))];
      const vendors: any[] = vendorIds.length ? await User.find({ _id: { $in: vendorIds }, role: { $in: ["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"] }, status: "ACTIVE" }, { _id: 1, vendorId: 1 }).lean() : [];
      const restaurantIds = vendors.map((v) => v.vendorId).filter(Boolean);
      const restaurants: any[] = restaurantIds.length ? await Restaurant.find({ _id: { $in: restaurantIds }, status: "ACTIVE" }, { latitude: 1, longitude: 1, serviceRadiusKm: 1 }).lean() : [];
      const restaurantByOwner = new Map(restaurants.map((r) => [String(r._id), r]));
      const eligibleVendorIds = new Set(vendors.filter((v) => {
        const restaurant = v.vendorId ? restaurantByOwner.get(String(v.vendorId)) : null;
        if (!restaurant) return true; // non-food vendors are branch-scoped below
        if (!isValidCoordinate(Number(restaurant.latitude), Number(restaurant.longitude))) return false;
        const radius = validServiceRadiusKm(restaurant.serviceRadiusKm);
        return radius !== null && haversineKm(customerLocation!, { latitude: Number(restaurant.latitude), longitude: Number(restaurant.longitude) }) <= radius;
      }).map((v) => String(v._id)));
      res.json(ok({ products: (products as any[]).filter((p) => eligibleVendorIds.has(String(p.vendorId))).map((p) => ({ id: String(p._id), service: p.service, vendorId: String(p.vendorId), vendorName: p.vendorName, name: p.name, description: p.description, imageUrl: p.imageUrl ?? null, price: p.price, comboPrice: p.price, basePrice: p.price, mrp: p.mrp ?? null, unit: p.unit ?? null, quantity: p.unit ?? null, variants: (p.variants ?? []).map((v: any) => ({ key: v.key, name: v.name, unit: v.unit ?? "", price: Number(v.price) })), category: p.category ?? "", prescriptionRequired: Boolean(p.prescriptionRequired ?? false), stock: p.stock, rating: p.rating, eta: p.eta })) }));
    });
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("PRODUCTS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load products"));
  }
});

// Subcategory keys are derived from catalog records, not a client-side list.
// Include out-of-stock products so a shelf remains visible while inventory is
// replenished; the products endpoint continues to return in-stock items only.
customerRouter.get("/services/:key/categories", async (req, res) => {
  try {
    const service = SERVICE_NAMES[String(req.params.key).toUpperCase()];
    if (!["Food", "Grocery", "Vegetables", "Mart", "Medicine", "Meat"].includes(service)) {
      return res.status(400).json(fail("INVALID_SERVICE", "This service does not have a product catalog."));
    }
    const customerLocation = customerLocationFromQuery(req.query as Record<string, unknown>);
    return await withCustomerLocationScope(service.toUpperCase(), customerLocation, async () => {
    const exactScope = customerBranchScopeFilter();
    const vendorIds = await activeScopedVendorIds(exactScope);
    // Catalog categories created by platform Admin are intentionally global
    // (tenantId=null). Branch-scoped customer catalog reads may include those
    // global shelves, but never records belonging to another tenant.
    const categoryScope = { $or: [{ tenantId: null }, { tenantId: exactScope.tenantId }] };
    const [saved, offeredProductIds, restaurants] = await Promise.all([CatalogCategory.find({ ...categoryScope, service }).sort({ sortOrder: 1, label: 1 }).lean(), service === "Food" ? Promise.resolve([]) : activeBannerProductIdsForService(service), service === "Food" ? Restaurant.find({ ...exactScope, status: "ACTIVE", cuisines: { $exists: true, $ne: [] } }, { cuisines: 1, imageUrl: 1 }).lean() : Promise.resolve([])]);
    const productMatch: Record<string, unknown> = { ...exactScope, service, vendorId: { $in: vendorIds }, category: { $type: "string", $ne: "" } };
    if (offeredProductIds.length) productMatch._id = { $nin: offeredProductIds };
    const productRows = await Product.aggregate([
      { $match: productMatch },
      { $group: { _id: "$category", imageUrl: { $first: "$imageUrl" } } },
      { $sort: { _id: 1 } },
    ]).option({ maxTimeMS: 8000 });
    const categories = new Map(saved.map((row: any) => [row.key, { key: row.key, label: row.label, imageUrl: row.imageUrl ?? null }]));
    for (const row of productRows as any[]) {
      if (categories.has(row._id)) continue;
      categories.set(row._id, { key: row._id, label: String(row._id).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/\b\w/g, (c: string) => c.toUpperCase()), imageUrl: row.imageUrl ?? null });
    }
    for (const restaurant of restaurants as { cuisines?: string[]; imageUrl?: string | null }[]) {
      for (const cuisine of restaurant.cuisines ?? []) {
        const label = cuisine.trim();
        const key = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        if (key) {
          const previous = categories.get(key) as { key: string; label: string; imageUrl: string | null } | undefined;
          if (!previous) categories.set(key, { key, label, imageUrl: restaurant.imageUrl ?? null });
          else if (!previous.imageUrl && restaurant.imageUrl) categories.set(key, { ...previous, imageUrl: restaurant.imageUrl });
        }
      }
    }
    res.json(ok({ categories: [...categories.values()] }));
    });
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("CATEGORIES_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load categories"));
  }
});

/** Active Pick-N vegetable combo offers for the customer Vegetables tab. */
customerRouter.get("/combo-offers", async (req, res) => {
  try {
    const service = String(req.query.service ?? "Vegetables").trim() || "Vegetables";
    const customerLocation = customerLocationFromQuery(req.query as Record<string, unknown>);
    return await withCustomerLocationScope(service.toUpperCase(), customerLocation, async () => {
    const ownership = customerBranchScopeFilter();
    const offers = await ComboOffer.find({ ...ownership, service, active: true }).sort({ sortOrder: 1, createdAt: -1 }).lean();
    const open = offers.filter((offer: any) => isComboOfferOpen(offer));
    const productsById = await loadProductsForComboItems(open.flatMap((o: any) => o.items ?? []));
    const hydrated = open.map((offer) => {
      const dto = comboOfferDTO(offer, productsById);
      // Only surface items that still have stock for the configured quantity.
      dto.items = dto.items.filter((item: any) => Number(item.stock ?? 0) >= Number(item.quantity ?? 1));
      return dto;
    }).filter((offer) => offer.items.length >= offer.maxItems);
    res.json(ok({ offers: hydrated }));
    });
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("COMBO_OFFERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load combo offers"));
  }
});

customerRouter.get("/combo-offers/:id", async (req, res) => {
  try {
    const service = String(req.query.service ?? "Vegetables").trim() || "Vegetables";
    const customerLocation = customerLocationFromQuery(req.query as Record<string, unknown>);
    return await withCustomerLocationScope(service.toUpperCase(), customerLocation, async () => {
    const ownership = customerBranchScopeFilter();
    const offer: any = await ComboOffer.findOne({ _id: req.params.id, ...ownership }).lean();
    if (!offer || !isComboOfferOpen(offer)) {
      return res.status(404).json(fail("COMBO_OFFER_NOT_FOUND", "This combo offer is unavailable."));
    }
    const productsById = await loadProductsForComboItems(offer.items ?? []);
    const dto = comboOfferDTO(offer, productsById);
    dto.items = dto.items.filter((item: any) => Number(item.stock ?? 0) >= Number(item.quantity ?? 1));
    if (dto.items.length < dto.maxItems) {
      return res.status(409).json(fail("COMBO_OFFER_SOLD_OUT", "Not enough items are in stock for this combo right now."));
    }
    res.json(ok({ offer: dto }));
    });
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("COMBO_OFFER_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load this combo offer"));
  }
});

customerRouter.get("/service-orders", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const orders: any[] = await ServiceOrder.find({ customerId: req.user!._id }).sort({ createdAt: -1 }).limit(200).lean();
    const partnerIds = [...new Set(orders.map((o) => o.partnerId).filter(Boolean).map(String))];
    const partners = partnerIds.length
      ? await User.find({ _id: { $in: partnerIds } }, { photoUrl: 1, vehicleType: 1, vehicleNumber: 1, partnerRating: 1, partnerRatingCount: 1, currentLatitude: 1, currentLongitude: 1, locationUpdatedAt: 1 }).lean()
      : [];
    const ratingSummaries = await getPartnerRatingSummaries(partners.map((p: any) => p._id));
    const partnerMap = new Map(partners.map((p: any) => {
      const rating = ratingSummaries.get(String(p._id)) ?? { rating: 0, ratingCount: 0 };
      return [String(p._id), { ...p, partnerRating: rating.rating, partnerRatingCount: rating.ratingCount }];
    }));
    res.json(ok({ orders: orders.map((o) => serviceOrderDTO(o, partnerMap)) }));
  } catch (e) {
    res.status(500).json(fail("SERVICE_ORDERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load your activity"));
  }
});

customerRouter.get("/store-location", async (_req, res) => {
  try {
    const row: any = await Setting.findById("store_location").lean();
    const value = row?.value;
    res.json(ok({ location: value ? { name: value.name, address: value.address, latitude: value.latitude, longitude: value.longitude } : null }));
  } catch (e) {
    res.status(500).json(fail("STORE_LOCATION_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load the store location"));
  }
});

customerRouter.post("/service-orders", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const proof = {
      intentId: String(req.body?.paymentIntentId ?? "").trim(),
      paymentId: String(req.body?.razorpayPaymentId ?? "").trim(),
      signature: String(req.body?.razorpaySignature ?? "").trim(),
    };
    let body = req.body ?? {};
    let paymentIntent: any = null;
    if (proof.intentId) {
      paymentIntent = await findRazorpayIntent(proof.intentId, req.user!._id, "SERVICE");
      if (!paymentIntent) return res.status(404).json(fail("PAYMENT_INTENT_NOT_FOUND", "This payment attempt has expired. Please start checkout again."));
      body = paymentIntent.payload ?? {};
    }
    const service = SERVICE_NAMES[String(body.service ?? "").toUpperCase()];
    if (!service) return res.status(400).json(fail("INVALID_SERVICE", "Choose a valid service."));
    if (paymentIntent?.status === "COMPLETED" && paymentIntent.resourceType === "ServiceOrder" && paymentIntent.resourceId) {
      const completed = await ServiceOrder.findById(paymentIntent.resourceId).lean();
      if (completed) return res.json(ok({ order: serviceOrderDTO(completed) }, `${service} order already placed`));
    }
    if (!paymentIntent && String(body.paymentMethod ?? "COD") !== "COD") {
      const key = paymentIdempotencyKey(body, body.idempotencyKey);
      const previous = await findCompletedRazorpayIntent(req.user!._id, "SERVICE", key);
      if (previous?.resourceId) {
        const completed = await ServiceOrder.findById(previous.resourceId).lean();
        if (completed) return res.json(ok({ order: serviceOrderDTO(completed) }, `${service} order already placed`));
      }
    }
    const config: any = await ServiceConfig.findById(service).lean();
    if (!await isServiceEnabled(service, config?.enabled !== false)) return res.status(409).json(fail("SERVICE_UNAVAILABLE", `${service} is temporarily unavailable.`));

    const storeService = ["Grocery", "Vegetables", "Mart", "Medicine", "Meat"].includes(service);
    let checkoutScope: TenantRequestScope | undefined = currentTenantScope();
    if (storeService) {
      const address = body.address ?? {};
      if (!isValidCoordinate(Number(address.latitude), Number(address.longitude))) {
        return res.status(400).json(fail("INVALID_LOCATION", "A valid delivery latitude and longitude are required at checkout."));
      }
      const resolved = await resolveNearestCustomerBranch(service, { latitude: Number(address.latitude), longitude: Number(address.longitude) }, String(address.pincode ?? ""));
      if (!resolved) return res.status(409).json(fail("SERVICE_UNAVAILABLE", "No active branch covers this delivery location."));
      if (checkoutScope?.branchIds?.length && String(resolved.branch._id) !== String(checkoutScope.branchIds[0])) {
        return res.status(409).json(fail("LOCATION_CHANGED", "Your delivery location no longer belongs to the selected branch. Refresh service coverage."));
      }
      checkoutScope = {
        tenantId: resolved.tenant.tenantId,
        role: checkoutScope?.role ?? "CUSTOMER",
        branchIds: [String(resolved.branch._id)],
        ...(checkoutScope?.userId ? { userId: checkoutScope.userId } : { userId: String(req.user!._id) }),
      };
    }

    if (!checkoutScope?.tenantId || !checkoutScope.branchIds?.length) {
      return res.status(409).json(fail("SERVICE_UNAVAILABLE", "Choose a delivery location so we can select an active branch before booking."));
    }

    if (["Bike Taxi", "Parcel"].includes(service)) {
      const pickup = String(body.pickup ?? "").trim();
      const drop = String(body.drop ?? "").trim();
      if (pickup.length < 3 || drop.length < 3) return res.status(400).json(fail("INVALID_LOCATION", "Pickup and drop are required."));
      const pickupCoords = isValidCoordinate(body.pickupLatitude, body.pickupLongitude) ? { latitude: Number(body.pickupLatitude), longitude: Number(body.pickupLongitude) } : null;
      const dropCoords = isValidCoordinate(body.dropLatitude, body.dropLongitude) ? { latitude: Number(body.dropLatitude), longitude: Number(body.dropLongitude) } : null;
      const trip = await geocodeTrip(pickup, drop, pickupCoords, dropCoords);
      if (!trip) return res.status(400).json(fail("GEOCODE_FAILED", "Couldn't locate one of these addresses. Try being more specific."));
      if (!await branchAccepts(service,[trip.pickup,trip.drop])) return res.status(409).json(fail("BRANCH_NOT_SERVICEABLE","This branch cannot serve the selected trip."));
      const { distanceKm } = trip;
      const rule: any = await getServicePricing(service);
      if (!rule) return res.status(409).json(fail("PRICING_UNAVAILABLE", `${service} pricing has not been configured by admin.`));
      const fare = Math.round(rule.baseFare + rule.perKm * distanceKm);
      const regularTotal = Math.round(fare + rule.platformFee);
      const couponCode = String(body.couponCode ?? "").trim();
      let firstRidePromoApplied = false;
      let total = regularTotal;
      let couponDetails: Record<string, unknown> | null = null;

      if (couponCode) {
        try {
          const doc = await loadActiveCoupon(couponCode);
          await assertCouponEligible(doc, {
            service: service as "Bike Taxi" | "Parcel",
            userId: String(req.user!._id),
            subtotal: regularTotal,
            distanceKm,
          });
          const applied = applyRideCouponFare(doc, regularTotal);
          total = applied.total;
          couponDetails = { code: doc.code, type: doc.type, discount: applied.discount, label: applied.label, applied: true };
        } catch (error) {
          if (error instanceof CouponError) return res.status(error.status).json(fail(error.code, error.message));
          throw error;
        }
      } else {
        const promoMaxKm = Number(rule.firstRidePromoMaxKm ?? 3);
        const promoTotal = Number(rule.firstRidePromoTotal ?? 9);
        const hasPreviousRide = service === "Bike Taxi" && Boolean(await ServiceOrder.exists({ customerId: req.user!._id, service: "Bike Taxi" }));
        firstRidePromoApplied = service === "Bike Taxi" && rule.firstRidePromoEnabled !== false && !hasPreviousRide && distanceKm <= promoMaxKm && regularTotal > Math.round(promoTotal);
        total = firstRidePromoApplied ? Math.min(regularTotal, Math.round(promoTotal)) : regularTotal;
      }

      const partnerPayout = Math.round(fare * Number(rule.partnerPayoutPercent ?? 80) / 100);
      const seq = await nextSequence(service === "Bike Taxi" ? "rideNumber" : "parcelNumber");
      const reference = `GOO-${service === "Bike Taxi" ? "RIDE" : "PCL"}-${new Date().getFullYear()}-${String(seq).padStart(6, "0")}`;
      const details: Record<string, unknown> = {
        pickup, drop, distanceKm, fare, platformFee: rule.platformFee, partnerPayout, platformNetRevenue: total - partnerPayout,
        pickupLatitude: trip.pickup.latitude, pickupLongitude: trip.pickup.longitude,
        dropLatitude: trip.drop.latitude, dropLongitude: trip.drop.longitude,
        packageType: service === "Parcel" ? String(body.packageType ?? "Small Package") : undefined,
        pickupVerificationCode: String(Math.floor(1000 + Math.random() * 9000)),
        verificationCode: String(Math.floor(1000 + Math.random() * 9000)),
      };
      if (firstRidePromoApplied) details.firstRidePromo = { applied: true, discount: regularTotal - total, standardTotal: regularTotal, chargedTotal: total, subsidy: regularTotal - total, maxDistanceKm: Number(rule.firstRidePromoMaxKm ?? 3) };
      if (couponDetails) details.coupon = couponDetails;
      const pricingContext = await getPricingSnapshot();
      const orderPayload = {
        reference, service, vendorName: service === "Bike Taxi" ? "Goocart Bike" : "Goocart Parcel", customerId: req.user!._id, customerName: req.user!.name,
        tenantId: checkoutScope.tenantId, branchId: checkoutScope.branchIds[0],
        status: "READY_FOR_PICKUP", total, details,
        configVersion: pricingContext.configVersion,
        pricingSnapshot: { ...pricingContext, serviceRule: rule, capturedAt: new Date() },
      };
      let order;
      try {
        order = await ServiceOrder.create(orderPayload);
      } catch (error: any) {
        if (!firstRidePromoApplied || error?.code !== 11000 || !error?.keyPattern?.customerId) throw error;
        firstRidePromoApplied = false;
        total = regularTotal;
        delete details.firstRidePromo;
        details.platformNetRevenue = total - partnerPayout;
        order = await ServiceOrder.create({ ...orderPayload, total, details });
      }
      await AuditLog.create({ actorId: req.user!._id, actorRole: req.user!.role, action: "service_order.create", entityType: service, entityId: String(order._id), after: { reference, total } });
      void notifyNearbyPartnersServiceJob(order.toObject()).catch((error) => console.error("[delivery] service job notification failed", error));
      const message = couponDetails ? `${service} booked with coupon ${String((couponDetails as any).code)}` : firstRidePromoApplied ? "Bike Taxi booked with the first-ride offer" : service + " booked";
      return res.json(ok({ order: serviceOrderDTO(order.toObject()) }, message));
    }

    const requested = Array.isArray(body.items) ? body.items : [];
    if (!requested.length) return res.status(400).json(fail("EMPTY_CART", "Choose at least one product."));

    // A single GoCart Store order may combine Grocery, Vegetables, Mart and
    // Medicine products in one cart/checkout. All store products share the
    // same store vendor, so every line is validated against its own `service`
    // (any of the store services) and every line must come from the same
    // vendor — preserving the existing per-service and single-vendor rules.
    const STORE_SERVICES = new Set(["Grocery", "Vegetables", "Mart", "Medicine", "Meat"]);
    const isStoreOrder = STORE_SERVICES.has(service);
    const clientIdempotencyKey = isStoreOrder && String(body.paymentMethod ?? "COD") === "COD" ? String(body.idempotencyKey ?? "").trim() : "";
    if (clientIdempotencyKey.length > 128) return res.status(400).json(fail("INVALID_IDEMPOTENCY_KEY", "Start checkout again and retry this order."));
    const clientPayloadHash = clientIdempotencyKey ? crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex") : null;
    if (clientIdempotencyKey) {
      const previous: any = await ServiceOrder.findOne({ customerId: req.user!._id, clientIdempotencyKey }).lean();
      if (previous) {
        if (previous.clientPayloadHash !== clientPayloadHash) return res.status(409).json(fail("IDEMPOTENCY_CONFLICT", "This checkout attempt was already used for a different cart. Start checkout again."));
        return res.json(ok({ order: serviceOrderDTO(previous) }, "Order already placed"));
      }
    }
    const storeLocationRow: any = isStoreOrder ? await Setting.findById("store_location").lean() : null;
    const storeLocation = storeLocationRow?.value;

    const comboOfferId = String(body.comboOfferId ?? "").trim();
    const comboProductIds: string[] = Array.isArray(body.comboProductIds)
      ? [...new Set((body.comboProductIds as unknown[]).map((id) => String(id)))]
      : [];
    const comboOfferDoc = comboOfferId ? await (checkoutScope ? runWithTenantScope(checkoutScope, () => loadComboOfferForCheckout(comboOfferId)) : loadComboOfferForCheckout(comboOfferId)) : null;
    if (comboOfferId && !comboOfferDoc) {
      return res.status(409).json(fail("COMBO_OFFER_UNAVAILABLE", "This combo offer is no longer available."));
    }
    type ComboLineConfig = { price: number; quantity: number; variantKey: string; unit: string };
    const comboItemByProductId = new Map<string, ComboLineConfig>(
      (comboOfferDoc?.items ?? []).map((item: any) => [
        String(item.productId),
        {
          price: Number(item.price ?? 0),
          quantity: Math.max(1, Math.floor(Number(item.quantity ?? 1))),
          variantKey: String(item.variantKey ?? "").trim(),
          unit: String(item.unit ?? "").trim(),
        },
      ]),
    );
    const comboSelectedSet = new Set<string>(
      comboProductIds.filter((id: string) => comboItemByProductId.has(id)),
    );
    if (comboOfferDoc && comboSelectedSet.size !== Number(comboOfferDoc.maxItems ?? 0)) {
      return res.status(409).json(fail(
        "COMBO_INCOMPLETE",
        `Pick exactly ${Number(comboOfferDoc.maxItems)} items from the combo offer.`,
      ));
    }

    const storeBannerId = String(body.bannerId ?? "").trim();
    const bannerDoc = storeBannerId && !comboOfferDoc ? await (checkoutScope ? runWithTenantScope(checkoutScope, () => loadBannerForCheckout(storeBannerId)) : loadBannerForCheckout(storeBannerId)) : null;
    const bannerOfferItemByProductId = new Map<string, { price: number; quantity: number; unit: string }>(
      (bannerDoc?.offerItems ?? []).map((item: any) => [String(item.productId), {
        price: Number(item.price),
        quantity: Number(item.quantity ?? 1),
        unit: String(item.unit ?? "").trim(),
      }]),
    );

    const lines: any[] = [];
    for (const entry of requested) {
      let quantity = Math.floor(Number(entry.quantity));
      const product: any = await (checkoutScope ? runWithTenantScope(checkoutScope, () => Product.findById(entry.productId).lean().catch(() => null)) : Product.findById(entry.productId).lean().catch(() => null));
      const serviceOk = isStoreOrder ? Boolean(product && STORE_SERVICES.has(product.service)) : product?.service === service;
      if (!product || !serviceOk) return res.status(409).json(fail("PRODUCT_UNAVAILABLE", "A selected product is no longer available."));
      const productId = String(product._id);
      const comboCfg = comboSelectedSet.has(productId) ? comboItemByProductId.get(productId) : null;
      const bannerOfferCfg = !comboCfg ? bannerOfferItemByProductId.get(productId) : null;
      if (comboCfg) quantity = comboCfg.quantity;
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20 || product.stock < quantity) return res.status(409).json(fail("OUT_OF_STOCK", `${product.name} does not have enough stock.`));
      const requestedVariantId = comboCfg?.variantKey || (bannerOfferCfg ? "" : entry.variantId);
      const variant = requestedVariantId ? (product.variants ?? []).find((item: any) => item.key === String(requestedVariantId)) : null;
      if (requestedVariantId && !variant) return res.status(409).json(fail("PRODUCT_OPTION_UNAVAILABLE", `${product.name} no longer has that quantity option.`));
      const unitPrice = comboCfg ? Number(comboCfg.price) : bannerOfferCfg ? Number(bannerOfferCfg.price) : Number(variant?.price ?? product.price);
      lines.push({
        product,
        quantity,
        variant,
        unitPrice,
        isComboLine: Boolean(comboCfg),
        comboUnit: comboCfg?.unit || "",
        isBannerOfferLine: Boolean(bannerOfferCfg),
        bannerOfferUnit: bannerOfferCfg ? `${bannerOfferCfg.quantity} ${bannerOfferCfg.unit}`.trim() : "",
      });
    }
    const firstVendorId = String(lines[0].product.vendorId);
    const incompatibleLines = lines.filter((line) => String(line.product.vendorId) !== firstVendorId);
    if (incompatibleLines.length) {
      const comboVendorIds = new Set(lines.filter((line) => line.isComboLine).map((line) => String(line.product.vendorId)));
      const names = incompatibleLines.slice(0, 3).map((line) => line.product.name).join(", ");
      if (comboVendorIds.size > 1) {
        return res.status(409).json(fail("COMBO_STORE_MISMATCH", `This vegetable combo contains products from different stores, including ${names}. Choose vegetables from one store or contact support to correct this offer.`));
      }
      return res.status(409).json(fail("MULTI_VENDOR_CART", `These products are from another store: ${names}. Remove them from this cart or place a separate order.`));
    }

    // Prescription medicines are served only against a valid prescription.
    // The client must explicitly attest it holds one (prescriptionProvided);
    // without it the whole cart is rejected. The flag always travels in the
    // order details so staff/pharmacy can double check on delivery.
    const rxLines = lines.filter((line) => line.product.service === "Medicine" && line.product.prescriptionRequired);
    if (rxLines.length && body.prescriptionProvided !== true) {
      return res.status(409).json(fail("PRESCRIPTION_REQUIRED", "Prescription medicines in your cart require a valid prescription. Confirm you have one at checkout."));
    }

    for (const itemService of new Set<string>(lines.map(line=>line.product.service))) {
      if (!await branchAccepts(itemService,[body.address])) return res.status(409).json(fail("BRANCH_NOT_SERVICEABLE","This store cannot deliver all items at this address right now."));
    }
    const pricingContext = await getPricingSnapshotForVendor(String(lines[0].product.vendorId));
    const pricing = pricingContext.pricing;
    const rawTip = Math.max(0, Math.round(Number(body.tip ?? 0)) || 0);
    const subtotal = Math.round(lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0));
    const vendorUser: any = checkoutScope
      ? await runWithTenantScope(checkoutScope, () => User.findById(lines[0].product.vendorId, { vendorId: 1 }).lean())
      : await User.findById(lines[0].product.vendorId, { vendorId: 1 }).lean();
    const vendorRestaurant: any = vendorUser?.vendorId ? await Restaurant.findById(vendorUser.vendorId, { name: 1, address: 1, latitude: 1, longitude: 1 }).lean() : null;
    const deliveryPickup = vendorRestaurant && isValidCoordinate(Number(vendorRestaurant.latitude), Number(vendorRestaurant.longitude))
      ? { address: vendorRestaurant.address || vendorRestaurant.name || "Vendor", latitude: Number(vendorRestaurant.latitude), longitude: Number(vendorRestaurant.longitude) }
      : storeLocation;
    if (isStoreOrder && !isValidCoordinate(deliveryPickup?.latitude, deliveryPickup?.longitude)) {
      return res.status(409).json(fail("VENDOR_LOCATION_REQUIRED", "This vendor has no valid pickup coordinates. Admin must correct the vendor location before accepting orders."));
    }
    const deliveryDistanceKm = isStoreOrder && isValidCoordinate(body.address?.latitude, body.address?.longitude)
      ? haversineKm({ latitude: Number(deliveryPickup.latitude), longitude: Number(deliveryPickup.longitude) }, { latitude: Number(body.address.latitude), longitude: Number(body.address.longitude) })
      : null;
    let deliveryFee = isStoreOrder ? calculateDistanceDeliveryFee(deliveryDistanceKm, pricing) : pricing.deliveryFee;
    let bannerDiscount = 0;
    let bannerDealLabel: string | null = null;
    if (storeBannerId && !comboOfferDoc) {
      if (bannerDoc) {
        const dealResult = applyBannerDeal(
          {
            dealType: bannerDoc.dealType ?? "NONE",
            dealValue: Number(bannerDoc.dealValue ?? 0),
            buyQty: Number(bannerDoc.buyQty ?? 1),
            getQty: Number(bannerDoc.getQty ?? 1),
          },
          lines.map((line) => ({
            productId: String(line.product._id),
            unitPrice: Number(line.unitPrice),
            quantity: Number(line.quantity),
            lineTotal: Number(line.unitPrice) * Number(line.quantity),
          })),
          (bannerDoc.productIds ?? []).map(String),
        );
        bannerDiscount = dealResult.discount;
        if (dealResult.freeDelivery) deliveryFee = 0;
        if (dealResult.discount > 0 || dealResult.freeDelivery) bannerDealLabel = dealResult.label;
      }
    }
    if (lines.some((line) => line.isBannerOfferLine)) bannerDealLabel = bannerDealLabel ?? "Vegetable banner offer price";

    if (comboOfferDoc) {
      const comboResult = applyComboOfferDeal(
        comboOfferDoc,
        lines.map((line) => ({
          productId: String(line.product._id),
          unitPrice: Number(line.unitPrice),
          quantity: Number(line.quantity),
          lineTotal: Number(line.unitPrice) * Number(line.quantity),
        })),
        [...comboSelectedSet],
      );
      if (!comboResult.label) {
        return res.status(409).json(fail("COMBO_INCOMPLETE", "Your combo selection is incomplete or no longer matches the offer."));
      }
      bannerDiscount = Math.max(bannerDiscount, comboResult.discount);
      bannerDealLabel = comboResult.label;
    }

    // Coupons: amount-off wins over banner discount; FREE_ITEM stacks with banner.
    let couponDiscount = 0;
    let appliedCouponCode: string | null = null;
    let couponDealLabel: string | null = null;
    const giftItemRows: any[] = [];
    const couponCode = String(body.couponCode ?? "").trim();
    if (couponCode) {
      try {
        const doc = await loadActiveCoupon(couponCode);
        const cartLines = lines.map((line) => ({
          id: String(line.product._id),
          categoryKey: line.product.category ?? null,
          lineTotal: Number(line.unitPrice) * Number(line.quantity),
        }));
        const { eligibleSubtotal } = await assertCouponEligible(doc, {
          service: service as any,
          userId: String(req.user!._id),
          subtotal,
          lines: cartLines,
        });
        if (!STORE_COUPON_SERVICES.has((doc.service || service) as any) && doc.service && doc.service !== service) {
          // assertCouponEligible already handles store cross-service; keep defensive
        }
        if (doc.type === "FREE_ITEM") {
          const gifts = await resolveStoreGiftLines(doc, service);
          for (const gift of gifts) {
            giftItemRows.push({
              productId: gift.productId ? String(gift.productId) : null,
              name: gift.name,
              service: gift.service || service,
              quantity: gift.quantity,
              unitPrice: 0,
              lineTotal: 0,
              isFreeGift: true,
            });
          }
          appliedCouponCode = doc.code;
          couponDealLabel = `${doc.code}: free item`;
        } else if (doc.type === "FREE_DELIVERY") {
          deliveryFee = 0;
          appliedCouponCode = doc.code;
          couponDealLabel = `${doc.code}: free delivery`;
          // Coupon wins: clear banner amount discount when an amount coupon isn't used
          // but free delivery still replaces banner free delivery.
        } else if (doc.type === "PERCENT" || doc.type === "FLAT") {
          couponDiscount = computeAmountDiscount(doc, eligibleSubtotal);
          bannerDiscount = 0;
          bannerDealLabel = null;
          appliedCouponCode = doc.code;
          couponDealLabel = `${doc.code}: ₹${couponDiscount} off`;
        } else {
          return res.status(409).json(fail("COUPON_NOT_APPLICABLE", "This coupon cannot be used on store orders."));
        }
      } catch (error) {
        if (error instanceof CouponError) return res.status(error.status).json(fail(error.code, error.message));
        throw error;
      }
    }

    const totalDiscount = bannerDiscount + couponDiscount;
    const afterDiscount = Math.max(0, subtotal - totalDiscount);
    const taxes = Math.round(afterDiscount * pricing.taxRatePercent / 100);
    const vendorCommission = Math.round(subtotal * pricing.vendorCommissionPercent / 100);
    const vendorPayable = Math.max(0, afterDiscount - vendorCommission);
    const partnerPayout = Math.round(deliveryFee * pricing.defaultDeliveryPayoutPercent / 100);
    const total = afterDiscount + deliveryFee + pricing.platformFee + taxes + rawTip;

    // Reserve inventory before opening a paid checkout so a customer cannot
    // pay successfully for items that another cart sells while they are in
    // Razorpay. Unfinished holds are returned by the reservation watchdog.
    const reservePayload = [
      ...lines.map((line) => ({ productId: line.product._id, quantity: line.quantity })),
      ...giftItemRows.filter((g) => g.productId).map((g) => ({ productId: g.productId, quantity: g.quantity })),
    ];
    let reserved: ReserveResult | null = null;

    const paymentMethod = String(body.paymentMethod ?? "COD");
    const validPaymentMethods = ["UPI", "GPAY", "PHONEPE", "PAYTM", "CARD", "NETBANKING", "WALLET", "COD"];
    if (!validPaymentMethods.includes(paymentMethod)) return res.status(400).json(fail("INVALID_PAYMENT_METHOD", "Choose a valid payment method."));
    if (paymentMethod !== "COD") {
      if (!paymentIntent) {
        const intentKey = paymentIdempotencyKey(body, body.idempotencyKey);
        const previous = await findRazorpayIntentByKey(req.user!._id, "SERVICE", intentKey);
        if (previous && ["PENDING", "VERIFIED"].includes(previous.status) && previous.expiresAt > new Date()) {
          const prepared = await createRazorpayPaymentIntent({ customerId: req.user!._id, scope: "SERVICE", amountRupees: total, idempotencyKey: intentKey, payload: body });
          if (prepared.completed) {
            const completed = await ServiceOrder.findById(prepared.intent.resourceId).lean();
            if (completed) return res.json(ok({ order: serviceOrderDTO(completed) }, `${service} order already placed`));
          }
          const heldRows: any[] = await Reservation.find({ _id: { $in: previous.reservationIds ?? [] }, status: "RESERVED", expiresAt: { $gt: new Date() } }, { _id: 1 }).lean();
          if (heldRows.length !== (previous.reservationIds ?? []).length) return res.status(409).json(fail("PAYMENT_ATTEMPT_EXPIRED", "This payment attempt no longer holds the items. Go back to checkout and start again."));
          if (!prepared.completed) return res.json(ok({ paymentRequired: true, payment: prepared.payment }, "Continue to secure payment"));
        }

        const held = checkoutScope
          ? await runWithTenantScope(checkoutScope, () => reserveLines(reservePayload, req.user!._id, PAYMENT_RESERVATION_TTL_MS))
          : await reserveLines(reservePayload, req.user!._id, PAYMENT_RESERVATION_TTL_MS);
        if (!held.ok) {
          const failedLine = lines.find((line) => String(line.product._id) === held.productId);
          return res.status(409).json(fail("OUT_OF_STOCK", `${failedLine?.product.name ?? "An item"} just sold out.`));
        }
        let prepared;
        try {
          prepared = await createRazorpayPaymentIntent({
            customerId: req.user!._id,
            scope: "SERVICE",
            amountRupees: total,
            idempotencyKey: intentKey,
            payload: body,
            reservationIds: held.reservations.map((r) => r.reservationId),
          });
        } catch (error) {
          await releaseReservations(held.reservations.map((r) => r.reservationId));
          throw error;
        }
        if (prepared.completed) {
          await releaseReservations(held.reservations.map((r) => r.reservationId));
          const completed = await ServiceOrder.findById(prepared.intent.resourceId).lean();
          if (completed) return res.json(ok({ order: serviceOrderDTO(completed) }, `${service} order already placed`));
          return res.status(409).json(fail("PAYMENT_ALREADY_COMPLETED", "This payment attempt is already complete. Contact support if you were charged."));
        }
        return res.json(ok({ paymentRequired: true, payment: prepared.payment }, "Continue to secure payment"));
      }
      await verifyRazorpayPayment({ intent: paymentIntent, paymentId: proof.paymentId, signature: proof.signature, expectedAmountRupees: total });
      const heldRows: any[] = await Reservation.find({ _id: { $in: paymentIntent.reservationIds ?? [] }, status: "RESERVED", expiresAt: { $gt: new Date() } }).lean();
      if (!paymentIntent.reservationIds?.length || heldRows.length !== paymentIntent.reservationIds.length) {
        await refundRazorpayPayment(paymentIntent);
        return res.status(409).json(fail("PAYMENT_REFUND_STARTED", "Items became unavailable before payment was confirmed. We started a refund; please place the order again."));
      }
      reserved = { ok: true, reservations: heldRows.map((row) => ({ productId: String(row.productId), reservationId: String(row._id), quantity: row.quantity })) };
    }

    // Reserve is atomic and all-or-nothing across every line (a Mongo
    // transaction): either the whole cart's stock is held, or none of it is
    // — a cart that fails on its third item can no longer leave the first
    // two silently decremented with nothing to show for it.
    if (!reserved) reserved = checkoutScope
      ? await runWithTenantScope(checkoutScope, () => reserveLines(reservePayload, req.user!._id))
      : await reserveLines(reservePayload, req.user!._id);
    if (!reserved.ok) {
      const failedLine = lines.find((line) => String(line.product._id) === reserved.productId);
      return res.status(409).json(fail("OUT_OF_STOCK", `${failedLine?.product.name ?? "An item"} just sold out.`));
    }

    const distinctServices = Array.from(new Set(lines.map((line) => line.product.service)));
    const combined = distinctServices.length > 1;
    const prefix: Record<string, string> = { Grocery: "GR", Vegetables: "VG", Mart: "MT", Medicine: "MD", Meat: "ME" };
    const reference = `GOO-${combined ? "ST" : prefix[service]}-${new Date().getFullYear()}-${String(await nextSequence("serviceOrderNumber")).padStart(6, "0")}`;
    let order;
    const held=reserved.reservations.map(r=>r.reservationId);
    try {
      const createOrderTransaction = async () => ServiceOrder.db.transaction(async session=>{
        const [created]=await ServiceOrder.create([{
        configVersion: pricingContext.configVersion,
        pricingSnapshot: { ...pricingContext, capturedAt: new Date() },
        reference, service, vendorId: lines[0].product.vendorId, vendorName: lines[0].product.vendorName, customerId: req.user!._id, customerName: req.user!.name,
        ...(clientIdempotencyKey ? { clientIdempotencyKey, clientPayloadHash } : {}),
        paymentMethod,
        paymentStatus: paymentMethod === "COD" ? "NOT_APPLICABLE" : "PAID",
        paymentProvider: paymentMethod === "COD" ? null : "RAZORPAY",
        razorpayOrderId: paymentIntent?.razorpayOrderId ?? null,
        razorpayPaymentId: paymentIntent?.razorpayPaymentId ?? null,
        status: "READY_FOR_PICKUP", total,
        details: {
          items: [
            ...lines.map((line) => ({
              productId: String(line.product._id),
              name: line.product.name,
              service: line.product.service,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              lineTotal: line.unitPrice * line.quantity,
              ...(line.variant ? { variantId: line.variant.key, variantName: line.variant.name, unit: line.variant.unit ?? line.comboUnit ?? line.bannerOfferUnit ?? "" } : (line.comboUnit || line.bannerOfferUnit ? { unit: line.comboUnit || line.bannerOfferUnit } : {})),
              prescriptionRequired: Boolean(line.product.prescriptionRequired ?? false),
              ...(line.isComboLine ? { comboOfferId } : {}),
            })),
            ...giftItemRows,
          ],
          services: distinctServices, serviceGroup: "GooCart Store",
          prescriptionRequired: rxLines.length > 0, prescriptionProvided: rxLines.length ? body.prescriptionProvided === true : undefined,
          address: body.address ?? null,
          ...(comboOfferId ? { comboOfferId, comboProductIds: [...comboSelectedSet] } : {}),
          ...(isStoreOrder ? {
            pickup: deliveryPickup.address || "Vendor",
            pickupLatitude: deliveryPickup.latitude,
            pickupLongitude: deliveryPickup.longitude,
            drop: [body.address?.house, body.address?.street, body.address?.area, body.address?.city, body.address?.pincode].filter(Boolean).join(", "),
            dropLatitude: body.address?.latitude,
            dropLongitude: body.address?.longitude,
          } : {}),
          bill: {
            itemTotal: subtotal,
            restaurantDiscount: 0,
            couponDiscount: totalDiscount,
            deliveryFee,
            platformFee: pricing.platformFee,
            taxes,
            tip: rawTip,
            total,
            ...(bannerDealLabel ? { bannerDeal: bannerDealLabel } : {}),
            ...(couponDealLabel ? { couponDeal: couponDealLabel } : {}),
            ...(appliedCouponCode ? { couponCode: appliedCouponCode } : {}),
          },
          subtotal,
          deliveryFee,
          platformFee: pricing.platformFee,
          taxes,
          tip: rawTip,
          vendorCommission,
          vendorPayable,
          partnerPayout,
          partnerPayoutPercent: pricing.defaultDeliveryPayoutPercent,
          deliveryDistanceKm,
          platformNetRevenue: deliveryFee + pricing.platformFee + vendorCommission - partnerPayout,
          verificationCode: String(Math.floor(1000 + Math.random() * 9000)),
          reservationIds: held,
          ...(bannerDealLabel ? { bannerDeal: bannerDealLabel } : {}),
          ...(appliedCouponCode ? { couponCode: appliedCouponCode } : {}),
        },
        }],{session});
        await consumeReservations(held,created._id,session);
        if (paymentIntent) await completeRazorpayIntent(paymentIntent,"ServiceOrder",created._id,session);
        return created;
      });
      order = checkoutScope ? await runWithTenantScope(checkoutScope, createOrderTransaction) : await createOrderTransaction();
    } catch (e) {
      if (paymentIntent) {
        const current=await findRazorpayIntent(paymentIntent.id,req.user!._id,"SERVICE");
        if(current?.status==="COMPLETED" && current.resourceId){
          const saved=await ServiceOrder.findById(current.resourceId).lean();
          if(saved) return res.json(ok({order:serviceOrderDTO(saved)},"Order already placed"));
        }
        if (current?.status!=="VERIFIED" || (e as any)?.hasErrorLabel?.("UnknownTransactionCommitResult")) throw e;
      }
      // The stock hold succeeded but the order it was for could not be
      // created — give the stock back now rather than leaving it stuck
      // until the expiry sweep catches it minutes from now.
      await releaseReservations(reserved.reservations.map((r) => r.reservationId));
      if (clientIdempotencyKey && (e as any)?.code === 11000) {
        const previous: any = await ServiceOrder.findOne({ customerId: req.user!._id, clientIdempotencyKey }).lean();
        if (previous?.clientPayloadHash === clientPayloadHash) return res.json(ok({ order: serviceOrderDTO(previous) }, "Order already placed"));
      }
      if (paymentIntent) await refundRazorpayPayment(paymentIntent);
      throw e;
    }


    // First-N banner offers: if checkout carried a bannerId and the cart
    // includes an offered product, count this customer once toward the limit.
    const bannerId = String(body.bannerId ?? "").trim();
    if (bannerId) {
      try {
        const claimed = await recordBannerClaim({
          bannerId,
          customerId: req.user!._id,
          orderedProductIds: lines.map((line) => String(line.product._id)),
        });
        if (claimed) {
          await ServiceOrder.updateOne(
            { _id: order._id },
            { $set: { "details.bannerId": bannerId } },
          );
        }
      } catch {
        // Claim bookkeeping must never fail a successful order.
      }
    }

    await AuditLog.create({ actorId: req.user!._id, actorRole: req.user!.role, action: "service_order.create", entityType: service, entityId: String(order._id), after: { reference, total } });
    void notifyNearbyPartnersServiceJob(order.toObject()).catch((error) => console.error("[delivery] service job notification failed", error));
    res.json(ok({ order: serviceOrderDTO(order.toObject()) }, `${service} order placed`));
  } catch (e) {
    if (e instanceof RazorpayError) return res.status(e.status).json(fail(e.code, e.message));
    res.status(500).json(fail("SERVICE_ORDER_FAILED", e instanceof Error ? e.message : "Could not place this order"));
  }
});
