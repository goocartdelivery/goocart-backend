import { Router } from "express";
import rateLimit from "express-rate-limit";
import multer from "multer";
import { AuditLog, FoodItem, Fresh365Delivery, Fresh365Subscription, Order, Product, Review, ServiceOrder, User } from "../models.js";
import { canAdmin, canVendor, requireAuth, type AuthedRequest } from "../lib/auth.js";
import { fail, ok } from "../lib/http.js";
import { currentTenantScope } from "../lib/tenantContext.js";
import { recalculateProductRating, reviewDTO } from "../lib/reviews.js";
import { writeAuditLog } from "../lib/audit.js";
import { uploadCatalogImage } from "../lib/s3.js";
import { notifyUser } from "../lib/push.js";

export const reviewsRouter = Router();
export const adminReviewsRouter = Router();

const submitLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false });
const reviewPhotoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 3 * 1024 * 1024, files: 1 } });
const MAX_TAGS = 8;
const MAX_PHOTOS = 5;
const VALID_SUBJECTS = new Set(["PRODUCT", "FRESH365_DELIVERY", "FRESH365_SUBSCRIPTION", "SERVICE_ORDER"]);

function tenantFilter(req: AuthedRequest, requested?: string) {
  const scope = currentTenantScope();
  if (canAdmin(req.user!)) return requested ? { tenantId: requested } : {};
  return scope?.tenantId ? { tenantId: scope.tenantId } : { tenantId: null };
}

function parseStars(value: unknown) {
  const stars = Number(value);
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) throw new Error("Ratings must be an integer from 1 to 5.");
  return stars;
}

function cleanList(value: unknown, max: number) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((entry) => String(entry).trim()).filter(Boolean))].slice(0, max);
}

async function verifyPurchase(input: { customerId: unknown; subjectType: string; subjectId: string; orderId?: string }) {
  const { customerId, subjectType, subjectId, orderId } = input;
  if (!VALID_SUBJECTS.has(subjectType)) throw new Error("Invalid review subject.");

  if (subjectType === "PRODUCT") {
    const [product, food] = await Promise.all([Product.findById(subjectId).lean(), FoodItem.findById(subjectId).lean()]);
    if (!product && !food) throw new Error("Product not found.");
    const match = (items: any[] = []) => items.some((item) => String(item.productId ?? item.foodItemId ?? "") === subjectId);
    const [foodOrder, serviceOrder] = await Promise.all([
      orderId ? Order.findOne({ _id: orderId, customerId, status: "DELIVERED" }).lean() : null,
      orderId ? ServiceOrder.findOne({ _id: orderId, customerId, status: "DELIVERED" }).lean() : null,
    ]);
    const verified = (foodOrder && match(foodOrder.items)) || (serviceOrder && match(serviceOrder.details?.items));
    if (!verified) throw new Error("A delivered order containing this product is required.");
    return {
      orderId: serviceOrder?._id ?? foodOrder?._id,
      tenantId: serviceOrder?.tenantId ?? foodOrder?.tenantId ?? product?.tenantId ?? food?.tenantId ?? null,
      branchId: serviceOrder?.branchId ?? foodOrder?.branchId ?? product?.branchId ?? food?.branchId ?? null,
      service: product?.service ?? "Food",
      vendorId: product?.vendorId ?? null,
      productId: product?._id ?? null,
    };
  }

  if (subjectType === "SERVICE_ORDER") {
    const order: any = await ServiceOrder.findOne({ _id: subjectId, customerId, status: { $in: ["DELIVERED", "COMPLETED"] } }).lean();
    if (!order) throw new Error("A completed service order is required.");
    return { orderId: order._id, tenantId: order.tenantId, branchId: order.branchId, service: order.service, vendorId: order.vendorId ?? null };
  }

  if (subjectType === "FRESH365_DELIVERY") {
    const delivery: any = await Fresh365Delivery.findOne({ _id: subjectId, customerId, status: "DELIVERED" }).lean();
    if (!delivery) throw new Error("A delivered Fresh365 box is required.");
    return { orderId: delivery._id, tenantId: delivery.tenantId, branchId: delivery.branchId, service: "Fresh365", vendorId: delivery.storeId ?? null };
  }

  const subscription: any = await Fresh365Subscription.findOne({ _id: subjectId, customerId, status: { $in: ["ACTIVE", "EXPIRED", "PAUSED"] } }).lean();
  if (!subscription) throw new Error("An eligible Fresh365 subscription is required.");
  return { orderId: subscription._id, tenantId: subscription.tenantId, branchId: subscription.branchId, service: "Fresh365", vendorId: null };
}

reviewsRouter.post("/", requireAuth, submitLimiter, async (req: AuthedRequest, res) => {
  try {
    if (req.user!.role !== "CUSTOMER") return res.status(403).json(fail("CUSTOMER_ONLY", "Only customers can submit reviews."));
    const body = req.body ?? {};
    const subjectType = String(body.subjectType ?? "PRODUCT").toUpperCase();
    const subjectId = String(body.subjectId ?? body.productId ?? body.orderId ?? "").trim();
    if (!subjectId) return res.status(400).json(fail("SUBJECT_REQUIRED", "A product, delivery, subscription, or service order is required."));
    const verified = await verifyPurchase({ customerId: req.user!._id, subjectType, subjectId, orderId: body.orderId ? String(body.orderId) : undefined });
    const tenant = tenantFilter(req);
    if (tenant.tenantId && verified.tenantId !== tenant.tenantId) return res.status(403).json(fail("TENANT_SCOPE", "This review is outside your franchise scope."));
    const review = await Review.create({
      ...verified,
      subjectType,
      subjectId,
      customerId: req.user!._id,
      stars: parseStars(body.stars),
      description: String(body.description ?? "").trim().slice(0, 2000),
      tags: cleanList(body.tags, MAX_TAGS),
      photos: cleanList(body.photos, MAX_PHOTOS),
      status: "PENDING",
    });
    await writeAuditLog({ actor: req.user, action: "review.submit", entityType: "Review", entityId: String(review._id), after: { subjectType, subjectId, stars: review.stars, status: review.status }, requestId: req.header("x-request-id") });
    res.status(201).json(ok({ review: reviewDTO(review.toObject()) }, "Review submitted for moderation."));
  } catch (error: any) {
    if (error?.code === 11000) return res.status(409).json(fail("REVIEW_ALREADY_EXISTS", "You have already reviewed this item."));
    res.status(400).json(fail("REVIEW_INVALID", error instanceof Error ? error.message : "Could not submit review."));
  }
});

reviewsRouter.post("/photo", requireAuth, submitLimiter, reviewPhotoUpload.single("photo"), async (req: AuthedRequest, res) => {
  try {
    if (!req.file) return res.status(400).json(fail("PHOTO_REQUIRED", "Attach one image file."));
    const uploaded = await uploadCatalogImage(req.file.buffer, req.file.mimetype, "review");
    res.status(201).json(ok({ imageUrl: uploaded.imageUrl }, "Review photo uploaded."));
  } catch (error) {
    res.status(400).json(fail("PHOTO_UPLOAD_FAILED", error instanceof Error ? error.message : "Could not upload review photo."));
  }
});

reviewsRouter.get("/mine", requireAuth, async (req: AuthedRequest, res) => {
  const page = Math.max(1, Number(req.query.page) || 1); const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
  const filter: any = { customerId: req.user!._id, ...tenantFilter(req) };
  if (req.query.status) filter.status = String(req.query.status).toUpperCase();
  const [rows, total] = await Promise.all([Review.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), Review.countDocuments(filter)]);
  res.json(ok({ reviews: rows.map(reviewDTO), pagination: { page, limit, total, pages: Math.ceil(total / limit) } }));
});

async function approvedReviewList(req: any, subjectFilter: Record<string, unknown>) {
  const scope = currentTenantScope();
  const filter: any = { ...subjectFilter, status: "APPROVED" };
  if (scope?.tenantId) filter.tenantId = scope.tenantId;
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
  const sortKey = String(req.query.sort ?? "recent");
  const sort = sortKey === "helpful" ? { helpfulCount: -1, createdAt: -1 } : sortKey === "rating" ? { stars: -1, createdAt: -1 } : { createdAt: -1 };
  const [rows, total] = await Promise.all([Review.find(filter).sort(sort as any).skip((page - 1) * limit).limit(limit).lean(), Review.countDocuments(filter)]);
  return { reviews: rows.map(reviewDTO), pagination: { page, limit, total, pages: Math.ceil(total / limit) } };
}

reviewsRouter.get("/product/:id", async (req, res) => {
  res.json(ok(await approvedReviewList(req, { subjectType: "PRODUCT", subjectId: req.params.id })));
});

reviewsRouter.get("/vendor/:id", async (req, res) => {
  res.json(ok(await approvedReviewList(req, { vendorId: req.params.id })));
});

reviewsRouter.patch("/:id", requireAuth, submitLimiter, async (req: AuthedRequest, res) => {
  try {
    const review: any = await Review.findOne({ _id: req.params.id, customerId: req.user!._id });
    if (!review) return res.status(404).json(fail("REVIEW_NOT_FOUND", "Review not found."));
    if (!["PENDING", "REJECTED"].includes(review.status)) return res.status(409).json(fail("REVIEW_LOCKED", "Approved reviews cannot be edited directly."));
    const before = review.toObject();
    if (req.body?.stars !== undefined) review.stars = parseStars(req.body.stars);
    if (req.body?.description !== undefined) review.description = String(req.body.description).trim().slice(0, 2000);
    if (req.body?.tags !== undefined) review.tags = cleanList(req.body.tags, MAX_TAGS);
    if (req.body?.photos !== undefined) review.photos = cleanList(req.body.photos, MAX_PHOTOS);
    review.status = "PENDING"; review.moderatedBy = null; review.moderatedAt = null;
    await review.save();
    await writeAuditLog({ actor: req.user, action: "review.edit", entityType: "Review", entityId: String(review._id), before, after: review.toObject(), requestId: req.header("x-request-id") });
    res.json(ok({ review: reviewDTO(review.toObject()) }, "Review updated and returned to moderation."));
  } catch (error) { res.status(400).json(fail("REVIEW_UPDATE_FAILED", error instanceof Error ? error.message : "Could not update review.")); }
});

reviewsRouter.delete("/:id", requireAuth, async (req: AuthedRequest, res) => {
  const review: any = await Review.findOne({ _id: req.params.id, customerId: req.user!._id });
  if (!review) return res.status(404).json(fail("REVIEW_NOT_FOUND", "Review not found."));
  if (review.status === "APPROVED") return res.status(409).json(fail("REVIEW_LOCKED", "Approved reviews cannot be removed by the customer; request moderation instead."));
  await review.deleteOne();
  await writeAuditLog({ actor: req.user, action: "review.remove", entityType: "Review", entityId: String(review._id), before: review.toObject(), requestId: req.header("x-request-id") });
  res.json(ok({ removed: true }));
});

reviewsRouter.post("/:id/helpful", requireAuth, async (req: AuthedRequest, res) => {
  const result = await Review.updateOne({ _id: req.params.id, status: "APPROVED", helpfulVoterIds: { $ne: req.user!._id } }, { $addToSet: { helpfulVoterIds: req.user!._id }, $inc: { helpfulCount: 1 } });
  if (!result.matchedCount) return res.status(409).json(fail("HELPFUL_ALREADY_VOTED", "You already voted or this review is unavailable."));
  res.json(ok({ helpful: true }));
});

reviewsRouter.post("/:id/report", requireAuth, async (req: AuthedRequest, res) => {
  const reason = String(req.body?.reason ?? "Inappropriate content").trim().slice(0, 300);
  const result = await Review.updateOne({ _id: req.params.id, status: { $in: ["PENDING", "APPROVED"] }, "reports.customerId": { $ne: req.user!._id } }, { $push: { reports: { customerId: req.user!._id, reason } }, $inc: { reportCount: 1 } });
  if (!result.matchedCount) return res.status(409).json(fail("REPORT_ALREADY_SUBMITTED", "You already reported this review or it is unavailable."));
  await writeAuditLog({ actor: req.user, action: "review.report", entityType: "Review", entityId: req.params.id, after: { reason }, requestId: req.header("x-request-id") });
  res.json(ok({ reported: true }));
});

reviewsRouter.post("/:id/vendor-response", requireAuth, async (req: AuthedRequest, res) => {
  if (!canVendor(req.user!)) return res.status(403).json(fail("VENDOR_ONLY", "Only the assigned vendor can respond."));
  const review: any = await Review.findOne({ _id: req.params.id, status: "APPROVED", vendorId: req.user!.vendorId ?? req.user!._id });
  if (!review) return res.status(404).json(fail("REVIEW_NOT_FOUND", "Review not found for this vendor."));
  review.vendorResponse = { text: String(req.body?.text ?? "").trim().slice(0, 1000), createdAt: new Date(), vendorId: req.user!._id };
  await review.save();
  await writeAuditLog({ actor: req.user, action: "review.vendor_response", entityType: "Review", entityId: String(review._id), after: { response: review.vendorResponse }, requestId: req.header("x-request-id") });
  res.json(ok({ review: reviewDTO(review.toObject()) }));
});

adminReviewsRouter.use(requireAuth);
adminReviewsRouter.get("/", async (req: AuthedRequest, res) => {
  if (!canAdmin(req.user!) && !["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(req.user!.role)) return res.status(403).json(fail("FORBIDDEN", "Review moderation access required."));
  const page = Math.max(1, Number(req.query.page) || 1); const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const filter: any = { ...tenantFilter(req), ...(req.query.status ? { status: String(req.query.status).toUpperCase() } : {}), ...(req.query.subjectType ? { subjectType: String(req.query.subjectType).toUpperCase() } : {}) };
  const [rows, total] = await Promise.all([Review.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), Review.countDocuments(filter)]);
  res.json(ok({ reviews: rows.map(reviewDTO), pagination: { page, limit, total, pages: Math.ceil(total / limit) } }));
});

adminReviewsRouter.patch("/:id/moderation", async (req: AuthedRequest, res) => {
  if (!canAdmin(req.user!) && !["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(req.user!.role)) return res.status(403).json(fail("FORBIDDEN", "Review moderation access required."));
  const status = String(req.body?.status ?? "").toUpperCase();
  if (!["APPROVED", "REJECTED", "HIDDEN", "PENDING"].includes(status)) return res.status(400).json(fail("INVALID_STATUS", "Use APPROVED, REJECTED, HIDDEN or PENDING."));
  const review: any = await Review.findOne({ _id: req.params.id, ...tenantFilter(req) });
  if (!review) return res.status(404).json(fail("REVIEW_NOT_FOUND", "Review not found."));
  const before = review.toObject(); review.status = status; review.moderatedBy = req.user!._id; review.moderatedAt = new Date(); review.moderationReason = String(req.body?.reason ?? "").trim().slice(0, 500); await review.save();
  if (review.subjectType === "PRODUCT") await recalculateProductRating(review.subjectId, review.productId ?? undefined);
  if (status === "APPROVED" && before.status !== "APPROVED" && ["SERVICE_ORDER", "FRESH365_DELIVERY"].includes(review.subjectType)) {
    const assigned: any = review.subjectType === "SERVICE_ORDER"
      ? await ServiceOrder.findOne({ _id: review.subjectId }, { partnerId: 1 }).lean()
      : await Fresh365Delivery.findOne({ _id: review.subjectId }, { partnerId: 1 }).lean();
    if (assigned?.partnerId) void notifyUser(assigned.partnerId, "New delivery feedback", "A customer left feedback for one of your completed deliveries.", { type: "DELIVERY_RATING_RECEIVED" }, "PARTNER");
  }
  await writeAuditLog({ actor: req.user, action: "review.moderate", entityType: "Review", entityId: String(review._id), before, after: review.toObject(), requestId: req.header("x-request-id") });
  res.json(ok({ review: reviewDTO(review.toObject()) }));
});

adminReviewsRouter.get("/analytics/summary", async (req: AuthedRequest, res) => {
  if (!canAdmin(req.user!) && !["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(req.user!.role)) return res.status(403).json(fail("FORBIDDEN", "Review analytics access required."));
  const rows = await Review.aggregate([
    { $match: { ...tenantFilter(req), status: "APPROVED" } },
    { $group: { _id: { subjectType: "$subjectType", service: "$service" }, count: { $sum: 1 }, average: { $avg: "$stars" } } },
    { $sort: { count: -1 } },
  ]);
  res.json(ok({ analytics: rows.map((row) => ({ subjectType: row._id.subjectType, service: row._id.service, count: row.count, average: Math.round(Number(row.average) * 10) / 10 })) }));
});
