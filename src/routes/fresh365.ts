import { Router } from "express";
import crypto from "node:crypto";
import mongoose from "mongoose";
import { Types } from "mongoose";
import { Branch, Fresh365BenefitAssignment, Fresh365BenefitCampaign, Fresh365BenefitRule, Fresh365Delivery, Fresh365DeliverySlot, Fresh365EntitlementPeriod, Fresh365Event, Fresh365LedgerEntry, Fresh365Member, Fresh365PlanVersion, Fresh365Selection, Fresh365Subscription, PaymentIntent, Product, Tenant, User } from "../models.js";
import { canAdmin, requireAuth, requireRole, type AuthedRequest } from "../lib/auth.js";
import { currentTenantScope } from "../lib/tenantContext.js";
import { fail, ok } from "../lib/http.js";
import { createRazorpayPaymentIntent, findRazorpayIntent, verifyRazorpayPayment } from "../lib/razorpay.js";
import { evaluateBranchCoverage, isCoordinates } from "../lib/serviceability.js";
import { AuditLog } from "../models.js";

export const fresh365Router = Router();
const adminOnly = requireRole((u) => canAdmin(u) || ["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(u.role), "Fresh365 Admin access required");
const oid = (value: unknown): Types.ObjectId | null => Types.ObjectId.isValid(String(value ?? "")) ? new Types.ObjectId(String(value)) : null;
const tenantFor = (req: AuthedRequest): string | null => req.user?.tenantId ?? currentTenantScope()?.tenantId ?? null;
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
  res.json(ok({ plans: await Fresh365PlanVersion.find({ tenantId, active: true, lifecycle: "PUBLISHED" }).sort({ package: 1, tier: 1, version: -1 }).lean() }));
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

fresh365Router.post("/subscriptions", requireAuth, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const planVersionId = oid(req.body?.planVersionId); const key = String(req.body?.idempotencyKey ?? "").trim().slice(0, 128);
  if (!tenantId || !planVersionId || !key) return res.status(400).json(fail("INVALID_SUBSCRIPTION", "Plan, franchise scope and idempotencyKey are required."));
  const previous = await Fresh365Subscription.findOne({ customerId: req.user!._id, idempotencyKey: key }).lean(); if (previous) return res.json(ok({ subscription: previous, paymentRequired: previous.status === "PENDING_PAYMENT" }, "Subscription request already exists"));
  const plan: any = await Fresh365PlanVersion.findOne({ _id: planVersionId, tenantId, lifecycle: "PUBLISHED", active: true }).lean(); if (!plan) return res.status(404).json(fail("PLAN_NOT_FOUND", "Published Fresh365 plan not found."));
  const resolved = await resolveFresh365Branch(tenantId, req.body?.address, req.body?.branchId); if (!resolved) return res.status(409).json(fail("OUT_OF_ZONE", "Fresh365 is not available at this address."));
  const members = Array.isArray(req.body?.members) ? req.body.members : []; if (members.length > Number(plan.memberLimit)) return res.status(409).json(fail("MEMBER_LIMIT", "Too many family members for this package."));
  const subscription = await Fresh365Subscription.create({ tenantId, branchId: resolved.branch._id, customerId: req.user!._id, planVersionId: plan._id, planSnapshot: plan, quoteSnapshot: { amountPaise: plan.pricePaise, currency: "INR" }, deliveryAddress: req.body.address, idempotencyKey: key, status: "PENDING_PAYMENT" });
  for (const member of members) await Fresh365Member.create({ tenantId, subscriptionId: subscription._id, customerId: req.user!._id, name: String(member.name ?? "").trim(), phone: member.phone ?? null, email: member.email ?? null, status: "PENDING" });
  res.status(201).json(ok({ subscription, paymentRequired: true }, "Fresh365 subscription created; verified payment is required"));
});

fresh365Router.get("/subscriptions/me", requireAuth, async (req: AuthedRequest, res) => {
  res.json(ok({ subscriptions: await Fresh365Subscription.find({ customerId: req.user!._id }).sort({ createdAt: -1 }).lean() }));
});

fresh365Router.get("/entitlements/me", requireAuth, async (req: AuthedRequest, res) => {
  const subscription = await Fresh365Subscription.findOne({ customerId: req.user!._id, status: "ACTIVE" }).sort({ endsAt: -1 }).lean();
  if (!subscription) return res.json(ok({ subscription: null, periods: [] }));
  res.json(ok({ subscription, periods: await Fresh365EntitlementPeriod.find({ subscriptionId: subscription._id }).sort({ periodKey: -1 }).limit(14).lean() }));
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
    created.push(await Fresh365PlanVersion.create({ tenantId, code, package: pkg, tier, memberLimit: packageLimits[pkg], pricePaise: prices[tier][pkg], validityDays: 28, version: Number(previous?.version ?? 0) + 1, lifecycle: "PUBLISHED", active: true, publishedAt: new Date(), createdBy: req.user?._id, benefits: { dietary: tier === "GOLD" ? "VEGETARIAN" : "VEGETARIAN_AND_NON_VEGETARIAN", entitlements: { mainVegetable: { grams: ({ DUO: 350, FAMILY: 700, PLUS: 1050, GRAND: 1400 } as any)[pkg], incrementGrams: 50, maxVarieties: 3 }, dailyFixed: [{ name: "Tomatoes", quantitiesGrams: ({ DUO: 150, FAMILY: 250, PLUS: 350, GRAND: 450 } as any)[pkg] }, { name: "Green chillies", quantitiesGrams: ({ DUO: 70, FAMILY: 140, PLUS: 210, GRAND: 280 } as any)[pkg] }], weeklyFixed: [{ name: "Onions", quantityGrams: ({ DUO: 1000, FAMILY: 2000, PLUS: 3000, GRAND: 4000 } as any)[pkg] }, { name: "Potatoes", quantityGrams: ({ DUO: 500, FAMILY: 1000, PLUS: 1500, GRAND: 2000 } as any)[pkg] }, { name: "Ginger", quantityGrams: ({ DUO: 100, FAMILY: 200, PLUS: 300, GRAND: 400 } as any)[pkg] }, { name: "Garlic", quantityGrams: ({ DUO: 100, FAMILY: 200, PLUS: 300, GRAND: 400 } as any)[pkg] }], complimentary: tier === "PLATINUM" ? [{ name: "Eggs", quantityPerMember: 1, frequency: "WEEKLY" }, { name: "Chicken", quantitiesGrams: ({ DUO: 500, FAMILY: 1000, PLUS: 1500, GRAND: 2000 } as any)[pkg], frequency: "WEEKLY" }] : [], selectionCutoffTime: "20:00" } } }));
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
  res.json(ok({ quote: { tenantId, branchId: String(resolved.branch._id), planVersionId: String(plan._id), amountPaise: plan.pricePaise, currency: "INR", validityDays: plan.validityDays, memberLimit: plan.memberLimit, expiresAt: new Date(Date.now() + 10 * 60_000) }, plan }));
});

fresh365Router.post("/subscriptions/:id/payment-order", requireAuth, async (req: AuthedRequest, res) => {
  const subscription: any = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id, status: "PENDING_PAYMENT" }).lean(); if (!subscription) return res.status(404).json(fail("SUBSCRIPTION_NOT_FOUND", "Pending Fresh365 subscription not found."));
  try { const prepared = await createRazorpayPaymentIntent({ customerId: req.user!._id, scope: "SERVICE", amountRupees: Number(subscription.quoteSnapshot?.amountPaise ?? subscription.planSnapshot?.pricePaise ?? 0) / 100, idempotencyKey: `FRESH365:${subscription._id}`, payload: { fresh365SubscriptionId: String(subscription._id), amountPaise: subscription.quoteSnapshot?.amountPaise } }); await Fresh365Subscription.updateOne({ _id: subscription._id }, { $set: { paymentIntentId: prepared.payment?.intentId ? new Types.ObjectId(prepared.payment.intentId) : null } }); res.json(ok({ payment: prepared.payment, completed: prepared.completed })); }
  catch (e: any) { res.status(e.status ?? 503).json(fail(e.code ?? "PAYMENT_UNAVAILABLE", e.message ?? "Payment is unavailable.")); }
});

fresh365Router.post("/subscriptions/:id/payment-confirm", requireAuth, async (req: AuthedRequest, res) => {
  const subscription: any = await Fresh365Subscription.findOne({ _id: req.params.id, customerId: req.user!._id, status: "PENDING_PAYMENT" });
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
  const items = Array.isArray(req.body?.items) ? req.body.items : []; const main = items.filter((item: any) => !item.isFixed && !item.isComplimentary); const rule = subscription.planSnapshot?.benefits?.entitlements?.mainVegetable ?? { grams: 0, incrementGrams: 50, maxVarieties: 3 };
  const total = main.reduce((sum: number, item: any) => sum + Number(item.quantityGrams ?? 0), 0); const uniqueProducts = new Set(main.map((item: any) => String(item.productId)));
  if (total !== Number(rule.grams) || total % Number(rule.incrementGrams) !== 0 || uniqueProducts.size > Number(rule.maxVarieties) || main.some((item: any) => !Types.ObjectId.isValid(String(item.productId)) || !Number.isSafeInteger(Number(item.quantityGrams)) || Number(item.quantityGrams) <= 0)) return res.status(400).json(fail("INVALID_SELECTION", "Selection does not match the purchased plan quantity, increment or variety limit."));
  const products = await Product.find({ _id: { $in: [...uniqueProducts] }, tenantId: subscription.tenantId, branchId: subscription.branchId, service: "Vegetables", stock: { $gt: 0 } }).lean(); if (products.length !== uniqueProducts.size) return res.status(409).json(fail("PRODUCT_UNAVAILABLE", "One or more selected vegetables are unavailable for this branch."));
  const selection = await Fresh365Selection.findOneAndUpdate({ subscriptionId: subscription._id, deliveryDate }, { $set: { tenantId: subscription.tenantId, branchId: subscription.branchId, customerId: req.user!._id, cutoffAt, items, mainVegetableGrams: total, varietyCount: uniqueProducts.size, isDefault: false, status: "DRAFT" } }, { upsert: true, new: true, setDefaultsOnInsert: true }); res.json(ok({ selection }, "Fresh365 selection saved"));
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

fresh365Router.post("/admin/slots", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req); const branchId = oid(req.body?.branchId); if (!tenantId || !branchId || !req.body?.key || !req.body?.startTime || !req.body?.endTime || !Number.isSafeInteger(req.body?.capacity) || req.body.capacity < 1) return res.status(400).json(fail("INVALID_SLOT", "Branch, key, time range and positive capacity are required."));
  if (!await Branch.exists({ _id: branchId, tenantId, status: "ACTIVE" })) return res.status(404).json(fail("BRANCH_NOT_FOUND", "Active branch not found.")); const slot = await Fresh365DeliverySlot.findOneAndUpdate({ tenantId, branchId, key: String(req.body.key) }, { $set: { startTime: req.body.startTime, endTime: req.body.endTime, capacity: req.body.capacity, active: req.body.active !== false } }, { upsert: true, new: true, setDefaultsOnInsert: true }); res.status(201).json(ok({ slot }));
});
