import { Router } from "express";
import { Branch, City, PlatformConfiguration, Restaurant, Setting, SubscriptionPlan, Tenant, TenantConfigHistory, User, type UserDoc } from "../models.js";
import { fail, ok } from "../lib/http.js";
import { writeAuditLog } from "../lib/audit.js";
import type { AuthedRequest } from "../lib/auth.js";
import { emitGlobalConfigUpdate, emitTenantUpdate } from "../lib/realtime.js";
import { hashPassword, revokeAllSessions } from "../lib/auth.js";
import { isCoordinates, isValidServiceabilityConfig } from "../lib/serviceability.js";

export const tenantsRouter = Router();
const SUPER_ADMIN = "SUPER_ADMIN";
const FRANCHISE_ROLES = ["FRANCHISE_ADMIN", "BRANCH_ADMIN"];
const statuses = ["PENDING", "ACTIVE", "SUSPENDED", "INACTIVE", "ARCHIVED"];
const services = ["GROCERY", "VEGETABLES", "MART", "FOOD", "BIKE_TAXI", "PARCEL", "MEAT", "MEDICINE"];
type Config = Record<string, unknown>;

function actor(req: AuthedRequest): UserDoc { return req.user!; }
function canReadTenant(user: UserDoc, tenantId: string): boolean {
  return user.role === SUPER_ADMIN || (FRANCHISE_ROLES.includes(user.role) && (user as any).tenantId === tenantId);
}
function isPlainObject(value: unknown): value is Config {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function merge(base: Config, override: Config): Config {
  const result: Config = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] = isPlainObject(value) && isPlainObject(result[key]) ? merge(result[key] as Config, value) : value;
  }
  return result;
}
function validConfig(config: unknown): config is Config {
  if (!isPlainObject(config)) return false;
  let serialized: string;
  try { serialized = JSON.stringify(config); } catch { return false; }
  if (serialized.length > 65_536) return false;
  const visit = (value: unknown, depth = 0): boolean => {
    if (depth > 8) return false;
    if (!value || typeof value !== "object") return true;
    if (Array.isArray(value)) return value.length <= 100 && value.every((entry) => visit(entry, depth + 1));
    return Object.entries(value).every(([key, entry]) => !["__proto__", "constructor", "prototype"].includes(key) && !key.includes(".") && !key.startsWith("$") && !/(password|secret|token|privatekey|bankdetail|credential)/i.test(key) && visit(entry, depth + 1));
  };
  if (!visit(config)) return false;
  const food = (config as any).pricing?.food;
  if (food && (!isPlainObject(food) || Object.entries(food).some(([key, value]) => {
    const limits: Record<string, [number, number]> = { deliveryFee: [0, 100000], deliveryBaseKm: [0, 500], deliveryBaseFee: [0, 100000], deliveryAdditionalPerKm: [0, 100000], defaultDeliveryPayoutPercent: [0, 100], platformFee: [0, 100000], taxRatePercent: [0, 100], restaurantDiscountThreshold: [0, 1000000], restaurantDiscountAmount: [0, 1000000], vendorCommissionPercent: [0, 100], deliveryPartnerPayout: [0, 100000] };
    return !limits[key] || typeof value !== "number" || !Number.isFinite(value) || value < limits[key][0] || value > limits[key][1];
  }))) return false;
  const servicePricing = (config as any).pricing?.services;
  if (servicePricing !== undefined) {
    const limits: Record<string, [number, number]> = { baseFare: [0, 100000], perKm: [0, 100000], platformFee: [0, 100000], deliveryFee: [0, 100000], minimumOrderValue: [0, 1000000], deliveryRadiusKm: [0, 500], taxRatePercent: [0, 100], commissionPercent: [0, 100], partnerPayoutPercent: [0, 100], firstRidePromoTotal: [0, 100000], firstRidePromoMaxKm: [0, 500] };
    if (!isPlainObject(servicePricing) || Object.entries(servicePricing).some(([service, rule]) => !services.includes(service.toUpperCase().replace(/[\s-]+/g, "_")) || !isPlainObject(rule) || Object.entries(rule).some(([key, value]) => !limits[key] || typeof value !== "number" || !Number.isFinite(value) || value < limits[key][0] || value > limits[key][1]))) return false;
  }
  const serviceConfig = (config as any).services;
  if (serviceConfig !== undefined && (!isPlainObject(serviceConfig) || Object.entries(serviceConfig).some(([service, value]) => !services.includes(service.toUpperCase().replace(/[\s-]+/g, "_")) || !(typeof value === "boolean" || (isPlainObject(value) && (value.enabled === undefined || typeof value.enabled === "boolean")))))) return false;
  const dispatch = (config as any).delivery?.dispatch ?? (config as any).dispatch;
  const dispatchLimits: Record<string, [number, number]> = { initialRadiusKm: [0.1, 100], maxRadiusKm: [0.1, 250], radiusStepKm: [0.1, 100], offerTimeoutSeconds: [5, 600], maxOfferAttempts: [1, 20] };
  if (dispatch && (!isPlainObject(dispatch) || Object.entries(dispatch).some(([key, value]) => !dispatchLimits[key] || typeof value !== "number" || !Number.isFinite(value) || value < dispatchLimits[key][0] || value > dispatchLimits[key][1]))) return false;
  const hoursRoot = (config as any).operatingHours;
  if (hoursRoot !== undefined && (!isPlainObject(hoursRoot) || Object.entries(hoursRoot).some(([service, hours]) => !services.includes(service.toUpperCase().replace(/[\s-]+/g, "_")) || !validHours(hours)))) return false;
  if (serviceConfig && Object.values(serviceConfig).some((value: any) => isPlainObject(value) && value.operatingHours !== undefined && !validHours(value.operatingHours))) return false;
  return true;
}
function validHours(value: unknown): boolean {
  if (!isPlainObject(value) || !/^\d{2}:\d{2}$/.test(String(value.open ?? value.start ?? "")) || !/^\d{2}:\d{2}$/.test(String(value.close ?? value.end ?? ""))) return false;
  const times = [value.open ?? value.start, value.close ?? value.end].map((time) => Number(String(time).slice(0, 2)) * 60 + Number(String(time).slice(3)));
  if (times.some((time) => time >= 1440 || Number(String(time).slice(3)) >= 60)) return false;
  if (value.days !== undefined && (!Array.isArray(value.days) || value.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6))) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: String(value.timezone ?? "Asia/Kolkata") }); } catch { return false; }
  return true;
}

tenantsRouter.use((req: AuthedRequest, res, next) => {
  if (!req.user) return res.status(401).json(fail("AUTH_REQUIRED", "Sign in to continue"));
  if (![SUPER_ADMIN, ...FRANCHISE_ROLES].includes(req.user.role)) return res.status(403).json(fail("FORBIDDEN", "Tenant administration access required"));
  next();
});

tenantsRouter.get("/plans", async (req: AuthedRequest, res) => {
  try {
    const plans = await SubscriptionPlan.find(actor(req).role === SUPER_ADMIN ? {} : { active: true }).sort({ name: 1 }).lean();
    res.json(ok({ plans }));
  } catch (e) { res.status(500).json(fail("PLANS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load subscription plans")); }
});

tenantsRouter.post("/plans", async (req: AuthedRequest, res) => {
  if (actor(req).role !== SUPER_ADMIN) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can create subscription plans"));
  const code = String(req.body?.code ?? "").trim().toUpperCase();
  const name = String(req.body?.name ?? "").trim();
  const planServices = Array.isArray(req.body?.services) ? req.body.services.map((s: unknown) => String(s).toUpperCase()) : [];
  const features = Array.isArray(req.body?.features) ? req.body.features.map((f: unknown) => String(f).trim()).filter(Boolean) : [];
  const price = Number(req.body?.price ?? 0);
  if (!/^[A-Z0-9_-]{2,40}$/.test(code) || !name || name.length > 100 || planServices.some((s: string) => !services.includes(s)) || !Number.isFinite(price) || price < 0) return res.status(400).json(fail("INVALID_PLAN", "Provide a valid plan code, name, services and price."));
  try {
    const plan = await SubscriptionPlan.create({ code, name, services: planServices, features, price, currency: String(req.body?.currency ?? "INR").toUpperCase(), billingInterval: req.body?.billingInterval ?? "MONTHLY", maxBranches: req.body?.maxBranches ?? null, maxVendors: req.body?.maxVendors ?? null, createdBy: actor(req)._id });
    await writeAuditLog({ actor: actor(req), action: "subscription_plan.create", entityType: "subscription_plan", entityId: String(plan._id), after: plan.toObject(), requestId: req.header("x-request-id") });
    res.status(201).json(ok({ plan }, "Subscription plan created"));
  } catch (e: any) {
    if (e?.code === 11000) return res.status(409).json(fail("PLAN_EXISTS", "That plan code already exists."));
    res.status(500).json(fail("PLAN_CREATE_FAILED", e instanceof Error ? e.message : "Unable to create plan"));
  }
});

tenantsRouter.patch("/plans/:planId", async (req: AuthedRequest, res) => {
  if (actor(req).role !== SUPER_ADMIN) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can update subscription plans"));
  const update: Record<string, unknown> = {};
  if (req.body?.name !== undefined) update.name = String(req.body.name).trim().slice(0, 100);
  if (req.body?.active !== undefined) update.active = Boolean(req.body.active);
  if (req.body?.services !== undefined) {
    if (!Array.isArray(req.body.services) || req.body.services.some((s: unknown) => !services.includes(String(s).toUpperCase()))) return res.status(400).json(fail("INVALID_SERVICES", "Unsupported plan service."));
    update.services = req.body.services.map((s: unknown) => String(s).toUpperCase());
  }
  if (req.body?.features !== undefined) {
    if (!Array.isArray(req.body.features) || req.body.features.some((f: unknown) => typeof f !== "string" || f.length > 80)) return res.status(400).json(fail("INVALID_FEATURES", "Plan features must be a list of short strings."));
    update.features = req.body.features;
  }
  if (req.body?.price !== undefined) {
    const price = Number(req.body.price);
    if (!Number.isFinite(price) || price < 0) return res.status(400).json(fail("INVALID_PRICE", "Plan price must be a non-negative number."));
    update.price = price;
  }
  if (req.body?.maxBranches !== undefined) update.maxBranches = req.body.maxBranches === null ? null : Math.max(1, Math.floor(Number(req.body.maxBranches)));
  if (req.body?.maxVendors !== undefined) update.maxVendors = req.body.maxVendors === null ? null : Math.max(1, Math.floor(Number(req.body.maxVendors)));
  try {
    const plan = await SubscriptionPlan.findByIdAndUpdate(req.params.planId, { $set: update }, { new: true, runValidators: true }).lean();
    if (!plan) return res.status(404).json(fail("PLAN_NOT_FOUND", "Subscription plan not found."));
    await writeAuditLog({ actor: actor(req), action: "subscription_plan.update", entityType: "subscription_plan", entityId: String(plan._id), after: plan, requestId: req.header("x-request-id") });
    res.json(ok({ plan }, "Subscription plan updated"));
  } catch (e) { res.status(500).json(fail("PLAN_UPDATE_FAILED", e instanceof Error ? e.message : "Unable to update plan")); }
});

tenantsRouter.get("/global-config", async (req: AuthedRequest, res) => {
  if (actor(req).role !== SUPER_ADMIN) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can view platform configuration"));
  try {
    let row: any = await PlatformConfiguration.findById("global").lean();
    if (!row) {
      const legacy: any = await Setting.findById("tenant_config_global").lean();
      row = { version: 0, config: isPlainObject(legacy?.value) ? legacy.value : {} };
    }
    res.json(ok({ version: row.version ?? 0, config: isPlainObject(row.config) ? row.config : {} }));
  } catch (e) { res.status(500).json(fail("GLOBAL_CONFIG_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load platform configuration")); }
});

tenantsRouter.patch("/global-config", async (req: AuthedRequest, res) => {
  if (actor(req).role !== SUPER_ADMIN) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can update platform configuration"));
  if (!validConfig(req.body?.config)) return res.status(400).json(fail("INVALID_CONFIG", "Provide a valid platform configuration object."));
  try {
    let row: any = await PlatformConfiguration.findById("global").lean();
    if (!row) {
      const legacy: any = await Setting.findById("tenant_config_global").lean();
      await PlatformConfiguration.findOneAndUpdate({ _id: "global" }, { $setOnInsert: { config: isPlainObject(legacy?.value) ? legacy.value : {}, version: 0 } }, { upsert: true });
      row = await PlatformConfiguration.findById("global").lean();
    }
    if (Number(req.body?.version) !== Number(row.version)) return res.status(409).json(fail("CONFIG_CONFLICT", "Platform configuration changed; reload and retry."));
    const before = isPlainObject(row.config) ? row.config : {};
    const config = merge(before, req.body.config);
    const version = Number(row.version) + 1;
    const updated = await PlatformConfiguration.findOneAndUpdate({ _id: "global", version: row.version }, { $set: { config }, $inc: { version: 1 } }, { new: true });
    if (!updated) return res.status(409).json(fail("CONFIG_CONFLICT", "Platform configuration changed; reload and retry."));
    await TenantConfigHistory.create({ tenantId: "platform", version, scope: "GLOBAL", config, actorId: actor(req)._id });
    await writeAuditLog({ actor: actor(req), action: "platform.config.update", entityType: "platform_config", entityId: "global", before, after: config, requestId: req.header("x-request-id") });
    emitGlobalConfigUpdate({ tenantId: null, version });
    res.json(ok({ version, config }, "Platform configuration updated"));
  } catch (e) { res.status(500).json(fail("GLOBAL_CONFIG_UPDATE_FAILED", e instanceof Error ? e.message : "Unable to update platform configuration")); }
});

tenantsRouter.get("/global-config/history", async (req: AuthedRequest, res) => {
  if (actor(req).role !== SUPER_ADMIN) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can view platform configuration history"));
  try {
    const history = await TenantConfigHistory.find({ tenantId: "platform", scope: "GLOBAL" }).sort({ version: -1 }).limit(100).lean();
    res.json(ok({ history }));
  } catch (e) { res.status(500).json(fail("GLOBAL_CONFIG_HISTORY_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load history")); }
});

tenantsRouter.post("/global-config/rollback", async (req: AuthedRequest, res) => {
  if (actor(req).role !== SUPER_ADMIN) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can roll back platform configuration"));
  const targetVersion = Number(req.body?.version);
  if (!Number.isSafeInteger(targetVersion) || targetVersion < 1) return res.status(400).json(fail("INVALID_VERSION", "A valid configuration version is required."));
  try {
    const target: any = await TenantConfigHistory.findOne({ tenantId: "platform", scope: "GLOBAL", version: targetVersion }).lean();
    if (!target) return res.status(404).json(fail("CONFIG_VERSION_NOT_FOUND", "Platform configuration version not found."));
    const row: any = await PlatformConfiguration.findById("global").lean();
    if (!row) return res.status(409).json(fail("CONFIG_CONFLICT", "Platform configuration is not initialized. Reload and retry."));
    const version = Number(row.version) + 1;
    const before = row.config;
    const updated = await PlatformConfiguration.findOneAndUpdate({ _id: "global", version: row.version }, { $set: { config: target.config }, $inc: { version: 1 } }, { new: true });
    if (!updated) return res.status(409).json(fail("CONFIG_CONFLICT", "Platform configuration changed; reload and retry."));
    await TenantConfigHistory.create({ tenantId: "platform", version, scope: "GLOBAL", config: target.config, actorId: actor(req)._id });
    await writeAuditLog({ actor: actor(req), action: "platform.config.rollback", entityType: "platform_config", entityId: "global", before: before?.value, after: target.config, requestId: req.header("x-request-id") });
    emitGlobalConfigUpdate({ tenantId: null, version });
    res.json(ok({ version, config: target.config }, `Platform configuration restored from version ${targetVersion}`));
  } catch (e) { res.status(500).json(fail("GLOBAL_CONFIG_ROLLBACK_FAILED", e instanceof Error ? e.message : "Unable to roll back platform configuration")); }
});

tenantsRouter.get("/", async (req: AuthedRequest, res) => {
  try {
    const filter = actor(req).role === SUPER_ADMIN ? {} : { tenantId: (actor(req) as any).tenantId };
    const projection = actor(req).role === "BRANCH_ADMIN" ? { tenantId: 1, name: 1, status: 1, services: 1, plan: 1, configVersion: 1 } : undefined;
    const tenants = await Tenant.find(filter, projection).sort({ createdAt: -1 }).lean();
    res.json(ok({ tenants }));
  } catch (e) { res.status(500).json(fail("TENANTS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load franchises")); }
});

tenantsRouter.post("/", async (req: AuthedRequest, res) => {
  if (actor(req).role !== SUPER_ADMIN) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can create franchises"));
  const tenantId = String(req.body?.tenantId ?? "").trim().toLowerCase();
  const name = String(req.body?.name ?? "").trim();
  let selectedServices = Array.isArray(req.body?.services) ? req.body.services.map((v: unknown) => String(v).toUpperCase()) : null;
  if (!/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/.test(tenantId) || !name || name.length > 120 || (selectedServices && (!selectedServices.length || selectedServices.some((s: string) => !services.includes(s))))) {
    return res.status(400).json(fail("INVALID_TENANT", "Provide a valid tenantId, name, and supported services."));
  }
  try {
    const planQuery = req.body?.planId ? { _id: req.body.planId, active: true } : { code: String(req.body?.plan ?? "").trim().toUpperCase(), active: true };
    const plan: any = await SubscriptionPlan.findOne(planQuery).lean();
    if (!plan) return res.status(400).json(fail("PLAN_REQUIRED", "Create or select an active subscription plan before creating a franchise."));
    if (!selectedServices) selectedServices = [...plan.services];
    if (!selectedServices.length || selectedServices.some((service: string) => !plan.services.includes(service))) return res.status(400).json(fail("PLAN_SERVICE_LIMIT", "Selected services are not included in this subscription plan."));
    const defaults: any = await PlatformConfiguration.findById("global").lean() ?? await Setting.findById("tenant_config_global").lean();
    const config = isPlainObject(defaults?.config) ? defaults.config : isPlainObject(defaults?.value) ? defaults.value : {};
    const tenant = await Tenant.create({ tenantId, name, plan: plan.code, planId: plan._id, subscriptionStatus: "TRIAL", subscriptionStartsAt: new Date(), services: selectedServices, location: req.body?.location ?? {}, config, createdBy: actor(req)._id });
    await TenantConfigHistory.create({ tenantId, version: 1, scope: "FRANCHISE", config, actorId: actor(req)._id });
    await writeAuditLog({ actor: actor(req), action: "tenant.create", entityType: "tenant", entityId: tenantId, after: tenant.toObject(), requestId: req.header("x-request-id") });
    emitTenantUpdate(tenantId, "tenant:created", { tenantId, configVersion: 1 });
    return res.status(201).json(ok({ tenant }, "Franchise created with inherited platform defaults"));
  } catch (e: any) {
    if (e?.code === 11000) return res.status(409).json(fail("TENANT_EXISTS", "That tenantId is already in use."));
    return res.status(500).json(fail("TENANT_CREATE_FAILED", e instanceof Error ? e.message : "Unable to create franchise"));
  }
});

tenantsRouter.get("/:tenantId", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  if (!canReadTenant(actor(req), tenantId)) return res.status(403).json(fail("TENANT_FORBIDDEN", "You cannot access this franchise"));
  try {
    const tenant = await Tenant.findOne({ tenantId }).lean();
    if (!tenant) return res.status(404).json(fail("TENANT_NOT_FOUND", "Franchise not found"));
    const branchFilter: Record<string, unknown> = { tenantId };
    if (actor(req).role === "BRANCH_ADMIN") branchFilter._id = { $in: (actor(req) as any).assignedBranchIds ?? [] };
    const branches = await Branch.find(branchFilter).sort({ name: 1 }).lean();
    const safeTenant = actor(req).role === "BRANCH_ADMIN" ? { tenantId: tenant.tenantId, name: tenant.name, status: tenant.status, services: tenant.services, plan: tenant.plan } : tenant;
    res.json(ok({ tenant: safeTenant, branches }));
  } catch (e) { res.status(500).json(fail("TENANT_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load franchise")); }
});

tenantsRouter.patch("/:tenantId", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  const user = actor(req);
  if (user.role !== SUPER_ADMIN && ((user as any).tenantId !== tenantId || user.role !== "FRANCHISE_ADMIN")) return res.status(403).json(fail("TENANT_FORBIDDEN", "You cannot update this franchise"));
  const patch: Config = {};
  if (user.role === SUPER_ADMIN && req.body?.status !== undefined) {
    if (!statuses.includes(req.body.status)) return res.status(400).json(fail("INVALID_STATUS", "Unsupported franchise status"));
    patch.status = req.body.status;
    patch.archivedAt = req.body.status === "ARCHIVED" ? new Date() : null;
  }
  if (req.body?.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!name || name.length > 120) return res.status(400).json(fail("INVALID_NAME", "Name must contain 1 to 120 characters"));
    patch.name = name;
  }
  if (user.role === SUPER_ADMIN && (req.body?.planId !== undefined || req.body?.plan !== undefined)) {
    const query = req.body?.planId ? { _id: req.body.planId, active: true } : { code: String(req.body.plan).trim().toUpperCase(), active: true };
    const plan: any = await SubscriptionPlan.findOne(query).lean();
    if (!plan) return res.status(400).json(fail("PLAN_NOT_FOUND", "Select an active subscription plan."));
    patch.planId = plan._id;
    patch.plan = plan.code;
    patch.subscriptionStatus = "ACTIVE";
    patch.subscriptionStartsAt = new Date();
  }
  if (req.body?.services !== undefined) {
    const next = req.body.services;
    if (!Array.isArray(next) || !next.length || next.some((s: unknown) => !services.includes(String(s).toUpperCase()))) return res.status(400).json(fail("INVALID_SERVICES", "Services must be a non-empty list of supported services"));
    patch.services = next.map((s: unknown) => String(s).toUpperCase());
  }
  try {
    const before: any = await Tenant.findOne({ tenantId }).lean();
    if (!before) return res.status(404).json(fail("TENANT_NOT_FOUND", "Franchise not found"));
    const activePlan: any = patch.planId ? await SubscriptionPlan.findById(patch.planId).lean() : before.planId ? await SubscriptionPlan.findById(before.planId).lean() : null;
    const finalServices = (patch.services ?? before.services) as string[];
    if (activePlan && finalServices.some((service) => !activePlan.services.includes(service))) return res.status(400).json(fail("PLAN_SERVICE_LIMIT", "The subscription plan does not include every enabled service."));
    if (req.body?.location && isPlainObject(req.body.location)) patch.location = { ...before.location, ...req.body.location };
    const updated = await Tenant.findOneAndUpdate({ tenantId, ...(patch.status ? { managedOnboarding: { $ne: true } } : {}) }, { $set: patch }, { new: true, runValidators: true }).lean();
    if (!updated) return res.status(409).json(fail("APPLICATION_REQUIRED","Use the application review for this franchise."));
    await writeAuditLog({ actor: user, action: "tenant.update", entityType: "tenant", entityId: tenantId, before, after: updated, requestId: req.header("x-request-id") });
    emitTenantUpdate(tenantId, "tenant:updated", { tenantId, status: updated?.status });
    res.json(ok({ tenant: updated }, "Franchise updated"));
  } catch (e) { res.status(500).json(fail("TENANT_UPDATE_FAILED", e instanceof Error ? e.message : "Unable to update franchise")); }
});

tenantsRouter.get("/:tenantId/config", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  if (!canReadTenant(actor(req), tenantId)) return res.status(403).json(fail("TENANT_FORBIDDEN", "You cannot access this franchise"));
  if (actor(req).role === "BRANCH_ADMIN" && !req.query.branchId) return res.status(400).json(fail("BRANCH_REQUIRED", "Branch administrators must request configuration for an assigned branch."));
  try {
    const [globalDoc, tenant, branch] = await Promise.all([
      PlatformConfiguration.findById("global").lean() as Promise<any>,
      Tenant.findOne({ tenantId }).lean() as Promise<any>,
      req.query.branchId ? Branch.findOne({ tenantId, _id: req.query.branchId, ...(actor(req).role === "BRANCH_ADMIN" ? { $and: [{ _id: req.query.branchId }, { _id: { $in: (actor(req) as any).assignedBranchIds ?? [] } }] } : {}) }).lean() as Promise<any> : Promise.resolve(null),
    ]);
    if (!tenant) return res.status(404).json(fail("TENANT_NOT_FOUND", "Franchise not found"));
    if (req.query.branchId && !branch) return res.status(404).json(fail("BRANCH_NOT_FOUND", "Branch not found in this franchise"));
    const city: any = branch?.cityId ? await City.findOne({ _id: branch.cityId, tenantId }).lean() : null;
    const legacyGlobal: any = globalDoc?.config ? null : await Setting.findById("tenant_config_global").lean();
    const globalConfig = isPlainObject(globalDoc?.config) ? globalDoc.config : isPlainObject(legacyGlobal?.value) ? legacyGlobal.value : {};
    let vendorConfig: Config = {};
    if (req.query.vendorId) {
      const vendor: any = await Restaurant.findOne({ _id: String(req.query.vendorId), tenantId, ...(branch ? { branchId: branch._id } : {}) }, { config: 1 }).lean();
      if (!vendor) return res.status(404).json(fail("VENDOR_NOT_FOUND", "Vendor not found in the requested franchise and branch."));
      vendorConfig = isPlainObject(vendor.config) ? vendor.config : {};
    }
    const config = merge(merge(globalConfig, isPlainObject(tenant.config) ? tenant.config : {}), isPlainObject(city?.config) ? city.config : {});
    const resolved = merge(merge(config, branch && isPlainObject(branch.config) ? branch.config : {}), vendorConfig);
    res.setHeader("ETag", `W/\"${tenant.configVersion}\"`);
    res.json(ok({ tenantId, version: tenant.configVersion, config: resolved }));
  } catch (e) { res.status(500).json(fail("CONFIG_UNAVAILABLE", e instanceof Error ? e.message : "Unable to resolve configuration")); }
});

tenantsRouter.patch("/:tenantId/config", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  const user = actor(req);
  if (!canReadTenant(user, tenantId) || user.role === "BRANCH_ADMIN") return res.status(403).json(fail("TENANT_FORBIDDEN", "You cannot update franchise configuration"));
  if (!validConfig(req.body?.config) || Object.keys(req.body.config).some((key) => ["tenantId", "_id", "status", "createdBy"].includes(key))) return res.status(400).json(fail("INVALID_CONFIG", "config must be a valid object containing editable configuration fields only"));
  try {
    const tenant: any = await Tenant.findOne({ tenantId }).lean();
    if (!tenant) return res.status(404).json(fail("TENANT_NOT_FOUND", "Franchise not found"));
    const config = merge(isPlainObject(tenant.config) ? tenant.config : {}, req.body.config);
    const version = tenant.configVersion + 1;
    const updated = await Tenant.findOneAndUpdate({ tenantId, configVersion: tenant.configVersion }, { $set: { config, configVersion: version } }, { new: true, runValidators: true }).lean();
    if (!updated) return res.status(409).json(fail("CONFIG_CONFLICT", "Configuration changed during this update; reload and retry."));
    await TenantConfigHistory.create({ tenantId, version, scope: "FRANCHISE", config, actorId: user._id });
    await writeAuditLog({ actor: user, action: "tenant.config.update", entityType: "tenant_config", entityId: tenantId, before: tenant.config, after: config, requestId: req.header("x-request-id") });
    emitTenantUpdate(tenantId, "tenant:config", { tenantId, version });
    res.json(ok({ tenantId, version, config }, "Configuration updated"));
  } catch (e) { res.status(500).json(fail("CONFIG_UPDATE_FAILED", e instanceof Error ? e.message : "Unable to update configuration")); }
});

tenantsRouter.post("/:tenantId/branches", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  const user = actor(req);
  if (!canReadTenant(user, tenantId) || user.role === "BRANCH_ADMIN") return res.status(403).json(fail("TENANT_FORBIDDEN", "You cannot manage branches for this franchise"));
  const name = String(req.body?.name ?? "").trim();
  const city = String(req.body?.city ?? "").trim();
  if (!name || name.length > 120 || !city || city.length > 100) return res.status(400).json(fail("INVALID_BRANCH", "Branch name and city are required"));
  try {
    const tenant: any = await Tenant.findOne({ tenantId }).lean();
    if (!tenant) return res.status(404).json(fail("TENANT_NOT_FOUND", "Franchise not found"));
    const plan: any = tenant.planId ? await SubscriptionPlan.findById(tenant.planId).lean() : null;
    if (plan?.maxBranches !== null && plan?.maxBranches !== undefined && await Branch.countDocuments({ tenantId }) >= plan.maxBranches) return res.status(409).json(fail("PLAN_BRANCH_LIMIT", "This subscription plan has reached its branch limit."));
    let cityRecord: any = await City.findOne({ tenantId, name: city }).lean();
    if (!cityRecord) cityRecord = await City.create({ tenantId, name: city });
    const config = req.body?.config ?? {};
    if (!validConfig(config)) return res.status(400).json(fail("INVALID_CONFIG", "Branch configuration must be a valid object."));
    if (config.serviceability !== undefined && !isValidServiceabilityConfig(config.serviceability)) return res.status(400).json(fail("INVALID_SERVICEABILITY", "Configure up to 50 valid service zones using radius, pincode, or both."));
    const location = req.body?.location;
    if (location !== undefined && !isCoordinates(location)) return res.status(400).json(fail("INVALID_LOCATION", "Branch coordinates must contain a valid latitude and longitude."));
    const branch = await Branch.create({ tenantId, cityId: cityRecord._id, name, city, address: String(req.body?.address ?? "").slice(0, 300), ...(location ? { location } : {}), config });
    await writeAuditLog({ actor: user, action: "branch.create", entityType: "branch", entityId: String(branch._id), after: branch.toObject(), requestId: req.header("x-request-id") });
    res.status(201).json(ok({ branch }, "Branch created"));
  } catch (e: any) {
    if (e?.code === 11000) return res.status(409).json(fail("BRANCH_EXISTS", "A branch with that name already exists in this franchise"));
    res.status(500).json(fail("BRANCH_CREATE_FAILED", e instanceof Error ? e.message : "Unable to create branch"));
  }
});

tenantsRouter.get("/:tenantId/cities", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  if (!canReadTenant(actor(req), tenantId)) return res.status(403).json(fail("TENANT_FORBIDDEN", "You cannot access this franchise"));
  try {
    const filter: Record<string, unknown> = { tenantId };
    if (actor(req).role === "BRANCH_ADMIN") {
      const branchIds = (actor(req) as any).assignedBranchIds ?? [];
      const branchRows: any[] = await Branch.find({ tenantId, _id: { $in: branchIds } }, { cityId: 1 }).lean();
      filter._id = { $in: branchRows.map((branch) => branch.cityId).filter(Boolean) };
    }
    const cities = await City.find(filter).sort({ name: 1 }).lean();
    res.json(ok({ cities }));
  } catch (e) { res.status(500).json(fail("CITIES_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load cities")); }
});

tenantsRouter.post("/:tenantId/cities", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  const user = actor(req);
  if (!canReadTenant(user, tenantId) || user.role === "BRANCH_ADMIN") return res.status(403).json(fail("TENANT_FORBIDDEN", "You cannot manage cities for this franchise"));
  const name = String(req.body?.name ?? "").trim();
  const config = req.body?.config ?? {};
  if (!name || name.length > 100 || !validConfig(config)) return res.status(400).json(fail("INVALID_CITY", "Provide a city name and valid configuration."));
  try {
    if (!await Tenant.exists({ tenantId })) return res.status(404).json(fail("TENANT_NOT_FOUND", "Franchise not found"));
    const city = await City.create({ tenantId, name, config });
    const tenant = await Tenant.findOneAndUpdate({ tenantId }, { $inc: { configVersion: 1 } }, { new: true }).lean() as any;
    await TenantConfigHistory.create({ tenantId, version: tenant.configVersion, scope: "CITY", scopeId: String(city._id), config, actorId: user._id });
    await writeAuditLog({ actor: user, action: "city.create", entityType: "city", entityId: String(city._id), after: city.toObject(), requestId: req.header("x-request-id") });
    emitTenantUpdate(tenantId, "tenant:config", { tenantId, version: tenant.configVersion });
    res.status(201).json(ok({ city }, "City created"));
  } catch (e: any) {
    if (e?.code === 11000) return res.status(409).json(fail("CITY_EXISTS", "That city already exists in this franchise."));
    res.status(500).json(fail("CITY_CREATE_FAILED", e instanceof Error ? e.message : "Unable to create city"));
  }
});

tenantsRouter.patch("/:tenantId/cities/:cityId/config", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  const user = actor(req);
  if (!canReadTenant(user, tenantId) || user.role === "BRANCH_ADMIN" || !validConfig(req.body?.config)) return res.status(403).json(fail("CITY_CONFIG_FORBIDDEN", "You cannot update this city configuration."));
  try {
    const city: any = await City.findOne({ _id: req.params.cityId, tenantId }).lean();
    if (!city) return res.status(404).json(fail("CITY_NOT_FOUND", "City not found in this franchise."));
    const config = merge(isPlainObject(city.config) ? city.config : {}, req.body.config);
    const updated = await City.findOneAndUpdate({ _id: city._id, tenantId }, { $set: { config } }, { new: true }).lean();
    const tenant = await Tenant.findOneAndUpdate({ tenantId }, { $inc: { configVersion: 1 } }, { new: true }).lean() as any;
    await TenantConfigHistory.create({ tenantId, version: tenant.configVersion, scope: "CITY", scopeId: String(city._id), config, actorId: user._id });
    await writeAuditLog({ actor: user, action: "city.config.update", entityType: "city", entityId: String(city._id), before: city.config, after: config, requestId: req.header("x-request-id") });
    emitTenantUpdate(tenantId, "tenant:config", { tenantId, version: tenant.configVersion });
    res.json(ok({ city: updated, version: tenant.configVersion }, "City configuration updated"));
  } catch (e) { res.status(500).json(fail("CITY_CONFIG_FAILED", e instanceof Error ? e.message : "Unable to update city configuration")); }
});

tenantsRouter.patch("/:tenantId/branches/:branchId", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  const user = actor(req);
  if (!canReadTenant(user, tenantId) || user.role === "BRANCH_ADMIN") return res.status(403).json(fail("BRANCH_FORBIDDEN", "You cannot manage this branch."));
  const patch: Record<string, unknown> = {};
  if (req.body?.name !== undefined) {
    const name = String(req.body.name).trim();
    if (!name || name.length > 120) return res.status(400).json(fail("INVALID_BRANCH", "Branch name is required."));
    patch.name = name;
  }
  if (req.body?.status !== undefined) {
    if (!["ACTIVE", "INACTIVE"].includes(req.body.status)) return res.status(400).json(fail("INVALID_STATUS", "Branch status must be ACTIVE or INACTIVE."));
    patch.status = req.body.status;
  }
  if (req.body?.config !== undefined) {
    if (!validConfig(req.body.config)) return res.status(400).json(fail("INVALID_CONFIG", "Branch configuration must be a valid object."));
    if (req.body.config.serviceability !== undefined && !isValidServiceabilityConfig(req.body.config.serviceability)) return res.status(400).json(fail("INVALID_SERVICEABILITY", "Configure up to 50 valid service zones using radius, pincode, or both."));
    patch.config = req.body.config;
  }
  if (req.body?.location !== undefined) {
    if (!isCoordinates(req.body.location)) return res.status(400).json(fail("INVALID_LOCATION", "Branch coordinates must contain a valid latitude and longitude."));
    patch.location = req.body.location;
  }
  if (req.body?.address !== undefined) patch.address = String(req.body.address).slice(0, 300);
  try {
    const before: any = await Branch.findOne({ _id: req.params.branchId, tenantId }).lean();
    if (!before) return res.status(404).json(fail("BRANCH_NOT_FOUND", "Branch not found in this franchise."));
    const branch = await Branch.findOneAndUpdate({ _id: before._id, tenantId }, { $set: patch }, { new: true, runValidators: true }).lean();
    if (patch.config) {
      const tenant = await Tenant.findOneAndUpdate({ tenantId }, { $inc: { configVersion: 1 } }, { new: true }).lean() as any;
      await TenantConfigHistory.create({ tenantId, version: tenant.configVersion, scope: "BRANCH", scopeId: String(before._id), config: patch.config, actorId: user._id });
    }
    await writeAuditLog({ actor: user, action: "branch.update", entityType: "branch", entityId: String(before._id), before, after: branch, requestId: req.header("x-request-id") });
    emitTenantUpdate(tenantId, "tenant:updated", { tenantId, branchId: String(before._id) });
    res.json(ok({ branch }, "Branch updated"));
  } catch (e) { res.status(500).json(fail("BRANCH_UPDATE_FAILED", e instanceof Error ? e.message : "Unable to update branch")); }
});

tenantsRouter.patch("/:tenantId/vendors/:vendorId/config", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  const user = actor(req);
  if (!canReadTenant(user, tenantId) || user.role === "BRANCH_ADMIN" || !validConfig(req.body?.config)) return res.status(403).json(fail("VENDOR_CONFIG_FORBIDDEN", "You cannot update this vendor configuration."));
  try {
    const vendor: any = await Restaurant.findOne({ _id: req.params.vendorId, tenantId }).lean();
    if (!vendor) return res.status(404).json(fail("VENDOR_NOT_FOUND", "Vendor not found in this franchise."));
    const config = merge(isPlainObject(vendor.config) ? vendor.config : {}, req.body.config);
    const updated = await Restaurant.findOneAndUpdate({ _id: vendor._id, tenantId }, { $set: { config } }, { new: true }).lean();
    const tenant: any = await Tenant.findOneAndUpdate({ tenantId }, { $inc: { configVersion: 1 } }, { new: true }).lean();
    await TenantConfigHistory.create({ tenantId, version: tenant.configVersion, scope: "VENDOR", scopeId: String(vendor._id), config, actorId: user._id });
    await writeAuditLog({ actor: user, action: "vendor.config.update", entityType: "vendor_config", entityId: String(vendor._id), before: vendor.config, after: config, requestId: req.header("x-request-id") });
    emitTenantUpdate(tenantId, "tenant:config", { tenantId, version: tenant.configVersion });
    res.json(ok({ vendorId: String(vendor._id), version: tenant.configVersion, config: updated?.config }, "Vendor configuration updated"));
  } catch (e) { res.status(500).json(fail("VENDOR_CONFIG_FAILED", e instanceof Error ? e.message : "Unable to update vendor configuration")); }
});

tenantsRouter.get("/:tenantId/config/history", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  if (!canReadTenant(actor(req), tenantId)) return res.status(403).json(fail("TENANT_FORBIDDEN", "You cannot access this franchise"));
  try {
    const history = await TenantConfigHistory.find({ tenantId }).sort({ version: -1 }).limit(100).lean();
    res.json(ok({ history }));
  } catch (e) { res.status(500).json(fail("CONFIG_HISTORY_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load configuration history")); }
});

tenantsRouter.post("/:tenantId/config/rollback", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  const user = actor(req);
  if (user.role === "BRANCH_ADMIN" || (user.role !== SUPER_ADMIN && (user as any).tenantId !== tenantId)) return res.status(403).json(fail("TENANT_FORBIDDEN", "You cannot roll back this configuration"));
  const targetVersion = Number(req.body?.version);
  const scope = String(req.body?.scope ?? "FRANCHISE").toUpperCase();
  const scopeId = req.body?.scopeId ? String(req.body.scopeId) : null;
  if (!Number.isSafeInteger(targetVersion) || targetVersion < 1) return res.status(400).json(fail("INVALID_VERSION", "A valid configuration version is required."));
  if (!["FRANCHISE", "CITY", "BRANCH", "VENDOR"].includes(scope) || (scope !== "FRANCHISE" && !scopeId)) return res.status(400).json(fail("INVALID_SCOPE", "Select a valid configuration scope and scopeId."));
  try {
    const target: any = await TenantConfigHistory.findOne({ tenantId, version: targetVersion, scope, ...(scopeId ? { scopeId } : {}) }).lean();
    if (!target) return res.status(404).json(fail("CONFIG_VERSION_NOT_FOUND", "Configuration version not found for that scope."));
    const tenant: any = await Tenant.findOne({ tenantId }).lean();
    if (!tenant) return res.status(404).json(fail("TENANT_NOT_FOUND", "Franchise not found"));
    let before: unknown;
    if (scope === "FRANCHISE") {
      before = tenant.config;
      const updated = await Tenant.findOneAndUpdate({ tenantId, configVersion: tenant.configVersion }, { $set: { config: target.config, configVersion: tenant.configVersion + 1 } }, { new: true }).lean();
      if (!updated) return res.status(409).json(fail("CONFIG_CONFLICT", "Configuration changed; reload and retry."));
    } else {
      // Keep the model type uniform across the three supported scope collections.
      const collection: typeof City = scope === "CITY" ? City : scope === "BRANCH" ? Branch as unknown as typeof City : Restaurant as unknown as typeof City;
      const document: any = await collection.findOne({ _id: scopeId, tenantId }).lean();
      if (!document) return res.status(404).json(fail("CONFIG_SCOPE_NOT_FOUND", "Configuration scope was not found in this franchise."));
      before = document.config;
      const updated = await collection.findOneAndUpdate({ _id: scopeId, tenantId }, { $set: { config: target.config } }, { new: true }).lean();
      if (!updated) return res.status(409).json(fail("CONFIG_CONFLICT", "Configuration scope changed; reload and retry."));
      const bumped = await Tenant.findOneAndUpdate({ tenantId, configVersion: tenant.configVersion }, { $inc: { configVersion: 1 } }, { new: true }).lean();
      if (!bumped) return res.status(409).json(fail("CONFIG_CONFLICT", "Configuration changed; reload and retry."));
    }
    const version = tenant.configVersion + 1;
    await TenantConfigHistory.create({ tenantId, version, scope, ...(scopeId ? { scopeId } : {}), config: target.config, actorId: user._id });
    await writeAuditLog({ actor: user, action: "tenant.config.rollback", entityType: `${scope.toLowerCase()}_config`, entityId: scopeId ?? tenantId, before, after: target.config, requestId: req.header("x-request-id") });
    emitTenantUpdate(tenantId, "tenant:config", { tenantId, version });
    res.json(ok({ tenantId, version, config: target.config }, `Configuration restored from version ${targetVersion}`));
  } catch (e) { res.status(500).json(fail("CONFIG_ROLLBACK_FAILED", e instanceof Error ? e.message : "Unable to roll back configuration")); }
});

tenantsRouter.get("/:tenantId/admins", async (req: AuthedRequest, res) => {
  const tenantId = String(req.params.tenantId).toLowerCase();
  if (!canReadTenant(actor(req), tenantId)) return res.status(403).json(fail("TENANT_FORBIDDEN", "You cannot access this franchise"));
  try {
    const admins = await User.find({ tenantId, role: { $in: ["FRANCHISE_ADMIN", "BRANCH_ADMIN"] } }, { name: 1, email: 1, role: 1, status: 1, branchId: 1, assignedBranchIds: 1, createdAt: 1 }).sort({ createdAt: -1 }).lean();
    res.json(ok({ admins: admins.map((u: any) => ({ id: String(u._id), name: u.name, email: u.email, role: u.role, status: u.status, branchId: u.branchId ? String(u.branchId) : null, assignedBranchIds: (u.assignedBranchIds ?? []).map(String), createdAt: u.createdAt })) }));
  } catch (e) { res.status(500).json(fail("TENANT_ADMINS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load administrators")); }
});

tenantsRouter.post("/:tenantId/admins", async (req: AuthedRequest, res) => {
  if (actor(req).role !== SUPER_ADMIN) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can provision franchise administrators"));
  const tenantId = String(req.params.tenantId).toLowerCase();
  const name = String(req.body?.name ?? "").trim();
  const email = String(req.body?.email ?? "").trim().toLowerCase();
  const role = String(req.body?.role ?? "FRANCHISE_ADMIN").toUpperCase();
  const password = String(req.body?.temporaryPassword ?? "");
  const requestedBranchIds = Array.isArray(req.body?.branchIds) ? req.body.branchIds.map(String) : [];
  if (!await Tenant.exists({ tenantId })) return res.status(404).json(fail("TENANT_NOT_FOUND", "Franchise not found"));
  if (!name || name.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 12) return res.status(400).json(fail("INVALID_ADMIN", "Provide a name, valid email, and temporary password of at least 12 characters."));
  if (!["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(role)) return res.status(400).json(fail("INVALID_ROLE", "Role must be FRANCHISE_ADMIN or BRANCH_ADMIN."));
  if (role === "BRANCH_ADMIN" && !requestedBranchIds.length) return res.status(400).json(fail("BRANCH_REQUIRED", "Assign at least one branch to a Branch Admin."));
  try {
    const branches = requestedBranchIds.length ? await Branch.find({ tenantId, _id: { $in: requestedBranchIds } }, { _id: 1 }).lean() : [];
    if (branches.length !== requestedBranchIds.length) return res.status(400).json(fail("INVALID_BRANCH", "Every assigned branch must belong to this franchise."));
    if (await User.exists({ email })) return res.status(409).json(fail("EMAIL_TAKEN", "An account with this email already exists."));
    const user = await User.create({ email, name, role, status: "ACTIVE", tenantId, ...(role === "BRANCH_ADMIN" ? { assignedBranchIds: branches.map((b: any) => b._id), branchId: branches.length === 1 ? branches[0]._id : null } : {}), passwordHash: await hashPassword(password), mustChangePassword: true });
    await writeAuditLog({ actor: actor(req), action: "tenant.admin.create", entityType: "user", entityId: String(user._id), after: { tenantId, role, email }, requestId: req.header("x-request-id") });
    res.status(201).json(ok({ admin: { id: String(user._id), name, email, role, tenantId, branchIds: branches.map((b: any) => String(b._id)) } }, "Franchise administrator provisioned"));
  } catch (e: any) {
    if (e?.code === 11000) return res.status(409).json(fail("EMAIL_TAKEN", "An account with this email already exists."));
    res.status(500).json(fail("TENANT_ADMIN_CREATE_FAILED", e instanceof Error ? e.message : "Unable to create administrator"));
  }
});

tenantsRouter.patch("/:tenantId/admins/:userId/status", async (req: AuthedRequest, res) => {
  if (actor(req).role !== SUPER_ADMIN) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can change administrator access"));
  const status = String(req.body?.status ?? "").toUpperCase();
  if (!["ACTIVE", "SUSPENDED", "DISABLED"].includes(status)) return res.status(400).json(fail("INVALID_STATUS", "Status must be ACTIVE, SUSPENDED or DISABLED."));
  try {
    const user: any = await User.findOneAndUpdate({ _id: req.params.userId, tenantId: String(req.params.tenantId).toLowerCase(), role: { $in: ["FRANCHISE_ADMIN", "BRANCH_ADMIN"] } }, { $set: { status } }, { new: true }).lean();
    if (!user) return res.status(404).json(fail("ADMIN_NOT_FOUND", "Franchise administrator not found"));
    if (status !== "ACTIVE") await revokeAllSessions(user._id);
    await writeAuditLog({ actor: actor(req), action: "tenant.admin.status", entityType: "user", entityId: String(user._id), after: { status }, requestId: req.header("x-request-id") });
    res.json(ok({ id: String(user._id), status }, "Administrator access updated"));
  } catch (e) { res.status(500).json(fail("TENANT_ADMIN_UPDATE_FAILED", e instanceof Error ? e.message : "Unable to update administrator")); }
});
