import mongoose from "mongoose";
import { Order, Restaurant, User } from "../models.js";
import { haversineKm, isValidCoordinate } from "./geo.js";
import { isPartnerEligible } from "./auth.js";
import { emitOrderUpdate, emitToPartner, emitToAdmin } from "./realtime.js";
import { notifyUser } from "./push.js";
import { getAutomationSettings, type AutomationSettings } from "./automationSettings.js";
import { runWithTenantScope } from "./tenantContext.js";
import { getCurrentBusinessConfig } from "./pricingSettings.js";
import { getPartnerRatingSummaries } from "./ratings.js";
import { getPartnerWorkload, hasPartnerCapacity, refreshPartnerBusy, withPartnerCapacityLock } from "./partnerCapacity.js";
import { partnerCanAccessServiceJob } from "./partnerEligibility.js";

// Configurable via env so ops can tune without a redeploy of business logic.
export const OFFER_TIMEOUT_SECONDS = Number(process.env.DELIVERY_OFFER_TIMEOUT_SECONDS) || 30;
export const INITIAL_RADIUS_KM = Number(process.env.DELIVERY_INITIAL_RADIUS_KM) || 3;
export const MAX_RADIUS_KM = Number(process.env.DELIVERY_MAX_RADIUS_KM) || 12;
export const RADIUS_STEP_KM = Number(process.env.DELIVERY_RADIUS_STEP_KM) || 3;
export const MAX_OFFER_ATTEMPTS = Number(process.env.DELIVERY_MAX_OFFER_ATTEMPTS) || 3;
const PARTNER_LOCATION_MAX_AGE_MS = 90_000;

// How long a customer waits for a delivery partner before the order is
// auto-cancelled once the partner search has begun (spec section 14). The
// countdown starts at the moment the platform starts broadcasting the offer.
export const PARTNER_SEARCH_AUTO_CANCEL_MS = Number(process.env.PARTNER_SEARCH_AUTO_CANCEL_MS) || 5 * 60_000;

// setTimeout handles for pending offer-expiry / retry checks, keyed by order
// id. Node keeps a process alive while any of these are pending, so every
// path that resolves an order (claimed, cancelled, exhausted) clears its
// entry — otherwise a 30-second-away timer outlives a short-lived caller
// such as a test process.
const pendingTimers = new Map<string, NodeJS.Timeout>();

function scheduleOrderTimer(orderId: unknown, ms: number, fn: () => void): void {
  const key = String(orderId);
  const existing = pendingTimers.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingTimers.delete(key);
    fn();
  }, ms);
  pendingTimers.set(key, timer);
}

export function clearOrderTimers(orderId: unknown): void {
  const key = String(orderId);
  const existing = pendingTimers.get(key);
  if (existing) {
    clearTimeout(existing);
    pendingTimers.delete(key);
  }
}

type ScoredPartner = {
  partner: any;
  distanceKm: number;
  etaToStoreMinutes: number;
  score: number;
  scoreBreakdown: Record<string, number>;
};

async function eligiblePartnersNear(latitude: number, longitude: number, radiusKm: number, excludeIds: string[] = [], settings?: AutomationSettings, scope?: { tenantId?: string | null; branchId?: unknown; service?: string }): Promise<ScoredPartner[]> {
  if (!isValidCoordinate(latitude, longitude)) return [];
  const automation = settings ?? (await getAutomationSettings());
  const maxDistanceMeters = radiusKm * 1000;

  const raw: any[] = await User.aggregate([
    {
      $geoNear: {
        near: { type: "Point", coordinates: [longitude, latitude] },
        distanceField: "distanceMeters",
        maxDistance: maxDistanceMeters,
        spherical: true,
        key: "location",
      },
    },
    {
      $match: {
        role: "DELIVERY_PARTNER",
        status: "ACTIVE",
        partnerApprovalStatus: "APPROVED",
        partnerOnline: true,
        location: { $exists: true, $ne: null },
        locationUpdatedAt: { $gte: new Date(Date.now() - PARTNER_LOCATION_MAX_AGE_MS) },
        ...(excludeIds.length > 0 ? { _id: { $nin: excludeIds.map((id) => new mongoose.Types.ObjectId(id)) } } : {}),
      },
    },
    {
      $project: {
        distanceMeters: 1,
        name: 1,
        email: 1,
        phone: 1,
        currentLatitude: 1,
        currentLongitude: 1,
        partnerAcceptanceRate: 1,
        partnerRecentRejectionRate: 1,
        partnerRating: 1,
        partnerOnline: 1,
        partnerBusy: 1,
        partnerLastAssignedAt: 1,
        partnerAllowedServices: 1,
        tenantId: 1,
        branchId: 1,
        assignedBranchIds: 1,
      },
    },
  ]);
  // A newly provisioned/test database can briefly lack the 2dsphere index or
  // legacy accounts may have GPS coordinates without the GeoJSON field. Use a
  // bounded coordinate fallback so a valid, nearby partner is not silently
  // omitted while retaining a bounded query for large deployments.
  if (!raw.length) {
    const latDelta = radiusKm / 111;
    const lonDelta = radiusKm / Math.max(111 * Math.cos(latitude * Math.PI / 180), 1);
    const fallback: any[] = await User.find({
      role: "DELIVERY_PARTNER", status: "ACTIVE", partnerApprovalStatus: "APPROVED", partnerOnline: true,
      currentLatitude: { $gte: latitude - latDelta, $lte: latitude + latDelta },
      currentLongitude: { $gte: longitude - lonDelta, $lte: longitude + lonDelta },
      locationUpdatedAt: { $gte: new Date(Date.now() - PARTNER_LOCATION_MAX_AGE_MS) },
    }).lean();
    for (const partner of fallback) {
      const distance = haversineKm({ latitude, longitude }, { latitude: Number(partner.currentLatitude), longitude: Number(partner.currentLongitude) });
      if (distance <= radiusKm) raw.push({ ...partner, distanceMeters: distance * 1000 });
    }
  }

  const [ratingSummaries, workloads] = await Promise.all([
    getPartnerRatingSummaries(raw.map((partner: any) => partner._id)),
    Promise.all(raw.map((partner: any) => getPartnerWorkload(partner._id))),
  ]);
  const workType = scope?.service === "Parcel" ? "PARCEL" : scope?.service === "Bike Taxi" ? "RIDE" : "FOOD";
  return raw
    .filter((partner: any, index: number) => Boolean(scope?.branchId) && partnerCanAccessServiceJob(partner, { service: scope?.service ?? "Food", tenantId: scope?.tenantId, branchId: scope?.branchId }) && hasPartnerCapacity(workloads[index], workType, automation.dispatch.maxConcurrentFoodOrders))
    .map((partner: any) => {
      const distanceKm = Math.round((partner.distanceMeters / 1000) * 100) / 100;
      const rating = ratingSummaries.get(String(partner._id))?.rating ?? 0;
      return scorePartner({ ...partner, partnerRating: rating, currentLatitude: partner.currentLatitude, currentLongitude: partner.currentLongitude }, radiusKm, distanceKm, automation);
    })
    .sort((a, b) => b.score - a.score);
}

function scorePartner(partner: any, radiusKm: number, distanceKm: number, settings: AutomationSettings): ScoredPartner {
  const etaToStoreMinutes = Math.round((distanceKm / settings.dispatch.averageCitySpeedKmph) * 60);
  const now = Date.now();
  const idleMinutes = partner.partnerLastAssignedAt ? Math.max(0, (now - new Date(partner.partnerLastAssignedAt).getTime()) / 60_000) : 60;
  const acceptanceRate = clamp01(Number(partner.partnerAcceptanceRate ?? 1));
  const rejectionRate = clamp01(Number(partner.partnerRecentRejectionRate ?? 0));
  const rating = Math.max(0, Math.min(5, Number(partner.partnerRating ?? 0))) / 5;

  const distanceScore = Math.max(0, 1 - distanceKm / Math.max(radiusKm, 1));
  const arrivalScore = Math.max(0, 1 - Math.abs(etaToStoreMinutes - settings.dispatch.targetArrivalBufferMinutes) / 30);
  const availabilityScore = partner.partnerOnline && !partner.partnerBusy ? 1 : 0;
  const reliabilityScore = Math.max(0, acceptanceRate * 0.55 + (1 - rejectionRate) * 0.25 + rating * 0.2);
  const fairnessScore = Math.min(1, idleMinutes / 45);
  const workloadScore = partner.partnerBusy ? 0 : 1;
  const weights = settings.dispatch.weights;
  const score =
    distanceScore * weights.distance +
    arrivalScore * weights.arrival +
    availabilityScore * weights.availability +
    reliabilityScore * weights.reliability +
    fairnessScore * weights.fairness +
    workloadScore * weights.workload;

  return {
    partner,
    distanceKm,
    etaToStoreMinutes,
    score: Math.round(score * 100) / 100,
    scoreBreakdown: {
      distance: Math.round(distanceScore * 100),
      arrival: Math.round(arrivalScore * 100),
      availability: Math.round(availabilityScore * 100),
      reliability: Math.round(reliabilityScore * 100),
      fairness: Math.round(fairnessScore * 100),
      workload: Math.round(workloadScore * 100),
    },
  };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Sends the delivery opportunity to every eligible nearby partner at once
 * (spec section 25-26). Nothing here decides a winner — that happens
 * atomically in claimDelivery() the moment one of them accepts.
 */
export async function broadcastDeliveryOffer(orderId: unknown, attempt = 1, radiusKm = INITIAL_RADIUS_KM): Promise<void> {
  const order: any = await Order.findById(orderId);
  if (!order || order.partnerId || !["NONE", "EXPIRED"].includes(order.deliveryOfferStatus)) return;

  // The 5-minute partner-search deadline is anchored to the moment the search
  // begins, once. If it was never set (e.g. an order promoted straight into a
  // retry), anchor it now.
  if (!order.autoCancelDeadlineAt) {
    order.autoCancelDeadlineAt = new Date(Date.now() + PARTNER_SEARCH_AUTO_CANCEL_MS);
    await order.save();
  }

  const scope = { tenantId: order.tenantId ?? null, role: "SYSTEM", branchIds: order.branchId ? [String(order.branchId)] : [], legacyOnly: !order.tenantId, vendorId: String(order.restaurantId) };
  const baseSettings = await getAutomationSettings();
  const businessConfig = await runWithTenantScope(scope, () => getCurrentBusinessConfig());
  const dispatchOverride = businessConfig.delivery?.dispatch ?? businessConfig.dispatch ?? {};
  const settings: AutomationSettings = { ...baseSettings, dispatch: { ...baseSettings.dispatch, ...dispatchOverride } };
  if (attempt === 1) radiusKm = settings.dispatch.initialRadiusKm;
  const nearby = await runWithTenantScope(scope,
    () => eligiblePartnersNear(order.restaurantLatitude, order.restaurantLongitude, radiusKm, [], settings, { tenantId: order.tenantId ?? null, branchId: order.branchId ?? null }));

  if (!nearby.length) {
    if (attempt >= settings.dispatch.maxOfferAttempts) {
      order.deliveryOfferStatus = "EXPIRED";
      order.events.push({ event: "DELIVERY_OFFER_EXHAUSTED", actorType: "system", metadata: { attempt, radiusKm } });
      await order.save();
      emitToAdmin("delivery:offer_exhausted", { orderId: String(order._id), orderNumber: order.orderNumber });
      return;
    }
    // Nobody nearby yet — widen the search and try again shortly rather than
    // leaving the customer waiting indefinitely with no visible progress.
    order.deliveryOfferAttempts = attempt;
    order.deliveryOfferRadiusKm = radiusKm;
    order.events.push({ event: "DELIVERY_OFFER_NO_PARTNERS", actorType: "system", metadata: { attempt, radiusKm } });
    await order.save();
    scheduleOrderTimer(orderId, 15_000, () => void broadcastDeliveryOffer(orderId, attempt + 1, Math.min(radiusKm + settings.dispatch.radiusStepKm, settings.dispatch.maxRadiusKm)));
    return;
  }

  const offeredIds = nearby.map((n) => String(n.partner._id));
  order.deliveryOfferStatus = "OFFERING";
  order.deliveryOfferedPartnerIds = offeredIds;
  order.deliveryOfferStartedAt = new Date();
  order.deliveryOfferExpiresAt = new Date(Date.now() + settings.dispatch.offerTimeoutSeconds * 1000);
  order.deliveryOfferRadiusKm = radiusKm;
  order.deliveryOfferAttempts = attempt;
  order.events.push({ event: "DELIVERY_OFFER_STARTED", eventType: "PARTNER_SEARCH_STARTED", actorType: "system", metadata: { offeredTo: offeredIds, radiusKm, attempt, scoring: nearby.map((n) => ({ partnerId: String(n.partner._id), score: n.score, pickupDistanceKm: Math.round(n.distanceKm * 10) / 10, etaToStoreMinutes: n.etaToStoreMinutes, breakdown: n.scoreBreakdown })) } });
  await order.save();

  const payload = {
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    pickup: { name: order.restaurantName, latitude: order.restaurantLatitude, longitude: order.restaurantLongitude, area: order.restaurantArea },
    dropDistanceKm: dropDistanceKm(order),
    total: order.bill?.total ?? 0,
    expiresAt: order.deliveryOfferExpiresAt,
  };

  for (const { partner, distanceKm, etaToStoreMinutes, score, scoreBreakdown } of nearby) {
    emitToPartner(partner._id, "delivery:offer", {
      ...payload,
      pickupDistanceKm: Math.round(distanceKm * 10) / 10,
      distanceToRestaurantKm: Math.round(distanceKm * 10) / 10,
      estimatedArrivalMin: etaToStoreMinutes,
      etaToStoreMinutes,
      dispatchScore: score,
      scoreBreakdown,
    });
    void notifyUser(
      partner._id,
      "New Delivery Available",
      `Pickup: ${order.restaurantName} • ₹${Math.round(order.bill?.total ?? 0)}`,
      { type: "DELIVERY_OFFER", orderId: String(order._id) },
      "DELIVERY",
    );
  }

  emitToAdmin("delivery:offer_started", { orderId: String(order._id), orderNumber: order.orderNumber, offeredTo: offeredIds.length });

  // Auto-expire if nobody accepts in time.
  scheduleOrderTimer(order._id, settings.dispatch.offerTimeoutSeconds * 1000 + 500, () => void expireOfferIfStale(order._id));
}

/** Heads-up notification while the restaurant prepares; actionable offers still start at READY_FOR_PICKUP. */
export async function notifyNearbyPartnersOrderAccepted(order: {
  _id: unknown; orderNumber: string; restaurantName?: string | null; restaurantLatitude: number; restaurantLongitude: number;
  tenantId?: string | null; branchId?: unknown;
  predictedReadyAt?: Date | null;
}): Promise<void> {
  const automation = await getAutomationSettings();
  const nearby = await eligiblePartnersNear(
    Number(order.restaurantLatitude), Number(order.restaurantLongitude),
    automation.dispatch.initialRadiusKm, [], automation, { tenantId: order.tenantId ?? null, branchId: order.branchId ?? null, service: "Food" },
  );
  const readyInMinutes = order.predictedReadyAt
    ? Math.max(0, Math.ceil((new Date(order.predictedReadyAt).getTime() - Date.now()) / 60_000))
    : null;
  const restaurantName = order.restaurantName || "Nearby restaurant";

  for (const { partner, distanceKm, etaToStoreMinutes } of nearby) {
    const data = {
      type: "UPCOMING_DELIVERY",
      orderId: String(order._id),
      orderNumber: order.orderNumber,
      pickupName: restaurantName,
      pickupDistanceKm: Math.round(distanceKm * 10) / 10,
      etaToStoreMinutes,
      readyInMinutes,
    };
    emitToPartner(partner._id, "delivery:upcoming", data);
    void notifyUser(
      partner._id,
      "Upcoming delivery nearby",
      `${restaurantName} • approximately ${readyInMinutes ?? 0} min preparation`,
      data,
      "DELIVERY",
    );
  }
}

/** Notify nearby online partners about immediately claimable ride, parcel, or store jobs. */
export async function notifyNearbyPartnersServiceJob(job: {
  _id: unknown; reference: string; service: string; total: number;
  tenantId?: string | null; branchId?: unknown;
  details?: Record<string, any>;
}): Promise<void> {
  const details = job.details ?? {};
  const latitude = Number(details.pickupLatitude);
  const longitude = Number(details.pickupLongitude);
  if (!isValidCoordinate(latitude, longitude)) {
    console.warn(`[delivery] ${job.reference} has no valid pickup coordinates; partner push was not sent.`);
    return;
  }
  const automation = await getAutomationSettings();
  const scope = { tenantId: job.tenantId ?? null, branchId: job.branchId ?? null, service: job.service };
  const nearby = await eligiblePartnersNear(latitude, longitude, automation.dispatch.initialRadiusKm, [], automation, scope);
  for (const { partner, distanceKm, etaToStoreMinutes } of nearby) {
    const data = {
      type: "SERVICE_JOB_AVAILABLE",
      jobId: String(job._id),
      reference: job.reference,
      service: job.service,
      pickupDistanceKm: Math.round(distanceKm * 10) / 10,
      etaToStoreMinutes,
    };
    emitToPartner(partner._id, "service:job_available", data);
    void notifyUser(
      partner._id,
      `New ${job.service} request nearby`,
      `${job.reference} • pickup ${Math.round(distanceKm * 10) / 10} km away • ₹${Math.round(job.total)}`,
      data,
      "DELIVERY",
    );
  }
}

function dropDistanceKm(order: any): number {
  const addr = order.deliveryAddress ?? {};
  if (!isValidCoordinate(addr.latitude, addr.longitude)) return 0;
  return Math.round(haversineKm({ latitude: order.restaurantLatitude, longitude: order.restaurantLongitude }, { latitude: addr.latitude, longitude: addr.longitude }) * 10) / 10;
}

async function expireOfferIfStale(orderId: unknown): Promise<void> {
  const order: any = await Order.findOneAndUpdate(
    { _id: orderId, deliveryOfferStatus: "OFFERING", partnerId: null, deliveryOfferExpiresAt: { $lte: new Date() } },
    { $set: { deliveryOfferStatus: "EXPIRED" } },
    { new: true },
  );
  if (!order) return; // already claimed, or not actually expired yet

  order.events.push({ event: "DELIVERY_OFFER_EXPIRED", actorType: "system", metadata: { attempt: order.deliveryOfferAttempts } });
  await order.save();

  for (const partnerId of order.deliveryOfferedPartnerIds) emitToPartner(partnerId, "delivery:offer_closed", { orderId: String(order._id), reason: "EXPIRED" });

  // Retry with a wider net, up to the attempt cap.
  const settings = await getAutomationSettings();
  const nextAttempt = (order.deliveryOfferAttempts ?? 1) + 1;
  const nextRadius = Math.min((order.deliveryOfferRadiusKm ?? settings.dispatch.initialRadiusKm) + settings.dispatch.radiusStepKm, settings.dispatch.maxRadiusKm);
  if (nextAttempt <= settings.dispatch.maxOfferAttempts) {
    void broadcastDeliveryOffer(orderId, nextAttempt, nextRadius);
  } else {
    emitToAdmin("delivery:offer_exhausted", { orderId: String(order._id), orderNumber: order.orderNumber });
    void notifyAdminEscalation(order);
  }
}

async function notifyAdminEscalation(order: any): Promise<void> {
  // No dedicated "admin broadcast" channel for push exists yet; the socket
  // emit above plus the AuditLog entry written by the caller covers
  // visibility for now (see spec section 41 — "notify admin if necessary").
  console.warn(`[delivery] order ${order.orderNumber} exhausted all delivery-offer attempts and needs manual assignment.`);
}

export type ClaimResult =
  | { ok: true; order: any }
  | { ok: false; code: "ORDER_NOT_FOUND" }
  | { ok: false; code: "OFFER_EXPIRED" }
  | { ok: false; code: "ORDER_ALREADY_ASSIGNED" }
  | { ok: false; code: "ORDER_NOT_READY" }
  | { ok: false; code: "PARTNER_NOT_ELIGIBLE" }
  | { ok: false; code: "PARTNER_LOCATION_STALE" }
  | { ok: false; code: "PARTNER_HAS_ACTIVE_TASK" }
  | { ok: false; code: "PARTNER_CAPACITY_REACHED" }
  | { ok: false; code: "PARTNER_CAPACITY_BUSY" };

/**
 * The one function that decides who gets a delivery. Multiple partners can
 * call this for the same order at the same instant (spec section 27) — only
 * one write can match the guarded filter below, so MongoDB itself resolves
 * the race; there is no read-then-write window for two partners to both
 * "win".
 */
async function claimDeliveryForPartner(orderId: string, partner: { _id: unknown; name: string; status: string; partnerApprovalStatus?: string; partnerOnline?: boolean; partnerBusy?: boolean; currentLatitude?: number | null; currentLongitude?: number | null; locationUpdatedAt?: Date | string | null }): Promise<ClaimResult> {
  if (!isPartnerEligible(partner as any)) return { ok: false, code: "PARTNER_NOT_ELIGIBLE" };
  const orderScope: any = await Order.findById(orderId, { tenantId: 1, branchId: 1 }).lean();
  if (!orderScope) return { ok: false, code: "ORDER_NOT_FOUND" };
  if (!partnerCanAccessServiceJob(partner, { ...orderScope, service: "Food" })) return { ok: false, code: "PARTNER_NOT_ELIGIBLE" };
  const locationAge = partner.locationUpdatedAt ? Date.now() - new Date(partner.locationUpdatedAt).getTime() : Infinity;
  if (!isValidCoordinate(partner.currentLatitude, partner.currentLongitude) || !Number.isFinite(locationAge) || locationAge < -10_000 || locationAge > PARTNER_LOCATION_MAX_AGE_MS) {
    return { ok: false, code: "PARTNER_LOCATION_STALE" };
  }

  const [workload, automation] = await Promise.all([getPartnerWorkload(partner._id), getAutomationSettings()]);
  if (!hasPartnerCapacity(workload, "FOOD", automation.dispatch.maxConcurrentFoodOrders)) return { ok: false, code: "PARTNER_CAPACITY_REACHED" };

  const now = new Date();
  const partnerFinance: any = await User.findById(partner._id, { deliveryPayoutPercent: 1 }).lean();
  const payoutPercent = Number.isFinite(Number(partnerFinance?.deliveryPayoutPercent)) ? Number(partnerFinance.deliveryPayoutPercent) : 90;
  const payoutOrder: any = await Order.findById(orderId, { bill: 1 }).lean();
  const partnerPayout = Math.round(Number(payoutOrder?.bill?.deliveryFee ?? 0) * payoutPercent / 100);
  // The guard clause IS the concurrency control: only a document that is
  // still unclaimed and still offering can be matched, and findOneAndUpdate
  // is a single atomic operation at the storage engine level.
  const claimed = await Order.findOneAndUpdate(
    {
      _id: orderId,
      partnerId: null,
      deliveryOfferStatus: "OFFERING",
      deliveryOfferExpiresAt: { $gt: now },
      status: "READY_FOR_PICKUP",
    },
    {
      $set: { partnerId: partner._id, partnerName: partner.name, status: "DELIVERY_PARTNER_ASSIGNED", deliveryOfferStatus: "ASSIGNED", partnerEtaToStoreMinutes: null, autoCancelDeadlineAt: null, "bill.deliveryPartnerPayout": partnerPayout, "bill.partnerPayoutPercent": payoutPercent, "bill.platformNetRevenue": Number(payoutOrder?.bill?.platformFee ?? 0) + Number(payoutOrder?.bill?.deliveryFee ?? 0) + Number(payoutOrder?.bill?.vendorCommission ?? 0) - partnerPayout },
      $push: {
        statusHistory: { status: "DELIVERY_PARTNER_ASSIGNED", actorId: partner._id, actorRole: "DELIVERY_PARTNER", at: now },
        events: { event: "DELIVERY_PARTNER_ASSIGNED", eventType: "PARTNER_ASSIGNED", oldStatus: "READY_FOR_PICKUP", newStatus: "DELIVERY_PARTNER_ASSIGNED", actorType: "partner", actorId: partner._id, at: now },
      },
    },
    { new: true },
  );

  if (claimed) {
    clearOrderTimers(claimed._id);
    await User.updateOne({ _id: partner._id }, { $set: { partnerBusy: true, partnerLastAssignedAt: now } });

    for (const otherId of claimed.deliveryOfferedPartnerIds) {
      if (String(otherId) === String(partner._id)) continue;
      emitToPartner(otherId, "delivery:offer_closed", { orderId: String(claimed._id), reason: "ASSIGNED" });
    }
    emitOrderUpdate(claimed, "order:update", { orderId: String(claimed._id), status: claimed.status });
    void notifyUser(claimed.customerId, "Driver assigned", `${partner.name} is heading to pick up your order.`, { type: "PARTNER_ASSIGNED", orderId: String(claimed._id) }, "ORDER");
    return { ok: true, order: claimed };
  }

  // Lost the race (or the offer had already expired, or the order doesn't
  // exist). Distinguish those so the app can show the right message instead
  // of a generic error.
  const current: any = await Order.findById(orderId).lean();
  if (!current) return { ok: false, code: "ORDER_NOT_FOUND" };
  if (current.partnerId) return { ok: false, code: "ORDER_ALREADY_ASSIGNED" };
  if (current.deliveryOfferStatus !== "OFFERING" || (current.deliveryOfferExpiresAt && current.deliveryOfferExpiresAt <= now)) {
    return { ok: false, code: "OFFER_EXPIRED" };
  }
  return { ok: false, code: "ORDER_ALREADY_ASSIGNED" };
}

export async function claimDelivery(orderId: string, partner: Parameters<typeof claimDeliveryForPartner>[1]): Promise<ClaimResult> {
  const reservation = await withPartnerCapacityLock(partner._id, async (latestPartner) =>
    claimDeliveryForPartner(orderId, { ...partner, ...latestPartner, name: latestPartner.name, status: latestPartner.status, partnerApprovalStatus: latestPartner.partnerApprovalStatus, partnerOnline: latestPartner.partnerOnline }),
  );
  if (!reservation.acquired) return { ok: false, code: "PARTNER_CAPACITY_BUSY" };
  return reservation.value;
}

/**
 * Safely detaches a partner from an order that they can no longer complete
 * (cancelled, went offline, timed out) and restarts the search (spec 42).
 */
export async function unassignPartner(orderId: unknown, reason: string): Promise<void> {
  const previous: any = await Order.findById(orderId, { partnerId: 1 }).lean();
  const order: any = await Order.findOneAndUpdate(
    { _id: orderId, partnerId: { $ne: null }, status: { $nin: ["DELIVERED", "CANCELLED_BY_ADMIN", "CANCELLED_BY_CUSTOMER", "AUTO_CANCELLED"] } },
    {
      $set: { partnerId: null, partnerName: null, status: "READY_FOR_PICKUP", deliveryOfferStatus: "NONE" },
      $push: { events: { event: "DELIVERY_PARTNER_UNASSIGNED", actorType: "system", metadata: { reason } } },
    },
    { new: true },
  );
  if (!order) return;
  if (previous?.partnerId) await refreshPartnerBusy(previous.partnerId);

  emitOrderUpdate(order, "order:update", { orderId: String(order._id), status: order.status, reason });
  void notifyUser(order.customerId, "Finding a new delivery partner", "Your previous delivery partner became unavailable — we're reassigning your order.", { type: "PARTNER_REASSIGNING", orderId: String(order._id) }, "ORDER");
  void broadcastDeliveryOffer(order._id);
}

/**
 * Admin call-center assign: pin a specific online partner to a READY_FOR_PICKUP
 * order without waiting for the broadcast race. Used when ops takes a phone
 * order and already knows which rider will deliver it.
 */
async function adminAssignPartnerForPartner(
  orderId: string,
  partner: { _id: unknown; name: string; status: string; partnerApprovalStatus?: string; partnerOnline?: boolean; partnerBusy?: boolean },
  actorId: unknown,
): Promise<ClaimResult> {
  if (!isPartnerEligible(partner as any)) return { ok: false, code: "PARTNER_NOT_ELIGIBLE" };
  const scopeOrder: any = await Order.findById(orderId, { tenantId: 1, branchId: 1 }).lean();
  if (!scopeOrder || !partnerCanAccessServiceJob(partner, { ...scopeOrder, service: "Food" })) return { ok: false, code: "PARTNER_NOT_ELIGIBLE" };

  const [workload, automation] = await Promise.all([getPartnerWorkload(partner._id), getAutomationSettings()]);
  if (!hasPartnerCapacity(workload, "FOOD", automation.dispatch.maxConcurrentFoodOrders)) return { ok: false, code: "PARTNER_CAPACITY_REACHED" };

  const now = new Date();
  const partnerFinance: any = await User.findById(partner._id, { deliveryPayoutPercent: 1 }).lean();
  const payoutPercent = Number.isFinite(Number(partnerFinance?.deliveryPayoutPercent)) ? Number(partnerFinance.deliveryPayoutPercent) : 90;
  const payoutOrder: any = await Order.findById(orderId, { bill: 1 }).lean();
  const partnerPayout = Math.round(Number(payoutOrder?.bill?.deliveryFee ?? 0) * payoutPercent / 100);
  clearOrderTimers(orderId);

  const assigned = await Order.findOneAndUpdate(
    {
      _id: orderId,
      partnerId: null,
      status: "READY_FOR_PICKUP",
    },
    {
      $set: {
        partnerId: partner._id,
        partnerName: partner.name,
        status: "DELIVERY_PARTNER_ASSIGNED",
        deliveryOfferStatus: "ASSIGNED",
        partnerEtaToStoreMinutes: null,
        deliveryPartnerAssignedAt: now,
        autoCancelDeadlineAt: null,
        deliveryOfferExpiresAt: null,
        "bill.deliveryPartnerPayout": partnerPayout,
        "bill.partnerPayoutPercent": payoutPercent,
        "bill.platformNetRevenue": Number(payoutOrder?.bill?.platformFee ?? 0) + Number(payoutOrder?.bill?.deliveryFee ?? 0) + Number(payoutOrder?.bill?.vendorCommission ?? 0) - partnerPayout,
      },
      $push: {
        statusHistory: { status: "DELIVERY_PARTNER_ASSIGNED", actorId, actorRole: "ADMIN", at: now },
        events: {
          event: "DELIVERY_PARTNER_ASSIGNED",
          eventType: "PARTNER_ASSIGNED",
          oldStatus: "READY_FOR_PICKUP",
          newStatus: "DELIVERY_PARTNER_ASSIGNED",
          actorType: "admin",
          actorId,
          at: now,
          metadata: { source: "ADMIN_DIRECT_ASSIGN" },
        },
      },
    },
    { new: true },
  );

  if (!assigned) {
    const current: any = await Order.findById(orderId).lean();
    if (!current) return { ok: false, code: "ORDER_NOT_FOUND" };
    if (current.partnerId) return { ok: false, code: "ORDER_ALREADY_ASSIGNED" };
    return { ok: false, code: "ORDER_NOT_READY" };
  }

  for (const otherId of assigned.deliveryOfferedPartnerIds ?? []) {
    if (String(otherId) === String(partner._id)) continue;
    emitToPartner(otherId, "delivery:offer_closed", { orderId: String(assigned._id), reason: "ASSIGNED" });
  }

  await User.updateOne({ _id: partner._id }, { $set: { partnerBusy: true, partnerLastAssignedAt: now } });
  emitOrderUpdate(assigned, "order:update", { orderId: String(assigned._id), status: assigned.status });
  const assignmentPayload = {
    type: "ADMIN_ASSIGNED",
    orderId: String(assigned._id),
    orderNumber: assigned.orderNumber,
    status: assigned.status,
    partnerId: String(partner._id),
    partnerName: partner.name,
    order: assigned,
  };
  emitToPartner(partner._id, "delivery:assigned", assignmentPayload);
  void notifyUser(assigned.customerId, "Driver assigned", `${partner.name} will deliver your order.`, { type: "PARTNER_ASSIGNED", orderId: String(assigned._id) }, "ORDER");
  void notifyUser(partner._id, "New delivery assigned", `Admin assigned you order ${assigned.orderNumber}.`, assignmentPayload, "DELIVERY");
  return { ok: true, order: assigned };
}

export async function adminAssignPartner(
  orderId: string,
  partner: { _id: unknown; name: string; status: string; partnerApprovalStatus?: string; partnerOnline?: boolean; partnerBusy?: boolean },
  actorId: unknown,
): Promise<ClaimResult> {
  const reservation = await withPartnerCapacityLock(partner._id, async (latestPartner) =>
    adminAssignPartnerForPartner(orderId, { ...partner, name: latestPartner.name, status: latestPartner.status, partnerApprovalStatus: latestPartner.partnerApprovalStatus, partnerOnline: latestPartner.partnerOnline }, actorId),
  );
  if (!reservation.acquired) return { ok: false, code: "PARTNER_CAPACITY_BUSY" };
  return reservation.value;
}

export async function restaurantEligiblePartnersCount(restaurantId: unknown): Promise<number> {
  const restaurant: any = await Restaurant.findById(restaurantId, { latitude: 1, longitude: 1, serviceRadiusKm: 1, tenantId: 1, branchId: 1 }).lean();
  if (!restaurant) return 0;
  const radiusKm = Number(restaurant.serviceRadiusKm);
  if (!Number.isFinite(radiusKm) || radiusKm <= 0) return 0;
  const nearby = await eligiblePartnersNear(
    restaurant.latitude,
    restaurant.longitude,
    radiusKm,
    [],
    undefined,
    { tenantId: restaurant.tenantId ?? null, branchId: restaurant.branchId, service: "Food" },
  );
  return nearby.length;
}
