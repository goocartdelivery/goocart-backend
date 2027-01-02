import { Router } from "express";
import crypto from "node:crypto";
import mongoose from "mongoose";
import { Types } from "mongoose";
import { Branch, Fresh365BenefitAssignment, Fresh365BenefitCampaign, Fresh365BenefitRule, Fresh365Delivery, Fresh365DeliverySlot, Fresh365EntitlementPeriod, Fresh365Fulfillment, Fresh365LedgerEntry, Fresh365Member, Fresh365PlanVersion, Fresh365ProductRule, Fresh365Selection, Fresh365Store, Fresh365Subscription, PaymentIntent, Product, Tenant, User } from "../models.js";
import { canAdmin, requireAuth, requireRole, type AuthedRequest } from "../lib/auth.js";
import { currentTenantScope } from "../lib/tenantContext.js";
import { fail, ok } from "../lib/http.js";
import { createRazorpayPaymentIntent, findRazorpayIntent, verifyRazorpayPayment } from "../lib/razorpay.js";
import { evaluateBranchCoverage, isCoordinates } from "../lib/serviceability.js";
import { AuditLog } from "../models.js";
import { notifyUser } from "../lib/push.js";
import { releaseReservationsInSession, reserveLinesInSession } from "../lib/inventory.js";
import { Reservation } from "../models.js";
import { assertCouponEligible, computeAmountDiscount, CouponError, loadActiveCoupon } from "../lib/coupons.js";

export const fresh365Router = Router();
const adminOnly = requireRole((u) => canAdmin(u) || ["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(u.role), "Fresh365 Admin access required");
const oid = (value: unknown): Types.ObjectId | null => Types.ObjectId.isValid(String(value ?? "")) ? new Types.ObjectId(String(value)) : null;
// Tenant-scoped Fresh365 routes use the authenticated tenant for franchise and
// branch admins. Super Admin may explicitly select a tenant for platform
// operations; all other roles must never be able to spoof this scope.
const tenantFor = (req: AuthedRequest): string | null => {
  const scopedTenant = currentTenantScope()?.tenantId;
  if (req.user?.role === "CUSTOMER" && scopedTenant) return scopedTenant;
  // Super Admin may operate on an explicitly selected franchise. Prefer the
  // requested scope over the account's optional tenantId, which may belong to
  // the admin's home franchise and previously caused Fresh365 to show zero
  // plans for another selected franchise.
  if (req.user?.role === "SUPER_ADMIN") {
    const requestedTenant = String(req.query?.tenantId ?? req.body?.tenantId ?? "").trim().toLowerCase();
    if (requestedTenant) return requestedTenant;
  }
  if (req.user?.tenantId) return String(req.user.tenantId);
  return scopedTenant ?? null;
};
const fresh365Date = (value: unknown): Date | null => {
  const raw = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const date = new Date(`${raw}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === raw ? date : null;
};
const dateKey = (date: Date) => date.toISOString().slice(0, 10);
const addDays = (date: Date, days: number) => new Date(date.getTime() + days * 86_400_000);
const weekKey = (date: Date) => `${date.getUTCFullYear()}-W${String(Math.ceil((date.getUTCDate() + new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)).getUTCDay()) / 7)).padStart(2, "0")}`;
const cutoffFor = (date: Date, plan: any) => new Date(`${dateKey(date)}T${String(plan?.entitlements?.selectionCutoffTime ?? "20:00").padStart(5, "0")}:00.000+05:30`);
const hashToken = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const packageLimits: Record<string, number> = { DUO: 2, FAMILY: 4, PLUS: 6, GRAND: 8 };

async function resolveFresh365Branch(tenantId: string, address: any, requestedBranchId?: unknown) {
  if (!isCoordinates({ latitude: Number(address?.latitude), longitude: Number(address?.longitude) })) return null;
  const filter: any = { tenantId, status: "ACTIVE" };
  if (requestedBranchId && Types.ObjectId.isValid(String(requestedBranchId))) filter._id = requestedBranchId;
  const branches: any[] = await Branch.find(filter).lean();
  for (const branch of branches) {
    const coverage = evaluateBranchCoverage({ branchLocation: branch.location, serviceability: branch.config?.serviceability, service: "FRESH365", customerLocation: { latitude: Number(address.latitude), longitude: Number(address.longitude) }, pincode: String(address.pincode ?? "") });
    if (coverage.available) return { branch, distanceKm: coverage.distanceKm };
  }
  return null;
}

async function createPeriods(subscription: any, session?: mongoose.ClientSession) {
  const start = new Date(subscription.startsAt);
  const end = new Date(subscription.endsAt);
  const plan = subscription.planSnapshot ?? {};
  const daily = plan.entitlements?.mainVegetable ?? { grams: 0, incrementGrams: 50, maxVarieties: 3 };
  for (let cursor = new Date(start); cursor < end; cursor = addDays(cursor, 1)) {
    const periodKey = dateKey(cursor);
    await Fresh365EntitlementPeriod.updateOne(
      { subscriptionId: subscription._id, period: "DAILY", periodKey },
      { $setOnInsert: { tenantId: subscription.tenantId, subscriptionId: subscription._id, period: "DAILY", periodKey, allowances: { mainVegetable: daily, fixed: plan.entitlements?.dailyFixed ?? [] }, consumed: {}, reserved: {} } },
      { upsert: true, session },
    );
    if (cursor.getUTCDay() === 1) {
      await Fresh365EntitlementPeriod.updateOne(
        { subscriptionId: subscription._id, period: "WEEKLY", periodKey: weekKey(cursor) },
        { $setOnInsert: { tenantId: subscription.tenantId, subscriptionId: subscription._id, period: "WEEKLY", periodKey: weekKey(cursor), allowances: { fixed: plan.entitlements?.weeklyFixed ?? [], complimentary: plan.entitlements?.complimentary ?? [] }, consumed: {}, reserved: {} } },
        { upsert: true, session },
      );
    }
  }
}

async function auditFresh365(req: AuthedRequest, action: string, entityId: unknown, tenantId: string) {
  await AuditLog.create({ actorId: req.user?._id ?? null, actorRole: req.user?.role ?? "CUSTOMER", action, entityType: "fresh365", entityId: String(entityId), tenantId, requestId: req.get("x-request-id") });
}

fresh365Router.get("/plans", requireAuth, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req);
  if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  res.setHeader("Cache-Control", "private, max-age=30, stale-while-revalidate=60");
  res.json(ok({ plans: await Fresh365PlanVersion.find({ tenantId, active: true, lifecycle: "PUBLISHED" }).select("_id tenantId code package tier memberLimit pricePaise validityDays benefits version publishedAt").sort({ package: 1, tier: 1, version: -1 }).lean() }));
});

// Store and product mappings deliberately reference the existing branch and
// Product documents. Admins can configure Fresh365 without creating a second
// inventory/catalog source of truth.
fresh365Router.get("/stores", requireAuth, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req);
  if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const branchId = oid(req.query.branchId);
  const filter: any = { tenantId, active: true };
  if (branchId) filter.branchId = branchId;
  res.setHeader("Cache-Control", "private, max-age=30, stale-while-revalidate=60");
  res.json(ok({ stores: await Fresh365Store.find(filter).sort({ name: 1 }).lean() }));
});

// One idempotent activation endpoint prevents a common production failure:
// plans exist, but the franchise or branch was never enabled for FRESH365.
// It only updates service configuration; it does not alter catalog or orders.
fresh365Router.post("/admin/activate", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const branchId = oid(req.body?.branchId);
  if (!tenantId || !branchId) return res.status(400).json(fail("BRANCH_REQUIRED", "A branch is required to activate Fresh365."));
  const branch: any = await Branch.findOne({ _id: branchId, tenantId, status: "ACTIVE" });
  if (!branch) return res.status(404).json(fail("BRANCH_NOT_FOUND", "Active branch not found."));
  const tenant: any = await Tenant.findOne({ tenantId, status: "ACTIVE" });
  if (!tenant) return res.status(404).json(fail("TENANT_NOT_FOUND", "Active franchise not found."));
  const services = [...new Set([...(tenant.services ?? []), "FRESH365"].map((value: string) => String(value).toUpperCase()))];
  tenant.services = services; await tenant.save();
  const radiusKm = Math.max(0.1, Number(req.body?.radiusKm ?? 3));
  const zones = Array.isArray(branch.config?.serviceability?.zones) ? [...branch.config.serviceability.zones] : [];
  const nextZone = { service: "FRESH365", active: req.body?.active !== false, radiusKm, pincodes: Array.isArray(req.body?.pincodes) ? req.body.pincodes.map(String) : [], priority: Number(req.body?.priority ?? 100) };
  const index = zones.findIndex((zone: any) => String(zone?.service).toUpperCase() === "FRESH365"); if (index >= 0) zones[index] = nextZone; else zones.push(nextZone);
  branch.set("config.serviceability.zones", zones); await branch.save();
  await auditFresh365(req, "fresh365.activate", branchId, tenantId);
  res.json(ok({ tenantId, services, branchId, zone: nextZone }, "Fresh365 activated for this franchise branch"));
});

fresh365Router.post("/admin/stores", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const branchId = oid(req.body?.branchId);
  const latitude = Number(req.body?.latitude); const longitude = Number(req.body?.longitude);
  if (!tenantId || !branchId || !req.body?.name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return res.status(400).json(fail("INVALID_STORE", "Name, branch and valid coordinates are required."));
  if (!await Branch.exists({ _id: branchId, tenantId, status: "ACTIVE" })) return res.status(404).json(fail("BRANCH_NOT_FOUND", "Active branch not found."));
  const store = await Fresh365Store.create({ tenantId, branchId, name: String(req.body.name).trim(), latitude, longitude, radiusKm: Number(req.body.radiusKm ?? 3), schedule: req.body.schedule ?? {}, holidays: Array.isArray(req.body.holidays) ? req.body.holidays : [], capacityPerDay: req.body.capacityPerDay ?? null, active: req.body.active !== false });
  await auditFresh365(req, "fresh365.store.create", store._id, tenantId);
  res.status(201).json(ok({ store }, "Fresh365 store created"));
});

fresh365Router.patch("/admin/stores/:id", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const id = oid(req.params.id);
  if (!tenantId || !id) return res.status(400).json(fail("INVALID_STORE", "A valid store is required."));
  const update: any = {};
  for (const key of ["name", "schedule", "holidays", "capacityPerDay", "active", "radiusKm", "latitude", "longitude"]) if (req.body?.[key] !== undefined) update[key] = req.body[key];
  if (update.latitude !== undefined) update.latitude = Number(update.latitude);
  if (update.longitude !== undefined) update.longitude = Number(update.longitude);
  if (update.radiusKm !== undefined) update.radiusKm = Number(update.radiusKm);
  const store = await Fresh365Store.findOneAndUpdate({ _id: id, tenantId }, { $set: update }, { new: true, runValidators: true }).lean();
  if (!store) return res.status(404).json(fail("STORE_NOT_FOUND", "Fresh365 store not found."));
  await auditFresh365(req, "fresh365.store.update", id, tenantId); res.json(ok({ store }));
});

fresh365Router.get("/products", requireAuth, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const branchId = oid(req.query.branchId); const planVersionId = oid(req.query.planVersionId);
  if (!tenantId || !branchId) return res.status(400).json(fail("BRANCH_REQUIRED", "A branch is required."));
  const filter: any = { tenantId, branchId, service: "Vegetables", available: { $ne: false }, stock: { $gt: 0 } };
  if (req.query.category) filter.category = String(req.query.category);
  const productRules = planVersionId ? await Fresh365ProductRule.find({ tenantId, branchId, planVersionId, active: true }).select("productId quantityGrams").lean() : [];
  const productIds = planVersionId ? productRules.map((rule: any) => rule.productId) : [];
  // A new branch may have no custom Fresh365 rules yet. Keep the customer
  // flow usable by exposing the branch's live vegetables until Admin saves a
  // rule set; once rules exist, they become the authoritative product list.
  if (productIds.length > 0) filter._id = { $in: productIds };
  const products = await Product.find(filter).select("_id name description imageUrl price mrp unit variants category stock vendorId vendorName").sort({ name: 1 }).limit(200).lean();
  const allowanceByProduct = new Map(productRules.map((rule: any) => [String(rule.productId), Number(rule.quantityGrams)]));
  const enrichedProducts = products.map((product: any) => ({ ...product, entitlementGrams: allowanceByProduct.get(String(product._id)) ?? null }));
  res.setHeader("Cache-Control", "private, max-age=15, stale-while-revalidate=45");
  res.json(ok({ products: enrichedProducts }));
});

fresh365Router.post("/admin/product-rules", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const branchId = oid(req.body?.branchId); const planVersionId = oid(req.body?.planVersionId); const productId = oid(req.body?.productId);
  if (!tenantId || !branchId || !planVersionId || !productId || !["DUO", "FAMILY", "PLUS", "GRAND"].includes(req.body?.package) || !["GOLD", "PLATINUM"].includes(req.body?.tier) || !Number.isSafeInteger(Number(req.body?.quantityGrams)) || Number(req.body.quantityGrams) < 1 || Number(req.body.quantityGrams) > 400) return res.status(400).json(fail("INVALID_PRODUCT_RULE", "Branch, plan, product, package, tier and quantityGrams from 1 to 400 are required."));
  const [branch, plan, product] = await Promise.all([Branch.exists({ _id: branchId, tenantId, status: "ACTIVE" }), Fresh365PlanVersion.exists({ _id: planVersionId, tenantId }), Product.exists({ _id: productId, tenantId, branchId, service: "Vegetables" })]);
  if (!branch) return res.status(404).json(fail("BRANCH_NOT_FOUND", "Active branch not found."));
  if (!plan) return res.status(404).json(fail("PLAN_NOT_FOUND", "Fresh365 plan not found."));
  if (!product) return res.status(404).json(fail("PRODUCT_NOT_FOUND", "Vegetable product not found in this branch."));
  const rule = await Fresh365ProductRule.findOneAndUpdate({ tenantId, branchId, planVersionId, productId, dayOfWeek: req.body.dayOfWeek ?? null }, { $set: { package: req.body.package, tier: req.body.tier, quantityGrams: Number(req.body.quantityGrams), complimentary: req.body.complimentary === true, active: req.body.active !== false, effectiveFrom: req.body.effectiveFrom ?? new Date(), effectiveTo: req.body.effectiveTo ?? null } }, { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true });
  await auditFresh365(req, "fresh365.product_rule.upsert", rule._id, tenantId); res.status(201).json(ok({ rule }));
});

fresh365Router.get("/admin/product-rules", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const filter: any = { tenantId }; for (const key of ["branchId", "planVersionId", "productId"]) if (req.query[key] && oid(req.query[key])) filter[key] = oid(req.query[key]);
  res.json(ok({ rules: await Fresh365ProductRule.find(filter).sort({ package: 1, tier: 1, createdAt: -1 }).lean() }));
});

fresh365Router.get("/admin/reports/summary", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  let branchId = oid(req.query.branchId);
  if (req.user!.role === "BRANCH_ADMIN") {
    const ownBranch = oid(req.user!.branchId); if (!ownBranch || (branchId && String(branchId) !== String(ownBranch))) return res.status(403).json(fail("BRANCH_SCOPE_FORBIDDEN", "This administrator can only view the assigned branch."));
    branchId = ownBranch;
  }
  const scope: any = { tenantId }; if (branchId) scope.branchId = branchId;
  const [subscriptions, fulfillments, deliveries] = await Promise.all([
    Fresh365Subscription.aggregate([{ $match: scope }, { $group: { _id: "$status", count: { $sum: 1 }, revenuePaise: { $sum: { $cond: [{ $in: ["$status", ["ACTIVE", "EXPIRED", "CANCELLED"]] }, { $ifNull: ["$planSnapshot.pricePaise", 0] }, 0] } } } }]),
    Fresh365Fulfillment.aggregate([{ $match: scope }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
    Fresh365Delivery.aggregate([{ $match: scope }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
  ]);
  res.json(ok({ tenantId, branchId: branchId ? String(branchId) : null, estimated: true, subscriptions, fulfillments, deliveries }));
});

// Tenant/branch-scoped Admin subscription directory and detail APIs. These
// never reuse customer-only subscription endpoints and keep lifecycle actions
// behind the existing role middleware.
fresh365Router.get("/admin/subscriptions", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const page = Math.max(1, Number(req.query.page) || 1); const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const filter: any = { tenantId };
  for (const key of ["status", "branchId", "customerId"]) if (req.query[key]) filter[key] = String(req.query[key]);
  if (req.query.tier) filter["planSnapshot.tier"] = String(req.query.tier).toUpperCase();
  if (req.query.package) filter["planSnapshot.package"] = String(req.query.package).toUpperCase();
  const search = String(req.query.search ?? "").trim();
  if (search) {
    const users = await User.find({ $or: [{ name: { $regex: search, $options: "i" } }, { email: { $regex: search, $options: "i" } }] }).distinct("_id");
    filter.$or = [{ _id: Types.ObjectId.isValid(search) ? new Types.ObjectId(search) : null }, { customerId: { $in: users } }];
  }
  const [items, total] = await Promise.all([
    Fresh365Subscription.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Fresh365Subscription.countDocuments(filter),
  ]);
  const customers = await User.find({ _id: { $in: items.map((item: any) => item.customerId) } })
    .select("name email phone")
    .lean();
  const customerById = new Map(customers.map((customer: any) => [String(customer._id), customer]));
  res.json(ok({
    subscriptions: items.map((item: any) => ({ ...item, customer: customerById.get(String(item.customerId)) ?? null })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
  }));
});

// Fresh365 has a separate operational order stream. Each delivery is one
// fulfilment order, enriched with its subscription and customer contact so
// Admin does not need to join records manually or mix these with food orders.
fresh365Router.get("/admin/orders", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const page = Math.max(1, Number(req.query.page) || 1); const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const filter: any = { tenantId };
  for (const key of ["status", "branchId", "partnerId"]) if (req.query[key]) filter[key] = String(req.query[key]);
  const [deliveries, total] = await Promise.all([
    Fresh365Delivery.find(filter).sort({ deliveryDate: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Fresh365Delivery.countDocuments(filter),
  ]);
  const subscriptionIds = deliveries.map((delivery: any) => delivery.subscriptionId);
  const subscriptions = await Fresh365Subscription.find({ _id: { $in: subscriptionIds }, tenantId }).select("customerId planSnapshot status").lean();
  const customerIds = subscriptions.map((subscription: any) => subscription.customerId);
  const customers = await User.find({ _id: { $in: customerIds } }).select("name email phone").lean();
  const subscriptionsById = new Map(subscriptions.map((subscription: any) => [String(subscription._id), subscription]));
  const customersById = new Map(customers.map((customer: any) => [String(customer._id), customer]));
  const orders = deliveries.map((delivery: any) => {
    const subscription: any = subscriptionsById.get(String(delivery.subscriptionId));
    return { ...delivery, subscription, customer: subscription ? customersById.get(String(subscription.customerId)) ?? null : null };
  });
  res.json(ok({ orders, pagination: { page, limit, total, pages: Math.ceil(total / limit) } }));
});

fresh365Router.get("/admin/subscriptions/:id", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const id = oid(req.params.id); if (!tenantId || !id) return res.status(400).json(fail("INVALID_SUBSCRIPTION", "A valid subscription and franchise scope are required."));
  const subscription: any = await Fresh365Subscription.findOne({ _id: id, tenantId }).lean(); if (!subscription) return res.status(404).json(fail("SUBSCRIPTION_NOT_FOUND", "Fresh365 subscription not found."));
  const [customer, members, periods, selections, deliveries, ledger, audit] = await Promise.all([
    User.findById(subscription.customerId, { name: 1, email: 1, phone: 1 }).lean(),
    Fresh365Member.find({ subscriptionId: id }).sort({ createdAt: 1 }).lean(),
    Fresh365EntitlementPeriod.find({ subscriptionId: id }).sort({ periodKey: -1 }).limit(60).lean(),
    Fresh365Selection.find({ subscriptionId: id }).sort({ deliveryDate: -1 }).limit(60).lean(),
    Fresh365Delivery.find({ subscriptionId: id }).sort({ deliveryDate: -1 }).limit(60).lean(),
    Fresh365LedgerEntry.find({ subscriptionId: id }).sort({ createdAt: -1 }).limit(100).lean(),
    AuditLog.find({ tenantId, entityType: "fresh365", entityId: String(id) }).sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  res.json(ok({ subscription, customer, members, periods, selections, deliveries, ledger, audit }));
});

fresh365Router.patch("/admin/product-rules/:id", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const id = oid(req.params.id); if (!tenantId || !id) return res.status(400).json(fail("INVALID_PRODUCT_RULE", "A valid rule is required."));
  const update: any = {}; for (const key of ["quantityGrams", "complimentary", "active", "effectiveFrom", "effectiveTo", "dayOfWeek"]) if (req.body?.[key] !== undefined) update[key] = req.body[key];
  if (update.quantityGrams !== undefined) update.quantityGrams = Number(update.quantityGrams);
  const rule = await Fresh365ProductRule.findOneAndUpdate({ _id: id, tenantId }, { $set: update }, { new: true, runValidators: true }).lean(); if (!rule) return res.status(404).json(fail("PRODUCT_RULE_NOT_FOUND", "Fresh365 product rule not found."));
  await auditFresh365(req, "fresh365.product_rule.update", id, tenantId); res.json(ok({ rule }));
});

fresh365Router.post("/admin/plans", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = req.user?.tenantId ?? String(req.body?.tenantId ?? "").trim().toLowerCase();
  const { code, package: pkg, tier, memberLimit, pricePaise, validityDays = 28, benefits = {} } = req.body ?? {};
  if (!tenantId || !code || !["DUO", "FAMILY", "PLUS", "GRAND"].includes(pkg) || !["GOLD", "PLATINUM"].includes(tier)) return res.status(400).json(fail("INVALID_PLAN", "Provide tenant, code, package and tier."));
  const previous = await Fresh365PlanVersion.find({ tenantId, code }).sort({ version: -1 }).limit(1).lean();
  if (!Number.isSafeInteger(memberLimit) || memberLimit < 1 || !Number.isSafeInteger(pricePaise) || pricePaise < 0) return res.status(400).json(fail("INVALID_PLAN", "memberLimit and pricePaise must be valid non-negative integers."));
  const plan = await Fresh365PlanVersion.create({ tenantId, code, package: pkg, tier, memberLimit, pricePaise, validityDays, benefits, version: (previous[0]?.version ?? 0) + 1, active: false, lifecycle: "DRAFT", createdBy: req.user?._id });
  res.status(201).json(ok({ plan }, "Fresh365 plan version created"));
});

fresh365Router.patch("/admin/plans/:id", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const id = oid(req.params.id);
  if (!tenantId || !id) return res.status(400).json(fail("INVALID_PLAN", "A valid plan is required."));
  const plan: any = await Fresh365PlanVersion.findOne({ _id: id, tenantId });
  if (!plan) return res.status(404).json(fail("PLAN_NOT_FOUND", "Fresh365 plan not found."));
  if (plan.lifecycle !== "DRAFT") return res.status(409).json(fail("PUBLISHED_PLAN_IMMUTABLE", "Published plans cannot be edited. Create a new draft version."));
  const body = req.body ?? {};
  if (body.package !== undefined && !["DUO", "FAMILY", "PLUS", "GRAND"].includes(String(body.package))) return res.status(400).json(fail("INVALID_PLAN", "Invalid package."));
  if (body.tier !== undefined && !["GOLD", "PLATINUM"].includes(String(body.tier))) return res.status(400).json(fail("INVALID_PLAN", "Invalid tier."));
  if (body.memberLimit !== undefined && (!Number.isSafeInteger(body.memberLimit) || body.memberLimit < 1)) return res.status(400).json(fail("INVALID_PLAN", "memberLimit must be a positive integer."));
  if (body.pricePaise !== undefined && (!Number.isSafeInteger(body.pricePaise) || body.pricePaise < 0)) return res.status(400).json(fail("INVALID_PLAN", "pricePaise must be a non-negative integer."));
  if (body.validityDays !== undefined && (!Number.isSafeInteger(body.validityDays) || body.validityDays < 1)) return res.status(400).json(fail("INVALID_PLAN", "validityDays must be a positive integer."));
  for (const key of ["package", "tier", "memberLimit", "pricePaise", "validityDays", "benefits"]) if (body[key] !== undefined) plan[key] = body[key];
  await plan.save(); await auditFresh365(req, "fresh365.plan.update", plan._id, tenantId);
  res.json(ok({ plan }, "Fresh365 draft updated"));
});

fresh365Router.post("/subscriptions", requireAuth, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const planVersionId = oid(req.body?.planVersionId); const key = String(req.body?.idempotencyKey ?? "").trim().slice(0, 128);
  if (!tenantId || !planVersionId || !key) return res.status(400).json(fail("INVALID_SUBSCRIPTION", "Plan, franchise scope and idempotencyKey are required."));
  const previous = await Fresh365Subscription.findOne({ customerId: req.user!._id, idempotencyKey: key }).lean(); if (previous) return res.json(ok({ subscription: previous, paymentRequired: previous.status === "PENDING_PAYMENT" }, "Subscription request already exists"));
  const plan: any = await Fresh365PlanVersion.findOne({ _id: planVersionId, tenantId, lifecycle: "PUBLISHED", active: true }).lean(); if (!plan) return res.status(404).json(fail("PLAN_NOT_FOUND", "Published Fresh365 plan not found."));
  const resolved = await resolveFresh365Branch(tenantId, req.body?.address, req.body?.branchId); if (!resolved) return res.status(409).json(fail("OUT_OF_ZONE", "Fresh365 is not available at this address."));
  let freeCoupon: any = null;
  if (req.body?.couponCode) {
    try {
      freeCoupon = await loadActiveCoupon(String(req.body.couponCode));
      if (freeCoupon.tenantId && freeCoupon.tenantId !== tenantId) throw new CouponError("COUPON_NOT_APPLICABLE", "This coupon is not valid for this franchise.");
      await assertCouponEligible(freeCoupon, { service: "Fresh365", userId: String(req.user!._id), subtotal: Number(plan.pricePaise) / 100 });
    } catch (error) {
      if (error instanceof CouponError) return res.status(error.status).json(fail(error.code, error.message));
      throw error;
    }
  }
  const members = Array.isArray(req.body?.members) ? req.body.members : []; if (members.length > Number(plan.memberLimit)) return res.status(409).json(fail("MEMBER_LIMIT", "Too many family members for this package."));
  const now = new Date();
  const originalAmountPaise = Number(plan.pricePaise);
  const couponType = freeCoupon ? String(freeCoupon.type ?? "").trim().toUpperCase() : "";
  const discountPaise = freeCoupon
    ? couponType === "FREE_SUBSCRIPTION"
      ? originalAmountPaise
      : Math.min(originalAmountPaise, Math.round(computeAmountDiscount(freeCoupon, originalAmountPaise / 100) * 100))
    : 0;
  const amountPaise = Math.max(0, originalAmountPaise - discountPaise);
  const noPayment = amountPaise === 0;
  const subscription = await Fresh365Subscription.create({ tenantId, branchId: resolved.branch._id, customerId: req.user!._id, planVersionId: plan._id, planSnapshot: plan, quoteSnapshot: { amountPaise, originalAmountPaise, discountPaise, currency: "INR", couponCode: freeCoupon?.code ?? null }, deliveryAddress: req.body.address, idempotencyKey: key, status: noPayment ? "ACTIVE" : "PENDING_PAYMENT", ...(noPayment ? { startsAt: now, endsAt: addDays(now, Number(plan.validityDays)), activatedAt: now } : {}) });
  for (const member of members) await Fresh365Member.create({ tenantId, subscriptionId: subscription._id, customerId: req.user!._id, name: String(member.name ?? "").trim(), phone: member.phone ?? null, email: member.email ?? null, status: noPayment ? "ACTIVE" : "PENDING" });
  if (noPayment) {
    await createPeriods(subscription);
    await Fresh365LedgerEntry.create({ tenantId, subscriptionId: subscription._id, customerId: req.user!._id, type: "ACTIVATION", amountPaise: 0, metadata: { couponCode: freeCoupon?.code ?? null, originalAmountPaise, discountPaise } });
  }
  res.status(201).json(ok({ subscription, paymentRequired: !noPayment, coupon: freeCoupon ? { code: freeCoupon.code, type: freeCoupon.type, discountPaise } : null }, noPayment ? "Fresh365 subscription activated with coupon" : "Fresh365 subscription created; verified payment is required"));
});

fresh365Router.get("/subscriptions/me", requireAuth, async (req: AuthedRequest, res) => {
  res.json(ok({ subscriptions: await Fresh365Subscription.find({ customerId: req.user!._id }).sort({ createdAt: -1 }).lean() }));
});

fresh365Router.get("/entitlements/me", requireAuth, async (req: AuthedRequest, res) => {
  const subscription = await Fresh365Subscription.findOne({ customerId: req.user!._id, status: "ACTIVE" }).sort({ endsAt: -1 }).lean();
  if (!subscription) return res.json(ok({ subscription: null, periods: [] }));
  res.json(ok({ subscription, periods: await Fresh365EntitlementPeriod.find({ subscriptionId: subscription._id }).sort({ periodKey: -1 }).limit(14).lean() }));
});

// Customer-owned membership and account history contracts. Every route below
// starts from the authenticated customer, never from a client-supplied tenant.
fresh365Router.get("/subscriptions/:id/members", requireAuth, async (req: AuthedRequest, res) => {
  const subscription = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id }).lean();
  if (!subscription) return res.status(404).json(fail("SUBSCRIPTION_NOT_FOUND", "Subscription not found."));
  res.json(ok({ members: await Fresh365Member.find({ subscriptionId: subscription._id, customerId: req.user!._id, status: { $ne: "REMOVED" } }).sort({ createdAt: 1 }).lean() }));
});

fresh365Router.delete("/subscriptions/:id/members/:memberId", requireAuth, async (req: AuthedRequest, res) => {
  const subscription = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id, status: { $in: ["PENDING_PAYMENT", "ACTIVE", "PAUSED"] } }).lean();
  const memberId = oid(req.params.memberId);
  if (!subscription || !memberId) return res.status(404).json(fail("MEMBER_NOT_FOUND", "Subscription member not found."));
  const member = await Fresh365Member.findOneAndUpdate(
    { _id: memberId, subscriptionId: subscription._id, customerId: req.user!._id, status: { $ne: "REMOVED" } },
    { $set: { status: "REMOVED" } },
    { new: true }
  ).lean();
  if (!member) return res.status(404).json(fail("MEMBER_NOT_FOUND", "Subscription member not found."));
  res.json(ok({ member }, "Fresh365 member removed"));
});

fresh365Router.get("/subscriptions/:id/payment-history", requireAuth, async (req: AuthedRequest, res) => {
  const subscription = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id }).select("_id tenantId branchId").lean();
  if (!subscription) return res.status(404).json(fail("SUBSCRIPTION_NOT_FOUND", "Subscription not found."));
  const payments = await PaymentIntent.find({
    customerId: req.user!._id,
    $or: [
      { resourceType: "Fresh365Subscription", resourceId: subscription._id },
      { "payload.fresh365SubscriptionId": String(subscription._id) }
    ]
  }).sort({ createdAt: -1 }).limit(50).select("_id amountPaise currency status razorpayOrderId razorpayPaymentId refundId capturedAt verifiedAt createdAt expiresAt resourceType resourceId").lean();
  res.json(ok({ payments }));
});

fresh365Router.get("/subscriptions/:id/ledger", requireAuth, async (req: AuthedRequest, res) => {
  const subscription = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id }).select("_id tenantId").lean();
  if (!subscription) return res.status(404).json(fail("SUBSCRIPTION_NOT_FOUND", "Subscription not found."));
  const ledger = await Fresh365LedgerEntry.find({ subscriptionId: subscription._id, customerId: req.user!._id }).sort({ createdAt: -1 }).limit(250).lean();
  res.json(ok({ ledger }));
});

fresh365Router.post("/admin/benefit-rules", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = req.user?.tenantId ?? String(req.body?.tenantId ?? "").trim().toLowerCase();
  if (!tenantId || !req.body?.name || !["DAILY", "WEEKLY"].includes(req.body?.period)) return res.status(400).json(fail("INVALID_BENEFIT_RULE", "Provide tenant, name and DAILY/WEEKLY period."));
  const rule = await Fresh365BenefitRule.create({ ...req.body, tenantId, branchId: oid(req.body.branchId), planVersionId: oid(req.body.planVersionId), productId: oid(req.body.productId), foodItemId: oid(req.body.foodItemId) });
  res.status(201).json(ok({ rule }));
});

fresh365Router.get("/admin/benefits", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req);
  if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const [campaigns, assignments, rules] = await Promise.all([Fresh365BenefitCampaign.find({ tenantId }).sort({ createdAt: -1 }).lean(), Fresh365BenefitAssignment.find({ tenantId }).sort({ createdAt: -1 }).limit(200).lean(), Fresh365BenefitRule.find({ tenantId, active: true }).sort({ createdAt: -1 }).lean()]);
  res.json(ok({ campaigns, assignments, rules }));
});

fresh365Router.post("/admin/campaigns", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = req.user?.tenantId ?? String(req.body?.tenantId ?? "").trim().toLowerCase();
  if (!tenantId || !req.body?.title) return res.status(400).json(fail("INVALID_CAMPAIGN", "Provide tenant and title."));
  const campaign = await Fresh365BenefitCampaign.create({ ...req.body, tenantId, branchId: oid(req.body.branchId), productId: oid(req.body.productId), foodItemId: oid(req.body.foodItemId) });
  res.status(201).json(ok({ campaign }));
});

fresh365Router.post("/admin/assignments", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = req.user?.tenantId ?? String(req.body?.tenantId ?? "").trim().toLowerCase();
  const subscriptionId = oid(req.body?.subscriptionId);
  const customerId = oid(req.body?.customerId);
  if (!tenantId || !subscriptionId || !customerId || !req.body?.deliveryDate || Number(req.body?.quantityGrams) <= 0) return res.status(400).json(fail("INVALID_ASSIGNMENT", "Provide subscription, customer, quantity and delivery date."));
  const subscription = await Fresh365Subscription.findOne({ _id: subscriptionId, tenantId, customerId, status: "ACTIVE" }).lean();
  if (!subscription) return res.status(404).json(fail("SUBSCRIPTION_NOT_FOUND", "Eligible active Fresh365 subscription not found."));
  const assignment = await Fresh365BenefitAssignment.create({ ...req.body, tenantId, subscriptionId, customerId, campaignId: oid(req.body.campaignId), productId: oid(req.body.productId), foodItemId: oid(req.body.foodItemId), status: "SCHEDULED" });
  await Fresh365LedgerEntry.create({ tenantId, subscriptionId, customerId, type: "BENEFIT_ASSIGNED", quantityGrams: assignment.quantityGrams, referenceId: String(assignment._id) });
  res.status(201).json(ok({ assignment }));
});

fresh365Router.post("/members", requireAuth, async (req: AuthedRequest, res) => {
  const subscription = await Fresh365Subscription.findOne({ _id: req.body?.subscriptionId, customerId: req.user!._id, status: "ACTIVE" }).lean();
  if (!subscription || !req.body?.name) return res.status(400).json(fail("INVALID_MEMBER", "An active subscription and member name are required."));
  const count = await Fresh365Member.countDocuments({ subscriptionId: subscription._id, status: { $ne: "REMOVED" } });
  if (count >= Number(subscription.planSnapshot?.memberLimit ?? 1)) return res.status(409).json(fail("MEMBER_LIMIT", "This Fresh365 plan has reached its member limit."));
  const member = await Fresh365Member.create({ ...req.body, tenantId: subscription.tenantId, subscriptionId: subscription._id, customerId: req.user!._id });
  res.status(201).json(ok({ member }));
});

// Admin plan directory includes drafts and archived versions. The customer
// `/plans` route above intentionally exposes published versions only.
fresh365Router.get("/admin/plans", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const plans = await Fresh365PlanVersion.find({ tenantId }).sort({ code: 1, version: -1 }).lean();
  res.json(ok({ plans }));
});

// Versioned plan lifecycle and the customer-facing Fresh365 engine.
fresh365Router.post("/admin/plans/seed-defaults", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = String(req.user?.tenantId ?? req.body?.tenantId ?? "").trim().toLowerCase();
  if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "A franchise scope is required."));
  const prices: Record<string, Record<string, number>> = { GOLD: { DUO: 99900, FAMILY: 199900, PLUS: 299900, GRAND: 399900 }, PLATINUM: { DUO: 159900, FAMILY: 319900, PLUS: 479900, GRAND: 639900 } };
  const created = [];
  for (const tier of ["GOLD", "PLATINUM"] as const) for (const pkg of ["DUO", "FAMILY", "PLUS", "GRAND"] as const) {
    const code = `FRESH365_${tier}_${pkg}`; const existing = await Fresh365PlanVersion.findOne({ tenantId, code, lifecycle: "PUBLISHED" }).lean();
    if (existing) { created.push(existing); continue; }
    const previous: any = await Fresh365PlanVersion.findOne({ tenantId, code }).sort({ version: -1 }).lean();
    created.push(await Fresh365PlanVersion.create({ tenantId, code, package: pkg, tier, memberLimit: packageLimits[pkg], pricePaise: prices[tier][pkg], validityDays: 28, version: Number(previous?.version ?? 0) + 1, lifecycle: "PUBLISHED", active: true, publishedAt: new Date(), createdBy: req.user?._id, benefits: { dietary: tier === "GOLD" ? "VEGETARIAN" : "VEGETARIAN_AND_NON_VEGETARIAN", entitlements: { mainVegetable: { grams: ({ DUO: 400, FAMILY: 600, PLUS: 800, GRAND: 1000 } as any)[pkg], incrementGrams: 50, maxVarieties: 2 }, dailyFixed: [{ name: "Tomatoes", quantitiesGrams: ({ DUO: 150, FAMILY: 250, PLUS: 350, GRAND: 450 } as any)[pkg] }, { name: "Green chillies", quantitiesGrams: ({ DUO: 50, FAMILY: 100, PLUS: 150, GRAND: 200 } as any)[pkg] }], weeklyFixed: [{ name: "Onions", quantityGrams: ({ DUO: 1000, FAMILY: 2000, PLUS: 3000, GRAND: 4000 } as any)[pkg] }, { name: "Potatoes", quantityGrams: ({ DUO: 500, FAMILY: 1000, PLUS: 1500, GRAND: 2000 } as any)[pkg] }, { name: "Ginger", quantityGrams: ({ DUO: 100, FAMILY: 200, PLUS: 300, GRAND: 400 } as any)[pkg] }, { name: "Garlic", quantityGrams: ({ DUO: 100, FAMILY: 200, PLUS: 300, GRAND: 400 } as any)[pkg] }], complimentary: tier === "PLATINUM" ? [{ name: "Eggs", quantityPerMember: 1, frequency: "WEEKLY" }, { name: "Chicken", quantitiesGrams: ({ DUO: 500, FAMILY: 1000, PLUS: 1500, GRAND: 2000 } as any)[pkg], frequency: "WEEKLY" }] : [], selectionCutoffTime: "20:00" } } }));
  }
  await auditFresh365(req, "fresh365.plans.seed_defaults", tenantId, tenantId); res.status(201).json(ok({ plans: created }, "Fresh365 defaults are ready"));
});

fresh365Router.post("/admin/plans/:id/publish", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const id = oid(req.params.id); if (!tenantId || !id) return res.status(400).json(fail("INVALID_PLAN", "A valid plan is required."));
  const plan: any = await Fresh365PlanVersion.findOne({ _id: id, tenantId, lifecycle: "DRAFT" }); if (!plan) return res.status(404).json(fail("PLAN_NOT_FOUND", "Draft plan not found."));
  await Fresh365PlanVersion.updateMany({ tenantId, code: plan.code, lifecycle: "PUBLISHED", _id: { $ne: plan._id } }, { $set: { lifecycle: "ARCHIVED", active: false, effectiveTo: new Date() } });
  plan.lifecycle = "PUBLISHED"; plan.active = true; plan.publishedAt = new Date(); plan.effectiveFrom = new Date(); await plan.save(); await auditFresh365(req, "fresh365.plan.publish", plan._id, tenantId); res.json(ok({ plan }, "Fresh365 plan published"));
});

fresh365Router.post("/eligibility", requireAuth, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "A franchise scope is required."));
  const tenant: any = await Tenant.findOne({ tenantId, status: "ACTIVE" }).lean(); if (!tenant || !(tenant.services ?? []).map((v: string) => String(v).toUpperCase()).includes("FRESH365")) return res.status(409).json(fail("FRESH365_UNAVAILABLE", "Fresh365 is not active for this franchise."));
  const resolved = await resolveFresh365Branch(tenantId, req.body?.address, req.body?.branchId); if (!resolved) return res.status(409).json(fail("OUT_OF_ZONE", "Fresh365 is available only inside the configured branch service area."));
  res.json(ok({ eligible: true, tenantId, branchId: resolved.branch._id, distanceKm: resolved.distanceKm }));
});

fresh365Router.post("/subscriptions/quote", requireAuth, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const planId = oid(req.body?.planVersionId); if (!tenantId || !planId) return res.status(400).json(fail("INVALID_QUOTE", "A valid plan is required."));
  const plan: any = await Fresh365PlanVersion.findOne({ _id: planId, tenantId, lifecycle: "PUBLISHED", active: true }).lean(); if (!plan) return res.status(404).json(fail("PLAN_NOT_FOUND", "Published Fresh365 plan not found."));
  const resolved = await resolveFresh365Branch(tenantId, req.body?.address, req.body?.branchId); if (!resolved) return res.status(409).json(fail("OUT_OF_ZONE", "Fresh365 is not available at this address."));
  const memberCount = Array.isArray(req.body?.members) ? req.body.members.length : 0; if (memberCount > Number(plan.memberLimit)) return res.status(409).json(fail("MEMBER_LIMIT", "The selected family package cannot include that many members."));
  let coupon: any = null;
  if (req.body?.couponCode) {
    try {
      coupon = await loadActiveCoupon(String(req.body.couponCode));
      if (coupon.tenantId && coupon.tenantId !== tenantId) throw new CouponError("COUPON_NOT_APPLICABLE", "This coupon is not valid for this franchise.");
      await assertCouponEligible(coupon, { service: "Fresh365", userId: String(req.user!._id), subtotal: Number(plan.pricePaise) / 100 });
    } catch (error) {
      if (error instanceof CouponError) return res.status(error.status).json(fail(error.code, error.message));
      throw error;
    }
  }
  const originalAmountPaise = Number(plan.pricePaise);
  const couponType = coupon ? String(coupon.type ?? "").trim().toUpperCase() : "";
  const discountPaise = coupon
    ? couponType === "FREE_SUBSCRIPTION"
      ? originalAmountPaise
      : Math.min(originalAmountPaise, Math.round(computeAmountDiscount(coupon, originalAmountPaise / 100) * 100))
    : 0;
  const amountPaise = Math.max(0, originalAmountPaise - discountPaise);
  res.json(ok({ quote: { tenantId, branchId: String(resolved.branch._id), planVersionId: String(plan._id), amountPaise, originalAmountPaise, discountPaise, couponCode: coupon?.code ?? null, currency: "INR", validityDays: plan.validityDays, memberLimit: plan.memberLimit, expiresAt: new Date(Date.now() + 10 * 60_000) }, coupon: coupon ? { code: coupon.code, type: coupon.type, discountPaise } : null, plan }));
});

fresh365Router.post("/subscriptions/:id/payment-order", requireAuth, async (req: AuthedRequest, res) => {
  let subscription: any = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id }).lean();
  // Recover a stale payment screen after app reinstall, login on another
  // device, or an admin/test activation. Never create a second payment order.
  if (!subscription) subscription = await Fresh365Subscription.findOne({ customerId: req.user!._id, status: "ACTIVE" }).sort({ createdAt: -1 }).lean();
  if (!subscription) return res.status(404).json(fail("SUBSCRIPTION_NOT_FOUND", "Fresh365 subscription not found."));
  // Payment screens can be resumed after a successful payment, app restart,
  // or a test/admin activation. Treat an already active membership as an
  // idempotent success instead of creating a second Razorpay order.
  if (subscription.status === "ACTIVE") return res.json(ok({ payment: null, completed: true, subscription }, "Fresh365 subscription is already active"));
  if (subscription.status !== "PENDING_PAYMENT") return res.status(409).json(fail("SUBSCRIPTION_NOT_PAYABLE", "This Fresh365 subscription is not awaiting payment."));
  try { const prepared = await createRazorpayPaymentIntent({ customerId: req.user!._id, scope: "SERVICE", amountRupees: Number(subscription.quoteSnapshot?.amountPaise ?? subscription.planSnapshot?.pricePaise ?? 0) / 100, idempotencyKey: `FRESH365:${subscription._id}`, payload: { fresh365SubscriptionId: String(subscription._id), amountPaise: subscription.quoteSnapshot?.amountPaise } }); await Fresh365Subscription.updateOne({ _id: subscription._id }, { $set: { paymentIntentId: prepared.payment?.intentId ? new Types.ObjectId(prepared.payment.intentId) : null } }); res.json(ok({ payment: prepared.payment, completed: prepared.completed })); }
  catch (e: any) { res.status(e.status ?? 503).json(fail(e.code ?? "PAYMENT_UNAVAILABLE", e.message ?? "Payment is unavailable.")); }
});

fresh365Router.post("/subscriptions/:id/payment-confirm", requireAuth, async (req: AuthedRequest, res) => {
  const subscription: any = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id });
  if (subscription?.status === "ACTIVE") return res.json(ok({ subscription: subscription.toObject ? subscription.toObject() : subscription, alreadyActive: true }, "Fresh365 subscription is already active"));
  if (!subscription || !subscription.paymentIntentId) return res.status(404).json(fail("PAYMENT_NOT_FOUND", "Create a payment order first."));
  try {
    const intent: any = await findRazorpayIntent(String(subscription.paymentIntentId), req.user!._id, "SERVICE"); if (!intent) return res.status(404).json(fail("PAYMENT_NOT_FOUND", "Payment intent not found."));
    await verifyRazorpayPayment({ intent, paymentId: String(req.body?.paymentId ?? ""), signature: String(req.body?.signature ?? ""), expectedAmountRupees: Number(subscription.quoteSnapshot?.amountPaise ?? subscription.planSnapshot.pricePaise) / 100 });
    const now = new Date(); const ends = addDays(now, Number(subscription.planSnapshot?.validityDays ?? 28));
    await mongoose.connection.transaction(async session => {
      const activated: any = await Fresh365Subscription.findOneAndUpdate({ _id: subscription._id, status: "PENDING_PAYMENT" }, { $set: { status: "ACTIVE", startsAt: now, endsAt: ends, activatedAt: now } }, { new: true, session });
      if (!activated) throw new Error("SUBSCRIPTION_STATE_CHANGED");
      await createPeriods(activated, session);
      await Fresh365LedgerEntry.create([{ tenantId: activated.tenantId, subscriptionId: activated._id, customerId: activated.customerId, type: "ACTIVATION", amountPaise: activated.planSnapshot.pricePaise }], { session });
      await PaymentIntent.updateOne({ _id: intent._id, status: "VERIFIED" }, { $set: { status: "COMPLETED", resourceType: "Fresh365Subscription", resourceId: activated._id } }, { session });
    });
    res.json(ok({ subscription: await Fresh365Subscription.findById(subscription._id).lean() }, "Fresh365 subscription activated"));
  } catch (e: any) { res.status(e.status ?? 409).json(fail(e.code ?? "PAYMENT_CONFIRMATION_FAILED", e.message ?? "Payment could not be verified.")); }
});

fresh365Router.post("/subscriptions/:id/selections", requireAuth, async (req: AuthedRequest, res) => {
  const subscription: any = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id, status: "ACTIVE" }).lean(); const deliveryDate = fresh365Date(req.body?.deliveryDate);
  if (!subscription || !deliveryDate) return res.status(400).json(fail("INVALID_SELECTION", "An active subscription and YYYY-MM-DD deliveryDate are required."));
  if (deliveryDate < new Date(dateKey(new Date())) || new Date(subscription.endsAt) < deliveryDate) return res.status(409).json(fail("INVALID_DELIVERY_DATE", "Delivery date is outside the subscription."));
  const cutoffAt = cutoffFor(deliveryDate, subscription.planSnapshot); if (Date.now() >= cutoffAt.getTime()) return res.status(409).json(fail("SELECTION_CUTOFF_PASSED", "The selection cutoff has passed."));
  const items = Array.isArray(req.body?.items) ? req.body.items : []; const main = items.filter((item: any) => !item.isFixed && !item.isComplimentary);
  // Keep older memberships on the current published package rules. This
  // avoids rejecting a 400/600/800/1000 g selection merely because the
  // membership snapshot was created before the latest Fresh365 quantities.
  const packageName = String(subscription.planSnapshot?.package ?? "").toUpperCase();
  const packageGrams: Record<string, number> = { DUO: 400, FAMILY: 600, PLUS: 800, GRAND: 1000 };
  const publishedRule = subscription.planSnapshot?.benefits?.entitlements?.mainVegetable ?? {};
  const rule = { ...publishedRule, grams: packageGrams[packageName] ?? Number(publishedRule.grams ?? 0), incrementGrams: Number(publishedRule.incrementGrams ?? 50), maxVarieties: Math.min(2, Number(publishedRule.maxVarieties ?? 2)) };
  const total = main.reduce((sum: number, item: any) => sum + Number(item.quantityGrams ?? 0), 0); const uniqueProducts = new Set(main.map((item: any) => String(item.productId)));
  if (total !== Number(rule.grams) || total % Number(rule.incrementGrams) !== 0 || uniqueProducts.size > Number(rule.maxVarieties) || main.some((item: any) => !Types.ObjectId.isValid(String(item.productId)) || !Number.isSafeInteger(Number(item.quantityGrams)) || Number(item.quantityGrams) <= 0 || Number(item.quantityGrams) > 400)) return res.status(400).json(fail("INVALID_SELECTION", "Selection must use published quantities, total plan allowance, variety limit and no more than 400g per vegetable."));
  const products = await Product.find({ _id: { $in: [...uniqueProducts] }, tenantId: subscription.tenantId, branchId: subscription.branchId, service: "Vegetables", stock: { $gt: 0 } }).lean(); if (products.length !== uniqueProducts.size) return res.status(409).json(fail("PRODUCT_UNAVAILABLE", "One or more selected vegetables are unavailable for this branch."));
  const configuredRules = await Fresh365ProductRule.find({ tenantId: subscription.tenantId, branchId: subscription.branchId, planVersionId: subscription.planVersionId, active: true, productId: { $in: [...uniqueProducts] } }).select("productId quantityGrams").lean();
  if (configuredRules.length > 0) {
    const allowanceByProduct = new Map(configuredRules.map((item: any) => [String(item.productId), Number(item.quantityGrams)]));
    if (main.some((item: any) => !allowanceByProduct.has(String(item.productId)) || Number(item.quantityGrams) > Number(allowanceByProduct.get(String(item.productId))))) return res.status(400).json(fail("INVALID_SELECTION", "One or more vegetables exceed the quantity configured for this plan."));
  }
  const selection = await Fresh365Selection.findOneAndUpdate({ subscriptionId: subscription._id, deliveryDate }, { $set: { tenantId: subscription.tenantId, branchId: subscription.branchId, customerId: req.user!._id, cutoffAt, items, mainVegetableGrams: total, varietyCount: uniqueProducts.size, isDefault: false, status: "DRAFT" } }, { upsert: true, new: true, setDefaultsOnInsert: true }); res.json(ok({ selection }, "Fresh365 selection saved"));
});

fresh365Router.post("/subscriptions/:id/skip", requireAuth, async (req: AuthedRequest, res) => {
  const subscription: any = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id, status: { $in: ["ACTIVE", "PAUSED"] } }).lean();
  const deliveryDate = fresh365Date(req.body?.deliveryDate);
  if (!subscription || !deliveryDate) return res.status(400).json(fail("INVALID_SKIP", "An active subscription and YYYY-MM-DD deliveryDate are required."));
  if (deliveryDate < new Date(dateKey(new Date())) || new Date(subscription.endsAt) < deliveryDate) return res.status(409).json(fail("INVALID_DELIVERY_DATE", "Delivery date is outside the subscription."));
  const cutoffAt = cutoffFor(deliveryDate, subscription.planSnapshot); if (Date.now() >= cutoffAt.getTime()) return res.status(409).json(fail("SELECTION_CUTOFF_PASSED", "The selection cutoff has passed."));
  const selection = await Fresh365Selection.findOneAndUpdate({ subscriptionId: subscription._id, deliveryDate }, { $set: { tenantId: subscription.tenantId, branchId: subscription.branchId, customerId: req.user!._id, cutoffAt, items: [], mainVegetableGrams: 0, varietyCount: 0, isDefault: false, status: "CANCELLED" } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  await Fresh365LedgerEntry.create({ tenantId: subscription.tenantId, subscriptionId: subscription._id, customerId: req.user!._id, type: "ENTITLEMENT_RESERVED", quantityGrams: 0, referenceId: String(selection._id), metadata: { action: "SKIPPED", deliveryDate: dateKey(deliveryDate) } });
  res.json(ok({ selection }, "Fresh365 delivery skipped"));
});

fresh365Router.post("/subscriptions/:id/renew", requireAuth, async (req: AuthedRequest, res) => {
  const source: any = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id, status: { $in: ["ACTIVE", "EXPIRED", "CANCELLED"] } }).lean();
  if (!source) return res.status(404).json(fail("SUBSCRIPTION_NOT_FOUND", "Renewable Fresh365 subscription not found."));
  const key = String(req.body?.idempotencyKey ?? `RENEW:${source._id}:${dateKey(new Date())}`).slice(0, 128);
  const existing = await Fresh365Subscription.findOne({ customerId: req.user!._id, idempotencyKey: key }).lean(); if (existing) return res.json(ok({ subscription: existing, paymentRequired: existing.status === "PENDING_PAYMENT" }, "Renewal request already exists"));
  const plan: any = await Fresh365PlanVersion.findOne({ _id: source.planVersionId, tenantId: source.tenantId, lifecycle: "PUBLISHED", active: true }).lean(); if (!plan) return res.status(409).json(fail("PLAN_NOT_FOUND", "The original plan is no longer published."));
  const next = await Fresh365Subscription.create({ tenantId: source.tenantId, branchId: source.branchId, customerId: req.user!._id, planVersionId: plan._id, planSnapshot: plan, quoteSnapshot: { amountPaise: plan.pricePaise, currency: "INR" }, deliveryAddress: source.deliveryAddress, idempotencyKey: key, status: "PENDING_PAYMENT" });
  const members = await Fresh365Member.find({ subscriptionId: source._id, status: { $ne: "REMOVED" } }).lean();
  if (members.length) await Fresh365Member.insertMany(members.map((member: any) => ({ tenantId: source.tenantId, subscriptionId: next._id, customerId: req.user!._id, name: member.name, phone: member.phone, email: member.email, status: "PENDING" })));
  await auditFresh365(req, "fresh365.subscription.renew", next._id, source.tenantId); res.status(201).json(ok({ subscription: next, paymentRequired: true }, "Renewal created; verified payment is required"));
});

fresh365Router.post("/subscriptions/:id/pause", requireAuth, async (req: AuthedRequest, res) => {
  const updated = await Fresh365Subscription.findOneAndUpdate({ _id: req.params.id, customerId: req.user!._id, status: "ACTIVE" }, { $set: { status: "PAUSED", pausedAt: new Date(), pauseReason: String(req.body?.reason ?? "Customer requested pause").slice(0, 200) } }, { new: true }); if (!updated) return res.status(409).json(fail("INVALID_SUBSCRIPTION_STATE", "Only an active subscription can be paused.")); res.json(ok({ subscription: updated }, "Fresh365 subscription paused"));
});

fresh365Router.post("/subscriptions/:id/resume", requireAuth, async (req: AuthedRequest, res) => {
  const updated = await Fresh365Subscription.findOneAndUpdate({ _id: req.params.id, customerId: req.user!._id, status: "PAUSED", endsAt: { $gt: new Date() } }, { $set: { status: "ACTIVE", pausedAt: null } }, { new: true }); if (!updated) return res.status(409).json(fail("INVALID_SUBSCRIPTION_STATE", "Only a paused, unexpired subscription can be resumed.")); res.json(ok({ subscription: updated }, "Fresh365 subscription resumed"));
});

fresh365Router.post("/subscriptions/:id/cancel", requireAuth, async (req: AuthedRequest, res) => {
  const updated = await Fresh365Subscription.findOneAndUpdate({ _id: req.params.id, customerId: req.user!._id, status: { $in: ["PENDING_PAYMENT", "ACTIVE", "PAUSED"] } }, { $set: { status: "CANCELLED", cancelledAt: new Date() } }, { new: true }); if (!updated) return res.status(409).json(fail("INVALID_SUBSCRIPTION_STATE", "This subscription cannot be cancelled.")); res.json(ok({ subscription: updated, refundRequired: false }, "Fresh365 subscription cancelled; refund policy must be applied by the payment workflow"));
});

fresh365Router.get("/subscriptions/:id/calendar", requireAuth, async (req: AuthedRequest, res) => {
  const subscription = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id }).lean(); if (!subscription) return res.status(404).json(fail("SUBSCRIPTION_NOT_FOUND", "Subscription not found."));
  const [selections, deliveries] = await Promise.all([Fresh365Selection.find({ subscriptionId: subscription._id }).sort({ deliveryDate: 1 }).lean(), Fresh365Delivery.find({ subscriptionId: subscription._id }).sort({ deliveryDate: 1 }).lean()]); res.json(ok({ subscription, selections, deliveries }));
});

fresh365Router.get("/subscriptions/:id/delivery-slots", requireAuth, async (req: AuthedRequest, res) => {
  const subscription: any = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id, status: { $in: ["ACTIVE", "PAUSED"] } }).lean();
  if (!subscription) return res.status(404).json(fail("SUBSCRIPTION_NOT_FOUND", "An active Fresh365 subscription is required."));
  const deliveryDate = req.query.deliveryDate ? fresh365Date(req.query.deliveryDate) : null;
  if (req.query.deliveryDate && !deliveryDate) return res.status(400).json(fail("INVALID_DELIVERY_DATE", "deliveryDate must use YYYY-MM-DD format."));
  const slots: any[] = await Fresh365DeliverySlot.find({ tenantId: subscription.tenantId, branchId: subscription.branchId, active: true }).sort({ startTime: 1 }).lean();
  const counts = deliveryDate
    ? await Fresh365Delivery.aggregate([{ $match: { tenantId: subscription.tenantId, branchId: subscription.branchId, deliveryDate, slotKey: { $ne: null }, status: { $nin: ["CANCELLED", "FAILED"] } } }, { $group: { _id: "$slotKey", booked: { $sum: 1 } } }])
    : [];
  const booked = new Map(counts.map((row: any) => [String(row._id), Number(row.booked)]));
  res.json(ok({ deliveryDate: deliveryDate ? dateKey(deliveryDate) : null, slots: slots.map((slot: any) => ({ ...slot, booked: booked.get(String(slot.key)) ?? 0, remaining: Math.max(0, Number(slot.capacity) - (booked.get(String(slot.key)) ?? 0)) })) }));
});

fresh365Router.post("/subscriptions/:id/delivery-slot", requireAuth, async (req: AuthedRequest, res) => {
  const subscription: any = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id, status: { $in: ["ACTIVE", "PAUSED"] } }).lean();
  const deliveryDate = fresh365Date(req.body?.deliveryDate);
  const slotKey = String(req.body?.slotKey ?? "").trim();
  if (!subscription || !deliveryDate || !slotKey) return res.status(400).json(fail("INVALID_DELIVERY_SLOT", "Subscription, deliveryDate and slotKey are required."));
  if (deliveryDate < new Date(dateKey(new Date())) || new Date(subscription.endsAt) < deliveryDate) return res.status(409).json(fail("INVALID_DELIVERY_DATE", "Delivery date is outside the subscription."));
  const slot = await Fresh365DeliverySlot.findOne({ tenantId: subscription.tenantId, branchId: subscription.branchId, key: slotKey, active: true }).lean();
  if (!slot) return res.status(404).json(fail("SLOT_NOT_FOUND", "Fresh365 delivery slot not found."));
  const booked = await Fresh365Delivery.countDocuments({ tenantId: subscription.tenantId, branchId: subscription.branchId, deliveryDate, slotKey, status: { $nin: ["CANCELLED", "FAILED"] }, subscriptionId: { $ne: subscription._id } });
  if (booked >= Number(slot.capacity)) return res.status(409).json(fail("SLOT_FULL", "This Fresh365 delivery slot is full."));
  const selection = await Fresh365Selection.findOneAndUpdate(
    { subscriptionId: subscription._id, deliveryDate },
    { $set: { tenantId: subscription.tenantId, branchId: subscription.branchId, customerId: req.user!._id, slotKey } },
    { new: true }
  ).lean();
  if (!selection) return res.status(409).json(fail("SELECTION_REQUIRED", "Save the vegetable selection before choosing a delivery slot."));
  const delivery = await Fresh365Delivery.findOneAndUpdate({ subscriptionId: subscription._id, deliveryDate }, { $set: { slotKey } }, { new: true }).lean();
  res.json(ok({ slot, selection, delivery }, "Fresh365 delivery slot reserved"));
});

const fresh365DeliveryForViewer = async (req: AuthedRequest, id: Types.ObjectId) => {
  const delivery: any = await Fresh365Delivery.findOne({ _id: id, tenantId: tenantFor(req) }).lean();
  if (!delivery) return { delivery: null, forbidden: false };
  const isCustomer = String(delivery.customerId) === String(req.user!._id);
  const isPartner = req.user!.role === "DELIVERY_PARTNER" && String(delivery.partnerId ?? "") === String(req.user!._id);
  const isAdmin = canAdmin(req.user!) || ["FRANCHISE_ADMIN", "BRANCH_ADMIN", "OPERATIONS_ADMIN"].includes(req.user!.role);
  return { delivery, forbidden: !isCustomer && !isPartner && !isAdmin };
};

const fresh365TrackingHandler = async (req: AuthedRequest, res: any) => {
  const id = oid(req.params.id);
  if (!id) return res.status(400).json(fail("INVALID_DELIVERY", "A valid delivery is required."));
  const result = await fresh365DeliveryForViewer(req, id);
  if (!result.delivery) return res.status(404).json(fail("DELIVERY_NOT_FOUND", "Fresh365 delivery not found."));
  if (result.forbidden) return res.status(403).json(fail("FORBIDDEN", "You cannot view this delivery."));
  const delivery: any = result.delivery;
  const partner: any = delivery.partnerId ? await User.findOne({ _id: delivery.partnerId, tenantId: delivery.tenantId }, { _id: 1, name: 1, phone: 1, photoUrl: 1, vehicleType: 1, vehicleNumber: 1, partnerRating: 1, partnerRatingCount: 1, currentLatitude: 1, currentLongitude: 1, locationUpdatedAt: 1 }).lean() : null;
  const active = !["DELIVERED", "CANCELLED", "FAILED"].includes(String(delivery.status));
  res.json(ok({
    delivery: { _id: delivery._id, status: delivery.status, deliveryDate: delivery.deliveryDate, slotKey: delivery.slotKey, estimatedArrivalAt: delivery.estimatedArrivalAt ?? null, updatedAt: delivery.updatedAt },
    partner: partner ? { id: partner._id, name: partner.name, phone: partner.phone, photoUrl: partner.photoUrl, vehicleType: partner.vehicleType, vehicleNumber: partner.vehicleNumber, rating: partner.partnerRating ?? 0, ratingCount: partner.partnerRatingCount ?? 0, latitude: active ? partner.currentLatitude ?? null : null, longitude: active ? partner.currentLongitude ?? null : null, locationUpdatedAt: active ? partner.locationUpdatedAt ?? null : null } : null
  }));
};

fresh365Router.get("/deliveries/:id/tracking", requireAuth, fresh365TrackingHandler);
fresh365Router.get("/deliveries/:id/live-tracking", requireAuth, fresh365TrackingHandler);

fresh365Router.get("/deliveries/:id/fulfillment", requireAuth, async (req: AuthedRequest, res) => {
  const id = oid(req.params.id); if (!id) return res.status(400).json(fail("INVALID_DELIVERY", "A valid delivery is required."));
  const result = await fresh365DeliveryForViewer(req, id);
  if (!result.delivery) return res.status(404).json(fail("DELIVERY_NOT_FOUND", "Fresh365 delivery not found."));
  if (result.forbidden) return res.status(403).json(fail("FORBIDDEN", "You cannot view this delivery."));
  const fulfillment = await Fresh365Fulfillment.findOne({ deliveryId: id, tenantId: result.delivery.tenantId }).lean();
  res.json(ok({ fulfillment: fulfillment ?? null, delivery: result.delivery }));
});

const DELIVERY_TRANSITIONS: Record<string, string[]> = {
  SCHEDULED: ["CONFIRMED", "CANCELLED"], CONFIRMED: ["PACKING", "CANCELLED"], PACKING: ["PACKED", "FAILED"],
  PACKED: ["READY_FOR_PICKUP", "FAILED"], READY_FOR_PICKUP: ["ASSIGNED", "CANCELLED"], ASSIGNED: ["PICKED_UP", "FAILED"],
  PICKED_UP: ["OUT_FOR_DELIVERY", "FAILED"], OUT_FOR_DELIVERY: ["DELIVERED", "FAILED", "REDISPATCH"], FAILED: ["REDISPATCH", "CANCELLED"], REDISPATCH: ["ASSIGNED", "CANCELLED"],
};

fresh365Router.post("/deliveries/:id/otp", requireAuth, async (req: AuthedRequest, res) => {
  const id = oid(req.params.id); if (!id) return res.status(400).json(fail("INVALID_DELIVERY", "A valid delivery is required."));
  const delivery: any = await Fresh365Delivery.findOne({ _id: id, tenantId: tenantFor(req) });
  if (!delivery) return res.status(404).json(fail("DELIVERY_NOT_FOUND", "Fresh365 delivery not found."));
  const allowed = String(delivery.customerId) === String(req.user!._id) || (req.user!.role === "DELIVERY_PARTNER" && String(delivery.partnerId) === String(req.user!._id));
  if (!allowed) return res.status(403).json(fail("FORBIDDEN", "You cannot request this delivery OTP."));
  if (["DELIVERED", "CANCELLED"].includes(delivery.status)) return res.status(409).json(fail("DELIVERY_CLOSED", "This delivery is already closed."));
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  delivery.customerOtpHash = hashToken(code); delivery.customerOtpExpiresAt = new Date(Date.now() + 10 * 60_000); delivery.customerOtpAttempts = 0; await delivery.save();
  await notifyUser(delivery.customerId, "Fresh365 delivery verification code", `Your Fresh365 delivery OTP is ${code}. It expires in 10 minutes.`, { type: "FRESH365_DELIVERY_OTP", deliveryId: String(delivery._id) }, "FRESH365");
  res.json(ok({ expiresAt: delivery.customerOtpExpiresAt }, "Delivery OTP sent"));
});

fresh365Router.post("/deliveries/:id/reserve-stock", requireAuth, async (req: AuthedRequest, res) => {
  const id = oid(req.params.id); if (!id) return res.status(400).json(fail("INVALID_DELIVERY", "A valid delivery is required."));
  const tenantId = tenantFor(req); const current: any = await Fresh365Delivery.findOne({ _id: id, tenantId }).lean(); if (!current) return res.status(404).json(fail("DELIVERY_NOT_FOUND", "Fresh365 delivery not found."));
  const authorized = ["SUPER_ADMIN", "ADMIN", "OPERATIONS_ADMIN", "FRANCHISE_ADMIN"].includes(req.user!.role) || (["BRANCH_ADMIN", "VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"].includes(req.user!.role) && String(req.user!.branchId ?? "") === String(current.branchId));
  if (!authorized) return res.status(403).json(fail("FORBIDDEN", "You cannot reserve stock for this branch."));
  if (["ALLOCATED", "CONSUMED"].includes(current.stockReservationState)) return res.json(ok({ reservationIds: current.inventoryReservationIds }, "Stock is already reserved"));
  try {
    const result: any = await mongoose.connection.transaction(async session => {
      const claimed: any = await Fresh365Delivery.findOneAndUpdate({ _id: id, tenantId, stockReservationState: "NONE", inventoryReservationIds: { $size: 0 } }, { $set: { stockReservationState: "RESERVING" } }, { new: true, session }).lean();
      if (!claimed) throw Object.assign(new Error("This delivery is already being reserved or has already been processed."), { code: "STOCK_RESERVATION_BUSY" });
      const requested = Array.isArray(req.body?.items) && req.body.items.length ? req.body.items : (Array.isArray(claimed.items) ? claimed.items : []);
      const lines = requested.map((item: any) => ({ productId: item.productId, quantity: Number(item.quantityGrams ?? item.quantity ?? 0) })).filter((line: any) => Types.ObjectId.isValid(String(line.productId)) && Number.isSafeInteger(line.quantity) && line.quantity > 0);
      if (!lines.length) throw Object.assign(new Error("The delivery has no valid product quantities."), { code: "NO_RESERVABLE_ITEMS" });
      const products = await Product.find({ _id: { $in: lines.map((line: any) => line.productId) }, tenantId: claimed.tenantId, branchId: claimed.branchId }).select("_id").session(session).lean();
      if (products.length !== lines.length) throw Object.assign(new Error("Every product must belong to the delivery tenant and branch."), { code: "PRODUCT_SCOPE_ERROR" });
      const held = await reserveLinesInSession(lines, claimed.customerId, session, 24 * 60 * 60_000); if (!held.ok) throw Object.assign(new Error(`Insufficient stock for product ${held.productId}.`), { code: "FRESH365_STOCK_SHORTAGE" });
      const reservationIds = held.reservations.map((row) => new Types.ObjectId(row.reservationId));
      await Reservation.updateMany({ _id: { $in: reservationIds }, status: "RESERVED" }, { $set: { status: "ALLOCATED" } }, { session });
      await Fresh365Delivery.updateOne({ _id: id, stockReservationState: "RESERVING" }, { $set: { inventoryReservationIds: reservationIds, stockReservationState: "ALLOCATED", items: requested, status: claimed.status === "SCHEDULED" ? "CONFIRMED" : claimed.status } }, { session });
      return reservationIds;
    });
    res.status(201).json(ok({ reservationIds: result }, "Fresh365 stock reserved"));
  } catch (error: any) { res.status(409).json(fail(error.code ?? "STOCK_RESERVATION_FAILED", error.message ?? "Fresh365 stock could not be reserved.")); }
});

fresh365Router.post("/deliveries/:id/release-stock", requireAuth, async (req: AuthedRequest, res) => {
  const id = oid(req.params.id); if (!id) return res.status(400).json(fail("INVALID_DELIVERY", "A valid delivery is required."));
  const current: any = await Fresh365Delivery.findOne({ _id: id, tenantId: tenantFor(req) }).lean(); if (!current) return res.status(404).json(fail("DELIVERY_NOT_FOUND", "Fresh365 delivery not found."));
  const authorized = ["SUPER_ADMIN", "ADMIN", "OPERATIONS_ADMIN", "FRANCHISE_ADMIN"].includes(req.user!.role) || (["BRANCH_ADMIN", "VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"].includes(req.user!.role) && String(req.user!.branchId ?? "") === String(current.branchId));
  if (!authorized) return res.status(403).json(fail("FORBIDDEN", "You cannot release stock for this branch."));
  try {
    const released = await mongoose.connection.transaction(async session => {
      const delivery: any = await Fresh365Delivery.findOneAndUpdate({ _id: id, stockReservationState: "ALLOCATED" }, { $set: { stockReservationState: "RELEASED" } }, { new: true, session });
      if (!delivery) return 0;
      const count = await releaseReservationsInSession(delivery.inventoryReservationIds ?? [], session, "RELEASED");
      await Fresh365Delivery.updateOne({ _id: id }, { $set: { inventoryReservationIds: [], status: "CANCELLED", failedReason: String(req.body?.reason ?? "Stock released").slice(0, 240) } }, { session });
      return count;
    });
    res.json(ok({ released }, "Fresh365 stock released"));
  } catch (error: any) { res.status(409).json(fail("STOCK_RELEASE_FAILED", error.message ?? "Fresh365 stock could not be released.")); }
});

const branchOperatorAllowed = (req: AuthedRequest, branchId: unknown) => ["SUPER_ADMIN", "ADMIN", "OPERATIONS_ADMIN", "FRANCHISE_ADMIN"].includes(req.user!.role) || (["BRANCH_ADMIN", "VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"].includes(req.user!.role) && String(req.user!.branchId ?? "") === String(branchId));

fresh365Router.get("/admin/procurement/requirements", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const branchId = oid(req.query.branchId); if (req.user!.role === "BRANCH_ADMIN" && (!branchId || String(branchId) !== String(req.user!.branchId))) return res.status(403).json(fail("BRANCH_SCOPE_FORBIDDEN", "Branch access is restricted."));
  const filter: any = { tenantId, deliveryDate: { $gte: new Date() }, status: { $nin: ["DELIVERED", "CANCELLED", "FAILED"] } }; if (branchId) filter.branchId = branchId;
  const deliveries: any[] = await Fresh365Delivery.find(filter).select("branchId deliveryDate items status").sort({ deliveryDate: 1 }).limit(500).lean();
  const totals = new Map<string, any>(); for (const delivery of deliveries) for (const item of Array.isArray(delivery.items) ? delivery.items : []) { const key = String(item.productId ?? item.name ?? "unknown"); const row = totals.get(key) ?? { productId: item.productId ?? null, name: item.name ?? null, requiredGrams: 0, deliveries: 0 }; row.requiredGrams += Number(item.quantityGrams ?? item.quantity ?? 0); row.deliveries += 1; totals.set(key, row); }
  res.json(ok({ requirements: [...totals.values()], deliveryCount: deliveries.length, estimated: true }));
});

fresh365Router.get("/admin/packing/dashboard", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const date = fresh365Date(req.query.date) ?? new Date(); const branchId = oid(req.query.branchId); if (req.user!.role === "BRANCH_ADMIN" && (!branchId || String(branchId) !== String(req.user!.branchId))) return res.status(403).json(fail("BRANCH_SCOPE_FORBIDDEN", "Branch access is restricted."));
  const filter: any = { tenantId, deliveryDate: { $gte: new Date(dateKey(date)), $lt: addDays(new Date(dateKey(date)), 1) } }; if (branchId) filter.branchId = branchId;
  res.json(ok({ date: dateKey(date), deliveries: await Fresh365Delivery.find(filter).sort({ status: 1, createdAt: 1 }).lean() }));
});

fresh365Router.post("/deliveries/:id/packing", requireAuth, async (req: AuthedRequest, res) => {
  const id = oid(req.params.id); const delivery: any = id ? await Fresh365Delivery.findOne({ _id: id, tenantId: tenantFor(req) }) : null; if (!delivery) return res.status(404).json(fail("DELIVERY_NOT_FOUND", "Fresh365 delivery not found."));
  if (!branchOperatorAllowed(req, delivery.branchId)) return res.status(403).json(fail("FORBIDDEN", "You cannot pack this branch delivery."));
  if (!["CONFIRMED", "PACKING"].includes(delivery.status)) return res.status(409).json(fail("INVALID_PACKING_STATE", "Delivery must be confirmed or packing."));
  const packedItems = Array.isArray(req.body?.packedItems) ? req.body.packedItems : []; if (!packedItems.length) return res.status(400).json(fail("PACKED_ITEMS_REQUIRED", "Packed quantities are required."));
  delivery.packedItems = packedItems; delivery.status = "PACKED"; await delivery.save();
  await Fresh365Fulfillment.updateOne({ deliveryId: delivery._id }, { $set: { items: packedItems, status: "PACKED" } });
  await auditFresh365(req, "fresh365.delivery.packed", delivery._id, delivery.tenantId); res.json(ok({ delivery }, "Fresh365 packing completed"));
});

fresh365Router.get("/deliveries/:id/qr-label", requireAuth, async (req: AuthedRequest, res) => {
  const id = oid(req.params.id); const delivery: any = id ? await Fresh365Delivery.findOne({ _id: id, tenantId: tenantFor(req) }) : null; if (!delivery) return res.status(404).json(fail("DELIVERY_NOT_FOUND", "Fresh365 delivery not found."));
  if (!branchOperatorAllowed(req, delivery.branchId)) return res.status(403).json(fail("FORBIDDEN", "You cannot access this package label."));
  const token = crypto.randomBytes(32).toString("hex"); delivery.qrTokenHash = hashToken(token); delivery.qrIssuedAt = new Date(); await delivery.save();
  res.json(ok({ label: { packageCode: delivery.packageCode, qrValue: token, deliveryDate: dateKey(new Date(delivery.deliveryDate)), slotKey: delivery.slotKey, service: "FRESH365" } }));
});

fresh365Router.post("/deliveries/:id/qr-pickup", requireAuth, async (req: AuthedRequest, res) => {
  const id = oid(req.params.id); const delivery: any = id ? await Fresh365Delivery.findOne({ _id: id, tenantId: tenantFor(req) }) : null; if (!delivery) return res.status(404).json(fail("DELIVERY_NOT_FOUND", "Fresh365 delivery not found."));
  if (req.user!.role !== "DELIVERY_PARTNER" || String(delivery.partnerId ?? "") !== String(req.user!._id)) return res.status(403).json(fail("DELIVERY_NOT_ASSIGNED", "This delivery is not assigned to you."));
  if (delivery.qrPickupVerifiedAt) return res.status(409).json(fail("QR_ALREADY_USED", "This package QR was already verified."));
  if (!req.body?.qrValue || hashToken(String(req.body.qrValue)) !== delivery.qrTokenHash) return res.status(409).json(fail("INVALID_PACKAGE_QR", "The package QR is invalid."));
  if (!["READY_FOR_PICKUP", "ASSIGNED"].includes(delivery.status)) return res.status(409).json(fail("INVALID_PICKUP_STATE", "This package is not ready for pickup."));
  delivery.qrPickupVerifiedAt = new Date(); delivery.qrPickupVerifiedBy = req.user!._id; delivery.status = "PICKED_UP"; await delivery.save(); await Fresh365Fulfillment.updateOne({ deliveryId: delivery._id }, { $set: { status: "PICKED_UP" } });
  await auditFresh365(req, "fresh365.delivery.qr_pickup", delivery._id, delivery.tenantId); res.json(ok({ delivery }, "Fresh365 pickup verified"));
});

fresh365Router.post("/deliveries/:id/fulfillment", requireAuth, async (req: AuthedRequest, res) => {
  const id = oid(req.params.id); if (!id) return res.status(400).json(fail("INVALID_DELIVERY", "A valid delivery is required."));
  const delivery: any = await Fresh365Delivery.findOne({ _id: id, tenantId: tenantFor(req) }).lean(); if (!delivery) return res.status(404).json(fail("DELIVERY_NOT_FOUND", "Fresh365 delivery not found."));
  const authorized = ["SUPER_ADMIN", "ADMIN", "OPERATIONS_ADMIN", "FRANCHISE_ADMIN"].includes(req.user!.role) || (["BRANCH_ADMIN", "VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"].includes(req.user!.role) && String(req.user!.branchId ?? "") === String(delivery.branchId));
  if (!authorized) return res.status(403).json(fail("FORBIDDEN", "You cannot create fulfillment for this branch."));
  if (delivery.stockReservationState !== "ALLOCATED") return res.status(409).json(fail("STOCK_NOT_ALLOCATED", "Allocate Fresh365 stock before creating fulfillment."));
  try {
    const fulfillment: any = await mongoose.connection.transaction(async session => {
      const existing = await Fresh365Fulfillment.findOne({ deliveryId: id }).session(session).lean(); if (existing) return existing;
      const current: any = await Fresh365Delivery.findOne({ _id: id, stockReservationState: "ALLOCATED" }).session(session).lean(); if (!current) throw Object.assign(new Error("Delivery stock is no longer allocated."), { code: "STOCK_NOT_ALLOCATED" });
      const created: any = await Fresh365Fulfillment.create([{ tenantId: current.tenantId, branchId: current.branchId, storeId: current.storeId, customerId: current.customerId, subscriptionId: current.subscriptionId, deliveryId: current._id, deliveryDate: current.deliveryDate, items: current.items, reservationIds: current.inventoryReservationIds, paymentClassification: "PREPAID_SUBSCRIPTION", status: "SCHEDULED", orderReference: `F365-${String(current._id)}` }], { session });
      await Fresh365LedgerEntry.create([{ tenantId: current.tenantId, subscriptionId: current.subscriptionId, customerId: current.customerId, type: "BENEFIT_FULFILLED", quantityGrams: 0, referenceId: String(created[0]._id), metadata: { deliveryId: String(current._id), paymentClassification: "PREPAID_SUBSCRIPTION" } }], { session });
      await Fresh365Delivery.updateOne({ _id: current._id }, { $set: { status: "CONFIRMED" } }, { session });
      return created[0];
    });
    res.status(201).json(ok({ fulfillment }, "Prepaid Fresh365 fulfillment created"));
  } catch (error: any) { res.status(409).json(fail(error.code ?? "FULFILLMENT_FAILED", error.message ?? "Fresh365 fulfillment could not be created.")); }
});

fresh365Router.post("/deliveries/:id/status", requireAuth, async (req: AuthedRequest, res) => {
  const id = oid(req.params.id); const next = String(req.body?.status ?? "").toUpperCase();
  if (!id || (!Object.prototype.hasOwnProperty.call(DELIVERY_TRANSITIONS, next) && next !== "DELIVERED")) return res.status(400).json(fail("INVALID_DELIVERY_STATUS", "Use a valid Fresh365 delivery status."));
  const delivery: any = await Fresh365Delivery.findOne({ _id: id, tenantId: tenantFor(req) });
  if (!delivery) return res.status(404).json(fail("DELIVERY_NOT_FOUND", "Fresh365 delivery not found."));
  const tenantAdmin = ["SUPER_ADMIN", "ADMIN", "OPERATIONS_ADMIN", "FRANCHISE_ADMIN"].includes(req.user!.role);
  const branchOperator = ["BRANCH_ADMIN", "VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"].includes(req.user!.role) && String(req.user!.branchId ?? "") === String(delivery.branchId);
  const partner = req.user!.role === "DELIVERY_PARTNER" && String(delivery.partnerId ?? "") === String(req.user!._id);
  if (!tenantAdmin && !branchOperator && !partner) return res.status(403).json(fail("FORBIDDEN", "You are not authorized for this Fresh365 delivery."));
  const allowed = DELIVERY_TRANSITIONS[String(delivery.status)] ?? []; if (!allowed.includes(next)) return res.status(409).json(fail("INVALID_DELIVERY_TRANSITION", `${delivery.status} cannot change to ${next}.`));
  if (next === "DELIVERED" && delivery.status !== "OUT_FOR_DELIVERY") return res.status(409).json(fail("INVALID_DELIVERY_TRANSITION", "Only an out-for-delivery box can be delivered."));
  if (next === "DELIVERED" && !delivery.customerOtpVerifiedAt) {
    const otp = String(req.body?.otp ?? "");
    const alternativeProof = req.body?.proofOfDelivery?.type && ["SIGNATURE", "PHOTO"].includes(String(req.body.proofOfDelivery.type).toUpperCase()) && tenantAdmin;
    if (!alternativeProof) {
      if (!/^\d{6}$/.test(otp) || !delivery.customerOtpHash || !delivery.customerOtpExpiresAt || new Date(delivery.customerOtpExpiresAt).getTime() <= Date.now() || Number(delivery.customerOtpAttempts ?? 0) >= 5) return res.status(409).json(fail("DELIVERY_OTP_REQUIRED", "A valid, unexpired delivery OTP is required."));
      delivery.customerOtpAttempts = Number(delivery.customerOtpAttempts ?? 0) + 1;
      if (hashToken(otp) !== delivery.customerOtpHash) { await delivery.save(); return res.status(409).json(fail("INVALID_DELIVERY_OTP", "The delivery OTP is invalid.")); }
      delivery.customerOtpVerifiedAt = new Date();
    }
  }
  if (next === "ASSIGNED") {
    const partnerId = oid(req.body?.partnerId); if (!partnerId) return res.status(400).json(fail("PARTNER_REQUIRED", "partnerId is required for assignment."));
    const assigned = await User.exists({ _id: partnerId, tenantId: delivery.tenantId, branchId: delivery.branchId, role: "DELIVERY_PARTNER", status: "ACTIVE", partnerApprovalStatus: "APPROVED" }); if (!assigned) return res.status(404).json(fail("PARTNER_NOT_FOUND", "Approved delivery partner not found for this branch."));
    delivery.partnerId = partnerId;
  }
  if (next === "FAILED") delivery.failedReason = String(req.body?.reason ?? "Delivery failed").slice(0, 240);
  delivery.status = next; if (next === "DELIVERED") delivery.proofOfDelivery = req.body?.proofOfDelivery ?? { confirmedAt: new Date() }; await delivery.save();
  await Fresh365Fulfillment.updateOne({ deliveryId: delivery._id }, { $set: { status: next, ...(next === "DELIVERED" ? { completedAt: new Date() } : {}) } });
  await auditFresh365(req, `fresh365.delivery.${next.toLowerCase()}`, delivery._id, delivery.tenantId);
  const messages: Record<string, string> = { CONFIRMED: "Your Fresh365 box is confirmed.", PACKING: "Your Fresh365 box is being packed.", PACKED: "Your Fresh365 box has been packed.", READY_FOR_PICKUP: "Your Fresh365 box is ready for pickup.", ASSIGNED: "Your Fresh365 box has been assigned for delivery.", OUT_FOR_DELIVERY: "Your Fresh365 box is out for delivery.", DELIVERED: "Your Fresh365 box was delivered.", FAILED: "Your Fresh365 delivery needs attention.", REDISPATCH: "Your Fresh365 box will be redelivered." };
  if (messages[next]) await notifyUser(delivery.customerId, "Fresh365 delivery update", messages[next], { type: `FRESH365_DELIVERY_${next}`, deliveryId: String(delivery._id), status: next }, "FRESH365");
  if (next === "DELIVERED") {
    void notifyUser(delivery.customerId, "Rate your Fresh365 box", "Your Fresh365 box was delivered. Tell us about your fresh box experience.", { type: "REVIEW_REMINDER", subjectType: "FRESH365_DELIVERY", deliveryId: String(delivery._id) }, "FRESH365");
  }
  res.json(ok({ delivery }, "Fresh365 delivery updated"));
});

fresh365Router.post("/admin/slots", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const branchId = oid(req.body?.branchId); if (!tenantId || !branchId || !req.body?.key || !req.body?.startTime || !req.body?.endTime || !Number.isSafeInteger(req.body?.capacity) || req.body.capacity < 1) return res.status(400).json(fail("INVALID_SLOT", "Branch, key, time range and positive capacity are required."));
  if (!await Branch.exists({ _id: branchId, tenantId, status: "ACTIVE" })) return res.status(404).json(fail("BRANCH_NOT_FOUND", "Active branch not found.")); const slot = await Fresh365DeliverySlot.findOneAndUpdate({ tenantId, branchId, key: String(req.body.key) }, { $set: { startTime: req.body.startTime, endTime: req.body.endTime, capacity: req.body.capacity, active: req.body.active !== false } }, { upsert: true, new: true, setDefaultsOnInsert: true }); res.status(201).json(ok({ slot }));
});

fresh365Router.get("/admin/slots", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const filter: any = { tenantId }; if (req.query.branchId && oid(req.query.branchId)) filter.branchId = oid(req.query.branchId);
  res.json(ok({ slots: await Fresh365DeliverySlot.find(filter).sort({ branchId: 1, startTime: 1 }).lean() }));
});

fresh365Router.patch("/admin/slots/:id", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const id = oid(req.params.id); if (!tenantId || !id) return res.status(400).json(fail("INVALID_SLOT", "A valid slot and franchise scope are required."));
  const allowed = ["startTime", "endTime", "capacity", "active", "bookingCutoffMinutes", "holidayDates"];
  const update: Record<string, unknown> = {}; for (const key of allowed) if (req.body?.[key] !== undefined) update[key] = req.body[key];
  if (update.capacity !== undefined && (!Number.isSafeInteger(Number(update.capacity)) || Number(update.capacity) < 1)) return res.status(400).json(fail("INVALID_SLOT", "Capacity must be a positive integer."));
  const slot = await Fresh365DeliverySlot.findOneAndUpdate({ _id: id, tenantId }, { $set: update }, { new: true, runValidators: true }).lean(); if (!slot) return res.status(404).json(fail("SLOT_NOT_FOUND", "Fresh365 delivery slot not found."));
  await auditFresh365(req, "fresh365.slot.update", id, tenantId); res.json(ok({ slot }));
});

fresh365Router.get("/admin/selections", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const filter: any = { tenantId }; for (const key of ["branchId", "subscriptionId", "customerId", "status"]) if (req.query[key]) filter[key] = String(req.query[key]);
  if (req.query.deliveryDate) filter.deliveryDate = new Date(`${String(req.query.deliveryDate)}T00:00:00.000Z`);
  res.json(ok({ selections: await Fresh365Selection.find(filter).sort({ deliveryDate: -1, createdAt: -1 }).limit(250).lean() }));
});

fresh365Router.get("/admin/deliveries", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  const filter: any = { tenantId }; for (const key of ["branchId", "subscriptionId", "partnerId", "status"]) if (req.query[key]) filter[key] = String(req.query[key]);
  if (req.query.deliveryDate) filter.deliveryDate = new Date(`${String(req.query.deliveryDate)}T00:00:00.000Z`);
  res.json(ok({ deliveries: await Fresh365Delivery.find(filter).sort({ deliveryDate: 1, createdAt: -1 }).limit(250).lean() }));
});
