import { Router } from "express";
import { notifyUser } from "../lib/push.js";
import { randomInt } from "node:crypto";
import { Fresh365Delivery, Order, OrderRating, PartnerSettlement, Review, ServiceOrder, User } from "../models.js";
import { requireRole, canPartner, type AuthedRequest } from "../lib/auth.js";
import { ok, fail } from "../lib/http.js";
import { estimateTravelMinutes, haversineKm, isValidCoordinate, ORDER_PREPARATION_MINUTES } from "../lib/geo.js";
import { emitOrderUpdate } from "../lib/realtime.js";
import { unassignPartner } from "../lib/delivery.js";
import { ACTIVE_DELIVERY_STATUSES } from "../lib/orderState.js";
import { getPartnerRatingSummary } from "../lib/ratings.js";
import { getAutomationSettings } from "../lib/automationSettings.js";
import { getPartnerWorkload, hasPartnerCapacity, refreshPartnerBusy, withPartnerCapacityLock } from "../lib/partnerCapacity.js";
import { partnerCanAccessServiceJob } from "../lib/partnerEligibility.js";

export const partnerRouter = Router();
partnerRouter.use(requireRole(canPartner, "Delivery partner access required"));
const PARTNER_LOCATION_MAX_AGE_MS = 90_000;

const publicProfile = (u: any, rating: { rating: number; ratingCount: number }) => ({
  id: String(u._id),
  name: u.name,
  email: u.email,
  phone: u.phone ?? null,
  status: u.status,
  vehicleType: u.vehicleType,
  vehicleNumber: u.vehicleNumber,
  licenceNumber: u.licenceNumber,
  rcNumber: u.rcNumber,
  photoUrl: u.photoUrl,
  partnerApprovalStatus: u.partnerApprovalStatus,
  allowedServices: Array.isArray(u.partnerAllowedServices) ? u.partnerAllowedServices : ["FOOD", "GROCERY", "VEGETABLES", "MEAT", "BIKE_TAXI", "PARCEL"],
  tenantId: u.tenantId ?? null,
  branchId: u.branchId ? String(u.branchId) : null,
  partnerOnline: u.partnerOnline,
  partnerBusy: u.partnerBusy,
  partnerRating: rating.rating,
  partnerRatingCount: rating.ratingCount,
  partnerCompletedDeliveries: u.partnerCompletedDeliveries,
  deliveryPayoutPercent: u.deliveryPayoutPercent ?? 90,
  settlementFrequency: u.settlementFrequency ?? "WEEKLY",
});

partnerRouter.get("/status", async (req: AuthedRequest, res) => {
  try {
    const locationUpdatedAt = req.user!.locationUpdatedAt ? new Date(req.user!.locationUpdatedAt) : null;
    const locationAge = locationUpdatedAt ? Date.now() - locationUpdatedAt.getTime() : Infinity;
    const gpsReady = isValidCoordinate(req.user!.currentLatitude, req.user!.currentLongitude) && Number.isFinite(locationAge) && locationAge >= -10_000 && locationAge <= PARTNER_LOCATION_MAX_AGE_MS;
    const [busy, workload, automation] = await Promise.all([refreshPartnerBusy(req.user!._id), getPartnerWorkload(req.user!._id), getAutomationSettings()]);
    res.json(ok({
      online: Boolean(req.user!.partnerOnline), busy, approvalStatus: req.user!.partnerApprovalStatus, locationUpdatedAt, gpsReady,
      allowedServices: Array.isArray((req.user as any).partnerAllowedServices) ? (req.user as any).partnerAllowedServices : ["FOOD", "GROCERY", "VEGETABLES", "MEAT", "BIKE_TAXI", "PARCEL"],
      capacity: { foodOrders: workload.foodOrders, maxFoodOrders: automation.dispatch.maxConcurrentFoodOrders, parcels: workload.parcels, rides: workload.rides, canAcceptFood: hasPartnerCapacity(workload, "FOOD", automation.dispatch.maxConcurrentFoodOrders), canAcceptParcel: hasPartnerCapacity(workload, "PARCEL", automation.dispatch.maxConcurrentFoodOrders), canAcceptRide: hasPartnerCapacity(workload, "RIDE", automation.dispatch.maxConcurrentFoodOrders) },
    }));
  } catch (e) {
    res.status(500).json(fail("PARTNER_STATUS_UNAVAILABLE", e instanceof Error ? e.message : "Could not load partner status"));
  }
});

partnerRouter.get("/profile", async (req: AuthedRequest, res) => {
  try {
    const rating = await getPartnerRatingSummary(req.user!._id);
    res.json(ok({ partner: publicProfile(req.user!, rating) }));
  } catch (e) {
    res.status(500).json(fail("PROFILE_UNAVAILABLE", e instanceof Error ? e.message : "Could not load partner profile"));
  }
});

// Partner-owned, read-only feedback. Customer identifiers, names, contact
// details, comments, photos and order addresses are deliberately omitted.
partnerRouter.get("/ratings", async (req: AuthedRequest, res) => {
  try {
    const partnerId = req.user!._id;
    const [foodRatings, serviceJobs, freshDeliveries] = await Promise.all([
      OrderRating.find({ partnerId, deliveryPartnerStars: { $gte: 1 } }, { deliveryPartnerStars: 1, createdAt: 1 }).sort({ createdAt: -1 }).lean(),
      ServiceOrder.find({ partnerId, status: { $in: ["DELIVERED", "COMPLETED"] } }, { _id: 1, service: 1 }).lean(),
      Fresh365Delivery.find({ partnerId, status: "DELIVERED" }, { _id: 1 }).lean(),
    ]);
    const serviceByOrder = new Map(serviceJobs.map((job: any) => [String(job._id), String(job.service ?? "Other delivery")]));
    const freshIds = new Set(freshDeliveries.map((delivery: any) => String(delivery._id)));
    const [serviceReviews, freshReviews] = await Promise.all([
      serviceByOrder.size ? Review.find({ subjectType: "SERVICE_ORDER", subjectId: { $in: [...serviceByOrder.keys()] }, status: "APPROVED" }, { stars: 1, tags: 1, createdAt: 1, subjectId: 1 }).sort({ createdAt: -1 }).lean() : [],
      freshIds.size ? Review.find({ subjectType: "FRESH365_DELIVERY", subjectId: { $in: [...freshIds] }, status: "APPROVED" }, { stars: 1, tags: 1, createdAt: 1, subjectId: 1 }).sort({ createdAt: -1 }).lean() : [],
    ]);
    const permittedTags = new Set(["ON_TIME", "POLITE", "PROFESSIONAL", "CAREFUL_HANDLING", "GOOD_COMMUNICATION", "FRIENDLY"]);
    const records = [
      ...foodRatings.map((row: any) => ({ id: String(row._id), service: "Food", stars: Number(row.deliveryPartnerStars), createdAt: row.createdAt, tags: [] as string[] })),
      ...serviceReviews.map((row: any) => ({ id: String(row._id), service: serviceByOrder.get(String(row.subjectId)) ?? "Other delivery", stars: Number(row.stars), createdAt: row.createdAt, tags: (row.tags ?? []).map((tag: unknown) => String(tag).trim().toUpperCase()).filter((tag: string) => permittedTags.has(tag)) })),
      ...freshReviews.map((row: any) => ({ id: String(row._id), service: "Fresh365", stars: Number(row.stars), createdAt: row.createdAt, tags: (row.tags ?? []).map((tag: unknown) => String(tag).trim().toUpperCase()).filter((tag: string) => permittedTags.has(tag)) })),
    ].filter((row) => Number.isInteger(row.stars) && row.stars >= 1 && row.stars <= 5).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const average = (rows: typeof records) => rows.length ? Math.round(rows.reduce((sum, row) => sum + row.stars, 0) / rows.length * 10) / 10 : null;
    const services = [...new Set(records.map((row) => row.service))].sort().map((service) => {
      const rows = records.filter((row) => row.service === service);
      return { service, rating: average(rows), count: rows.length };
    });
    const monthKey = (value: Date | string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit" }).format(new Date(value));
    const monthly = new Map<string, typeof records>();
    for (const row of records) {
      const key = monthKey(row.createdAt);
      const values = monthly.get(key) ?? [];
      values.push(row);
      monthly.set(key, values);
    }
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const page = Math.max(1, Number(req.query.page) || 1);
    res.json(ok({
      summary: { rating: average(records), count: records.length },
      services,
      trend: [...monthly.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-6).map(([month, rows]) => ({ month, rating: average(rows), count: rows.length })),
      history: records.slice((page - 1) * limit, page * limit),
      pagination: { page, limit, total: records.length, pages: Math.ceil(records.length / limit) },
    }));
  } catch (e) {
    res.status(500).json(fail("PARTNER_RATINGS_UNAVAILABLE", e instanceof Error ? e.message : "Could not load delivery feedback"));
  }
});

partnerRouter.post("/online", async (req: AuthedRequest, res) => {
  try {
    if (req.body?.value !== true && req.body?.value !== false) return res.status(400).json(fail("INVALID_STATUS", "value must be true or false."));
    const value = req.body.value as boolean;
    const user = req.user!;

    if (value && user.partnerApprovalStatus !== "APPROVED") {
      return res.status(403).json(fail("NOT_APPROVED", "Your account is pending admin approval and cannot go online yet."));
    }

    let locationUpdatedAt: Date | null = null;
    if (value) {
      if (user.status !== "ACTIVE") return res.status(403).json(fail("PARTNER_INACTIVE", "Your partner account is not active."));
      const latest: any = await User.findById(user._id, { currentLatitude: 1, currentLongitude: 1, locationUpdatedAt: 1 }).lean();
      const updatedAt = latest?.locationUpdatedAt ? new Date(latest.locationUpdatedAt) : null;
      const age = updatedAt ? Date.now() - updatedAt.getTime() : Infinity;
      if (!latest || !isValidCoordinate(latest.currentLatitude, latest.currentLongitude) || !updatedAt || !Number.isFinite(age) || age < -10_000 || age > PARTNER_LOCATION_MAX_AGE_MS) {
        return res.status(409).json(fail("FRESH_LOCATION_REQUIRED", "Capture a fresh GPS location before going online."));
      }
      locationUpdatedAt = updatedAt;
    }

    // Going offline mid-delivery does not abandon the customer — the active
    // job stays assigned; only the eligibility to receive NEW offers changes.
    await User.updateOne({ _id: user._id }, { $set: { partnerOnline: value, ...(value ? { partnerLastOnlineAt: new Date() } : {}) } });
    res.json(ok({ online: value, locationUpdatedAt }, value ? "You are online" : "You are offline"));
  } catch (e) {
    res.status(500).json(fail("STATUS_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update status"));
  }
});

// Spec section 32: latitude, longitude, accuracy, heading, speed, timestamp —
// pushed by the app every 5-10s while a delivery is active. This is the ONLY
// source of a partner's on-map position; nothing on the server simulates or
// interpolates movement.
partnerRouter.post("/location", async (req: AuthedRequest, res) => {
  try {
    const { latitude, longitude, accuracy, heading, speed, capturedAt } = req.body ?? {};
    if (!isValidCoordinate(latitude, longitude)) return res.status(400).json(fail("INVALID_LOCATION", "A valid latitude and longitude are required."));
    // Older app builds do not send capturedAt. Treat receipt as the fix time
    // for compatibility; updated clients should send the device fix timestamp.
    const capturedAtMs = capturedAt === undefined || capturedAt === null ? Date.now() : Number(capturedAt);
    const fixAgeMs = Date.now() - capturedAtMs;
    if (!Number.isFinite(capturedAtMs) || fixAgeMs < -10_000 || fixAgeMs > 60_000) return res.status(400).json(fail("STALE_LOCATION", "Send a fresh GPS fix and try again."));
    if (accuracy != null && (!Number.isFinite(Number(accuracy)) || Number(accuracy) < 0 || Number(accuracy) > 250)) return res.status(400).json(fail("INACCURATE_LOCATION", "GPS accuracy is too low. Move to an open area and try again."));

    const now = new Date();
    const fixTime = new Date(capturedAtMs);
    await User.updateOne({ _id: req.user!._id }, { $set: { currentLatitude: latitude, currentLongitude: longitude, locationUpdatedAt: fixTime, location: { type: "Point", coordinates: [longitude, latitude] } } });

    const activeOrder: any = await Order.findOne(
      { partnerId: req.user!._id, status: { $in: ACTIVE_DELIVERY_STATUSES } },
      { customerId: 1, restaurantId: 1, partnerId: 1, status: 1, restaurantLatitude: 1, restaurantLongitude: 1, deliveryAddress: 1, predictedReadyAt: 1, estimatedDeliveryMinutes: 1 },
    ).lean();

    if (activeOrder) {
      const drop = activeOrder.deliveryAddress ?? {};
      const vendor = { latitude: Number(activeOrder.restaurantLatitude), longitude: Number(activeOrder.restaurantLongitude) };
      const customer = { latitude: Number(drop.latitude), longitude: Number(drop.longitude) };
      let liveEtaMinutes = Number(activeOrder.estimatedDeliveryMinutes ?? 10);
      let remainingDistanceKm: number | null = null;

      if (isValidCoordinate(customer.latitude, customer.longitude) && isValidCoordinate(vendor.latitude, vendor.longitude)) {
        if (activeOrder.status === "ARRIVED") {
          liveEtaMinutes = 0;
          remainingDistanceKm = 0;
        } else if (activeOrder.status === "PICKED_UP" || activeOrder.status === "ON_THE_WAY") {
          remainingDistanceKm = haversineKm({ latitude, longitude }, customer);
          liveEtaMinutes = estimateTravelMinutes(remainingDistanceKm);
        } else {
          const toVendorKm = haversineKm({ latitude, longitude }, vendor);
          const vendorToCustomerKm = haversineKm(vendor, customer);
          remainingDistanceKm = toVendorKm + vendorToCustomerKm;
          const prepRemaining = activeOrder.predictedReadyAt
            ? Math.max(0, Math.ceil((new Date(activeOrder.predictedReadyAt).getTime() - now.getTime()) / 60_000))
            : ORDER_PREPARATION_MINUTES;
          liveEtaMinutes = estimateTravelMinutes(toVendorKm) + prepRemaining + estimateTravelMinutes(vendorToCustomerKm);
        }
        liveEtaMinutes = Math.max(0, Math.ceil(liveEtaMinutes));
        remainingDistanceKm = Math.round(remainingDistanceKm * 10) / 10;
        await Order.updateOne({ _id: activeOrder._id }, { $set: { liveEtaMinutes, remainingDistanceKm } });
      }

      emitOrderUpdate(activeOrder as any, "order:location", {
        orderId: String((activeOrder as any)._id),
        latitude,
        longitude,
        liveEtaMinutes,
        remainingDistanceKm,
        accuracy: accuracy ?? null,
        heading: heading ?? null,
        speed: speed ?? null,
        timestamp: fixTime,
      });
    }

    res.json(ok({ tracked: Boolean(activeOrder), locationUpdatedAt: fixTime }));
  } catch (e) {
    res.status(500).json(fail("LOCATION_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update location"));
  }
});

// A partner stuck on a job they cannot complete (vehicle broke down, etc.)
// releases themselves rather than leaving the customer waiting forever.
partnerRouter.post("/active-delivery/release", async (req: AuthedRequest, res) => {
  try {
    const order = await Order.findOne({ partnerId: req.user!._id, status: { $in: ACTIVE_DELIVERY_STATUSES } }, { _id: 1 }).lean();
    if (!order) return res.status(404).json(fail("NO_ACTIVE_DELIVERY", "You have no active delivery to release."));

    await unassignPartner(order._id, String(req.body?.reason ?? "PARTNER_UNABLE_TO_COMPLETE"));
    await refreshPartnerBusy(req.user!._id);
    res.json(ok(null, "Delivery released"));
  } catch (e) {
    res.status(500).json(fail("RELEASE_FAILED", e instanceof Error ? e.message : "Could not release this delivery"));
  }
});

partnerRouter.get("/earnings", async (req: AuthedRequest, res) => {
  try {
    const [completed, serviceCompleted, payments] = await Promise.all([
      Order.find({ partnerId: req.user!._id, status: "DELIVERED" }, { bill: 1, updatedAt: 1, orderNumber: 1 }).sort({ updatedAt: -1 }).lean(),
      ServiceOrder.find({ partnerId: req.user!._id, status: { $in: ["DELIVERED", "COMPLETED"] } }, { details: 1, updatedAt: 1, reference: 1 }).sort({ updatedAt: -1 }).lean(),
      PartnerSettlement.find({ partnerId: req.user!._id }).sort({ paidAt: -1 }).limit(500).lean(),
    ]);
    const currentPercent = Number((req.user as any).deliveryPayoutPercent ?? 90);
    const history = [
      ...completed.map((o: any) => { const deliveryFee = Math.max(0, Number(o.bill?.deliveryFee ?? 0)); const payoutPercent = Number(o.bill?.partnerPayoutPercent ?? currentPercent); const saved = o.bill?.deliveryPartnerPayout; const estimated = saved === undefined || saved === null || (Number(saved) <= 0 && deliveryFee > 0 && payoutPercent > 0); const amount = estimated ? Math.round(deliveryFee * payoutPercent / 100) : Math.max(0, Number(saved)); const paid = Math.min(amount, Number(o.bill?.partnerSettlementPaid ?? 0)); return { orderNumber: o.orderNumber, amount, paid, pending: amount - paid, deliveryFee, payoutPercent, estimated, at: o.updatedAt }; }),
      ...serviceCompleted.map((o: any) => { const deliveryFee = Math.max(0, Number(o.details?.deliveryFee ?? o.details?.fare ?? 0)); const payoutPercent = Number(o.details?.partnerPayoutPercent ?? currentPercent); const saved = o.details?.partnerPayout; const estimated = saved === undefined || saved === null || (Number(saved) <= 0 && deliveryFee > 0 && payoutPercent > 0); const amount = estimated ? Math.round(deliveryFee * payoutPercent / 100) : Math.max(0, Number(saved)); const paid = Math.min(amount, Number(o.details?.partnerSettlementPaid ?? 0)); return { orderNumber: o.reference, amount, paid, pending: amount - paid, deliveryFee, payoutPercent, estimated, at: o.updatedAt }; }),
    ].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
    const dateKey = (value: Date | string) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
    const todayKey = dateKey(new Date());
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", weekday: "short" }).format(new Date());
    const daysSinceMonday = ({ Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 } as Record<string, number>)[weekday] ?? 0;
    const todayDate = new Date(`${todayKey}T00:00:00Z`);
    todayDate.setUTCDate(todayDate.getUTCDate() - daysSinceMonday);
    const weekStartKey = todayDate.toISOString().slice(0, 10);
    const dailyEarnings = history.filter((row) => dateKey(row.at) === todayKey).reduce((sum, row) => sum + row.amount, 0);
    const weeklyEarnings = history.filter((row) => dateKey(row.at) >= weekStartKey).reduce((sum, row) => sum + row.amount, 0);
    res.json(
      ok({
        totalDeliveries: history.length,
        totalEarnings: history.reduce((sum, row) => sum + row.amount, 0),
        totalPaid: history.reduce((sum, row) => sum + row.paid, 0),
        totalPending: history.reduce((sum, row) => sum + row.pending, 0),
        deliveryPayoutPercent: currentPercent,
        settlementFrequency: (req.user as any).settlementFrequency ?? "WEEKLY",
        dailyEarnings,
        weeklyEarnings,
        history: history.slice(0, 50),
        payments: payments.map((p: any) => ({ id: String(p._id), amount: p.payoutAmount, frequency: p.frequency, paymentMethod: p.paymentMethod, paymentReference: p.paymentReference, notes: p.notes, paidAt: p.paidAt, deliveries: p.orderAllocations.length })),
      }),
    );
  } catch (e) {
    res.status(500).json(fail("EARNINGS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load earnings"));
  }
});

const serviceJobDTO = (o: any, pickupDistanceKm: number | null = null) => {
  // Verification secrets are shown to the customer and checked by this API;
  // never send them to the partner who must request the codes.
  const details = { ...(o.details ?? {}) };
  delete details.pickupVerificationCode;
  delete details.verificationCode;
  delete details.returnCode;
  const requiredCodeStep = o.service === "Parcel"
    ? o.status === "PARTNER_ASSIGNED" ? "PICKUP" : o.status === "IN_TRANSIT" ? "DELIVERY" : o.status === "RETURNING" ? "RETURN" : null
    : o.service === "Bike Taxi"
      ? o.status === "ARRIVING" ? "START_RIDE" : o.status === "IN_PROGRESS" ? "END_RIDE" : null
      : null;
  return {
    id: String(o._id), reference: o.reference, service: o.service, vendorName: o.vendorName, customerName: o.customerName,
    status: o.status, total: o.total, details, partnerId: o.partnerId ? String(o.partnerId) : null, partnerName: o.partnerName ?? null,
    phoneOrder: details.source === "ADMIN_PHONE_ORDER",
    requiredCodeStep, pickupDistanceKm, createdAt: o.createdAt, updatedAt: o.updatedAt,
  };
};

partnerRouter.get("/service-jobs", async (req: AuthedRequest, res) => {
  try {
    const partner = req.user!;
    // Only offer unassigned work to accounts that can actually claim it. Keep
    // already assigned work visible even if the partner later goes offline.
    const locationUpdatedAt = partner.locationUpdatedAt ? new Date(partner.locationUpdatedAt) : null;
    const locationAge = locationUpdatedAt ? Date.now() - locationUpdatedAt.getTime() : Infinity;
    const canReceiveOffers = partner.status === "ACTIVE" && partner.partnerApprovalStatus === "APPROVED" &&
      Boolean(partner.partnerOnline) &&
      isValidCoordinate(partner.currentLatitude, partner.currentLongitude) &&
      Number.isFinite(locationAge) && locationAge >= -10_000 && locationAge <= PARTNER_LOCATION_MAX_AGE_MS;
    let maxOfferRadiusKm = 100;
    const assignedJobs = await ServiceOrder.find({ partnerId: partner._id }).sort({ createdAt: -1 }).limit(200).lean();
    let availableJobs: any[] = [];
    if (canReceiveOffers) {
      const [workload, settings] = await Promise.all([getPartnerWorkload(partner._id), getAutomationSettings()]);
      maxOfferRadiusKm = Number(settings.dispatch.maxRadiusKm ?? 100);
      const offers = await ServiceOrder.find({ partnerId: null, status: "READY_FOR_PICKUP" }).sort({ createdAt: -1 }).limit(200).lean();
      availableJobs = offers.filter((job: any) => {
        if (!job.branchId || !partnerCanAccessServiceJob(partner, job)) return false;
        const type = job.service === "Parcel" ? "PARCEL" : job.service === "Bike Taxi" ? "RIDE" : "FOOD";
        return hasPartnerCapacity(workload, type, settings.dispatch.maxConcurrentFoodOrders);
      });
    }
    const jobs = [...assignedJobs, ...availableJobs];

    const hasPartnerFix = isValidCoordinate(partner.currentLatitude, partner.currentLongitude);
    const withDistance = jobs.map((job: any) => {
      const pickupLat = job.details?.pickupLatitude;
      const pickupLng = job.details?.pickupLongitude;
      const pickupDistanceKm =
        hasPartnerFix && isValidCoordinate(pickupLat, pickupLng)
          ? Math.round(haversineKm({ latitude: partner.currentLatitude!, longitude: partner.currentLongitude! }, { latitude: pickupLat, longitude: pickupLng }) * 10) / 10
          : null;
      return { job, pickupDistanceKm };
    });

    // Unclaimed jobs outside the configured dispatch radius are not exposed.
    // Assigned work remains visible so a partner can finish an existing job.
    const inRange = withDistance.filter(({ job, pickupDistanceKm }) =>
      Boolean(job.partnerId) || (pickupDistanceKm !== null && pickupDistanceKm <= maxOfferRadiusKm),
    );

    // Unclaimed jobs surface nearest-pickup-first for this partner so they
    // aren't picking blind from an arbitrary, creation-time-ordered pool —
    // jobs already assigned to them keep their original order.
    inRange.sort((a, b) => {
      const aPool = a.job.partnerId === null;
      const bPool = b.job.partnerId === null;
      if (aPool && bPool && a.pickupDistanceKm !== null && b.pickupDistanceKm !== null) return a.pickupDistanceKm - b.pickupDistanceKm;
      return 0;
    });

    res.json(ok({ jobs: inRange.map(({ job, pickupDistanceKm }) => serviceJobDTO(job, pickupDistanceKm)) }));
  } catch (e) {
    res.status(500).json(fail("SERVICE_JOBS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load service jobs"));
  }
});

partnerRouter.post("/service-jobs/:id/claim", async (req: AuthedRequest, res) => {
  try {
    const partner = await User.findById(req.user!._id).lean();
    const locationAge = partner?.locationUpdatedAt ? Date.now() - new Date(partner.locationUpdatedAt).getTime() : Infinity;
    if (!partner) return res.status(404).json(fail("PARTNER_NOT_FOUND", "Partner account not found."));
    if (partner.status !== "ACTIVE") return res.status(403).json(fail("PARTNER_INACTIVE", "Your partner account is not active. Contact Admin."));
    if (partner.partnerApprovalStatus !== "APPROVED") return res.status(403).json(fail("PARTNER_NOT_APPROVED", "Your account is waiting for Admin approval."));
    if (!partner.partnerOnline) return res.status(409).json(fail("PARTNER_OFFLINE", "Go online before accepting a job."));
    if (!isValidCoordinate(partner.currentLatitude, partner.currentLongitude) || !Number.isFinite(locationAge) || locationAge < -10_000 || locationAge > PARTNER_LOCATION_MAX_AGE_MS) {
      return res.status(409).json(fail("FRESH_LOCATION_REQUIRED", "Refresh your GPS location before accepting this job."));
    }
    const settings = await getAutomationSettings();
    const reservation = await withPartnerCapacityLock(partner._id, async (lockedPartner) => {
      const jobDetailsForPayout: any = await ServiceOrder.findById(req.params.id, { service: 1, details: 1 }).lean();
      if (!jobDetailsForPayout) return { kind: "missing" as const };
      const jobScope: any = await ServiceOrder.findById(req.params.id, { service: 1, tenantId: 1, branchId: 1, partnerId: 1, status: 1 }).lean();
      if (!jobScope || !jobScope.branchId || !partnerCanAccessServiceJob(lockedPartner, jobScope)) return { kind: "ineligible" as const };
      const workload = await getPartnerWorkload(partner._id);
      const type = jobDetailsForPayout.service === "Parcel" ? "PARCEL" : jobDetailsForPayout.service === "Bike Taxi" ? "RIDE" : "FOOD";
      if (!hasPartnerCapacity(workload, type, settings.dispatch.maxConcurrentFoodOrders)) return { kind: "capacity" as const };
      const partnerPayoutPercent = Number(lockedPartner.deliveryPayoutPercent ?? 90);
      const isStoreDelivery = ["Grocery", "Vegetables", "Mart", "Medicine", "Meat"].includes(String(jobDetailsForPayout.service));
      const job = await ServiceOrder.findOneAndUpdate(
        { _id: req.params.id, partnerId: null, status: "READY_FOR_PICKUP" },
        { $set: {
          partnerId: partner._id, partnerName: lockedPartner.name, status: "PARTNER_ASSIGNED",
          ...(isStoreDelivery ? {
            "details.partnerPayoutPercent": partnerPayoutPercent,
            "details.partnerPayout": Math.round(Number(jobDetailsForPayout.details?.deliveryFee ?? 0) * partnerPayoutPercent / 100),
            "details.platformNetRevenue": Number(jobDetailsForPayout.details?.deliveryFee ?? 0) + Number(jobDetailsForPayout.details?.platformFee ?? 0) + Number(jobDetailsForPayout.details?.vendorCommission ?? 0) - Math.round(Number(jobDetailsForPayout.details?.deliveryFee ?? 0) * partnerPayoutPercent / 100),
          } : {}),
        } },
        { new: true },
      );
      if (!job) return { kind: "claimed" as const };
      await User.updateOne({ _id: partner._id }, { $set: { partnerBusy: true, partnerLastAssignedAt: new Date() } });
      return { kind: "accepted" as const, job };
    });
    if (!reservation.acquired) return res.status(409).json(fail("PARTNER_CAPACITY_BUSY", "Another assignment is being processed. Refresh and try again."));
    if (reservation.value.kind === "capacity") return res.status(409).json(fail("PARTNER_CAPACITY_REACHED", "You already have an active job in this category."));
    if (reservation.value.kind === "missing") return res.status(404).json(fail("JOB_NOT_FOUND", "This job is no longer available."));
    if (reservation.value.kind === "ineligible") return res.status(403).json(fail("SERVICE_NOT_AUTHORIZED", "Your account is not assigned to this service or branch. Contact Admin."));
    if (reservation.value.kind === "claimed") return res.status(409).json(fail("JOB_ALREADY_ASSIGNED", "This job was already accepted by another partner."));
    res.json(ok({ job: serviceJobDTO(reservation.value.job.toObject()) }, "Job accepted"));
  } catch (e) {
    res.status(500).json(fail("JOB_CLAIM_FAILED", e instanceof Error ? e.message : "Could not accept this job"));
  }
});

partnerRouter.post("/service-jobs/:id/status", async (req: AuthedRequest, res) => {
  try {
    const job: any = await ServiceOrder.findOne({ _id: req.params.id, partnerId: req.user!._id });
    if (!job) return res.status(404).json(fail("JOB_NOT_FOUND", "Assigned job not found."));
    const to = String(req.body?.to ?? "");
    const rideFlow: Record<string, string[]> = { PARTNER_ASSIGNED: ["ARRIVING"], ARRIVING: ["IN_PROGRESS"], IN_PROGRESS: ["COMPLETED"] };
    const deliveryFlow: Record<string, string[]> = { PARTNER_ASSIGNED: ["PICKED_UP"], PICKED_UP: ["IN_TRANSIT"], IN_TRANSIT: ["DELIVERED"] };
    if(job.service==="Parcel"){
      deliveryFlow.IN_TRANSIT.push("DELIVERY_FAILED");
      deliveryFlow.DELIVERY_FAILED=["IN_TRANSIT","RETURNING"];
      deliveryFlow.RETURNING=["RETURNED"];
    }
    const flow = job.service === "Bike Taxi" ? rideFlow : deliveryFlow;
    if (!(flow[job.status] ?? []).includes(to)) return res.status(409).json(fail("INVALID_TRANSITION", `Cannot move ${job.status} to ${to}.`));
    const pickupCodeRequired = (job.service === "Parcel" && job.status === "PARTNER_ASSIGNED" && to === "PICKED_UP") ||
      (job.service === "Bike Taxi" && job.status === "ARRIVING" && to === "IN_PROGRESS");
    const completionCodeRequired = to === "DELIVERED" || (job.service === "Bike Taxi" && to === "COMPLETED");
    const expectedCode = to==="RETURNED" ? job.details?.returnCode : pickupCodeRequired ? (job.details?.pickupVerificationCode ?? job.details?.verificationCode) : completionCodeRequired ? job.details?.verificationCode : null;
    if ((pickupCodeRequired || completionCodeRequired || to==="RETURNED") && (!expectedCode || String(req.body?.code ?? "").trim() !== String(expectedCode))) {
      return res.status(401).json(fail("INVALID_CODE", "Ask the customer for the correct verification code."));
    }
    const reason=to==="DELIVERY_FAILED"?String(req.body?.reason??"").trim():"";
    if(to==="DELIVERY_FAILED" && (!reason||reason.length>500))return res.status(400).json(fail("FAILURE_REASON","Describe the delivery problem."));
    const changes:Record<string,unknown>={status:to};
    if(to==="RETURNING")changes["details.returnCode"]=String(randomInt(100000,1000000));
    if(to==="RETURNED")changes["details.returnCode"]=null;
    const updated=await ServiceOrder.findOneAndUpdate({_id:job._id,status:job.status,partnerId:req.user!._id},
      {$set:changes,$push:{"details.statusHistory":{from:job.status,to,at:new Date(),reason,actor:req.user!._id}}},{new:true});
    if(!updated)return res.status(409).json(fail("JOB_CHANGED","Refresh this job before continuing."));
    if (["COMPLETED", "DELIVERED","RETURNED"].includes(to)) await refreshPartnerBusy(req.user!._id);
    if (to === "DELIVERED" || (job.service === "Bike Taxi" && to === "COMPLETED")) {
      void notifyUser(updated.customerId, "How was your service?", `Your ${job.service} service is complete. Tap to rate it.`, { type: "REVIEW_REMINDER", orderId: String(updated._id), service: job.service }, "ORDER");
    }
    res.json(ok({ job: serviceJobDTO(updated.toObject()) }, "Job updated"));
  } catch (e) {
    res.status(500).json(fail("JOB_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update this job"));
  }
});
