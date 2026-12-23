import { Router } from "express";
import { Types } from "mongoose";
import { Fresh365BenefitAssignment, Fresh365BenefitCampaign, Fresh365BenefitRule, Fresh365EntitlementPeriod, Fresh365LedgerEntry, Fresh365Member, Fresh365PlanVersion, Fresh365Subscription } from "../models.js";
import { canAdmin, requireAuth, requireRole, type AuthedRequest } from "../lib/auth.js";
import { currentTenantScope } from "../lib/tenantContext.js";
import { fail, ok } from "../lib/http.js";

export const fresh365Router = Router();
const adminOnly = requireRole((u) => canAdmin(u) || ["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(u.role), "Fresh365 Admin access required");
const oid = (value: unknown): Types.ObjectId | null => Types.ObjectId.isValid(String(value ?? "")) ? new Types.ObjectId(String(value)) : null;
const tenantFor = (req: AuthedRequest): string | null => req.user?.tenantId ?? currentTenantScope()?.tenantId ?? null;

fresh365Router.get("/plans", requireAuth, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req);
  if (!tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Fresh365 requires a franchise scope."));
  res.json(ok({ plans: await Fresh365PlanVersion.find({ tenantId, active: true }).sort({ package: 1, tier: 1, version: -1 }).lean() }));
});

fresh365Router.post("/admin/plans", requireAuth, adminOnly, async (req: AuthedRequest, res) => {
  const tenantId = req.user?.tenantId ?? String(req.body?.tenantId ?? "").trim().toLowerCase();
  const { code, package: pkg, tier, memberLimit, pricePaise, validityDays = 28, benefits = {} } = req.body ?? {};
  if (!tenantId || !code || !["DUO", "FAMILY", "PLUS", "GRAND"].includes(pkg) || !["GOLD", "PLATINUM"].includes(tier)) return res.status(400).json(fail("INVALID_PLAN", "Provide tenant, code, package and tier."));
  const previous = await Fresh365PlanVersion.find({ tenantId, code }).sort({ version: -1 }).limit(1).lean();
  const plan = await Fresh365PlanVersion.create({ tenantId, code, package: pkg, tier, memberLimit, pricePaise, validityDays, benefits, version: (previous[0]?.version ?? 0) + 1, active: true });
  res.status(201).json(ok({ plan }, "Fresh365 plan version created"));
});

fresh365Router.post("/subscriptions", requireAuth, async (req: AuthedRequest, res) => {
  const tenantId = tenantFor(req);
  const planVersionId = oid(req.body?.planVersionId);
  if (!tenantId || !planVersionId) return res.status(400).json(fail("INVALID_SUBSCRIPTION", "A valid Fresh365 plan and tenant are required."));
  const plan = await Fresh365PlanVersion.findOne({ _id: planVersionId, tenantId, active: true }).lean();
  if (!plan) return res.status(404).json(fail("PLAN_NOT_FOUND", "Fresh365 plan not found."));
  const subscription = await Fresh365Subscription.create({ tenantId, branchId: oid(req.body?.branchId), customerId: req.user!._id, planVersionId: plan._id, planSnapshot: plan, status: "PENDING_PAYMENT" });
  res.status(201).json(ok({ subscription, paymentRequired: true }, "Fresh365 subscription created; payment confirmation is required for activation"));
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
