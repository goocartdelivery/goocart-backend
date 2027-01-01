import { Router } from "express";
import multer from "multer";
import crypto from "node:crypto";
import { AuditLog, Banner, Branch, CatalogCategory, CatalogServiceCategory, City, ComboOffer, Coupon, DeviceToken, FoodItem, Order, PartnerSettlement, PricingRule, Product, PushCampaign, Restaurant, ServiceOrder, Session, Setting, SubscriptionPlan, SupportTicket, Tenant, TenantConfigHistory, User, VendorSettlement, nextSequence } from "../models.js";
import { canAdmin, canTelecaller, hasVendorPermission, hashPassword, revokeAllSessions, type AuthedRequest } from "../lib/auth.js";
import { ok, fail } from "../lib/http.js";
import { isBannerService, uploadBannerImage, uploadCatalogImage } from "../lib/s3.js";
import { bannerDealLabel, parseBannerDeal } from "../lib/bannerOffers.js";
import {
  assertVegetableProducts,
  comboOfferDTO,
  loadProductsForComboItems,
  parseComboMaxItems,
  parseComboOfferItems,
  parseComboPrice,
} from "../lib/comboOffers.js";
import { customerLocationFromQuery, toFoodItemDTO, toRestaurantDTO } from "./catalog.js";
import { toOrderDTO } from "./orders.js";
import { VENDOR_PERMISSIONS, TERMINAL_STATUSES, generateOrderNumber, generateOtp, type OrderStatus } from "../lib/orderState.js";
import { haversineKm, isValidCoordinate, parseCoordinate } from "../lib/geo.js";
import { resolveVendorLocation, reverseGeocodeCoordinates } from "../lib/geocode.js";
import { emitToAdmin, emitOrderUpdate, emitToPartner } from "../lib/realtime.js";
import { notifyUser, notifyUsers } from "../lib/push.js";
import { unassignPartner, broadcastDeliveryOffer, adminAssignPartner, notifyNearbyPartnersServiceJob } from "../lib/delivery.js";
import { calculateBill } from "../lib/pricing.js";
import { COUPON_SERVICES, COUPON_TYPES, RIDE_COUPON_SERVICES, STORE_COUPON_SERVICES, type CouponService, type CouponType } from "../lib/coupons.js";
import { applyRideCouponFare, assertCouponEligible, computeAmountDiscount, loadActiveCoupon, toCouponRule, CouponError } from "../lib/coupons.js";
import { getPricingSettings, getServicePricing, updatePricingSettings } from "../lib/pricingSettings.js";
import { getRecSettings, updateRecSettings } from "../lib/recommendations.js";
import { getAutomationSettings, updateAutomationSettings } from "../lib/automationSettings.js";
import { getPartnerRatingSummaries, getRestaurantRatingSummaries } from "../lib/ratings.js";
import { createFoodItem, updateFoodItem, MenuItemError } from "../lib/menuItems.js";
import { EMAIL_RE, escapeRegex, normalizePhoneNumber } from "../lib/http.js";
import { sendWelcomeEmail } from "../lib/email.js";
import { writeAuditLog } from "../lib/audit.js";
import { getPartnerWorkload, hasPartnerCapacity, refreshPartnerBusy, withPartnerCapacityLock } from "../lib/partnerCapacity.js";
import { financialsForVendorOrders, orderDeliveredAt, settlementPeriod, type SettlementFrequency } from "../lib/vendorSettlement.js";
import { sendPushCampaign } from "../lib/pushCampaigns.js";
import { currentTenantScope, runWithAuthorizedCustomerIds } from "../lib/tenantContext.js";
import { recordCatalogDeletion } from "../lib/catalogChanges.js";

export const adminRouter = Router();

function hasSelectedBranchScope(req: AuthedRequest): boolean {
  if (!req.user || !["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(req.user.role)) return true;
  return Boolean(currentTenantScope()?.branchIds?.length);
}

function requireSelectedBranchScope(req: AuthedRequest, res: any): boolean {
  if (hasSelectedBranchScope(req)) return true;
  res.status(409).json(fail("BRANCH_CONTEXT_REQUIRED", "Select an authorized branch before viewing or changing live orders."));
  return false;
}

/** Paths telecallers may use for phone-order placement (lookups + order ops). */
function isTelecallerAllowed(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (path === "/customers" || path.startsWith("/customers/")) return m === "GET";
  if (path === "/restaurants" || /^\/restaurants\/[^/]+\/menu$/.test(path)) return m === "GET";
  if (path === "/partners") return m === "GET";
  if (path === "/orders/live") return m === "GET";
  if (/^\/orders\/[^/]+\/detail$/.test(path)) return m === "GET";
  if (path === "/orders/place") return m === "POST";
  if (/^\/orders\/[^/]+\/assign-partner$/.test(path)) return m === "POST";
  if (/^\/orders\/[^/]+\/reassign-partner$/.test(path)) return m === "POST";
  return false;
}

function isTenantAdminAllowed(role: string, method: string, path: string): boolean {
  const m = method.toUpperCase();
  // Platform singleton controls and identity provisioning remain Super Admin
  // only. All other approved routes operate on tenant-keyed collections and
  // are constrained by the model query guards in the request context.
  if (["/store-location", "/pricing-settings", "/recommendations-settings", "/automation/settings", "/service-pricing"].some((p) => path === p || path.startsWith(`${p}/`))) return false;
  if (/^\/(customers(?:\/[^/]+(?:\/status)?)?|restaurants(?:\/[^/]+(?:\/(?:status|manual-acceptance|automation|owner|users(?:\/[^/]+(?:\/reset-access)?)?|menu(?:\/[^/]+)?|offers(?:\/[^/]+)?)?)?)?|vendors|partners(?:\/eligibility-report|\/[^/]+(?:\/(?:approval|status))?)?|orders\/live|orders\/[^/]+\/detail|orders\/[^/]+\/(?:assign-partner|reassign-partner)|service-orders\/(?:place|[^/]+\/(?:assign-partner|reassign-partner))|campaigns(?:\/.*)?|audit-logs|support-tickets(?:\/[^/]+\/status)?|finance(?:\/partner-settlements(?:\/[^/]+)?)?|coupons(?:\/[^/]+)?|catalog-categories(?:\/[^/]+)?|product-categories(?:\/[^/]+)?|products(?:\/[^/]+)?|food-items|banners(?:\/[^/]+)?|combo-offers(?:\/[^/]+)?|uploads\/(?:banner|catalog-image))$/.test(path)) {
    if (path === "/customers" || /^\/customers\/[^/]+$/.test(path)) { if (m !== "GET") return false; }
    if (/^\/customers\/[^/]+\/status$/.test(path)) return false;
    if (role === "BRANCH_ADMIN" && ["POST", "DELETE"].includes(m) && (/^\/(?:restaurants|partners|coupons|catalog-categories|product-categories|banners|combo-offers)(?:\/|$)/.test(path))) return false;
    if (role === "BRANCH_ADMIN" && m === "POST" && ["/products", "/catalog-categories", "/product-categories"].includes(path)) return false;
    return true;
  }
  return false;
}

adminRouter.use((req: AuthedRequest, res, next) => {
  if (!req.user) return res.status(401).json(fail("AUTH_REQUIRED", "Sign in to continue"));
  if (canAdmin(req.user)) return next();
  if (["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(req.user.role) && isTenantAdminAllowed(req.user.role, req.method, req.path)) return next();
  if (["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(req.user.role)) return res.status(403).json(fail("FORBIDDEN", "This action is outside your franchise permissions."));
  if (canTelecaller(req.user) && isTelecallerAllowed(req.method, req.path)) return next();
  if (canTelecaller(req.user)) {
    return res.status(403).json(fail("FORBIDDEN", "Telecallers can only place and manage phone orders."));
  }
  return res.status(403).json(fail("FORBIDDEN", "Admin access required"));
});

adminRouter.get("/store-location", async (_req, res) => {
  try {
    const row: any = await Setting.findById("store_location").lean();
    const value = row?.value;
    res.json(ok({ location: value ? { name: value.name, address: value.address, latitude: value.latitude, longitude: value.longitude } : null }));
  } catch (e) {
    res.status(500).json(fail("STORE_LOCATION_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load store location"));
  }
});

adminRouter.patch("/store-location", async (req: AuthedRequest, res) => {
  try {
    const latitude = Number(req.body?.latitude);
    const longitude = Number(req.body?.longitude);
    if (!isValidCoordinate(latitude, longitude)) return res.status(400).json(fail("INVALID_LOCATION", "A valid latitude and longitude are required."));
    const location = {
      name: "Goocart Office / Store",
      address: String(req.body?.address ?? "Goocart Office / Store").trim().slice(0, 200) || "Goocart Office / Store",
      latitude,
      longitude,
      updatedAt: new Date(),
      updatedBy: String(req.user!._id),
    };
    await Setting.findOneAndUpdate({ _id: "store_location" }, { $set: { value: location } }, { upsert: true, new: true });
    res.json(ok({ location }, "Goocart store location saved"));
  } catch (e) {
    res.status(500).json(fail("STORE_LOCATION_SAVE_FAILED", e instanceof Error ? e.message : "Could not save store location"));
  }
});

const VENDOR_ROLES = ["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"];
const ADMIN_MANAGED_ROLES = ["ADMIN", "FRANCHISE_ADMIN", "BRANCH_ADMIN", "OPERATIONS_ADMIN", "FINANCE_ADMIN", "SUPPORT_ADMIN", "MARKETING_ADMIN", "CITY_ADMIN"];
const ADMIN_MODULES = ["dashboard", "orders", "live_operations", "customers", "catalog", "vendors", "delivery_partners", "coupons", "banners", "discounts", "finance", "reports", "support", "settings", "franchises", "fresh365", "admin_users"];
const DEFAULT_ADMIN_PERMISSIONS: Record<string, string[]> = {
  ADMIN: ADMIN_MODULES,
  FRANCHISE_ADMIN: ["dashboard", "orders", "live_operations", "customers", "catalog", "vendors", "delivery_partners", "coupons", "banners", "discounts", "finance", "reports", "support", "fresh365"],
  BRANCH_ADMIN: ["dashboard", "orders", "live_operations", "customers", "catalog", "vendors", "delivery_partners", "coupons", "banners", "reports", "support"],
  OPERATIONS_ADMIN: ["dashboard", "orders", "live_operations", "vendors", "delivery_partners", "reports"],
  FINANCE_ADMIN: ["dashboard", "orders", "finance", "reports"],
  SUPPORT_ADMIN: ["dashboard", "orders", "live_operations", "customers", "support"],
  MARKETING_ADMIN: ["dashboard", "catalog", "coupons", "banners", "discounts", "reports", "fresh365"],
  CITY_ADMIN: ["dashboard", "orders", "live_operations", "customers", "catalog", "vendors", "delivery_partners", "reports"],
};

function adminCrudActor(req: AuthedRequest) {
  return req.user?.role === "SUPER_ADMIN" || req.user?.role === "ADMIN";
}

function adminUserDTO(user: any) {
  return {
    id: String(user._id), name: user.name, email: user.email, phone: user.phone ?? null,
    role: user.role, status: user.status, tenantId: user.tenantId ?? null,
    branchId: user.branchId ? String(user.branchId) : null,
    assignedBranchIds: (user.assignedBranchIds ?? []).map((id: unknown) => String(id)),
    permissions: user.role === "SUPER_ADMIN" ? ADMIN_MODULES : (user.adminPermissions?.length ? user.adminPermissions : (DEFAULT_ADMIN_PERMISSIONS[user.role] ?? [])),
    mustChangePassword: Boolean(user.mustChangePassword), createdAt: user.createdAt ?? null,
    lastLoginAt: user.lastLoginAt ?? null,
  };
}

function adminTargetFilter(req: AuthedRequest, id: string) {
  const filter: Record<string, unknown> = { _id: id, role: { $in: ["SUPER_ADMIN", ...ADMIN_MANAGED_ROLES] } };
  if (req.user?.role !== "SUPER_ADMIN") filter.tenantId = req.user?.tenantId ?? null;
  return filter;
}

// Super Admin/Admin identity CRUD. Password hashes and sessions are never returned.
adminRouter.get("/admins", async (req: AuthedRequest, res) => {
  if (!adminCrudActor(req)) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin or Admin can manage administrators."));
  const filter: Record<string, unknown> = { role: { $in: ["SUPER_ADMIN", ...ADMIN_MANAGED_ROLES] } };
  if (req.user!.role !== "SUPER_ADMIN") filter.tenantId = req.user!.tenantId ?? null;
  const users = await User.find(filter, { passwordHash: 0 }).sort({ createdAt: -1 }).limit(1000).lean();
  res.json(ok({ admins: users.map(adminUserDTO) }));
});

adminRouter.post("/admins", async (req: AuthedRequest, res) => {
  try {
    if (!adminCrudActor(req)) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin or Admin can create administrators."));
    const body = req.body ?? {};
    const email = String(body.email ?? "").trim().toLowerCase();
    const name = String(body.name ?? "").trim();
    const password = String(body.password ?? "");
    const role = String(body.role ?? "ADMIN").trim().toUpperCase();
    if (!EMAIL_RE.test(email) || !name || password.length < 8) return res.status(400).json(fail("INVALID_ADMIN", "Name, valid email and a password of at least 8 characters are required."));
    if (!ADMIN_MANAGED_ROLES.includes(role) && !(role === "SUPER_ADMIN" && req.user!.role === "SUPER_ADMIN")) return res.status(400).json(fail("INVALID_ROLE", "That role cannot be created here."));
    if (role === "SUPER_ADMIN" && req.user!.role !== "SUPER_ADMIN") return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can create another Super Admin."));
    const tenantId = req.user!.role === "SUPER_ADMIN" ? (String(body.tenantId ?? "").trim().toLowerCase() || null) : (req.user!.tenantId ?? null);
    if (["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(role) && !tenantId) return res.status(400).json(fail("TENANT_REQUIRED", "Franchise and branch administrators require a tenant."));
    if (req.user!.role !== "SUPER_ADMIN" && body.tenantId && String(body.tenantId).trim().toLowerCase() !== String(req.user!.tenantId ?? "")) return res.status(403).json(fail("FORBIDDEN", "You cannot create an administrator outside your franchise."));
    if (await User.exists({ email })) return res.status(409).json(fail("EMAIL_IN_USE", "An account with that email already exists."));
    const assignedBranchIds = Array.isArray(body.assignedBranchIds) ? body.assignedBranchIds : [];
    const permissions = Array.isArray(body.permissions) ? body.permissions.filter((p: unknown) => ADMIN_MODULES.includes(String(p))) : (DEFAULT_ADMIN_PERMISSIONS[role] ?? []);
    const user = await User.create({ email, name, role, status: "ACTIVE", passwordHash: await hashPassword(password), mustChangePassword: Boolean(body.mustChangePassword), tenantId, branchId: body.branchId || null, assignedBranchIds, adminPermissions: permissions, phoneScope: "PLATFORM" });
    await audit(req, "admin.create", "user", String(user._id), null, { ...adminUserDTO(user), role });
    res.status(201).json(ok({ admin: adminUserDTO(user) }, "Administrator created"));
  } catch (e) { res.status(500).json(fail("ADMIN_CREATE_FAILED", e instanceof Error ? e.message : "Unable to create administrator")); }
});

adminRouter.patch("/admins/:id", async (req: AuthedRequest, res) => {
  try {
    if (!adminCrudActor(req)) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin or Admin can edit administrators."));
    const user: any = await User.findOne(adminTargetFilter(req, req.params.id));
    if (!user) return res.status(404).json(fail("ADMIN_NOT_FOUND", "Administrator not found."));
    if (user.role === "SUPER_ADMIN" && req.user!.role !== "SUPER_ADMIN") return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can edit a Super Admin."));
    const before = adminUserDTO(user);
    const body = req.body ?? {};
    if (body.name !== undefined) user.name = String(body.name).trim();
    if (body.email !== undefined) { const email = String(body.email).trim().toLowerCase(); if (!EMAIL_RE.test(email)) return res.status(400).json(fail("INVALID_EMAIL", "Enter a valid email.")); if (await User.exists({ email, _id: { $ne: user._id } })) return res.status(409).json(fail("EMAIL_IN_USE", "An account with that email already exists.")); user.email = email; }
    if (body.status !== undefined && ["ACTIVE", "DISABLED", "SUSPENDED"].includes(String(body.status).toUpperCase())) user.status = String(body.status).toUpperCase();
    if (body.role !== undefined) { const role = String(body.role).toUpperCase(); if (!ADMIN_MANAGED_ROLES.includes(role) && !(role === "SUPER_ADMIN" && req.user!.role === "SUPER_ADMIN")) return res.status(400).json(fail("INVALID_ROLE", "That role cannot be assigned.")); if (user._id.equals(req.user!._id) && role !== req.user!.role) return res.status(400).json(fail("SELF_ROLE_CHANGE", "You cannot change your own role.")); user.role = role; }
    if (req.user!.role === "SUPER_ADMIN") { if (body.tenantId !== undefined) user.tenantId = String(body.tenantId).trim().toLowerCase() || null; if (body.branchId !== undefined) user.branchId = body.branchId || null; if (Array.isArray(body.assignedBranchIds)) user.assignedBranchIds = body.assignedBranchIds; }
    else if (Array.isArray(body.assignedBranchIds)) user.assignedBranchIds = body.assignedBranchIds;
    if (Array.isArray(body.permissions)) user.adminPermissions = body.permissions.filter((p: unknown) => ADMIN_MODULES.includes(String(p)));
    await user.save();
    await audit(req, "admin.edit", "user", String(user._id), before, adminUserDTO(user));
    res.json(ok({ admin: adminUserDTO(user) }, "Administrator updated"));
  } catch (e) { res.status(500).json(fail("ADMIN_UPDATE_FAILED", e instanceof Error ? e.message : "Unable to update administrator")); }
});

adminRouter.get("/roles/capabilities", async (req: AuthedRequest, res) => {
  if (!adminCrudActor(req)) return res.status(403).json(fail("FORBIDDEN", "Admin access required."));
  const role = req.user!.role;
  const permissions = role === "SUPER_ADMIN" ? ADMIN_MODULES : ((req.user as any).adminPermissions?.length ? (req.user as any).adminPermissions : (DEFAULT_ADMIN_PERMISSIONS[role] ?? []));
  res.json(ok({ role, modules: ADMIN_MODULES, permissions, roleDefaults: DEFAULT_ADMIN_PERMISSIONS }));
});

adminRouter.post("/admins/:id/reset-password", async (req: AuthedRequest, res) => {
  if (!adminCrudActor(req)) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin or Admin can reset administrator passwords."));
  const user: any = await User.findOne(adminTargetFilter(req, req.params.id));
  if (!user) return res.status(404).json(fail("ADMIN_NOT_FOUND", "Administrator not found."));
  if (user.role === "SUPER_ADMIN" && req.user!.role !== "SUPER_ADMIN") return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can reset a Super Admin password."));
  const password = String(req.body?.password ?? "");
  if (password.length < 8) return res.status(400).json(fail("INVALID_PASSWORD", "Password must be at least 8 characters."));
  user.passwordHash = await hashPassword(password); user.mustChangePassword = Boolean(req.body?.mustChangePassword ?? true); await user.save(); await revokeAllSessions(user._id);
  await audit(req, "admin.reset_password", "user", String(user._id), null, { mustChangePassword: user.mustChangePassword });
  res.json(ok({ admin: adminUserDTO(user) }, "Administrator password reset"));
});

adminRouter.delete("/admins/:id", async (req: AuthedRequest, res) => {
  if (!adminCrudActor(req)) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin or Admin can delete administrators."));
  if (String(req.params.id) === String(req.user!._id)) return res.status(400).json(fail("SELF_DELETE", "You cannot delete your own account."));
  const target: any = await User.findOne(adminTargetFilter(req, req.params.id));
  if (!target) return res.status(404).json(fail("ADMIN_NOT_FOUND", "Administrator not found."));
  if (target.role === "SUPER_ADMIN") return res.status(403).json(fail("FORBIDDEN", "Super Admin accounts cannot be deleted here."));
  await User.deleteOne({ _id: target._id }); await revokeAllSessions(target._id); await audit(req, "admin.delete", "user", String(target._id), adminUserDTO(target), null);
  res.json(ok({ deleted: true }, "Administrator deleted"));
});

async function audit(req: AuthedRequest, action: string, entityType: string, entityId: string, before: unknown, after: unknown) {
  await writeAuditLog({ actor: req.user, action, entityType, entityId, before, after, requestId: req.header("x-request-id") ?? null });
}

// Atomic Super Admin onboarding: franchise, first branch, and its Franchise
// Admin are either all created or none are persisted.
adminRouter.post("/franchises/quick-setup", async (req: AuthedRequest, res) => {
  if (req.user?.role !== "SUPER_ADMIN") return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can use quick franchise setup."));
  const franchise = req.body?.franchise ?? {};
  const branchInput = req.body?.branch ?? {};
  const adminInput = req.body?.admin ?? {};
  const tenantId = String(franchise.tenantId ?? "").trim().toLowerCase();
  const franchiseName = String(franchise.name ?? "").trim();
  const branchName = String(branchInput.name ?? "").trim();
  const city = String(branchInput.city ?? franchise.city ?? "").trim();
  const adminName = String(adminInput.name ?? "").trim();
  const email = String(adminInput.email ?? "").trim().toLowerCase();
  const temporaryPassword = String(adminInput.temporaryPassword ?? "");
  const services = Array.isArray(franchise.services) ? franchise.services.map((v: unknown) => String(v).trim().toUpperCase()) : [];
  const latitude = Number(branchInput.latitude);
  const longitude = Number(branchInput.longitude);
  if (!/^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/.test(tenantId) || !franchiseName || !branchName || !city || !adminName || !EMAIL_RE.test(email) || temporaryPassword.length < 12 || !isValidCoordinate(latitude, longitude)) {
    return res.status(400).json(fail("INVALID_QUICK_SETUP", "Provide valid franchise, branch coordinates, admin email and a temporary password of at least 12 characters."));
  }
  const allowedServices = ["GROCERY", "VEGETABLES", "MART", "FOOD", "BIKE_TAXI", "PARCEL", "MEAT", "MEDICINE"];
  if (!services.length || services.some((service: string) => !allowedServices.includes(service))) return res.status(400).json(fail("INVALID_SERVICES", "Every service must be supported."));
  const session = await Tenant.db.startSession();
  try {
    let result: any;
    await session.withTransaction(async () => {
      if (await Tenant.findOne({ tenantId }).session(session)) throw new Error("TENANT_EXISTS");
      if (await User.findOne({ email }).session(session)) throw new Error("EMAIL_TAKEN");
      const planQuery = franchise.planId ? { _id: franchise.planId, active: true } : { code: String(franchise.plan ?? "").trim().toUpperCase(), active: true };
      const plan: any = await SubscriptionPlan.findOne(planQuery).session(session).lean();
      if (!plan) throw new Error("PLAN_REQUIRED");
      if (services.some((service: string) => !plan.services.includes(service))) throw new Error("PLAN_SERVICE_LIMIT");
      const defaults: any = await Setting.findById("tenant_config_global").session(session).lean();
      const tenant = new Tenant({ tenantId, name: franchiseName, status: "PENDING", plan: plan.code, planId: plan._id, subscriptionStatus: "TRIAL", subscriptionStartsAt: new Date(), services, location: { city: String(franchise.city ?? city), state: String(franchise.state ?? ""), country: "India", timezone: "Asia/Kolkata" }, config: defaults?.value ?? {}, createdBy: req.user!._id });
      await tenant.save({ session });
      const cityRecord = new City({ tenantId, name: city });
      await cityRecord.save({ session });
      const branch = new Branch({ tenantId, cityId: cityRecord._id, name: branchName, city, address: String(branchInput.address ?? "").slice(0, 300), location: { latitude, longitude }, config: { serviceability: { zones: [{ service: services[0], active: true, radiusKm: Number(branchInput.radiusKm ?? 10), pincodes: [], priority: 100 }] } } });
      await branch.save({ session });
      const admin = new User({ email, name: adminName, role: "FRANCHISE_ADMIN", status: "ACTIVE", tenantId, passwordHash: await hashPassword(temporaryPassword), mustChangePassword: true, phoneScope: "PLATFORM" });
      await admin.save({ session });
      await TenantConfigHistory.create([{ tenantId, version: 1, scope: "FRANCHISE", config: tenant.config, actorId: req.user!._id }], { session });
      result = { tenant, branch, admin };
    });
    await audit(req, "franchise.quick_setup", "tenant", tenantId, null, { tenantId, branchId: String(result.branch._id), adminId: String(result.admin._id) });
    res.status(201).json(ok({ franchise: result.tenant, branch: result.branch, admin: { id: String(result.admin._id), name: result.admin.name, email: result.admin.email, role: result.admin.role, tenantId } }, "Franchise, branch and administrator created"));
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unable to create franchise";
    const known: Record<string, [number, string]> = { TENANT_EXISTS: [409, "That franchise already exists."], EMAIL_TAKEN: [409, "That administrator email is already in use."], PLAN_REQUIRED: [400, "An active subscription plan is required."], PLAN_SERVICE_LIMIT: [400, "Selected services are not included in the subscription plan."] };
    const [status, codeMessage] = known[message] ?? [500, message];
    res.status(status).json(fail(status === 500 ? "QUICK_SETUP_FAILED" : message, codeMessage));
  } finally { await session.endSession(); }
});

// --- Customers (spec sections 9) -------------------------------------------
// Never surfaces OTP codes, session tokens, or password hashes — those
// fields are not even selected out of Mongo below, let alone returned.

adminRouter.get("/customers", async (req, res) => {
  try {
    const q = String(req.query.q ?? "").trim();
    const filter: Record<string, unknown> = { role: "CUSTOMER" };
    let authorizedCustomerIds: string[] | null = null;
    if (["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes((req as AuthedRequest).user!.role)) {
      const customerIds = await Order.distinct("customerId", { customerId: { $ne: null } });
      if (!customerIds.length) return res.json(ok({ customers: [] }));
      filter._id = { $in: customerIds };
      authorizedCustomerIds = customerIds.map(String);
    }
    if (q) filter.$or = [{ name: { $regex: escapeRegex(q), $options: "i" } }, { email: { $regex: escapeRegex(q), $options: "i" } }, { phone: { $regex: escapeRegex(q), $options: "i" } }];

    const loadCustomers = async () => User.find(filter, { name: 1, email: 1, phone: 1, status: 1, createdAt: 1, lastLoginAt: 1 }).sort({ createdAt: -1 }).limit(500).lean();
    const customers = authorizedCustomerIds
      ? await runWithAuthorizedCustomerIds(authorizedCustomerIds, loadCustomers)
      : await loadCustomers();
    const ids = customers.map((c: any) => c._id);

    const stats = await Order.aggregate([
      { $match: { customerId: { $in: ids } } },
      {
        $group: {
          _id: "$customerId",
          orders: { $sum: 1 },
          completed: { $sum: { $cond: [{ $eq: ["$status", "DELIVERED"] }, 1, 0] } },
          cancelled: { $sum: { $cond: [{ $in: ["$status", ["CANCELLED_BY_CUSTOMER", "CANCELLED_BY_ADMIN", "AUTO_CANCELLED"]] }, 1, 0] } },
          totalSpend: { $sum: { $cond: [{ $eq: ["$status", "DELIVERED"] }, "$bill.total", 0] } },
          lastOrderAt: { $max: "$createdAt" },
        },
      },
    ]);
    const byId = new Map(stats.map((s: any) => [String(s._id), s]));

    res.json(
      ok({
        customers: customers.map((c: any) => {
          const s = byId.get(String(c._id));
          return {
            id: String(c._id),
            name: c.name,
            email: c.email,
            phone: c.phone ?? null,
            status: c.status,
            joinedAt: c.createdAt,
            lastLoginAt: c.lastLoginAt,
            orders: s?.orders ?? 0,
            completedOrders: s?.completed ?? 0,
            cancelledOrders: s?.cancelled ?? 0,
            totalSpend: Math.round(s?.totalSpend ?? 0),
            lastOrderAt: s?.lastOrderAt ?? null,
          };
        }),
      }),
    );
  } catch (e) {
    res.status(500).json(fail("CUSTOMERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load customers"));
  }
});

adminRouter.get("/customers/:id", async (req, res) => {
  try {
    const isTenantAdmin = ["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes((req as AuthedRequest).user!.role);
    if (isTenantAdmin && !await Order.exists({ customerId: req.params.id })) return res.status(404).json(fail("CUSTOMER_NOT_FOUND", "Customer not found in your franchise."));
    const loadCustomer = async () => User.findOne({ _id: req.params.id, role: "CUSTOMER" }, { name: 1, email: 1, phone: 1, status: 1, createdAt: 1, lastLoginAt: 1, addresses: 1 }).lean();
    const customer: any = isTenantAdmin
      ? await runWithAuthorizedCustomerIds([req.params.id], loadCustomer)
      : await loadCustomer();
    if (!customer) return res.status(404).json(fail("CUSTOMER_NOT_FOUND", "Customer not found"));

    const orders = await Order.find({ customerId: customer._id }).sort({ createdAt: -1 }).limit(100).lean();
    res.json(
      ok({
        customer: {
          id: String(customer._id),
          name: customer.name,
          email: customer.email,
          phone: customer.phone ?? null,
          status: customer.status,
          joinedAt: customer.createdAt,
          lastLoginAt: customer.lastLoginAt,
          addresses: (customer.addresses ?? []).map((a: any) => ({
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
            isDefault: a.isDefault,
          })),
        },
        orders: orders.map((o) => toOrderDTO(o, { _id: customer._id, role: "SUPER_ADMIN" })),
      }),
    );
  } catch (e) {
    res.status(500).json(fail("CUSTOMER_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load customer"));
  }
});

adminRouter.patch("/customers/:id/status", async (req: AuthedRequest, res) => {
  try {
    const status = String(req.body?.status ?? "");
    if (!["ACTIVE", "SUSPENDED", "DISABLED"].includes(status)) return res.status(400).json(fail("INVALID_STATUS", "Status must be ACTIVE, SUSPENDED or DISABLED."));

    const customer = await User.findOneAndUpdate({ _id: req.params.id, role: "CUSTOMER" }, { $set: { status } }, { new: true });
    if (!customer) return res.status(404).json(fail("CUSTOMER_NOT_FOUND", "Customer not found"));

    await audit(req, "customer.status", "user", req.params.id, {}, { status });
    res.json(ok({ id: String(customer._id), status: customer.status }, "Customer updated"));
  } catch (e) {
    res.status(500).json(fail("CUSTOMER_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update customer"));
  }
});

// --- Vendors (spec section 10) ----------------------------------------------

adminRouter.get("/restaurants", async (req, res) => {
  try {
    const customerLocation = customerLocationFromQuery(req.query as Record<string, unknown>);
    const [restaurants, currentPricing] = await Promise.all([Restaurant.find().sort({ name: 1 }).lean(), getPricingSettings()]);
    const ratingSummaries = await getRestaurantRatingSummaries(restaurants.map((r: any) => r._id));
    const ownerIds = restaurants.map((r: any) => r.ownerUserId).filter(Boolean);
    const owners = ownerIds.length ? await User.find({ _id: { $in: ownerIds } }, { name: 1, email: 1, phone: 1, username: 1 }).lean() : [];
    const ownerById = new Map(owners.map((o: any) => [String(o._id), o]));

    // Delivered-order totals per vendor, for the grid's orders/value/payout
    // columns. Orders don't currently store a commission snapshot (see
    // GET /finance), so this mirrors that same on-the-fly estimate, using
    // each restaurant's own commissionPercent override when set.
    const stats = await Order.aggregate([
      { $match: { status: "DELIVERED" } },
      { $group: { _id: "$restaurantId", orders: { $sum: 1 }, value: { $sum: { $ifNull: ["$bill.total", "$total"] } }, merchandiseValue: { $sum: { $ifNull: ["$bill.itemTotal", 0] } } } },
    ]);
    const statsById = new Map(stats.map((s: any) => [String(s._id), s]));

    res.json(
      ok({
        restaurants: restaurants.map((r: any) => {
          const owner = r.ownerUserId ? ownerById.get(String(r.ownerUserId)) : null;
          const stat = statsById.get(String(r._id));
          const rating = ratingSummaries.get(String(r._id)) ?? { rating: 0, ratingCount: 0, foodRating: 0, foodRatingCount: 0 };
          const commissionPercent = r.commissionPercent ?? currentPricing.vendorCommissionPercent;
          return {
            ...toRestaurantDTO({ ...r, ...rating }, customerLocation),
            address: r.address ?? "",
            businessType: r.businessType ?? null,
            gst: r.gst ?? null,
            pan: r.pan ?? null,
            bankDetails: r.bankDetails ?? null,
            cuisines: r.cuisines ?? [],
            deliveryTimeMin: r.deliveryTimeMin ?? null,
            deliveryTimeMax: r.deliveryTimeMax ?? null,
            priceForOne: r.priceForOne ?? null,
            priceForTwo: r.priceForTwo ?? null,
            vegOnly: Boolean(r.vegOnly),
            commissionPercent: r.commissionPercent ?? null,
            settlementFrequency: r.settlementFrequency ?? "WEEKLY",
            openingTime: r.openingTime ?? null,
            closingTime: r.closingTime ?? null,
            serviceRadiusKm: r.serviceRadiusKm ?? 8,
            missingLocation: !isValidCoordinate(Number(r.latitude), Number(r.longitude)),
            missingBranch: !r.tenantId || !r.branchId,
            effectiveCommissionPercent: commissionPercent,
            totalOrders: stat?.orders ?? 0,
            totalOrderValue: Math.round(stat?.value ?? 0),
            commissionPayout: Math.round(Math.max(0, stat?.merchandiseValue ?? 0) * commissionPercent / 100),
            owner: owner ? { id: String(r.ownerUserId), name: owner.name ?? "Unknown", email: owner.email ?? "", phone: owner.phone ?? null, username: owner.username ?? null } : null,
          };
        }),
      }),
    );
  } catch (e) {
    if (e instanceof Error && e.message === "INVALID_CUSTOMER_LOCATION") return res.status(400).json(fail("INVALID_LOCATION", "Provide valid customer latitude and longitude."));
    res.status(500).json(fail("RESTAURANTS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load restaurants"));
  }
});

const USERNAME_RE = /^[a-z0-9_.]{3,30}$/;

adminRouter.post("/restaurants", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const name = String(body.name ?? "").trim();
    const ownerName = String(body.ownerName ?? "").trim();
    const ownerEmail = String(body.ownerEmail ?? "").trim().toLowerCase();
    const ownerPhoneRaw = body.ownerPhone ? String(body.ownerPhone).trim() : "";
    const ownerPhoneNormalized = ownerPhoneRaw ? normalizePhoneNumber(ownerPhoneRaw) : null;
    const ownerPhone = ownerPhoneNormalized?.valid ? ownerPhoneNormalized.normalized : undefined;
    const ownerUsername = body.ownerUsername ? String(body.ownerUsername).trim().toLowerCase() : undefined;
    const initialPassword = String(body.initialPassword ?? "");
    const commissionPercent = body.commissionPercent !== undefined && body.commissionPercent !== null && body.commissionPercent !== "" ? Number(body.commissionPercent) : null;
    const address = String(body.address ?? "").trim();
    const area = String(body.area ?? "").trim();
    const tenantId = (req.user as any)?.tenantId ?? (req.user?.role === "SUPER_ADMIN" ? String(body.tenantId ?? "").trim().toLowerCase() : "");
    let branchId: string | null = null;
    if (tenantId) {
      const tenant: any = await Tenant.findOne({ tenantId }).lean();
      if (!tenant) return res.status(404).json(fail("TENANT_NOT_FOUND", "Franchise not found."));
      const plan: any = tenant.planId ? await SubscriptionPlan.findById(tenant.planId).lean() : null;
      if (plan?.maxVendors !== null && plan?.maxVendors !== undefined && await Restaurant.countDocuments({ tenantId }) >= plan.maxVendors) return res.status(409).json(fail("PLAN_VENDOR_LIMIT", "This subscription plan has reached its vendor limit."));
      const requestedBranch = String(body.branchId ?? "").trim();
      const branch: any = requestedBranch ? await Branch.findOne({ _id: requestedBranch, tenantId, status: "ACTIVE" }).lean() : null;
      const assigned = (req.user as any)?.assignedBranchIds?.map(String) ?? [];
      if (!branch || (req.user?.role === "BRANCH_ADMIN" && !assigned.includes(String(branch._id)))) return res.status(400).json(fail("BRANCH_REQUIRED", "Choose an active branch in your authorized franchise."));
      branchId = String(branch._id);
    }
    if (name.length < 2) return res.status(400).json(fail("INVALID_NAME", "Enter a business name."));
    if (!address) return res.status(400).json(fail("INVALID_ADDRESS", "Enter the vendor's address."));
    if (ownerName.length < 2) return res.status(400).json(fail("INVALID_OWNER_NAME", "Enter the owner's full name."));
    if (!EMAIL_RE.test(ownerEmail)) return res.status(400).json(fail("INVALID_OWNER_EMAIL", "Enter a valid owner email."));
    if (ownerPhoneRaw && !ownerPhone) return res.status(400).json(fail("INVALID_OWNER_PHONE", ownerPhoneNormalized && !ownerPhoneNormalized.valid ? ownerPhoneNormalized.error : "Enter a valid owner phone number."));
    if (ownerUsername && !USERNAME_RE.test(ownerUsername)) return res.status(400).json(fail("INVALID_USERNAME", "Username must be 3-30 lowercase letters, numbers, dots or underscores."));
    if (initialPassword.length < 8) return res.status(400).json(fail("WEAK_PASSWORD", "The initial password must be at least 8 characters."));
    if (commissionPercent !== null && (!Number.isFinite(commissionPercent) || commissionPercent < 0 || commissionPercent > 100)) return res.status(400).json(fail("INVALID_COMMISSION", "Commission rate must be between 0 and 100."));
    if (await User.exists({ email: ownerEmail })) return res.status(409).json(fail("EMAIL_TAKEN", "An account with this owner email already exists."));
    if (ownerUsername && (await User.exists({ username: ownerUsername }))) return res.status(409).json(fail("USERNAME_TAKEN", "This username is already in use."));
    if (ownerPhone && await User.exists({ phone: ownerPhone, phoneScope: "VENDOR" })) return res.status(409).json(fail("PHONE_TAKEN", "This phone number is already registered in the Vendor app."));

    const hasLatitude = body.latitude !== undefined && body.latitude !== "";
    const hasLongitude = body.longitude !== undefined && body.longitude !== "";
    if (hasLatitude !== hasLongitude) return res.status(400).json(fail("INVALID_LOCATION", "Provide both latitude and longitude."));
    let location: { latitude: number; longitude: number };
    let locationSource: "MANUAL" | "GEOCODED";
    let locationDetails: Awaited<ReturnType<typeof reverseGeocodeCoordinates>> = null;
    if (hasLatitude && hasLongitude) {
      const latitude = parseCoordinate(body.latitude);
      const longitude = parseCoordinate(body.longitude);
      if (latitude === null || longitude === null || !isValidCoordinate(latitude, longitude)) {
        return res.status(400).json(fail("INVALID_LOCATION", "Enter valid decimal latitude and longitude for the business location."));
      }
      location = { latitude, longitude };
      locationSource = "MANUAL";
      locationDetails = await reverseGeocodeCoordinates(latitude, longitude);
    } else {
      const locationQuery = [address, area].filter(Boolean).join(", ");
      location = await resolveVendorLocation(locationQuery);
      if (!isValidCoordinate(location.latitude, location.longitude)) {
        return res.status(400).json(fail("GEOCODE_FAILED", "Could not determine this vendor's location from the address. Include the city and pincode or provide exact coordinates."));
      }
      locationSource = "GEOCODED";
      locationDetails = await reverseGeocodeCoordinates(location.latitude, location.longitude);
    }

    const slugBase = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "vendor";
    let slug = slugBase;
    if (await Restaurant.exists({ slug })) slug = `${slugBase}-${Date.now().toString(36)}`;

    const restaurant = await Restaurant.create({
      slug,
      ...(tenantId ? { tenantId, branchId } : {}),
      name,
      imageUrl: body.imageUrl || null,
      area,
      address,
      latitude: location.latitude,
      longitude: location.longitude,
      locationSource,
      locationCapturedAt: new Date(),
      locationDetails,
      businessType: body.businessType ?? null,
      gst: body.gst ?? null,
      pan: body.pan ?? null,
      bankDetails: body.bankDetails ?? null,
      commissionPercent,
      settlementFrequency: ["PER_ORDER", "DAILY", "WEEKLY"].includes(String(body.settlementFrequency)) ? String(body.settlementFrequency) : "WEEKLY",
      openingTime: body.openingTime ?? null,
      closingTime: body.closingTime ?? null,
      serviceRadiusKm: Number(body.serviceRadiusKm) || 8,
      manualOrderAcceptance: body.manualOrderAcceptance !== false,
      isOpen: true,
      status: "ACTIVE",
    });

    let owner;
    try {
      owner = await User.create({
        email: ownerEmail,
        ...(ownerPhone ? { phone: ownerPhone } : {}),
        ...(ownerUsername ? { username: ownerUsername } : {}),
        name: ownerName,
        passwordHash: await hashPassword(initialPassword),
        role: "VENDOR_OWNER",
        status: "ACTIVE",
        ...(tenantId ? { tenantId, branchId } : {}),
        vendorId: restaurant._id,
        vendorPermissions: [...VENDOR_PERMISSIONS],
      });
      restaurant.ownerUserId = owner._id as unknown as typeof restaurant.ownerUserId;
      await restaurant.save();
    } catch (error) {
      await Restaurant.deleteOne({ _id: restaurant._id });
      throw error;
    }

    await audit(req, "vendor.create", "restaurant", String(restaurant._id), null, { name, ownerId: String(owner._id), ownerEmail });
    void sendWelcomeEmail(
      ownerEmail,
      ownerName,
      `Your Goocart Vendor account for <strong>${name}</strong> is ready.<br/><br/>` +
        `Vendor ID: <strong>${restaurant._id}</strong><br/>` +
        (ownerUsername ? `Username: <strong>${ownerUsername}</strong><br/>` : "") +
        `Login email: <strong>${ownerEmail}</strong><br/>` +
        `Temporary password: <strong>${initialPassword}</strong><br/><br/>` +
        `Sign in from the Goocart Vendor app and change your password after your first login.`,
    );
    res.json(ok({ restaurant: toRestaurantDTO(restaurant.toObject()), owner: { id: String(owner._id), name: ownerName, email: ownerEmail, username: ownerUsername ?? null } }, "Vendor and owner login created"));
  } catch (e) {
    res.status(500).json(fail("VENDOR_CREATE_FAILED", e instanceof Error ? e.message : "Could not create vendor"));
  }
});

const EDITABLE_RESTAURANT_FIELDS = ["name", "imageUrl", "area", "address", "businessType", "gst", "pan", "bankDetails", "cuisines", "deliveryTimeMin", "deliveryTimeMax", "priceForOne", "priceForTwo", "vegOnly", "isOpen", "commissionPercent", "settlementFrequency", "openingTime", "closingTime", "serviceRadiusKm", "autoAcceptanceMode", "temporaryBusyMode", "maxSimultaneousOrders", "averagePreparationMinutes", "maximumQueue", "branchId"];

adminRouter.patch("/restaurants/:id", async (req: AuthedRequest, res) => {
  try {
    const restaurant = await Restaurant.findById(req.params.id);
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));
    if (req.body?.branchId !== undefined && String(req.body.branchId) !== String(restaurant.branchId ?? "")) {
      const branch: any = await Branch.findOne({ _id: req.body.branchId, tenantId: restaurant.tenantId, status: "ACTIVE" }).lean();
      const assigned = (req.user as any)?.assignedBranchIds?.map(String) ?? [];
      if (!branch || (req.user?.role === "BRANCH_ADMIN" && !assigned.includes(String(branch._id)))) return res.status(400).json(fail("INVALID_BRANCH", "Choose an active branch in your authorized franchise."));
      restaurant.branchId = branch._id;
    }

    if (req.body?.commissionPercent !== undefined && req.body.commissionPercent !== null) {
      const commissionPercent = Number(req.body.commissionPercent);
      if (!Number.isFinite(commissionPercent) || commissionPercent < 0 || commissionPercent > 100) return res.status(400).json(fail("INVALID_COMMISSION", "Commission rate must be between 0 and 100."));
    }
    if (req.body?.settlementFrequency !== undefined && !["PER_ORDER", "DAILY", "WEEKLY"].includes(String(req.body.settlementFrequency))) {
      return res.status(400).json(fail("INVALID_SETTLEMENT_FREQUENCY", "Settlement frequency must be per order, daily, or weekly."));
    }
    for (const field of ["deliveryTimeMin", "deliveryTimeMax", "priceForOne", "priceForTwo", "serviceRadiusKm", "maxSimultaneousOrders", "averagePreparationMinutes", "maximumQueue"]) {
      if (req.body?.[field] === undefined || req.body[field] === null || req.body[field] === "") continue;
      const value = Number(req.body[field]);
      const min = field === "serviceRadiusKm" ? 0.1 : 0;
      const max = field === "serviceRadiusKm" ? 500 : field === "deliveryTimeMin" || field === "deliveryTimeMax" || field === "averagePreparationMinutes" ? 1440 : 100000;
      if (!Number.isFinite(value) || value < min || value > max) return res.status(400).json(fail("INVALID_VENDOR_SETTING", `${field} must be between ${min} and ${max}.`));
    }
    const nextDeliveryMin = req.body?.deliveryTimeMin === undefined ? restaurant.deliveryTimeMin : req.body.deliveryTimeMin === null || req.body.deliveryTimeMin === "" ? null : Number(req.body.deliveryTimeMin);
    const nextDeliveryMax = req.body?.deliveryTimeMax === undefined ? restaurant.deliveryTimeMax : req.body.deliveryTimeMax === null || req.body.deliveryTimeMax === "" ? null : Number(req.body.deliveryTimeMax);
    if (nextDeliveryMin !== null && nextDeliveryMin !== undefined && nextDeliveryMax !== null && nextDeliveryMax !== undefined && nextDeliveryMin > nextDeliveryMax) {
      return res.status(400).json(fail("INVALID_DELIVERY_TIME", "Minimum preparation time cannot exceed maximum time."));
    }
    if (req.body?.vegOnly !== undefined && typeof req.body.vegOnly !== "boolean") return res.status(400).json(fail("INVALID_VENDOR_SETTING", "vegOnly must be true or false."));
    if (req.body?.isOpen !== undefined && typeof req.body.isOpen !== "boolean") return res.status(400).json(fail("INVALID_VENDOR_SETTING", "isOpen must be true or false."));
    if (req.body?.cuisines !== undefined && (!Array.isArray(req.body.cuisines) || req.body.cuisines.some((value: unknown) => typeof value !== "string"))) return res.status(400).json(fail("INVALID_CUISINES", "Cuisines must be a list of names."));
    if (req.body?.bankDetails !== undefined && req.body.bankDetails !== null && (typeof req.body.bankDetails !== "object" || Array.isArray(req.body.bankDetails))) return res.status(400).json(fail("INVALID_BANK_DETAILS", "Bank details must be an object."));

    const hasLatitude = req.body?.latitude !== undefined;
    const hasLongitude = req.body?.longitude !== undefined;
    if (hasLatitude !== hasLongitude) return res.status(400).json(fail("INVALID_LOCATION", "Provide both latitude and longitude."));
    let newLocation: { latitude: number; longitude: number } | null = null;
    let newLocationSource: "MANUAL" | "GEOCODED" | null = null;
    let newLocationDetails: Awaited<ReturnType<typeof reverseGeocodeCoordinates>> = null;
    if (hasLatitude && hasLongitude) {
      const latitude = parseCoordinate(req.body.latitude);
      const longitude = parseCoordinate(req.body.longitude);
      if (latitude === null || longitude === null || !isValidCoordinate(latitude, longitude)) {
        return res.status(400).json(fail("INVALID_LOCATION", "Enter valid decimal latitude and longitude for the business location."));
      }
      newLocation = { latitude, longitude };
      newLocationSource = "MANUAL";
      newLocationDetails = await reverseGeocodeCoordinates(latitude, longitude);
    } else if (req.body?.address !== undefined || req.body?.area !== undefined) {
      const address = req.body?.address !== undefined ? String(req.body.address).trim() : restaurant.address;
      const area = req.body?.area !== undefined ? String(req.body.area).trim() : restaurant.area;
      if (!address) return res.status(400).json(fail("INVALID_ADDRESS", "Enter the vendor's address."));
      const locationQuery = [address, area].filter(Boolean).join(", ");
      newLocation = await resolveVendorLocation(locationQuery);
      if (!isValidCoordinate(newLocation.latitude, newLocation.longitude)) {
        return res.status(400).json(fail("GEOCODE_FAILED", "Could not determine this vendor's location from the address. Include the city and pincode."));
      }
      newLocationSource = "GEOCODED";
      newLocationDetails = await reverseGeocodeCoordinates(newLocation.latitude, newLocation.longitude);
    }

    const before = restaurant.toObject();
    for (const field of EDITABLE_RESTAURANT_FIELDS) {
      if (req.body?.[field] !== undefined) (restaurant as any)[field] = req.body[field];
    }
    if (newLocation) {
      restaurant.latitude = newLocation.latitude;
      restaurant.longitude = newLocation.longitude;
      restaurant.locationSource = newLocationSource!;
      restaurant.locationCapturedAt = new Date();
      restaurant.locationDetails = newLocationDetails;
    }
    await restaurant.save();
    await audit(req, "vendor.edit", "restaurant", req.params.id, before, restaurant.toObject());
    res.json(ok({ restaurant: toRestaurantDTO(restaurant.toObject()) }, "Vendor updated"));
  } catch (e) {
    res.status(500).json(fail("VENDOR_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update vendor"));
  }
});

adminRouter.patch("/restaurants/:id/status", async (req: AuthedRequest, res) => {
  try {
    const status = String(req.body?.status ?? "");
    if (!["ACTIVE", "SUSPENDED", "DISABLED"].includes(status)) return res.status(400).json(fail("INVALID_STATUS", "Status must be ACTIVE, SUSPENDED or DISABLED."));

    const restaurant = await Restaurant.findByIdAndUpdate(req.params.id, { $set: { status, isOpen: status === "ACTIVE" } }, { new: true });
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));

    await audit(req, "vendor.status", "restaurant", req.params.id, {}, { status });
    res.json(ok({ restaurant: toRestaurantDTO(restaurant.toObject()) }, "Vendor status updated"));
  } catch (e) {
    res.status(500).json(fail("VENDOR_STATUS_FAILED", e instanceof Error ? e.message : "Could not update vendor status"));
  }
});

adminRouter.patch("/restaurants/:id/manual-acceptance", async (req: AuthedRequest, res) => {
  try {
    const manualOrderAcceptance = Boolean(req.body?.manualOrderAcceptance);
    const restaurant = await Restaurant.findByIdAndUpdate(req.params.id, { $set: { manualOrderAcceptance, autoAcceptanceMode: manualOrderAcceptance ? "MANUAL" : "AUTOMATIC" } }, { new: true });
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));

    await audit(req, "vendor.manual_acceptance", "restaurant", req.params.id, {}, { manualOrderAcceptance });
    res.json(ok({ restaurant: toRestaurantDTO(restaurant.toObject()) }, manualOrderAcceptance ? "Manual acceptance enabled" : "Manual acceptance disabled — orders will auto-accept"));
  } catch (e) {
    res.status(500).json(fail("VENDOR_SETTING_FAILED", e instanceof Error ? e.message : "Could not update this vendor's setting"));
  }
});

adminRouter.patch("/restaurants/:id/automation", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const patch: Record<string, unknown> = {};
    if (body.autoAcceptanceMode !== undefined) {
      const mode = String(body.autoAcceptanceMode);
      if (!["MANUAL", "AUTOMATIC", "SMART_AUTOMATIC"].includes(mode)) return res.status(400).json(fail("INVALID_MODE", "Mode must be MANUAL, AUTOMATIC or SMART_AUTOMATIC."));
      patch.autoAcceptanceMode = mode;
      patch.manualOrderAcceptance = mode === "MANUAL";
    }
    for (const field of ["maxSimultaneousOrders", "averagePreparationMinutes", "maximumQueue"]) {
      if (body[field] === undefined) continue;
      const value = Number(body[field]);
      if (!Number.isFinite(value) || value < 1) return res.status(400).json(fail("INVALID_VALUE", `${field} must be greater than 0.`));
      patch[field] = Math.round(value);
    }
    if (body.temporaryBusyMode !== undefined) patch.temporaryBusyMode = Boolean(body.temporaryBusyMode);
    if (!Object.keys(patch).length) return res.status(400).json(fail("NO_CHANGES", "Send at least one automation setting."));

    const before = await Restaurant.findById(req.params.id).lean();
    const restaurant = await Restaurant.findByIdAndUpdate(req.params.id, { $set: patch }, { new: true });
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));

    await audit(req, "vendor.automation", "restaurant", req.params.id, before, patch);
    res.json(ok({ restaurant: toRestaurantDTO(restaurant.toObject()) }, "Vendor automation updated"));
  } catch (e) {
    res.status(500).json(fail("VENDOR_AUTOMATION_FAILED", e instanceof Error ? e.message : "Could not update automation settings"));
  }
});

adminRouter.delete("/restaurants/:id", async (req: AuthedRequest, res) => {
  try {
    // A vendor with any order history is preserved (disabled instead of
    // deleted) so past orders keep a valid reference; only a genuinely
    // history-free vendor can be hard-deleted.
    const hasOrders = await Order.exists({ restaurantId: req.params.id });
    if (hasOrders) {
      const restaurant = await Restaurant.findByIdAndUpdate(req.params.id, { $set: { status: "DISABLED", isOpen: false } }, { new: true });
      if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));
      await audit(req, "vendor.disable", "restaurant", req.params.id, {}, { status: "DISABLED" });
      return res.json(ok({ deleted: false, disabled: true }, "This vendor has order history, so it was disabled rather than deleted."));
    }

    const restaurant = await Restaurant.findByIdAndDelete(req.params.id);
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));
    await recordCatalogDeletion({ tenantId: restaurant.tenantId, branchId: restaurant.branchId, service: "Food", collection: "restaurants", recordId: restaurant._id });
    await audit(req, "vendor.delete", "restaurant", req.params.id, restaurant.toObject(), null);
    res.json(ok({ deleted: true }, "Vendor deleted"));
  } catch (e) {
    res.status(500).json(fail("VENDOR_DELETE_FAILED", e instanceof Error ? e.message : "Could not delete vendor"));
  }
});

// Legacy: assign a lone owner via ownerUserId (kept for compatibility with
// the current admin UI's dropdown). New vendor users should be created via
// POST /restaurants/:id/users instead, which also sets vendorId + permissions.
adminRouter.get("/vendors", async (_req, res) => {
  try {
    const vendors = await User.find({ role: { $in: VENDOR_ROLES } }, { name: 1, email: 1, role: 1, status: 1 }).sort({ name: 1 }).lean();
    res.json(ok({ vendors: vendors.map((v: any) => ({ id: String(v._id), name: v.name, email: v.email, role: v.role, status: v.status })) }));
  } catch (e) {
    res.status(500).json(fail("VENDORS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load vendor accounts"));
  }
});

adminRouter.patch("/restaurants/:id/owner", async (req: AuthedRequest, res) => {
  try {
    const restaurant = await Restaurant.findById(req.params.id);
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));

    const userId = req.body?.userId;
    if (userId === null) {
      restaurant.ownerUserId = null as unknown as typeof restaurant.ownerUserId;
      await restaurant.save();
      return res.json(ok({ restaurant: toRestaurantDTO(restaurant.toObject()) }, "Owner removed"));
    }

    const vendor = await User.findById(userId).lean();
    if (!vendor) return res.status(404).json(fail("VENDOR_NOT_FOUND", "That user does not exist"));
    if (!VENDOR_ROLES.includes((vendor as any).role)) {
      return res.status(400).json(fail("NOT_A_VENDOR", "That account is not a vendor owner or manager"));
    }

    restaurant.ownerUserId = vendor._id as unknown as typeof restaurant.ownerUserId;
    await restaurant.save();
    await User.updateOne({ _id: vendor._id }, { $set: { vendorId: restaurant._id } });
    res.json(ok({ restaurant: toRestaurantDTO(restaurant.toObject()) }, "Owner assigned"));
  } catch (e) {
    res.status(500).json(fail("OWNER_ASSIGN_FAILED", e instanceof Error ? e.message : "Could not assign owner"));
  }
});

// --- Vendor App users (spec sections 11, 14, 18) ----------------------------
// One restaurant, many mobile-app logins. Every one of them is scoped by
// vendorId so a query for "my restaurant's orders" (see vendor.ts / orders.ts)
// can never accidentally return another vendor's rows.

adminRouter.get("/restaurants/:id/users", async (req, res) => {
  try {
    const restaurant = await Restaurant.findById(req.params.id, { ownerUserId: 1 }).lean();
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));

    const users = await User.find({ vendorId: req.params.id }, { name: 1, email: 1, phone: 1, username: 1, role: 1, status: 1, staffTitle: 1, vendorPermissions: 1, createdAt: 1 }).sort({ createdAt: 1 }).lean();
    res.json(
      ok({
        users: users.map((u: any) => ({
          id: String(u._id),
          name: u.name,
          email: u.email,
          phone: u.phone ?? null,
          username: u.username ?? null,
          role: u.role,
          status: u.status,
          staffTitle: u.staffTitle,
          isPrimaryOwner: String(u._id) === String(restaurant.ownerUserId ?? ""),
          permissions: u.role === "VENDOR_OWNER" ? [...VENDOR_PERMISSIONS] : u.vendorPermissions ?? [],
          createdAt: u.createdAt,
        })),
      }),
    );
  } catch (e) {
    res.status(500).json(fail("VENDOR_USERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load vendor users"));
  }
});

adminRouter.post("/restaurants/:id/users", async (req: AuthedRequest, res) => {
  try {
    const restaurant = await Restaurant.findById(req.params.id);
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));

    const body = req.body ?? {};
    const email = String(body.email ?? "").trim().toLowerCase();
    const phoneRaw = body.phone ? String(body.phone).trim() : "";
    const phoneNormalized = phoneRaw ? normalizePhoneNumber(phoneRaw) : null;
    const phone = phoneNormalized?.valid ? phoneNormalized.normalized : undefined;
    const name = String(body.name ?? "").trim();
    const role = String(body.role ?? "VENDOR_STAFF");
    const initialPassword = String(body.initialPassword ?? "");
    const permissions = Array.isArray(body.permissions) ? body.permissions.filter((p: unknown) => VENDOR_PERMISSIONS.includes(p as any)) : [];

    if (!EMAIL_RE.test(email)) return res.status(400).json(fail("INVALID_EMAIL", "Enter a valid email address."));
    if (phoneRaw && !phone) return res.status(400).json(fail("INVALID_PHONE", phoneNormalized && !phoneNormalized.valid ? phoneNormalized.error : "Enter a valid phone number."));
    if (name.length < 2) return res.status(400).json(fail("INVALID_NAME", "Enter a full name."));
    if (!VENDOR_ROLES.includes(role)) return res.status(400).json(fail("INVALID_ROLE", "Role must be VENDOR_OWNER, VENDOR_MANAGER or VENDOR_STAFF."));
    if (initialPassword.length < 8) return res.status(400).json(fail("WEAK_PASSWORD", "The initial password must be at least 8 characters."));
    if (await User.exists({ email })) return res.status(409).json(fail("EMAIL_TAKEN", "An account with this email already exists."));
    if (phone && await User.exists({ phone, phoneScope: "VENDOR" })) return res.status(409).json(fail("PHONE_TAKEN", "This phone number is already registered in the Vendor app."));

    const user = await User.create({
      email,
      ...(phone ? { phone } : {}),
      name,
      passwordHash: await hashPassword(initialPassword),
      role,
      status: "ACTIVE",
      vendorId: restaurant._id,
      tenantId: restaurant.tenantId ?? null,
      branchId: restaurant.branchId ?? null,
      assignedBranchIds: restaurant.branchId ? [restaurant.branchId] : [],
      staffTitle: body.staffTitle ?? null,
      vendorPermissions: permissions,
    });

    if (role === "VENDOR_OWNER" && !restaurant.ownerUserId) {
      restaurant.ownerUserId = user._id as unknown as typeof restaurant.ownerUserId;
      await restaurant.save();
    }

    await audit(req, "vendor_user.create", "user", String(user._id), null, { restaurantId: String(restaurant._id), role, permissions });
    void sendWelcomeEmail(email, name, `Your Vendor app login is ready. Use <strong>${email}</strong> with the password created by your administrator, or request an email OTP.`);
    res.json(ok({ user: { id: String(user._id), name, email, role, permissions } }, "Vendor user created"));
  } catch (e) {
    res.status(500).json(fail("VENDOR_USER_CREATE_FAILED", e instanceof Error ? e.message : "Could not create vendor user"));
  }
});

adminRouter.patch("/restaurants/:id/users/:userId", async (req: AuthedRequest, res) => {
  try {
    const user = await User.findOne({ _id: req.params.userId, vendorId: req.params.id });
    if (!user) return res.status(404).json(fail("VENDOR_USER_NOT_FOUND", "Vendor user not found"));

    const body = req.body ?? {};
    const before = { name: user.name, email: user.email, phone: user.phone, username: user.username, status: user.status, vendorPermissions: user.vendorPermissions, staffTitle: user.staffTitle, role: user.role };
    const contactChanges: Record<string, unknown> = {};

    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (name.length < 2) return res.status(400).json(fail("INVALID_NAME", "Enter a full name."));
      user.name = name;
      contactChanges.name = name;
    }
    if (body.email !== undefined) {
      const email = String(body.email ?? "").trim().toLowerCase();
      if (!EMAIL_RE.test(email)) return res.status(400).json(fail("INVALID_EMAIL", "Enter a valid email address."));
      if (await User.exists({ email, _id: { $ne: user._id } })) return res.status(409).json(fail("EMAIL_TAKEN", "An account with this email already exists."));
      user.email = email;
      contactChanges.email = email;
    }
    if (body.phone !== undefined) {
      const phoneRaw = String(body.phone ?? "").trim();
      if (!phoneRaw) { user.phone = undefined; contactChanges.phone = null; }
      else {
        const normalized = normalizePhoneNumber(phoneRaw);
        if (!normalized.valid) return res.status(400).json(fail("INVALID_PHONE", normalized.error ?? "Enter a valid phone number."));
        if (await User.exists({ phone: normalized.normalized, phoneScope: "VENDOR", _id: { $ne: user._id } })) return res.status(409).json(fail("PHONE_TAKEN", "This phone number is already registered in the Vendor app."));
        user.phone = normalized.normalized;
        contactChanges.phone = normalized.normalized;
      }
    }
    if (body.username !== undefined) {
      const username = String(body.username ?? "").trim().toLowerCase();
      if (username && !USERNAME_RE.test(username)) return res.status(400).json(fail("INVALID_USERNAME", "Username must be 3-30 lowercase letters, numbers, dots or underscores."));
      if (username && await User.exists({ username, _id: { $ne: user._id } })) return res.status(409).json(fail("USERNAME_TAKEN", "This username is already in use."));
      user.username = username || undefined;
      contactChanges.username = username || null;
    }
    if (body.staffTitle !== undefined) user.staffTitle = body.staffTitle;
    if (Array.isArray(body.permissions)) user.vendorPermissions = body.permissions.filter((p: unknown) => VENDOR_PERMISSIONS.includes(p as any));
    if (body.role !== undefined && VENDOR_ROLES.includes(body.role)) user.role = body.role;
    if (body.status !== undefined && ["ACTIVE", "SUSPENDED", "DISABLED"].includes(body.status)) user.status = body.status;

    await user.save();
    await audit(req, "vendor_user.edit", "user", req.params.userId, before, { ...contactChanges, status: user.status, vendorPermissions: user.vendorPermissions, staffTitle: user.staffTitle, role: user.role });
    res.json(ok({ user: { id: String(user._id), name: user.name, email: user.email, phone: user.phone ?? null, username: user.username ?? null, status: user.status, role: user.role, permissions: user.vendorPermissions, staffTitle: user.staffTitle } }, "Vendor user updated"));
  } catch (e) {
    res.status(500).json(fail("VENDOR_USER_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update vendor user"));
  }
});

adminRouter.post("/restaurants/:id/users/:userId/reset-access", async (req: AuthedRequest, res) => {
  try {
    const user = await User.findOne({ _id: req.params.userId, vendorId: req.params.id });
    if (!user) return res.status(404).json(fail("VENDOR_USER_NOT_FOUND", "Vendor user not found"));

    const password = String(req.body?.password ?? "");
    if (password && password.length < 8) return res.status(400).json(fail("WEAK_PASSWORD", "The new password must be at least 8 characters."));
    if (password) {
      user.passwordHash = await hashPassword(password);
      await user.save();
    }

    // Every device this login is currently signed into is forced out; they
    // sign back in with a fresh OTP.
    const result = await Session.updateMany({ userId: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    await audit(req, "vendor_user.reset_access", "user", req.params.userId, {}, { sessionsRevoked: result.modifiedCount });
    res.json(ok({ sessionsRevoked: result.modifiedCount, passwordChanged: Boolean(password) }, password ? "Password changed and existing sessions signed out" : "Login access reset — they'll need to sign in again"));
  } catch (e) {
    res.status(500).json(fail("RESET_FAILED", e instanceof Error ? e.message : "Could not reset login access"));
  }
});

adminRouter.delete("/restaurants/:id/users/:userId", async (req: AuthedRequest, res) => {
  try {
    const restaurant = await Restaurant.findById(req.params.id, { ownerUserId: 1 });
    if (restaurant && String(restaurant.ownerUserId ?? "") === req.params.userId) {
      return res.status(409).json(fail("CANNOT_DELETE_OWNER", "Assign a different owner before removing this user."));
    }
    const user = await User.findOneAndDelete({ _id: req.params.userId, vendorId: req.params.id });
    if (!user) return res.status(404).json(fail("VENDOR_USER_NOT_FOUND", "Vendor user not found"));

    await Session.updateMany({ userId: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    await audit(req, "vendor_user.delete", "user", req.params.userId, { name: user.name, email: user.email }, null);
    res.json(ok({ deleted: true }, "Vendor user removed"));
  } catch (e) {
    res.status(500).json(fail("VENDOR_USER_DELETE_FAILED", e instanceof Error ? e.message : "Could not remove vendor user"));
  }
});

adminRouter.get("/vendor-permissions", (_req, res) => res.json(ok({ permissions: VENDOR_PERMISSIONS })));

// --- Delivery Partners (spec sections 23-24) --------------------------------

adminRouter.get("/partners", async (req, res) => {
  try {
    const q = String(req.query.q ?? "").trim();
    const filter: Record<string, unknown> = { role: "DELIVERY_PARTNER" };
    if (q) filter.$or = [{ name: { $regex: escapeRegex(q), $options: "i" } }, { email: { $regex: escapeRegex(q), $options: "i" } }, { phone: { $regex: escapeRegex(q), $options: "i" } }];

    const partners = await User.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    const [ratingSummaries, automation, workloads] = await Promise.all([
      getPartnerRatingSummaries(partners.map((p: any) => p._id)),
      getAutomationSettings(),
      Promise.all(partners.map((partner: any) => getPartnerWorkload(partner._id))),
    ]);
    res.json(ok({ partners: partners.map((partner: any, index: number) => partnerDTO(partner, ratingSummaries.get(String(partner._id)), workloads[index], automation.dispatch.maxConcurrentFoodOrders)) }));
  } catch (e) {
    res.status(500).json(fail("PARTNERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load delivery partners"));
  }
});

// Read-only report for partner records created before explicit service grants
// were available. This endpoint intentionally does not rewrite legacy accounts.
adminRouter.get("/partners/eligibility-report", async (_req, res) => {
  try {
    const partners = await User.find({ role: "DELIVERY_PARTNER" }, { name: 1, email: 1, tenantId: 1, branchId: 1, assignedBranchIds: 1, partnerAllowedServices: 1, vehicleType: 1, status: 1, partnerApprovalStatus: 1, currentLatitude: 1, currentLongitude: 1 }).limit(2000).lean();
    const tenantIds = [...new Set(partners.map((p: any) => p.tenantId).filter(Boolean))];
    const tenants = await Tenant.find({ tenantId: { $in: tenantIds } }, { tenantId: 1, services: 1 }).lean();
    const servicesByTenant = new Map(tenants.map((t: any) => [String(t.tenantId), Array.isArray(t.services) ? t.services.map((s: string) => s.toUpperCase()) : []]));
    const entries = partners.map((p: any) => {
      const explicit = Array.isArray(p.partnerAllowedServices);
      const grants = explicit ? p.partnerAllowedServices.map((s: string) => String(s).toUpperCase()) : null;
      const tenantServices = servicesByTenant.get(String(p.tenantId)) ?? [];
      return {
        partnerId: String(p._id), name: p.name, email: p.email, tenantId: p.tenantId ?? null,
        branchId: p.branchId ? String(p.branchId) : null,
        assignedBranchIds: Array.isArray(p.assignedBranchIds) ? p.assignedBranchIds.map(String) : [],
        grantMode: explicit ? "EXPLICIT" : "LEGACY_DEFAULT",
        partnerAllowedServices: grants,
        unavailableTenantServices: grants ? grants.filter((service: string) => tenantServices.length > 0 && !tenantServices.includes(service)) : [],
        missingBranch: !p.tenantId || !p.branchId,
        missingLocation: !isValidCoordinate(Number(p.currentLatitude), Number(p.currentLongitude)),
        missingVehicle: !p.vehicleType,
        accountStatus: p.status,
        approvalStatus: p.partnerApprovalStatus,
      };
    });
    res.json(ok({ total: entries.length, explicit: entries.filter((p) => p.grantMode === "EXPLICIT").length, legacy: entries.filter((p) => p.grantMode === "LEGACY_DEFAULT").length, needsReview: entries.filter((p) => p.missingBranch || p.missingLocation || p.missingVehicle || p.unavailableTenantServices.length > 0).length, partners: entries }));
  } catch (e) {
    res.status(500).json(fail("PARTNER_ELIGIBILITY_UNAVAILABLE", e instanceof Error ? e.message : "Unable to inspect partner eligibility"));
  }
});

function partnerDTO(u: any, rating?: { rating: number; ratingCount: number }, workload?: { foodOrders: number; parcels: number; rides: number }, maxFoodOrders = 3) {
  return {
    id: String(u._id),
    tenantId: u.tenantId ?? null,
    branchId: u.branchId ? String(u.branchId) : null,
    assignedBranchIds: Array.isArray(u.assignedBranchIds) ? u.assignedBranchIds.map(String) : [],
    name: u.name,
    email: u.email,
    phone: u.phone ?? null,
    photoUrl: documentImageUrl({ ...u, imageUrl: u.photoUrl ?? u.imageUrl }),
    vehicleType: u.vehicleType,
    vehicleNumber: u.vehicleNumber,
    licenceNumber: u.licenceNumber,
    rcNumber: u.rcNumber,
    aadhaarNumber: u.aadhaarNumber ?? null,
    panNumber: u.panNumber ?? null,
    bankDetails: u.bankDetails ?? null,
    status: u.status,
    partnerApprovalStatus: u.partnerApprovalStatus,
    partnerAllowedServices: Array.isArray(u.partnerAllowedServices) ? u.partnerAllowedServices : null,
    partnerOnline: u.partnerOnline,
    partnerBusy: workload ? workload.foodOrders + workload.parcels + workload.rides > 0 : Boolean(u.partnerBusy),
    workload: workload ?? null,
    capacity: workload ? {
      maxFoodOrders,
      foodOrdersRemaining: Math.max(0, maxFoodOrders - workload.foodOrders),
      canAcceptFood: hasPartnerCapacity(workload, "FOOD", maxFoodOrders),
      canAcceptParcel: hasPartnerCapacity(workload, "PARCEL", maxFoodOrders),
      canAcceptRide: hasPartnerCapacity(workload, "RIDE", maxFoodOrders),
    } : null,
    partnerRating: rating?.rating ?? 0,
    partnerRatingCount: rating?.ratingCount ?? 0,
    partnerCompletedDeliveries: u.partnerCompletedDeliveries ?? 0,
    deliveryPayoutPercent: u.deliveryPayoutPercent ?? 90,
    settlementFrequency: u.settlementFrequency ?? "WEEKLY",
    currentLatitude: u.currentLatitude,
    currentLongitude: u.currentLongitude,
    locationUpdatedAt: u.locationUpdatedAt,
    missingLocation: !isValidCoordinate(Number(u.currentLatitude), Number(u.currentLongitude)),
    missingBranch: !u.tenantId || !u.branchId,
    createdAt: u.createdAt,
  };
}

async function partnerDTOWithLiveRating(u: any) {
  const [rating, workload, automation] = await Promise.all([getPartnerRatingSummaries([u._id]), getPartnerWorkload(u._id), getAutomationSettings()]);
  return partnerDTO(u, rating.get(String(u._id)), workload, automation.dispatch.maxConcurrentFoodOrders);
}

const AADHAAR_RE = /^[0-9]{12}$/;
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const PARTNER_SERVICES = ["FOOD", "GROCERY", "VEGETABLES", "MEAT", "BIKE_TAXI", "PARCEL"] as const;
function validPartnerServices(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const services = [...new Set(value.map((item) => String(item).trim().toUpperCase()))];
  return services.every((item) => (PARTNER_SERVICES as readonly string[]).includes(item)) ? services : null;
}

adminRouter.post("/partners", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const email = String(body.email ?? "").trim().toLowerCase();
    const phoneRaw = body.phone ? String(body.phone).trim() : "";
    const phoneNormalized = phoneRaw ? normalizePhoneNumber(phoneRaw) : null;
    const phone = phoneNormalized?.valid ? phoneNormalized.normalized : undefined;
    const name = String(body.name ?? "").trim();
    const initialPassword = String(body.initialPassword ?? "");
    const aadhaarNumber = body.aadhaarNumber ? String(body.aadhaarNumber).trim() : undefined;
    const panNumber = body.panNumber ? String(body.panNumber).trim().toUpperCase() : undefined;
    const tenantId = (req.user as any)?.tenantId ?? (req.user?.role === "SUPER_ADMIN" ? String(body.tenantId ?? "").trim().toLowerCase() : "");
    let branchId: any = null;
    if (tenantId) {
      const requestedBranch = String(body.branchId ?? "").trim();
      const branch: any = requestedBranch ? await Branch.findOne({ _id: requestedBranch, tenantId, status: "ACTIVE" }).lean() : null;
      const assigned = (req.user as any)?.assignedBranchIds?.map(String) ?? [];
      if (!branch || (req.user?.role === "BRANCH_ADMIN" && !assigned.includes(String(branch._id)))) return res.status(400).json(fail("BRANCH_REQUIRED", "Choose an active branch in your authorized franchise."));
      branchId = branch._id;
    }

    if (!EMAIL_RE.test(email)) return res.status(400).json(fail("INVALID_EMAIL", "Enter a valid email address."));
    if (phoneRaw && !phone) return res.status(400).json(fail("INVALID_PHONE", phoneNormalized && !phoneNormalized.valid ? phoneNormalized.error : "Enter a valid phone number."));
    if (name.length < 2) return res.status(400).json(fail("INVALID_NAME", "Enter a full name."));
    const deliveryPayoutPercent = body.deliveryPayoutPercent === undefined || body.deliveryPayoutPercent === null ? 90 : Number(body.deliveryPayoutPercent);
    const settlementFrequency = String(body.settlementFrequency ?? "WEEKLY");
    const partnerAllowedServices = body.partnerAllowedServices === undefined ? [...PARTNER_SERVICES] : validPartnerServices(body.partnerAllowedServices);
    if (!partnerAllowedServices) return res.status(400).json(fail("INVALID_PARTNER_SERVICES", "Select at least one supported partner service."));
    if (!Number.isFinite(deliveryPayoutPercent) || deliveryPayoutPercent < 0 || deliveryPayoutPercent > 100) return res.status(400).json(fail("INVALID_PAYOUT_PERCENT", "Partner delivery share must be between 0 and 100 percent."));
    if (!["PER_ORDER", "DAILY", "WEEKLY"].includes(settlementFrequency)) return res.status(400).json(fail("INVALID_SETTLEMENT_FREQUENCY", "Choose per-order, daily, or weekly settlement."));
    if (initialPassword.length < 8) return res.status(400).json(fail("WEAK_PASSWORD", "The initial password must be at least 8 characters."));
    if (!aadhaarNumber || !AADHAAR_RE.test(aadhaarNumber)) return res.status(400).json(fail("INVALID_AADHAAR", "Enter a valid 12-digit Aadhaar number."));
    if (panNumber && !PAN_RE.test(panNumber)) return res.status(400).json(fail("INVALID_PAN", "Enter a valid PAN (e.g. ABCDE1234F)."));
    if (await User.exists({ email })) return res.status(409).json(fail("EMAIL_TAKEN", "An account with this email already exists."));
    if (phone && await User.exists({ phone, phoneScope: "PARTNER" })) return res.status(409).json(fail("PHONE_TAKEN", "This mobile number is already registered to a delivery partner."));

    const partner = await User.create({
      email,
      ...(phone ? { phone } : {}),
      name,
      passwordHash: await hashPassword(initialPassword),
      role: "DELIVERY_PARTNER",
      status: "ACTIVE",
      ...(tenantId ? { tenantId, branchId, assignedBranchIds: [branchId] } : {}),
      vehicleType: body.vehicleType ?? null,
      vehicleNumber: body.vehicleNumber ?? null,
      licenceNumber: body.licenceNumber ?? null,
      rcNumber: body.rcNumber ?? null,
      aadhaarNumber,
      panNumber: panNumber ?? null,
      bankDetails: body.bankDetails ?? null,
      photoUrl: body.photoUrl ?? null,
      // Admin may complete verification during creation, or leave the
      // account pending for a separate document-check step.
      partnerApprovalStatus: body.approveNow === true ? "APPROVED" : "PENDING",
      partnerAllowedServices,
      deliveryPayoutPercent,
      settlementFrequency,
    });

    await audit(req, "partner.create", "user", String(partner._id), null, { name, email });
    void sendWelcomeEmail(
      email,
      name,
      `Your Goocart Delivery Partner account is ready.<br/><br/>` +
        `Partner ID: <strong>${partner._id}</strong><br/>` +
        `Login email: <strong>${email}</strong><br/>` +
        `Temporary password: <strong>${initialPassword}</strong><br/><br/>` +
        `Sign in from the Goocart Partner app and change your password after your first login. You can go online for deliveries once an admin approves your account.`,
    );
    res.json(ok({ partner: await partnerDTOWithLiveRating(partner.toObject()) }, "Delivery partner created — pending approval"));
  } catch (e) {
    const duplicate = e as { code?: number; keyPattern?: Record<string, number>; keyValue?: Record<string, unknown> };
    if (duplicate?.code === 11000) {
      if (duplicate.keyPattern?.phone || duplicate.keyValue?.phone) {
        return res.status(409).json(fail("PHONE_TAKEN", "This mobile number is already linked to a Goocart account. Use a different number; if it belongs to an existing delivery partner, edit that partner instead."));
      }
      if (duplicate.keyPattern?.email || duplicate.keyValue?.email) {
        return res.status(409).json(fail("EMAIL_TAKEN", "An account with this email already exists."));
      }
      return res.status(409).json(fail("PARTNER_ALREADY_EXISTS", "This partner account already exists. Check the email and mobile number."));
    }
    res.status(500).json(fail("PARTNER_CREATE_FAILED", e instanceof Error ? e.message : "Could not create delivery partner"));
  }
});

const EDITABLE_PARTNER_FIELDS = ["name", "phone", "vehicleType", "vehicleNumber", "licenceNumber", "rcNumber", "aadhaarNumber", "panNumber", "bankDetails", "photoUrl", "deliveryPayoutPercent", "settlementFrequency", "partnerAllowedServices"];

adminRouter.patch("/partners/:id", async (req: AuthedRequest, res) => {
  try {
    const partner = await User.findOne({ _id: req.params.id, role: "DELIVERY_PARTNER" });
    if (!partner) return res.status(404).json(fail("PARTNER_NOT_FOUND", "Delivery partner not found"));

    if (req.body?.phone !== undefined && req.body.phone !== null && String(req.body.phone).trim()) {
      const phoneNormalized = normalizePhoneNumber(String(req.body.phone));
      if (!phoneNormalized.valid) return res.status(400).json(fail("INVALID_PHONE", phoneNormalized.error));
      req.body.phone = phoneNormalized.normalized;
      const duplicate = await User.exists({ _id: { $ne: req.params.id }, phone: phoneNormalized.normalized, phoneScope: "PARTNER" });
      if (duplicate) return res.status(409).json(fail("PHONE_TAKEN", "This mobile number is already registered to another delivery partner."));
    } else if (req.body?.phone !== undefined) {
      req.body.phone = null;
    }

    if (req.body?.aadhaarNumber !== undefined && req.body.aadhaarNumber !== null && String(req.body.aadhaarNumber).trim()) {
      const aadhaar = String(req.body.aadhaarNumber).trim();
      if (!AADHAAR_RE.test(aadhaar)) return res.status(400).json(fail("INVALID_AADHAAR", "Enter a valid 12-digit Aadhaar number."));
      req.body.aadhaarNumber = aadhaar;
    }

    if (req.body?.panNumber !== undefined && req.body.panNumber !== null && String(req.body.panNumber).trim()) {
      const pan = String(req.body.panNumber).trim().toUpperCase();
      if (!PAN_RE.test(pan)) return res.status(400).json(fail("INVALID_PAN", "Enter a valid PAN (e.g. ABCDE1234F)."));
      req.body.panNumber = pan;
    }

    if (req.body?.deliveryPayoutPercent !== undefined) {
      const value = Number(req.body.deliveryPayoutPercent);
      if (!Number.isFinite(value) || value < 0 || value > 100) return res.status(400).json(fail("INVALID_PAYOUT_PERCENT", "Partner delivery share must be between 0 and 100 percent."));
      req.body.deliveryPayoutPercent = value;
    }
    if (req.body?.settlementFrequency !== undefined && !["PER_ORDER", "DAILY", "WEEKLY"].includes(String(req.body.settlementFrequency))) {
      return res.status(400).json(fail("INVALID_SETTLEMENT_FREQUENCY", "Choose per-order, daily, or weekly settlement."));
    }
    if (req.body?.partnerAllowedServices !== undefined) {
      const services = validPartnerServices(req.body.partnerAllowedServices);
      if (!services) return res.status(400).json(fail("INVALID_PARTNER_SERVICES", "Select at least one supported partner service."));
      req.body.partnerAllowedServices = services;
    }

    const before = partner.toObject();
    for (const field of EDITABLE_PARTNER_FIELDS) {
      if (req.body?.[field] !== undefined) (partner as any)[field] = req.body[field];
    }
    await partner.save();
    await audit(req, "partner.edit", "user", req.params.id, before, partner.toObject());
    res.json(ok({ partner: await partnerDTOWithLiveRating(partner.toObject()) }, "Delivery partner updated"));
  } catch (e) {
    res.status(500).json(fail("PARTNER_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update delivery partner"));
  }
});

adminRouter.patch("/partners/:id/approval", async (req: AuthedRequest, res) => {
  try {
    const approvalStatus = String(req.body?.approvalStatus ?? "");
    if (!["PENDING", "APPROVED", "REJECTED"].includes(approvalStatus)) return res.status(400).json(fail("INVALID_STATUS", "Status must be PENDING, APPROVED or REJECTED."));

    const update: Record<string, unknown> = { partnerApprovalStatus: approvalStatus };
    if (approvalStatus !== "APPROVED") update.partnerOnline = false;

    const partner = await User.findOneAndUpdate({ _id: req.params.id, role: "DELIVERY_PARTNER" }, { $set: update }, { new: true });
    if (!partner) return res.status(404).json(fail("PARTNER_NOT_FOUND", "Delivery partner not found"));

    await audit(req, "partner.approval", "user", req.params.id, {}, { approvalStatus });
    void notifyUser(partner._id, "Application update", approvalStatus === "APPROVED" ? "You're approved — go online to start receiving deliveries." : "Your delivery partner application was not approved.", { type: "PARTNER_APPROVAL", approvalStatus });
    res.json(ok({ partner: await partnerDTOWithLiveRating(partner.toObject()) }, "Approval status updated"));
  } catch (e) {
    res.status(500).json(fail("PARTNER_APPROVAL_FAILED", e instanceof Error ? e.message : "Could not update approval status"));
  }
});

adminRouter.patch("/partners/:id/status", async (req: AuthedRequest, res) => {
  try {
    const status = String(req.body?.status ?? "");
    if (!["ACTIVE", "SUSPENDED", "DISABLED"].includes(status)) return res.status(400).json(fail("INVALID_STATUS", "Status must be ACTIVE, SUSPENDED or DISABLED."));

    const update: Record<string, unknown> = { status };
    if (status !== "ACTIVE") update.partnerOnline = false;

    const partner = await User.findOneAndUpdate({ _id: req.params.id, role: "DELIVERY_PARTNER" }, { $set: update }, { new: true });
    if (!partner) return res.status(404).json(fail("PARTNER_NOT_FOUND", "Delivery partner not found"));

    if (status !== "ACTIVE") {
      const activeOrder = await Order.findOne({ partnerId: partner._id, status: { $nin: TERMINAL_STATUSES } }, { _id: 1 }).lean();
      if (activeOrder) await unassignPartner(activeOrder._id, `PARTNER_${status}`);
    }

    await audit(req, "partner.status", "user", req.params.id, {}, { status });
    res.json(ok({ partner: await partnerDTOWithLiveRating(partner.toObject()) }, "Delivery partner status updated"));
  } catch (e) {
    res.status(500).json(fail("PARTNER_STATUS_FAILED", e instanceof Error ? e.message : "Could not update delivery partner status"));
  }
});

adminRouter.delete("/partners/:id", async (req: AuthedRequest, res) => {
  try {
    const hasHistory = await Order.exists({ partnerId: req.params.id });
    if (hasHistory) {
      const partner = await User.findOneAndUpdate({ _id: req.params.id, role: "DELIVERY_PARTNER" }, { $set: { status: "DISABLED", partnerOnline: false } }, { new: true });
      if (!partner) return res.status(404).json(fail("PARTNER_NOT_FOUND", "Delivery partner not found"));
      await audit(req, "partner.disable", "user", req.params.id, {}, { status: "DISABLED" });
      return res.json(ok({ deleted: false, disabled: true }, "This partner has delivery history, so the account was disabled rather than deleted."));
    }
    const partner = await User.findOneAndDelete({ _id: req.params.id, role: "DELIVERY_PARTNER" });
    if (!partner) return res.status(404).json(fail("PARTNER_NOT_FOUND", "Delivery partner not found"));
    await audit(req, "partner.delete", "user", req.params.id, { name: partner.name, email: partner.email }, null);
    res.json(ok({ deleted: true }, "Delivery partner deleted"));
  } catch (e) {
    res.status(500).json(fail("PARTNER_DELETE_FAILED", e instanceof Error ? e.message : "Could not delete delivery partner"));
  }
});

// --- Telecallers (call-center staff — Orders / phone place only) ------------

function telecallerDTO(u: any) {
  return {
    id: String(u._id),
    name: u.name,
    email: u.email,
    phone: u.phone ?? null,
    status: u.status,
    mustChangePassword: Boolean(u.mustChangePassword),
    lastLoginAt: u.lastLoginAt ?? null,
    createdAt: u.createdAt,
  };
}

adminRouter.get("/telecallers", async (req, res) => {
  try {
    const q = String(req.query.q ?? "").trim();
    const filter: Record<string, unknown> = { role: "TELECALLER" };
    if (q) filter.$or = [{ name: { $regex: escapeRegex(q), $options: "i" } }, { email: { $regex: escapeRegex(q), $options: "i" } }, { phone: { $regex: escapeRegex(q), $options: "i" } }];
    const telecallers = await User.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    res.json(ok({ telecallers: telecallers.map(telecallerDTO) }));
  } catch (e) {
    res.status(500).json(fail("TELECALLERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load telecallers"));
  }
});

adminRouter.post("/telecallers", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const email = String(body.email ?? "").trim().toLowerCase();
    const name = String(body.name ?? "").trim();
    const phoneRaw = body.phone ? String(body.phone).trim() : "";
    const phoneNormalized = phoneRaw ? normalizePhoneNumber(phoneRaw) : null;
    const phone = phoneNormalized?.valid ? phoneNormalized.normalized : undefined;
    const initialPassword = String(body.initialPassword ?? "");

    if (!EMAIL_RE.test(email)) return res.status(400).json(fail("INVALID_EMAIL", "Enter a valid email address."));
    if (name.length < 2) return res.status(400).json(fail("INVALID_NAME", "Enter a full name."));
    if (phoneRaw && !phone) return res.status(400).json(fail("INVALID_PHONE", phoneNormalized && !phoneNormalized.valid ? phoneNormalized.error : "Enter a valid phone number."));
    if (initialPassword.length < 8) return res.status(400).json(fail("WEAK_PASSWORD", "Temporary password must be at least 8 characters."));
    if (await User.exists({ email })) return res.status(409).json(fail("EMAIL_TAKEN", "An account with this email already exists."));
    if (phone && (await User.exists({ phone, phoneScope: "PLATFORM" }))) return res.status(409).json(fail("PHONE_TAKEN", "This mobile number is already registered to another internal staff account."));

    const telecaller = await User.create({
      email,
      ...(phone ? { phone } : {}),
      name,
      passwordHash: await hashPassword(initialPassword),
      role: "TELECALLER",
      status: "ACTIVE",
      mustChangePassword: true,
    });

    await audit(req, "telecaller.create", "user", String(telecaller._id), null, { name, email });
    void sendWelcomeEmail(
      email,
      name,
      `Your Goocart Telecaller account is ready.<br/><br/>` +
        `Login email: <strong>${email}</strong><br/>` +
        `Temporary password: <strong>${initialPassword}</strong><br/><br/>` +
        `Sign in at the Goocart Admin portal. You will be asked to change this temporary password on first login. You can place phone orders for customers from the Orders screen.`,
    );
    res.json(ok({ telecaller: telecallerDTO(telecaller.toObject()) }, "Telecaller created"));
  } catch (e) {
    res.status(500).json(fail("TELECALLER_CREATE_FAILED", e instanceof Error ? e.message : "Could not create telecaller"));
  }
});

adminRouter.patch("/telecallers/:id", async (req: AuthedRequest, res) => {
  try {
    const telecaller = await User.findOne({ _id: req.params.id, role: "TELECALLER" });
    if (!telecaller) return res.status(404).json(fail("TELECALLER_NOT_FOUND", "Telecaller not found"));

    const before = telecaller.toObject();
    const body = req.body ?? {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (name.length < 2) return res.status(400).json(fail("INVALID_NAME", "Enter a full name."));
      telecaller.name = name;
    }
    if (body.phone !== undefined) {
      if (body.phone === null || String(body.phone).trim() === "") {
        telecaller.phone = undefined as any;
      } else {
        const phoneNormalized = normalizePhoneNumber(String(body.phone));
        if (!phoneNormalized.valid) return res.status(400).json(fail("INVALID_PHONE", phoneNormalized.error));
        telecaller.phone = phoneNormalized.normalized;
      }
    }
    await telecaller.save();
    await audit(req, "telecaller.edit", "user", req.params.id, before, telecaller.toObject());
    res.json(ok({ telecaller: telecallerDTO(telecaller.toObject()) }, "Telecaller updated"));
  } catch (e) {
    res.status(500).json(fail("TELECALLER_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update telecaller"));
  }
});

adminRouter.patch("/telecallers/:id/status", async (req: AuthedRequest, res) => {
  try {
    const status = String(req.body?.status ?? "");
    if (!["ACTIVE", "SUSPENDED", "DISABLED"].includes(status)) return res.status(400).json(fail("INVALID_STATUS", "Status must be ACTIVE, SUSPENDED or DISABLED."));
    const telecaller = await User.findOneAndUpdate({ _id: req.params.id, role: "TELECALLER" }, { $set: { status } }, { new: true });
    if (!telecaller) return res.status(404).json(fail("TELECALLER_NOT_FOUND", "Telecaller not found"));
    if (status !== "ACTIVE") await revokeAllSessions(telecaller._id);
    await audit(req, "telecaller.status", "user", req.params.id, {}, { status });
    res.json(ok({ telecaller: telecallerDTO(telecaller.toObject()) }, "Telecaller status updated"));
  } catch (e) {
    res.status(500).json(fail("TELECALLER_STATUS_FAILED", e instanceof Error ? e.message : "Could not update telecaller status"));
  }
});

adminRouter.post("/telecallers/:id/reset-access", async (req: AuthedRequest, res) => {
  try {
    const telecaller = await User.findOne({ _id: req.params.id, role: "TELECALLER" });
    if (!telecaller) return res.status(404).json(fail("TELECALLER_NOT_FOUND", "Telecaller not found"));
    const password = String(req.body?.password ?? "");
    if (password && password.length < 8) return res.status(400).json(fail("WEAK_PASSWORD", "Temporary password must be at least 8 characters."));

    if (password) {
      telecaller.passwordHash = await hashPassword(password);
      telecaller.mustChangePassword = true;
      await telecaller.save();
    }
    await revokeAllSessions(telecaller._id);
    await audit(req, "telecaller.reset_access", "user", req.params.id, {}, { passwordReset: Boolean(password) });
    res.json(ok({ telecaller: telecallerDTO(telecaller.toObject()) }, password ? "Temporary password set — they must change it on next login." : "Signed out of all devices."));
  } catch (e) {
    res.status(500).json(fail("TELECALLER_RESET_FAILED", e instanceof Error ? e.message : "Could not reset telecaller access"));
  }
});

adminRouter.delete("/telecallers/:id", async (req: AuthedRequest, res) => {
  try {
    const telecaller = await User.findOneAndDelete({ _id: req.params.id, role: "TELECALLER" });
    if (!telecaller) return res.status(404).json(fail("TELECALLER_NOT_FOUND", "Telecaller not found"));
    await revokeAllSessions(telecaller._id);
    await audit(req, "telecaller.delete", "user", req.params.id, { name: telecaller.name, email: telecaller.email }, null);
    res.json(ok({ deleted: true }, "Telecaller deleted"));
  } catch (e) {
    res.status(500).json(fail("TELECALLER_DELETE_FAILED", e instanceof Error ? e.message : "Could not delete telecaller"));
  }
});

// --- Live Orders (spec sections 36-38) --------------------------------------

adminRouter.get("/orders/live", async (req: AuthedRequest, res) => {
  try {
    if (!requireSelectedBranchScope(req, res)) return;
    const orders = await Order.find({ status: { $nin: TERMINAL_STATUSES } }).sort({ createdAt: -1 }).limit(300).lean();
    const partnerIds = orders.map((o: any) => o.partnerId).filter(Boolean);
    const partners = partnerIds.length ? await User.find({ _id: { $in: partnerIds } }, { name: 1, currentLatitude: 1, currentLongitude: 1, locationUpdatedAt: 1 }).lean() : [];
    const byId = new Map(partners.map((p: any) => [String(p._id), p]));

    res.json(
      ok({
        orders: orders.map((o: any) => ({
          id: String(o._id),
          orderNumber: o.orderNumber,
          customerName: o.customerName,
          restaurantName: o.restaurantName,
          status: o.status,
          total: o.bill?.total ?? 0,
          paymentStatus: o.paymentStatus,
          deliveryOfferStatus: o.deliveryOfferStatus,
          partner: o.partnerId
            ? {
                id: String(o.partnerId),
                name: o.partnerName || byId.get(String(o.partnerId))?.name || "Assigned partner",
                latitude: byId.get(String(o.partnerId))?.currentLatitude ?? null,
                longitude: byId.get(String(o.partnerId))?.currentLongitude ?? null,
                locationUpdatedAt: byId.get(String(o.partnerId))?.locationUpdatedAt ?? null,
              }
            : null,
          createdAt: o.createdAt,
          estimatedDeliveryMinutes: o.estimatedDeliveryMinutes,
        })),
      }),
    );
  } catch (e) {
    res.status(500).json(fail("LIVE_ORDERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load live orders"));
  }
});

adminRouter.get("/orders/:id/detail", async (req: AuthedRequest, res) => {
  try {
    if (!requireSelectedBranchScope(req, res)) return;
    const order: any = await Order.findById(req.params.id).lean();
    if (!order) return res.status(404).json(fail("ORDER_NOT_FOUND", "Order not found"));

    const partner = order.partnerId ? await User.findById(order.partnerId, { currentLatitude: 1, currentLongitude: 1, locationUpdatedAt: 1, phone: 1 }).lean() : null;

    res.json(
      ok({
        order: toOrderDTO(order, req.user!),
        events: (order.events ?? []).map((e: any) => ({ event: e.event, actorType: e.actorType, actorId: e.actorId ? String(e.actorId) : null, at: e.at, metadata: e.metadata ?? null })),
        tracking: partner
          ? { latitude: (partner as any).currentLatitude, longitude: (partner as any).currentLongitude, updatedAt: (partner as any).locationUpdatedAt, partnerPhone: (partner as any).phone ?? null }
          : null,
      }),
    );
  } catch (e) {
    res.status(500).json(fail("ORDER_DETAIL_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load this order"));
  }
});

// --- Admin phone / call-center orders ---------------------------------------
// Ops takes a customer call, enters address + menu items, and either sends the
// order to the restaurant (normal vendor flow) or marks it ready and assigns /
// broadcasts to an available rider so the drop pin shows on partner maps.

const ADMIN_PAYMENT_METHODS = ["COD", "UPI", "GPAY", "PHONEPE", "PAYTM", "CARD", "NETBANKING", "WALLET"];

async function resolveOrCreatePhoneCustomer(input: {
  customerId?: string;
  name?: string;
  phone?: string;
}): Promise<{ customer: any; created: boolean }> {
  if (input.customerId) {
    const existing = await User.findOne({ _id: input.customerId, role: "CUSTOMER" });
    if (!existing) throw Object.assign(new Error("Customer not found"), { code: "CUSTOMER_NOT_FOUND", status: 404 });
    return { customer: existing, created: false };
  }

  const name = String(input.name ?? "").trim();
  const phoneRaw = String(input.phone ?? "").trim();
  if (name.length < 2) throw Object.assign(new Error("Enter the customer's name."), { code: "INVALID_NAME", status: 400 });
  const normalized = normalizePhoneNumber(phoneRaw);
  if (!normalized.valid) throw Object.assign(new Error("Enter a valid customer phone number."), { code: "INVALID_PHONE", status: 400 });

  const byPhone = await User.findOne({ role: "CUSTOMER", phone: normalized.normalized });
  if (byPhone) {
    if (!byPhone.name || byPhone.name === "Customer") {
      byPhone.name = name;
      await byPhone.save();
    }
    return { customer: byPhone, created: false };
  }

  const email = `phone_${normalized.normalized.replace(/\D/g, "")}@phone.goocart.local`;
  const customer = await User.create({
    name,
    email,
    phone: normalized.normalized,
    role: "CUSTOMER",
    status: "ACTIVE",
    passwordHash: await hashPassword(crypto.randomBytes(18).toString("hex")),
    phoneVerifiedAt: null,
  });
  return { customer, created: true };
}

async function priceAdminMenuLines(restaurantId: string, requested: any[]) {
  if (!Array.isArray(requested) || requested.length === 0) {
    throw Object.assign(new Error("Add at least one menu item."), { code: "EMPTY_CART", status: 400 });
  }
  const lines = [];
  for (const line of requested) {
    const quantity = Math.floor(Number(line.quantity));
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      throw Object.assign(new Error("Item quantity must be between 1 and 50."), { code: "INVALID_QUANTITY", status: 400 });
    }
    const item: any = await FoodItem.findById(line.foodItemId).lean().catch(() => null);
    if (!item) throw Object.assign(new Error("A menu item no longer exists."), { code: "ITEM_NOT_FOUND", status: 400 });
    if (String(item.restaurantId) !== String(restaurantId)) {
      throw Object.assign(new Error("All items must come from the same restaurant."), { code: "MULTI_VENDOR_CART", status: 409 });
    }
    if (!item.available) {
      throw Object.assign(new Error(`${item.name} is currently unavailable.`), { code: "ITEM_UNAVAILABLE", status: 409 });
    }

    let basePrice = item.price;
    let variant = null;
    if (line.variantId) {
      const v = (item.variants ?? []).find((x: any) => x.key === line.variantId);
      if (!v) throw Object.assign(new Error(`That option for ${item.name} is no longer available.`), { code: "VARIANT_NOT_FOUND", status: 409 });
      basePrice = v.price;
      variant = { key: v.key, name: v.name, price: v.price };
    }

    const addons = [];
    for (const addonId of line.addonIds ?? []) {
      const found = (item.addonGroups ?? []).flatMap((g: any) => g.options ?? []).find((o: any) => o.key === addonId);
      if (!found) throw Object.assign(new Error(`An extra on ${item.name} is no longer available.`), { code: "ADDON_NOT_FOUND", status: 409 });
      addons.push({ key: found.key, name: found.name, price: found.price });
    }

    const unitPrice = basePrice + addons.reduce((s: number, a: { price: number }) => s + a.price, 0);
    lines.push({
      foodItemId: item._id,
      name: item.name,
      imageUrl: item.imageUrl,
      veg: item.veg,
      quantity,
      unitPrice,
      lineTotal: Math.round(unitPrice * quantity),
      variant,
      addons,
    });
  }
  return lines;
}

async function buildDeliveryAddress(body: any) {
  const raw = body?.deliveryAddress ?? {};
  const house = String(raw.house ?? raw.line1 ?? "").trim();
  const street = String(raw.street ?? "").trim();
  const area = String(raw.area ?? "").trim();
  const city = String(raw.city ?? "Jangareddigudem").trim();
  const landmark = String(raw.landmark ?? "").trim();
  const pincode = String(raw.pincode ?? "").trim();
  const label = String(raw.label ?? "Delivery").trim() || "Delivery";
  const contactName = String(raw.contactName ?? "").trim();
  const contactPhone = String(raw.contactPhone ?? "").trim();

  const composed = [house, street, landmark, area, city, pincode].filter(Boolean).join(", ");
  if (!composed) throw Object.assign(new Error("Enter a delivery address."), { code: "ADDRESS_REQUIRED", status: 400 });

  let latitude = Number(raw.latitude);
  let longitude = Number(raw.longitude);
  let approximate = false;
  if (!isValidCoordinate(latitude, longitude)) {
    const resolved = await resolveVendorLocation(composed);
    latitude = resolved.latitude;
    longitude = resolved.longitude;
    approximate = resolved.approximate;
  }

  return {
    address: {
      label,
      house,
      street,
      landmark,
      area,
      city,
      pincode,
      latitude,
      longitude,
      contactName: contactName || undefined,
      contactPhone: contactPhone || undefined,
    },
    approximate,
  };
}

adminRouter.post("/orders/place", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const fulfillmentMode = String(body.fulfillmentMode ?? "VENDOR").toUpperCase();
    if (!["VENDOR", "RIDER"].includes(fulfillmentMode)) {
      return res.status(400).json(fail("INVALID_FULFILLMENT", "Choose VENDOR or RIDER fulfillment."));
    }

    const paymentMethod = String(body.paymentMethod ?? "COD").toUpperCase();
    if (!ADMIN_PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json(fail("INVALID_PAYMENT_METHOD", "Choose a valid payment method."));
    }

    const restaurant: any = await Restaurant.findById(body.restaurantId).lean().catch(() => null);
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));
    if (restaurant.status && restaurant.status !== "ACTIVE") {
      return res.status(409).json(fail("RESTAURANT_UNAVAILABLE", `${restaurant.name} is not accepting orders right now.`));
    }

    const { customer, created: customerCreated } = await resolveOrCreatePhoneCustomer({
      customerId: body.customerId ? String(body.customerId) : undefined,
      name: body.customerName,
      phone: body.customerPhone,
    });

    const { address: deliveryAddress, approximate } = await buildDeliveryAddress({
      deliveryAddress: {
        ...(body.deliveryAddress ?? {}),
        contactName: body.deliveryAddress?.contactName || customer.name,
        contactPhone: body.deliveryAddress?.contactPhone || customer.phone,
      },
    });

    const lines = await priceAdminMenuLines(String(restaurant._id), body.items ?? []);
    let appliedCoupon: any = null;
    if (body.couponCode) {
      try {
        appliedCoupon = await loadActiveCoupon(String(body.couponCode));
        const subtotal = lines.reduce((sum: number, line: any) => sum + Number(line.lineTotal || 0), 0);
        const eligibility = await assertCouponEligible(appliedCoupon, {
          service: "Food",
          userId: String(customer._id),
          subtotal,
          restaurantId: String(restaurant._id),
          lines: lines.map((line: any) => ({ id: String(line.foodItemId), lineTotal: Number(line.lineTotal || 0), restaurantId: String(restaurant._id) })),
        });
        if (appliedCoupon.type === "FREE_ITEM" || appliedCoupon.type === "FREE_SUBSCRIPTION") throw new CouponError("COUPON_NOT_APPLICABLE", "This coupon cannot be used for a phone food order.");
        appliedCoupon = { ...appliedCoupon, rule: toCouponRule(appliedCoupon, eligibility.eligibleSubtotal) };
      } catch (error) {
        if (error instanceof CouponError) return res.status(error.status).json(fail(error.code, error.message));
        throw error;
      }
    }
    const pricingSettings = await getPricingSettings();
    const phoneOrderDistanceKm = isValidCoordinate(deliveryAddress.latitude, deliveryAddress.longitude)
      && isValidCoordinate(Number(restaurant.latitude), Number(restaurant.longitude))
      ? haversineKm({ latitude: deliveryAddress.latitude, longitude: deliveryAddress.longitude }, { latitude: Number(restaurant.latitude), longitude: Number(restaurant.longitude) })
      : null;
    const bill = calculateBill(lines, appliedCoupon?.rule ?? null, Number(body.tip) || 0, pricingSettings, phoneOrderDistanceKm);
    const orderNumber = generateOrderNumber(await nextSequence("orderNumber"));
    const now = new Date();
    const noteLines = Array.isArray(body.instructions) ? body.instructions.map(String) : [];
    if (body.notes) noteLines.push(String(body.notes));
    noteLines.push(`PHONE ORDER by admin ${req.user!.name}`);

    let initialStatus: OrderStatus = "PLACED";
    const statusHistory: any[] = [{ status: "PLACED", actorId: req.user!._id, actorRole: req.user!.role, at: now }];
    const events: any[] = [
      {
        event: "ORDER_PLACED",
        eventType: "ORDER_CREATED",
        oldStatus: null,
        newStatus: "PLACED",
        actorType: "admin",
        actorId: req.user!._id,
        at: now,
        metadata: { source: "ADMIN_PHONE_ORDER", fulfillmentMode },
      },
    ];

    let manualAcceptanceRequired = true;
    let autoAccepted = false;
    let predictedReadyAt: Date | null = null;
    let dispatchAt: Date | null = null;

    if (fulfillmentMode === "RIDER") {
      // Call-center path: food is already arranged; jump straight to rider handoff.
      initialStatus = "READY_FOR_PICKUP";
      manualAcceptanceRequired = false;
      autoAccepted = true;
      for (const step of ["VENDOR_ACCEPTED", "PREPARING", "READY_FOR_PICKUP"] as OrderStatus[]) {
        statusHistory.push({ status: step, actorId: req.user!._id, actorRole: req.user!.role, at: now });
        events.push({
          event: step === "READY_FOR_PICKUP" ? "READY_FOR_PICKUP" : step,
          eventType: step,
          oldStatus: statusHistory[statusHistory.length - 2]?.status ?? "PLACED",
          newStatus: step,
          actorType: "admin",
          actorId: req.user!._id,
          at: now,
          metadata: { source: "ADMIN_PHONE_ORDER" },
        });
      }
    } else {
      // Mirror restaurant automation so phone orders behave like app orders.
      const settings = await getAutomationSettings();
      const rawMode = restaurant.autoAcceptanceMode as "MANUAL" | "AUTOMATIC" | "SMART_AUTOMATIC" | undefined;
      const mode = (restaurant.manualOrderAcceptance === false && (!rawMode || rawMode === "MANUAL") ? "AUTOMATIC" : rawMode ?? "MANUAL") as
        | "MANUAL"
        | "AUTOMATIC"
        | "SMART_AUTOMATIC";
      const preparationMinutes = Number(restaurant.averagePreparationMinutes ?? settings.vendor.defaultAveragePreparationMinutes) || 25;
      if (mode === "AUTOMATIC" || (mode === "SMART_AUTOMATIC" && settings.vendor.smartAutoAcceptEnabled && restaurant.isOpen && !restaurant.temporaryBusyMode)) {
        initialStatus = "VENDOR_ACCEPTED";
        manualAcceptanceRequired = false;
        autoAccepted = true;
        predictedReadyAt = new Date(now.getTime() + preparationMinutes * 60_000);
        dispatchAt = new Date(predictedReadyAt.getTime() - Math.max(1, Math.min(10, Math.round(preparationMinutes / 3))) * 60_000);
        statusHistory.push({ status: "VENDOR_ACCEPTED", actorId: null, actorRole: "system", at: now });
        events.push({
          event: "ORDER_AUTO_ACCEPTED",
          eventType: "ORDER_ACCEPTED",
          oldStatus: "PLACED",
          newStatus: "VENDOR_ACCEPTED",
          actorType: "system",
          actorId: null,
          at: now,
          metadata: { mode, source: "ADMIN_PHONE_ORDER" },
        });
      } else {
        events.push({ event: "VENDOR_NOTIFIED", actorType: "system", actorId: null, at: now });
      }
    }

    const [order] = await Order.create([
      {
        orderNumber,
        customerId: customer._id,
        customerName: customer.name,
        restaurantId: restaurant._id,
        restaurantName: restaurant.name,
        restaurantArea: restaurant.area,
        restaurantLatitude: restaurant.latitude,
        restaurantLongitude: restaurant.longitude,
        status: initialStatus,
        paymentMethod,
        paymentStatus: paymentMethod === "COD" ? "NOT_APPLICABLE" : "PAID",
        couponCode: appliedCoupon?.code ?? null,
        instructions: noteLines,
        bill,
        deliveryAddress,
        deliveryOtp: generateOtp(),
        pickupOtp: generateOtp(),
        estimatedDeliveryMinutes: restaurant.deliveryTimeMax ?? 35,
        predictedReadyAt,
        dispatchAt,
        items: lines,
        manualAcceptanceRequired,
        manualAcceptanceDeadlineAt: manualAcceptanceRequired ? new Date(now.getTime() + 5 * 60_000) : null,
        autoAccepted,
        statusHistory,
        events,
      },
    ]);

    await audit(req, "order.phone_place", "order", String(order._id), null, {
      orderNumber,
      fulfillmentMode,
      customerId: String(customer._id),
      customerCreated,
      total: bill.total,
      approximateAddress: approximate,
    });

    // Use the persisted document for the realtime event. The tenant/branch
    // model hooks add the active scope during save, so emitting the in-memory
    // object here could omit the room keys used by the vendor and branch apps.
    const persistedOrder: any = await Order.findById(order._id).lean();
    const dto = toOrderDTO((persistedOrder ?? order.toObject()) as any, req.user!);
    emitOrderUpdate((persistedOrder ?? order) as any, fulfillmentMode === "RIDER" ? "order:update" : "order:new", {
      order: dto,
      eventType: fulfillmentMode === "RIDER" ? "READY_FOR_PICKUP" : "ORDER_CREATED",
      source: "ADMIN_PHONE_ORDER",
    });
    emitToAdmin("order:phone_placed", { orderId: String(order._id), orderNumber, fulfillmentMode });

    void notifyUser(
      customer._id,
      "Order placed",
      `Your phone order ${orderNumber} has been placed by Goocart support.`,
      { type: "ORDER_PLACED", orderId: String(order._id) },
      "ORDER",
    );

    if (fulfillmentMode === "VENDOR") {
      // Match the customer checkout path: notify the owner and every vendor
      // staff account, including accounts whose status field is legacy/missing.
      // The previous status=ACTIVE filter silently excluded those accounts,
      // leaving phone orders absent from the vendor app's live flow.
      const vendorUsers: any[] = await User.find(
        { vendorId: restaurant._id },
        { _id: 1, role: 1, vendorPermissions: 1 },
      ).lean();
      if (restaurant.ownerUserId && !vendorUsers.some((u) => String(u._id) === String(restaurant.ownerUserId))) {
        const owner = await User.findById(restaurant.ownerUserId, { _id: 1, role: 1, vendorPermissions: 1 }).lean();
        if (owner) vendorUsers.push(owner);
      }
      const actionable = vendorUsers.filter((u) => hasVendorPermission(u, "CAN_ACCEPT_ORDER"));
      const viewOnly = vendorUsers.filter((u) => !hasVendorPermission(u, "CAN_ACCEPT_ORDER"));
      void notifyUsers(
        actionable.map((u) => u._id),
        manualAcceptanceRequired ? "New phone order — Accept required" : "New phone order",
        `${orderNumber} • ₹${bill.total} • ${lines.length} items`,
        { type: "ORDER_NEW", orderId: String(order._id), phoneOrder: true, actionable: true, source: "ADMIN_PHONE_ORDER" },
        "VENDOR",
      );
      void notifyUsers(
        viewOnly.map((u) => u._id),
        "New phone order received",
        `${orderNumber} • ₹${bill.total} • ${lines.length} items`,
        { type: "ORDER_NEW", orderId: String(order._id), phoneOrder: true, actionable: false, source: "ADMIN_PHONE_ORDER" },
        "VENDOR",
      );
    }

    let assignment: { mode: string; partnerId?: string; partnerName?: string | null } = { mode: fulfillmentMode === "VENDOR" ? "VENDOR_QUEUE" : "SEARCHING" };

    if (fulfillmentMode === "RIDER") {
      const partnerId = body.partnerId ? String(body.partnerId) : "";
      if (partnerId) {
        const partner = await User.findOne({ _id: partnerId, role: "DELIVERY_PARTNER" });
        if (partner) {
          const result = await adminAssignPartner(String(order._id), partner, req.user!._id);
          if (result.ok) {
            assignment = { mode: "ASSIGNED", partnerId: String(partner._id), partnerName: partner.name };
          } else {
            await broadcastDeliveryOffer(order._id);
            assignment = { mode: "BROADCAST_FALLBACK" };
          }
        } else {
          // Order already saved — never fail the place call after create; search instead.
          await broadcastDeliveryOffer(order._id);
          assignment = { mode: "BROADCAST_FALLBACK" };
        }
      } else {
        await broadcastDeliveryOffer(order._id);
        assignment = { mode: "BROADCAST" };
      }
    }

    const fresh: any = await Order.findById(order._id).lean();
    res.json(
      ok(
        {
          order: toOrderDTO(fresh ?? order.toObject(), req.user!),
          customer: { id: String(customer._id), name: customer.name, phone: customer.phone ?? null, created: customerCreated },
          assignment,
          addressApproximate: approximate,
        },
        fulfillmentMode === "RIDER" ? "Phone order placed for rider dispatch" : "Phone order sent to vendor",
      ),
    );
  } catch (e: any) {
    if (e?.code && e?.status) return res.status(e.status).json(fail(e.code, e.message));
    if (e?.code === 11000) return res.status(409).json(fail("CUSTOMER_EXISTS", "A customer with this phone or email already exists."));
    res.status(500).json(fail("PHONE_ORDER_FAILED", e instanceof Error ? e.message : "Could not place phone order"));
  }
});

adminRouter.post("/orders/:id/assign-partner", async (req: AuthedRequest, res) => {
  try {
    if (!requireSelectedBranchScope(req, res)) return;
    const partnerId = String(req.body?.partnerId ?? "");
    if (!partnerId) return res.status(400).json(fail("PARTNER_REQUIRED", "Choose a delivery partner."));

    let order: any = await Order.findById(req.params.id).lean();
    if (!order) return res.status(404).json(fail("ORDER_NOT_FOUND", "Order not found"));
    if (TERMINAL_STATUSES.includes(order.status)) return res.status(409).json(fail("ORDER_TERMINAL", "This order is already finished."));
    // Assignment is idempotent for the same rider. A double click, retry, or
    // realtime refresh can legitimately repeat the request after the first
    // write succeeded; returning 409 here made the Admin console look broken.
    if (order.partnerId) {
      if (String(order.partnerId) === partnerId) {
        const current: any = await Order.findById(order._id).lean();
        return res.json(ok({ order: toOrderDTO(current ?? order, req.user!) }, "Delivery partner already assigned"));
      }
      return res.status(409).json(fail("ORDER_ALREADY_ASSIGNED", "This order already has a delivery partner."));
    }
    // Repair older inconsistent records where status says assigned but the
    // partner reference is empty. Return them to the ready state atomically
    // before using the normal guarded assignment path below.
    if (order.status === "DELIVERY_PARTNER_ASSIGNED") {
      order = await Order.findOneAndUpdate(
        { _id: order._id, partnerId: null, status: "DELIVERY_PARTNER_ASSIGNED" },
        { $set: { status: "READY_FOR_PICKUP", deliveryOfferStatus: "NONE", deliveryOfferExpiresAt: null, deliveryOfferedPartnerIds: [] },
          $push: { events: { event: "ASSIGNMENT_RECOVERY", actorType: "admin", actorId: req.user!._id, at: new Date(), metadata: { reason: "ASSIGNED_STATUS_WITHOUT_PARTNER" } } } },
        { new: true },
      ).lean();
      if (!order) return res.status(409).json(fail("ORDER_CHANGED", "This order changed while recovering its assignment. Refresh and try again."));
    }
    if (order.status !== "READY_FOR_PICKUP") {
      return res.status(409).json(fail("ORDER_NOT_READY", "Order must be ready for pickup before assigning a rider."));
    }

    const partner = await User.findOne({ _id: partnerId, role: "DELIVERY_PARTNER" });
    if (!partner) return res.status(404).json(fail("PARTNER_NOT_FOUND", "Delivery partner not found"));

    const result = await adminAssignPartner(String(order._id), partner, req.user!._id);
    if (!result.ok) {
      if (result.code === "ORDER_ALREADY_ASSIGNED") {
        const current: any = await Order.findById(order._id).lean();
        if (current?.partnerId && String(current.partnerId) === partnerId) {
          return res.json(ok({ order: toOrderDTO(current, req.user!) }, "Delivery partner already assigned"));
        }
      }
      const messages: Record<string, string> = {
        PARTNER_NOT_ELIGIBLE: "That partner is offline, busy, or not approved.",
        PARTNER_HAS_ACTIVE_TASK: "That partner already has an active delivery.",
        ORDER_ALREADY_ASSIGNED: "Another partner was assigned first.",
        ORDER_NOT_READY: "Order is not ready for pickup.",
        ORDER_NOT_FOUND: "Order not found",
      };
      return res.status(409).json(fail(result.code, messages[result.code] || "Could not assign partner"));
    }

    await audit(req, "order.assign_partner", "order", req.params.id, { partnerId: null }, { partnerId, partnerName: partner.name });
    const fresh: any = await Order.findById(order._id).lean();
    res.json(ok({ order: toOrderDTO(fresh, req.user!) }, "Delivery partner assigned"));
  } catch (e) {
    res.status(500).json(fail("ASSIGN_FAILED", e instanceof Error ? e.message : "Could not assign partner"));
  }
});

/** Place a non-food phone order from the same Admin order desk. */
adminRouter.post("/service-orders/place", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const service = String(body.service ?? "").trim();
    const storeServices = ["Grocery", "Vegetables", "Mart", "Medicine", "Meat"];
    if (![...storeServices, "Bike Taxi", "Parcel"].includes(service)) return res.status(400).json(fail("INVALID_SERVICE", "Choose a store service, Bike Taxi, or Parcel."));
    const paymentMethod = String(body.paymentMethod ?? "COD").toUpperCase();
    if (!ADMIN_PAYMENT_METHODS.includes(paymentMethod)) return res.status(400).json(fail("INVALID_PAYMENT_METHOD", "Choose a valid payment method."));
    const { customer, created: customerCreated } = await resolveOrCreatePhoneCustomer({ customerId: body.customerId ? String(body.customerId) : undefined, name: body.customerName, phone: body.customerPhone });
    const tenantId = String((req.user as any)?.tenantId ?? body.tenantId ?? "").trim().toLowerCase();
    const requestedBranch = String(body.branchId ?? (req.user as any)?.branchId ?? "").trim();
    if (!tenantId || !requestedBranch) return res.status(400).json(fail("BRANCH_REQUIRED", "Choose a franchise branch before placing this order."));
    const branch: any = await Branch.findOne({ _id: requestedBranch, tenantId, status: "ACTIVE" }).lean().catch(() => null);
    if (!branch) return res.status(400).json(fail("INVALID_BRANCH", "Choose an active branch in your authorized franchise."));

    let total = 0;
    let appliedCouponCode: string | null = null;
    let couponDiscount = 0;
    let vendorId: any = null;
    let vendorName = service === "Bike Taxi" ? "Goocart Bike" : service === "Parcel" ? "Goocart Parcel" : "Goocart Store";
    const details: Record<string, any> = { source: "ADMIN_PHONE_ORDER", service };
    if (storeServices.includes(service)) {
      const requested = Array.isArray(body.items) ? body.items : [];
      if (!requested.length) return res.status(400).json(fail("EMPTY_CART", "Add at least one store product."));
      const rows: any[] = [];
      for (const entry of requested) {
        const quantity = Math.floor(Number(entry.quantity));
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) return res.status(400).json(fail("INVALID_QUANTITY", "Product quantity must be between 1 and 50."));
        const product: any = await Product.findOne({ _id: entry.productId, service, tenantId, branchId: branch._id }).lean().catch(() => null);
        if (!product || Number(product.stock ?? 0) < quantity) return res.status(409).json(fail("PRODUCT_UNAVAILABLE", "A selected product is unavailable in this branch."));
        if (vendorId && String(vendorId) !== String(product.vendorId)) return res.status(409).json(fail("MULTI_VENDOR_CART", "Choose products from one store only."));
        vendorId = product.vendorId; vendorName = product.vendorName || vendorName;
        const unitPrice = Number(product.price);
        total += unitPrice * quantity;
        rows.push({ productId: String(product._id), name: product.name, imageUrl: product.imageUrl ?? null, quantity, unitPrice, lineTotal: unitPrice * quantity, service });
      }
      const { address: deliveryAddress } = await buildDeliveryAddress({ deliveryAddress: { ...(body.deliveryAddress ?? {}), contactName: body.customerName || customer.name, contactPhone: body.customerPhone || customer.phone } });
      details.items = rows; details.address = deliveryAddress; details.services = [service];
      if (body.couponCode) {
        try {
          const coupon = await loadActiveCoupon(String(body.couponCode));
          const eligibility = await assertCouponEligible(coupon, { service: service as CouponService, userId: String(customer._id), subtotal: total, lines: rows.map((line) => ({ id: String(line.productId), lineTotal: Number(line.lineTotal || 0) })) });
          if (!toCouponRule(coupon, eligibility.eligibleSubtotal)) throw new CouponError("COUPON_NOT_APPLICABLE", "This coupon type cannot be used for a store phone order.");
          couponDiscount = computeAmountDiscount(coupon, eligibility.eligibleSubtotal);
          appliedCouponCode = coupon.code;
          total = Math.max(0, total - couponDiscount);
          details.couponCode = appliedCouponCode; details.couponDiscount = couponDiscount; details.originalTotal = total + couponDiscount;
        } catch (error) {
          if (error instanceof CouponError) return res.status(error.status).json(fail(error.code, error.message));
          throw error;
        }
      }
    } else {
      const pickup = String(body.pickup ?? "").trim(); const drop = String(body.drop ?? "").trim();
      const pickupLatitude = Number(body.pickupLatitude); const pickupLongitude = Number(body.pickupLongitude); const dropLatitude = Number(body.dropLatitude); const dropLongitude = Number(body.dropLongitude);
      if (pickup.length < 3 || drop.length < 3 || !isValidCoordinate(pickupLatitude, pickupLongitude) || !isValidCoordinate(dropLatitude, dropLongitude)) return res.status(400).json(fail("INVALID_LOCATION", "Pickup and drop addresses with valid coordinates are required."));
      const distanceKm = haversineKm({ latitude: pickupLatitude, longitude: pickupLongitude }, { latitude: dropLatitude, longitude: dropLongitude });
      const rule: any = await getServicePricing(service);
      if (!rule) return res.status(409).json(fail("PRICING_UNAVAILABLE", `${service} pricing has not been configured.`));
      const fare = Math.round(Number(rule.baseFare) + Number(rule.perKm) * distanceKm); total = fare + Number(rule.platformFee ?? 0);
      details.pickup = pickup; details.drop = drop; details.pickupLatitude = pickupLatitude; details.pickupLongitude = pickupLongitude; details.dropLatitude = dropLatitude; details.dropLongitude = dropLongitude; details.distanceKm = distanceKm; details.fare = fare; details.platformFee = Number(rule.platformFee ?? 0); details.packageType = service === "Parcel" ? String(body.packageType ?? "Small Package") : undefined;
      if (body.couponCode) {
        try {
          const coupon = await loadActiveCoupon(String(body.couponCode));
          await assertCouponEligible(coupon, { service: service as CouponService, userId: String(customer._id), subtotal: total, distanceKm, lines: [{ id: service, lineTotal: total }] });
          const reduced = applyRideCouponFare(coupon, total);
          couponDiscount = reduced.discount; total = reduced.total; appliedCouponCode = coupon.code;
          details.couponCode = appliedCouponCode; details.couponDiscount = couponDiscount; details.originalTotal = total + couponDiscount;
        } catch (error) {
          if (error instanceof CouponError) return res.status(error.status).json(fail(error.code, error.message));
          throw error;
        }
      }
    }
    const seq = await nextSequence("serviceOrderNumber");
    const reference = `GOO-${service === "Bike Taxi" ? "RIDE" : service === "Parcel" ? "PCL" : "ST"}-${new Date().getFullYear()}-${String(seq).padStart(6, "0")}`;
    const storeService = ["Grocery", "Vegetables", "Mart", "Medicine", "Meat"].includes(service);
    const order = await ServiceOrder.create({ tenantId, branchId: branch._id, reference, service, vendorId, vendorName, customerId: customer._id, customerName: customer.name, status: storeService ? "PLACED" : "READY_FOR_PICKUP", total: Math.round(total), paymentMethod, paymentStatus: paymentMethod === "COD" ? "NOT_APPLICABLE" : "PAID", details });
    await audit(req, "service_order.phone_place", "service_order", String(order._id), null, { reference, service, total });
    void notifyUser(customer._id, "Order placed", `Your ${service} order ${reference} has been placed by Goocart support.`, { type: "SERVICE_ORDER_NEW", service, orderId: String(order._id), reference, phoneOrder: true, source: "ADMIN_PHONE_ORDER" }, "ORDER");
    if (storeService && vendorId) {
      // vendorId is the store id, not a vendor user id. Notify the owner and staff accounts.
      const vendorUsers: any[] = await User.find({ vendorId }, { _id: 1, vendorPermissions: 1 }).lean();
      const restaurant: any = await Restaurant.findById(vendorId, { ownerUserId: 1 }).lean().catch(() => null);
      if (restaurant?.ownerUserId && !vendorUsers.some((u) => String(u._id) === String(restaurant.ownerUserId))) {
        const owner = await User.findById(restaurant.ownerUserId, { _id: 1, vendorPermissions: 1 }).lean();
        if (owner) vendorUsers.push(owner);
      }
      const actionable = vendorUsers.filter((u) => hasVendorPermission(u, "CAN_ACCEPT_ORDER"));
      const viewOnly = vendorUsers.filter((u) => !hasVendorPermission(u, "CAN_ACCEPT_ORDER"));
      void notifyUsers(actionable.map((u) => u._id), "New phone order — Accept required", `${reference} • ₹${Math.round(total)} • ${service}`, { type: "SERVICE_ORDER_NEW", service, orderId: String(order._id), reference, phoneOrder: true, actionable: true, source: "ADMIN_PHONE_ORDER" }, "VENDOR");
      void notifyUsers(viewOnly.map((u) => u._id), "New phone order received", `${reference} • ₹${Math.round(total)} • ${service}`, { type: "SERVICE_ORDER_NEW", service, orderId: String(order._id), reference, phoneOrder: true, actionable: false, source: "ADMIN_PHONE_ORDER" }, "VENDOR");
    }
    if (body.partnerId && !storeService) {
      const partner: any = await User.findOne({ _id: body.partnerId, role: "DELIVERY_PARTNER" });
      if (partner) await adminAssignPartner(String(order._id), partner, req.user!._id);
    } else if (!storeService) {
      // Match customer-created ride/parcel dispatch: emit a realtime offer and
      // send the Partner push fallback after the phone order has been saved.
      void notifyNearbyPartnersServiceJob(order.toObject()).catch((error) => console.error("[delivery] admin phone service notification failed", error));
    }
    res.json(ok({ order: order.toObject(), customer: { id: String(customer._id), name: customer.name, phone: customer.phone ?? null, created: customerCreated } }, `${service} phone order placed`));
  } catch (e: any) {
    if (e?.code && e?.status) return res.status(e.status).json(fail(e.code, e.message));
    res.status(500).json(fail("SERVICE_PHONE_ORDER_FAILED", e instanceof Error ? e.message : "Could not place service order"));
  }
});

adminRouter.post("/service-orders/:id/assign-partner", async (req: AuthedRequest, res) => {
  try {
    if (!requireSelectedBranchScope(req, res)) return;
    const partnerId = String(req.body?.partnerId ?? "");
    if (!partnerId) return res.status(400).json(fail("PARTNER_REQUIRED", "Choose a delivery partner."));

    const job: any = await ServiceOrder.findById(req.params.id).lean();
    if (!job) return res.status(404).json(fail("SERVICE_ORDER_NOT_FOUND", "Bike Taxi or Parcel request not found."));
    if (!["Food", "Grocery", "Vegetables", "Mart", "Medicine", "Meat", "Bike Taxi", "Parcel"].includes(job.service)) return res.status(400).json(fail("INVALID_SERVICE", "This service cannot be assigned to a delivery partner."));
    if (["DELIVERED", "COMPLETED", "CANCELLED_BY_ADMIN", "CANCELLED_BY_CUSTOMER", "AUTO_CANCELLED"].includes(job.status)) return res.status(409).json(fail("SERVICE_ORDER_FINISHED", "This request is already finished."));
    if (job.partnerId) return res.status(409).json(fail("SERVICE_ORDER_ALREADY_ASSIGNED", "A delivery partner has already accepted this request."));
    if (job.status !== "READY_FOR_PICKUP") return res.status(409).json(fail("SERVICE_ORDER_NOT_READY", "This request is not waiting for a rider."));

    const [automation] = await Promise.all([getAutomationSettings()]);
    const reservation = await withPartnerCapacityLock(partnerId, async (partner) => {
      const workload = await getPartnerWorkload(partnerId);
      const capacityType = job.service === "Parcel" ? "PARCEL" : job.service === "Bike Taxi" ? "RIDE" : "FOOD";
      if (!hasPartnerCapacity(workload, capacityType, automation.dispatch.maxConcurrentFoodOrders)) return { kind: "capacity" as const };
      const assigned = await ServiceOrder.findOneAndUpdate(
        { _id: job._id, service: job.service, partnerId: null, status: "READY_FOR_PICKUP" },
        { $set: { partnerId: partner._id, partnerName: partner.name, status: "PARTNER_ASSIGNED" } },
        { new: true },
      ).lean();
      if (!assigned) return { kind: "race" as const };
      await User.updateOne({ _id: partner._id }, { $set: { partnerBusy: true, partnerLastAssignedAt: new Date() } });
      return { kind: "assigned" as const, partner, assigned };
    });
    if (!reservation.acquired) return res.status(409).json(fail("PARTNER_CAPACITY_BUSY", "That partner is unavailable for another assignment right now."));
    if (reservation.value.kind === "capacity") return res.status(409).json(fail("PARTNER_CAPACITY_REACHED", "That partner already has a job in this service category."));
    if (reservation.value.kind === "race") return res.status(409).json(fail("SERVICE_ORDER_NOT_READY", "This request is no longer waiting for a rider."));
    const { partner, assigned } = reservation.value;

    await writeAuditLog({ actorId: req.user!._id, actorRole: req.user!.role, action: "service_order.assign_partner", entityType: job.service, entityId: String(job._id), before: { partnerId: null, status: job.status }, after: { partnerId: String(partner._id), partnerName: partner.name, status: assigned.status } });
    const assignmentPayload = {
      type: "SERVICE_JOB_ASSIGNED",
      jobId: String(job._id),
      reference: job.reference,
      service: job.service,
      status: assigned.status,
      partnerId: String(partner._id),
      partnerName: partner.name,
      job: assigned,
    };
    emitToPartner(partner._id, "delivery:assigned", assignmentPayload);
    void notifyUser(partner._id, `New ${job.service} assignment`, `${job.reference} has been assigned to you.`, assignmentPayload, "DELIVERY");
    res.json(ok({ job: assigned, partner: { id: String(partner._id), name: partner.name } }, "Rider assigned"));
  } catch (e) {
    res.status(500).json(fail("SERVICE_PARTNER_ASSIGN_FAILED", e instanceof Error ? e.message : "Could not assign rider"));
  }
});

adminRouter.post("/service-orders/:id/reassign-partner", async (req: AuthedRequest, res) => {
  try {
    if (!requireSelectedBranchScope(req, res)) return;
    const partnerId = String(req.body?.partnerId ?? "");
    if (!partnerId) return res.status(400).json(fail("PARTNER_REQUIRED", "Choose the replacement delivery partner."));
    const job: any = await ServiceOrder.findById(req.params.id).lean();
    if (!job) return res.status(404).json(fail("SERVICE_ORDER_NOT_FOUND", "Ride or parcel request not found."));
    if (!["Food", "Grocery", "Vegetables", "Mart", "Medicine", "Meat", "Bike Taxi", "Parcel"].includes(job.service)) return res.status(400).json(fail("INVALID_SERVICE", "This service cannot be reassigned here."));
    if (["DELIVERED", "COMPLETED", "CANCELLED_BY_ADMIN", "CANCELLED_BY_CUSTOMER", "AUTO_CANCELLED"].includes(job.status)) return res.status(409).json(fail("SERVICE_ORDER_FINISHED", "This request is already finished."));
    if (!job.partnerId) return res.status(409).json(fail("SERVICE_ORDER_UNASSIGNED", "This request has no current partner; use Assign partner instead."));
    if (String(job.partnerId) === partnerId) return res.status(400).json(fail("SAME_PARTNER", "Choose a different partner."));

    const reservation = await withPartnerCapacityLock(partnerId, async (partner) => {
      const workload = await getPartnerWorkload(partnerId);
      const type = job.service === "Parcel" ? "PARCEL" : job.service === "Bike Taxi" ? "RIDE" : "FOOD";
      const automation = await getAutomationSettings();
      if (!hasPartnerCapacity(workload, type, automation.dispatch.maxConcurrentFoodOrders)) return { kind: "capacity" as const };
      const reassigned = await ServiceOrder.findOneAndUpdate(
        { _id: job._id, partnerId: job.partnerId, status: job.status },
        { $set: { partnerId: partner._id, partnerName: partner.name } },
        { new: true },
      ).lean();
      if (!reassigned) return { kind: "conflict" as const };
      await User.updateOne({ _id: partner._id }, { $set: { partnerBusy: true, partnerLastAssignedAt: new Date() } });
      return { kind: "ok" as const, partner, reassigned };
    });
    if (!reservation.acquired) return res.status(409).json(fail("PARTNER_UNAVAILABLE", "The replacement partner is inactive, unapproved, offline, or processing another assignment."));
    if (reservation.value.kind === "capacity") return res.status(409).json(fail("PARTNER_CAPACITY_REACHED", "The replacement partner already has an active ride or parcel."));
    if (reservation.value.kind === "conflict") return res.status(409).json(fail("SERVICE_ORDER_CHANGED", "This request changed while you were reassigning it. Refresh and try again."));
    await refreshPartnerBusy(job.partnerId);
    await writeAuditLog({ actorId: req.user!._id, actorRole: req.user!.role, action: "service_order.reassign_partner", entityType: job.service, entityId: String(job._id), before: { partnerId: String(job.partnerId), partnerName: job.partnerName }, after: { partnerId: String(reservation.value.partner._id), partnerName: reservation.value.partner.name } });
    void notifyUser(reservation.value.partner._id, `New ${job.service} assignment`, `${job.reference} has been reassigned to you.`, { type: "SERVICE_JOB_ASSIGNED", jobId: String(job._id), service: job.service });
    res.json(ok({ job: reservation.value.reassigned, partner: { id: String(reservation.value.partner._id), name: reservation.value.partner.name } }, "Partner reassigned"));
  } catch (e) {
    res.status(500).json(fail("SERVICE_PARTNER_REASSIGN_FAILED", e instanceof Error ? e.message : "Could not reassign partner"));
  }
});

// --- Admin overrides (spec section 37) --------------------------------------

adminRouter.post("/orders/:id/reassign-partner", async (req: AuthedRequest, res) => {
  try {
    if (!requireSelectedBranchScope(req, res)) return;
    const order: any = await Order.findById(req.params.id).lean();
    if (!order) return res.status(404).json(fail("ORDER_NOT_FOUND", "Order not found"));
    if (TERMINAL_STATUSES.includes(order.status)) return res.status(409).json(fail("ORDER_TERMINAL", "This order is already finished."));

    if (order.partnerId) {
      await unassignPartner(order._id, "ADMIN_REASSIGN");
      await refreshPartnerBusy(order.partnerId);
    } else if (order.status === "DELIVERY_PARTNER_ASSIGNED") {
      const recovered = await Order.findOneAndUpdate(
        { _id: order._id, partnerId: null, status: "DELIVERY_PARTNER_ASSIGNED" },
        { $set: { status: "READY_FOR_PICKUP", deliveryOfferStatus: "NONE", deliveryOfferExpiresAt: null, deliveryOfferedPartnerIds: [] },
          $push: { events: { event: "ASSIGNMENT_RECOVERY", actorType: "admin", actorId: req.user!._id, at: new Date(), metadata: { reason: "ASSIGNED_STATUS_WITHOUT_PARTNER" } } } },
        { new: true },
      ).lean();
      if (!recovered) return res.status(409).json(fail("ORDER_CHANGED", "This order changed while recovering its assignment. Refresh and try again."));
      await broadcastDeliveryOffer(recovered._id);
    } else {
      const { broadcastDeliveryOffer } = await import("../lib/delivery.js");
      await broadcastDeliveryOffer(order._id);
    }

    await audit(req, "order.reassign", "order", req.params.id, { previousPartnerId: order.partnerId }, {});
    emitToAdmin("order:reassign_requested", { orderId: req.params.id });
    res.json(ok(null, "Reassignment started"));
  } catch (e) {
    res.status(500).json(fail("REASSIGN_FAILED", e instanceof Error ? e.message : "Could not reassign this order"));
  }
});

adminRouter.get("/audit-logs", async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const logs = await AuditLog.find().sort({ createdAt: -1 }).limit(limit).lean();
    res.json(
      ok({
        logs: logs.map((l: any) => ({
          id: String(l._id),
          actorId: l.actorId ? String(l.actorId) : null,
          actorRole: l.actorRole,
          action: l.action,
          entityType: l.entityType,
          entityId: l.entityId,
          before: l.before ?? null,
          after: l.after ?? null,
          at: l.createdAt,
        })),
      }),
    );
  } catch (e) {
    res.status(500).json(fail("AUDIT_LOG_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load the audit log"));
  }
});

adminRouter.get("/support-tickets", async (_req, res) => {
  try {
    const tickets = await SupportTicket.find().sort({ createdAt: -1 }).limit(250).lean();
    const customerIds = tickets.map((ticket: any) => ticket.customerId).filter(Boolean);
    const orderIds = tickets.map((ticket: any) => ticket.orderId).filter(Boolean);
    const [customers, orders] = await Promise.all([
      User.find({ _id: { $in: customerIds } }, { name: 1, email: 1, phone: 1 }).lean(),
      Order.find({ _id: { $in: orderIds } }, { orderNumber: 1, status: 1, bill: 1 }).lean(),
    ]);
    const customerMap = new Map(customers.map((customer: any) => [String(customer._id), customer]));
    const orderMap = new Map(orders.map((order: any) => [String(order._id), order]));
    res.json(
      ok({
        tickets: tickets.map((ticket: any) => {
          const customer = customerMap.get(String(ticket.customerId));
          const order = ticket.orderId ? orderMap.get(String(ticket.orderId)) : null;
          return {
            id: String(ticket._id),
            ticketNumber: ticket.ticketNumber,
            customerId: String(ticket.customerId),
            customerName: customer?.name ?? "Customer",
            customerContact: customer?.email ?? customer?.phone ?? "",
            orderId: ticket.orderId ? String(ticket.orderId) : null,
            orderNumber: order?.orderNumber ?? null,
            orderStatus: order?.status ?? null,
            category: ticket.category,
            subject: ticket.subject,
            message: ticket.message ?? "",
            status: ticket.status,
            createdAt: ticket.createdAt,
            updatedAt: ticket.updatedAt,
          };
        }),
      }),
    );
  } catch (e) {
    res.status(500).json(fail("SUPPORT_TICKETS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load support tickets"));
  }
});

adminRouter.patch("/support-tickets/:id/status", async (req: AuthedRequest, res) => {
  try {
    const status = String(req.body?.status ?? "").toUpperCase();
    if (!["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"].includes(status)) return res.status(400).json(fail("INVALID_STATUS", "Choose a valid ticket status"));
    const before = await SupportTicket.findById(req.params.id).lean();
    if (!before) return res.status(404).json(fail("TICKET_NOT_FOUND", "Support ticket not found"));
    const ticket: any = await SupportTicket.findByIdAndUpdate(req.params.id, { $set: { status } }, { new: true }).lean();
    await audit(req, "support_ticket.status", "support_ticket", req.params.id, before, ticket);
    emitToAdmin("support_ticket:updated", { id: req.params.id, status });
    res.json(ok({ ticket: { id: String(ticket._id), ticketNumber: ticket.ticketNumber, status: ticket.status } }, "Support ticket updated"));
  } catch (e) {
    res.status(500).json(fail("SUPPORT_TICKET_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update support ticket"));
  }
});

// --- Platform pricing & discounts ("admin can set the discount thing and
// --- Finance --------------------------------------------------------------
// Finance is derived from immutable order bill snapshots. Older food orders
// created before settlement snapshots existed are clearly counted as legacy
// estimates instead of silently presenting guessed values as exact.

adminRouter.get("/finance", async (_req, res) => {
  try {
    const [foodOrders, serviceOrders, currentPricing, restaurants] = await Promise.all([
      Order.find({}, { orderNumber: 1, restaurantId: 1, restaurantName: 1, status: 1, paymentStatus: 1, bill: 1, createdAt: 1 }).lean(),
      ServiceOrder.find({}, { reference: 1, service: 1, vendorId: 1, vendorName: 1, status: 1, total: 1, details: 1, createdAt: 1 }).lean(),
      getPricingSettings(),
      Restaurant.find({}, { commissionPercent: 1 }).lean(),
    ]);
    const commissionByRestaurant = new Map((restaurants as any[]).map((restaurant) => [String(restaurant._id), restaurant.commissionPercent]));
    const foodFinancials = financialsForVendorOrders(foodOrders as any[], (order: any) => commissionByRestaurant.get(String(order.restaurantId)) ?? currentPricing.vendorCommissionPercent);
    const foodFinancialsById = new Map(foodFinancials.map((row: any) => [row.orderId, row]));

    const successful = new Set(["DELIVERED", "COMPLETED"]);
    const cancelled = new Set(["VENDOR_REJECTED", "CANCELLED_BY_CUSTOMER", "CANCELLED_BY_ADMIN", "AUTO_CANCELLED", "CANCELLED"]);
    const rows: any[] = [];
    let legacyEstimatedOrders = 0;

    for (const order of foodOrders as any[]) {
      const bill = order.bill ?? {};
      const netFood = Math.max(0, Number(bill.itemTotal ?? 0) - Number(bill.restaurantDiscount ?? 0) - Number(bill.couponDiscount ?? 0));
      const vendorFinancial = foodFinancialsById.get(String(order._id)) as any;
      const hasSnapshot = !vendorFinancial?.estimated && bill.deliveryPartnerPayout !== undefined;
      if (!hasSnapshot) legacyEstimatedOrders += 1;
      const vendorCommission = Number(vendorFinancial?.commission ?? 0);
      const vendorPayable = Number(vendorFinancial?.payable ?? Math.max(0, netFood - vendorCommission));
      const partnerPayout = bill.deliveryPartnerPayout === undefined ? currentPricing.deliveryPartnerPayout : Number(bill.deliveryPartnerPayout ?? 0);
      const platformGross = Number(bill.platformFee ?? 0) + Number(bill.deliveryFee ?? 0) + vendorCommission;
      rows.push({
        id: String(order._id), reference: order.orderNumber, service: "Food", vendorId: String(order.restaurantId), vendorName: order.restaurantName,
        status: order.status, total: Number(bill.total ?? 0), itemTotal: Number(bill.itemTotal ?? 0), discounts: Number(bill.restaurantDiscount ?? 0) + Number(bill.couponDiscount ?? 0),
        taxes: Number(bill.taxes ?? 0), platformFees: Number(bill.platformFee ?? 0) + Number(bill.deliveryFee ?? 0), vendorCommission, vendorPayable,
        partnerPayout, platformGross, platformNet: platformGross - partnerPayout,
        vendorPaid: Number(bill.settlementPaid ?? 0), vendorPending: Math.max(0, vendorPayable - Number(bill.settlementPaid ?? 0)),
        completed: successful.has(order.status), cancelled: cancelled.has(order.status), createdAt: order.createdAt,
      });
    }

    for (const order of serviceOrders as any[]) {
      const details = order.details ?? {};
      const isCommerce = ["Grocery", "Vegetables", "Mart"].includes(order.service);
      const subtotal = Number(details.subtotal ?? (isCommerce ? order.total : 0));
      const feeSnapshot = details.fees !== undefined
        ? Number(details.fees)
        : Number(details.platformFee ?? 0) + Number(details.deliveryFee ?? 0);
      const platformFees = feeSnapshot || (isCommerce ? Math.max(0, Number(order.total ?? 0) - subtotal - Number(details.taxes ?? 0)) : 0);
      const partnerPayout = Number(details.partnerPayout ?? 0);
      const vendorPayable = Number(details.vendorPayable ?? (isCommerce ? subtotal : 0));
      rows.push({
        id: String(order._id), reference: order.reference, service: order.service, vendorId: order.vendorId ? String(order.vendorId) : null, vendorName: order.vendorName,
        status: order.status, total: Number(order.total ?? 0), itemTotal: subtotal, discounts: Number(details.discounts ?? 0), taxes: Number(details.taxes ?? 0),
        platformFees, vendorCommission: Number(details.vendorCommission ?? 0), vendorPayable, partnerPayout,
        platformGross: platformFees + Number(details.vendorCommission ?? 0), platformNet: platformFees + Number(details.vendorCommission ?? 0) - partnerPayout,
        vendorPaid: 0, vendorPending: 0,
        completed: successful.has(order.status), cancelled: cancelled.has(order.status), createdAt: order.createdAt,
      });
    }

    const recognized = rows.filter((row) => row.completed);
    const sum = (field: string) => Math.round(recognized.reduce((total, row) => total + Number(row[field] ?? 0), 0));
    const byServiceMap = new Map<string, any>();
    const vendorMap = new Map<string, any>();
    for (const row of recognized) {
      const service = byServiceMap.get(row.service) ?? { service: row.service, orders: 0, customerRevenue: 0, platformNetRevenue: 0, vendorPayable: 0, partnerPayout: 0 };
      service.orders += 1; service.customerRevenue += row.total; service.platformNetRevenue += row.platformNet; service.vendorPayable += row.vendorPayable; service.partnerPayout += row.partnerPayout;
      byServiceMap.set(row.service, service);
      if (row.vendorId && row.service === "Food") {
        const vendor = vendorMap.get(row.vendorId) ?? { vendorId: row.vendorId, vendorName: row.vendorName || "Vendor", orders: 0, grossFoodSales: 0, commission: 0, payable: 0, paid: 0, pending: 0 };
        vendor.orders += 1; vendor.grossFoodSales += row.itemTotal; vendor.commission += row.vendorCommission; vendor.payable += row.vendorPayable; vendor.paid += row.vendorPaid; vendor.pending += row.vendorPending;
        vendorMap.set(row.vendorId, vendor);
      }
    }

    res.json(ok({
      summary: {
        recognizedOrders: recognized.length,
        pendingOrders: rows.filter((row) => !row.completed && !row.cancelled).length,
        cancelledOrders: rows.filter((row) => row.cancelled).length,
        customerRevenue: sum("total"), merchandiseValue: sum("itemTotal"), discounts: sum("discounts"), taxes: sum("taxes"),
        platformGrossRevenue: sum("platformGross"), platformNetRevenue: sum("platformNet"), vendorPayable: sum("vendorPayable"), vendorPaid: sum("vendorPaid"), vendorPending: sum("vendorPending"), partnerPayable: sum("partnerPayout"),
        legacyEstimatedOrders,
      },
      byService: [...byServiceMap.values()].sort((a, b) => b.customerRevenue - a.customerRevenue),
      vendorSettlements: [...vendorMap.values()].sort((a, b) => b.pending - a.pending),
      recent: rows.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).slice(0, 100),
    }));
  } catch (e) {
    res.status(500).json(fail("FINANCE_UNAVAILABLE", e instanceof Error ? e.message : "Unable to calculate finance"));
  }
});

adminRouter.get("/finance/settlements/:vendorId", async (req: AuthedRequest, res) => {
  if (!canAdmin(req.user!)) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can view and record vendor payouts."));
  try {
    const restaurant: any = await Restaurant.findById(req.params.vendorId).lean();
    if (!restaurant) return res.status(404).json(fail("VENDOR_NOT_FOUND", "Vendor not found."));
    const [orders, payouts, pricing] = await Promise.all([
      Order.find({ restaurantId: restaurant._id, status: "DELIVERED" }).sort({ updatedAt: -1 }).limit(5000).lean(),
      VendorSettlement.find({ vendorId: restaurant._id }).sort({ paidAt: -1 }).limit(1000).lean(),
      getPricingSettings(),
    ]);
    const rows = await financialsForVendorOrders(orders, restaurant.commissionPercent ?? pricing.vendorCommissionPercent);
    res.json(ok({
      vendor: { id: String(restaurant._id), name: restaurant.name, commissionPercent: restaurant.commissionPercent ?? pricing.vendorCommissionPercent, settlementFrequency: restaurant.settlementFrequency ?? "WEEKLY" },
      orders: rows,
      payouts: payouts.map((payout: any) => ({ id: String(payout._id), frequency: payout.frequency, periodKey: payout.periodKey, payoutAmount: payout.payoutAmount, paymentMethod: payout.paymentMethod, paymentReference: payout.paymentReference, notes: payout.notes, paidAt: payout.paidAt, orderAllocations: payout.orderAllocations })),
      totals: rows.reduce((totals: any, row: any) => ({ merchandiseValue: totals.merchandiseValue + row.merchandiseValue, discounts: totals.discounts + row.discounts, commission: totals.commission + row.commission, payable: totals.payable + row.payable, paid: totals.paid + row.paid, pending: totals.pending + row.pending }), { merchandiseValue: 0, discounts: 0, commission: 0, payable: 0, paid: 0, pending: 0 }),
    }));
  } catch (error) {
    res.status(500).json(fail("SETTLEMENTS_UNAVAILABLE", error instanceof Error ? error.message : "Unable to load vendor settlements"));
  }
});

adminRouter.post("/finance/settlements", async (req: AuthedRequest, res) => {
  if (!canAdmin(req.user!)) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can record vendor payouts."));
  const body = req.body ?? {};
  const vendorId = String(body.vendorId ?? "");
  const frequency = String(body.frequency ?? "") as SettlementFrequency;
  const orderIds = [...new Set(Array.isArray(body.orderIds) ? body.orderIds.map(String).filter(Boolean) : [])];
  const paymentMethod = String(body.paymentMethod ?? "");
  const paymentReference = String(body.paymentReference ?? "").trim().slice(0, 120) || null;
  const notes = String(body.notes ?? "").trim().slice(0, 500);
  if (!vendorId || !["PER_ORDER", "DAILY", "WEEKLY"].includes(frequency) || !orderIds.length || orderIds.length > 500) return res.status(400).json(fail("INVALID_SETTLEMENT", "Choose a vendor, settlement period, and between 1 and 500 orders."));
  if (frequency === "PER_ORDER" && orderIds.length !== 1) return res.status(400).json(fail("INVALID_SETTLEMENT", "Per-order payouts must contain exactly one order."));
  if (!["BANK_TRANSFER", "UPI", "CASH", "OTHER"].includes(paymentMethod)) return res.status(400).json(fail("INVALID_PAYMENT_METHOD", "Choose a valid payment method."));
  try {
    const restaurant: any = await Restaurant.findById(vendorId);
    if (!restaurant) return res.status(404).json(fail("VENDOR_NOT_FOUND", "Vendor not found."));
    const [orders, pricing] = await Promise.all([
      Order.find({ _id: { $in: orderIds }, restaurantId: restaurant._id, status: "DELIVERED" }).lean(),
      getPricingSettings(),
    ]);
    if (orders.length !== orderIds.length) return res.status(409).json(fail("ORDERS_NOT_ELIGIBLE", "One or more orders are missing, belong to another vendor, or are not delivered."));
    const rows = await financialsForVendorOrders(orders, restaurant.commissionPercent ?? pricing.vendorCommissionPercent);
    const periods = rows.map((row: any) => settlementPeriod(new Date(row.deliveredAt), frequency));
    if (new Set(periods.map((period) => period.key)).size !== 1) return res.status(400).json(fail("MIXED_SETTLEMENT_PERIOD", "Select orders from one settlement period at a time."));
    const requestedAmount = body.amount === undefined || body.amount === null || body.amount === "" ? rows.reduce((sum: number, row: any) => sum + row.pending, 0) : Number(body.amount);
    const available = rows.reduce((sum: number, row: any) => sum + row.pending, 0);
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0 || requestedAmount > available) return res.status(400).json(fail("INVALID_SETTLEMENT_AMOUNT", `Payment must be greater than zero and no more than ₹${available}.`));
    let unallocated = Math.round(requestedAmount * 100) / 100;
    const allocations: { orderId: string; orderNumber: string; amount: number }[] = [];
    for (const row of [...rows].sort((a: any, b: any) => a.deliveredAt.localeCompare(b.deliveredAt))) {
      if (unallocated <= 0) break;
      const amount = Math.min(row.pending, unallocated);
      if (amount > 0) allocations.push({ orderId: row.orderId, orderNumber: row.orderNumber, amount: Math.round(amount * 100) / 100 });
      unallocated = Math.round((unallocated - amount) * 100) / 100;
    }
    if (unallocated > 0) return res.status(409).json(fail("SETTLEMENT_BALANCE_CHANGED", "The outstanding balance changed. Refresh settlements and try again."));

    const period = periods[0];
    const periodKey = frequency === "PER_ORDER" ? rows[0].orderNumber : period.key;
    const session = await Order.db.startSession();
    let settlement: any = null;
    try {
      await session.withTransaction(async () => {
        for (const allocation of allocations) {
          const row: any = rows.find((item: any) => item.orderId === allocation.orderId);
          const updated = await Order.updateOne({
            _id: allocation.orderId, restaurantId: restaurant._id, status: "DELIVERED",
            $expr: { $lte: [{ $add: [{ $ifNull: ["$bill.settlementPaid", 0] }, allocation.amount] }, row.payable] },
          }, { $inc: { "bill.settlementPaid": allocation.amount } }, { session });
          if (updated.modifiedCount !== 1) throw new Error("SETTLEMENT_BALANCE_CHANGED");
        }
        [settlement] = await VendorSettlement.create([{
          tenantId: restaurant.tenantId ?? null, branchId: restaurant.branchId ?? null, vendorId: restaurant._id, vendorName: restaurant.name,
          frequency, periodKey, periodStart: period.start, periodEnd: period.end, orderAllocations: allocations,
          merchandiseValue: rows.reduce((sum: number, row: any) => sum + row.merchandiseValue, 0),
          discounts: rows.reduce((sum: number, row: any) => sum + row.discounts, 0),
          commission: rows.reduce((sum: number, row: any) => sum + row.commission, 0), payoutAmount: requestedAmount,
          paymentMethod, paymentReference, notes, paidAt: new Date(), recordedBy: req.user!._id,
        }], { session });
        await recordSettlement("vendor",settlement,orders,req.user!,session);
      });
    } finally { await session.endSession(); }
    await audit(req, "vendor.settlement.record", "vendor_settlement", String(settlement._id), null, { vendorId, frequency, periodKey, amount: requestedAmount, paymentMethod, paymentReference, orderIds });
    res.status(201).json(ok({ settlement: { id: String(settlement._id), payoutAmount: settlement.payoutAmount, frequency: settlement.frequency, periodKey: settlement.periodKey, paidAt: settlement.paidAt } }, "Vendor payment recorded"));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to record payment";
    const conflict = message === "SETTLEMENT_BALANCE_CHANGED" || (error as any)?.code === 112 || (error as any)?.codeName === "WriteConflict";
    res.status(conflict ? 409 : 500).json(fail(conflict ? "SETTLEMENT_BALANCE_CHANGED" : "SETTLEMENT_RECORD_FAILED", conflict ? "The outstanding balance changed. Refresh settlements and try again." : message));
  }
});

function partnerEarningsRows(foodOrders: any[], serviceOrders: any[], payoutPercentByPartner: Map<string, number>) {
  const food = foodOrders.map((order) => {
    const deliveredAt = orderDeliveredAt(order);
    const bill = order.bill ?? {};
    const deliveryFee = Math.max(0, Number(bill.deliveryFee ?? 0));
    const savedPercent = bill.partnerPayoutPercent;
    const estimated = bill.deliveryPartnerPayout === undefined || bill.deliveryPartnerPayout === null || savedPercent === undefined || savedPercent === null || (Number(bill.deliveryPartnerPayout) <= 0 && deliveryFee > 0);
    const payoutPercent = estimated
      ? payoutPercentByPartner.get(String(order.partnerId)) ?? 90
      : Number(savedPercent);
    const payable = estimated
      ? Math.round(deliveryFee * payoutPercent / 100)
      : Math.max(0, Number(bill.deliveryPartnerPayout ?? 0));
    const paid = Math.min(payable, Math.max(0, Number(order.bill?.partnerSettlementPaid ?? 0)));
    return { source: "FOOD", orderId: String(order._id), orderNumber: order.orderNumber, deliveredAt: deliveredAt.toISOString(), distanceKm: Number(bill.deliveryDistanceKm ?? order.remainingDistanceKm ?? 0), deliveryFee, payoutPercent, payable, paid, pending: Math.max(0, payable - paid), estimated };
  });
  const services = serviceOrders.map((order) => {
    const details = order.details ?? {};
    const deliveredAt = new Date(order.updatedAt ?? order.createdAt);
    const deliveryFee = Math.max(0, Number(details.deliveryFee ?? details.fare ?? 0));
    const savedPercent = details.partnerPayoutPercent;
    const estimated = details.partnerPayout === undefined || details.partnerPayout === null || savedPercent === undefined || savedPercent === null || (Number(details.partnerPayout) <= 0 && deliveryFee > 0);
    const payoutPercent = estimated
      ? payoutPercentByPartner.get(String(order.partnerId)) ?? 90
      : Number(savedPercent);
    const payable = estimated
      ? Math.round(deliveryFee * payoutPercent / 100)
      : Math.max(0, Number(details.partnerPayout ?? 0));
    const paid = Math.min(payable, Math.max(0, Number(details.partnerSettlementPaid ?? 0)));
    const commerce = ["Grocery", "Vegetables", "Mart", "Medicine", "Meat"].includes(String(order.service));
    return { source: commerce ? "STORE" : "SERVICE", orderId: String(order._id), orderNumber: order.reference, deliveredAt: deliveredAt.toISOString(), distanceKm: Number(details.distanceKm ?? 0), deliveryFee, payoutPercent, payable, paid, pending: Math.max(0, payable - paid), estimated };
  });
  return [...food, ...services].sort((a, b) => b.deliveredAt.localeCompare(a.deliveredAt));
}

adminRouter.get("/finance/partner-settlements", async (req: AuthedRequest, res) => {
  if (!canAdmin(req.user!)) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can view partner settlement accounts."));
  try {
    const partners: any[] = await User.find({ role: "DELIVERY_PARTNER" }).sort({ name: 1 }).limit(2000).lean();
    const [food, services] = await Promise.all([
      Order.find({ status: "DELIVERED", partnerId: { $ne: null } }).lean(),
      ServiceOrder.find({ status: { $in: ["DELIVERED", "COMPLETED"] }, partnerId: { $ne: null } }).lean(),
    ]);
    const payoutPercentByPartner = new Map(partners.map((partner) => [String(partner._id), Number(partner.deliveryPayoutPercent ?? 90)]));
    const rows = partnerEarningsRows(food, services, payoutPercentByPartner);
    const ownerByOrderId = new Map<string, string>();
    for (const order of [...food, ...services] as any[]) ownerByOrderId.set(String(order._id), String(order.partnerId));
    const summaries = partners.map((partner) => {
      const entries = rows.filter((row) => ownerByOrderId.get(row.orderId) === String(partner._id));
      return { partnerId: String(partner._id), partnerName: partner.name, deliveryPayoutPercent: partner.deliveryPayoutPercent ?? 90, settlementFrequency: partner.settlementFrequency ?? "WEEKLY", deliveries: entries.length, earned: entries.reduce((n, row) => n + row.payable, 0), paid: entries.reduce((n, row) => n + row.paid, 0), pending: entries.reduce((n, row) => n + row.pending, 0) };
    }).filter((row) => row.deliveries > 0).sort((a, b) => b.pending - a.pending);
    res.json(ok({ partners: summaries }));
  } catch (error) { res.status(500).json(fail("PARTNER_SETTLEMENTS_UNAVAILABLE", error instanceof Error ? error.message : "Unable to load partner settlement accounts")); }
});

adminRouter.get("/finance/partner-settlements/:partnerId", async (req: AuthedRequest, res) => {
  if (!canAdmin(req.user!)) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can view partner settlement accounts."));
  try {
    const partner: any = await User.findOne({ _id: req.params.partnerId, role: "DELIVERY_PARTNER" }).lean();
    if (!partner) return res.status(404).json(fail("PARTNER_NOT_FOUND", "Delivery partner not found."));
    const [food, services, payouts] = await Promise.all([
      Order.find({ partnerId: partner._id, status: "DELIVERED" }).sort({ updatedAt: -1 }).limit(5000).lean(),
      ServiceOrder.find({ partnerId: partner._id, status: { $in: ["DELIVERED", "COMPLETED"] } }).sort({ updatedAt: -1 }).limit(5000).lean(),
      PartnerSettlement.find({ partnerId: partner._id }).sort({ paidAt: -1 }).limit(1000).lean(),
    ]);
    const orders = partnerEarningsRows(food, services, new Map([[String(partner._id), Number(partner.deliveryPayoutPercent ?? 90)]]));
    const group = (frequency: SettlementFrequency) => {
      const rows = new Map<string, any>();
      for (const order of orders) {
        const period = settlementPeriod(new Date(order.deliveredAt), frequency);
        const row = rows.get(period.key) ?? { key: period.key, start: period.start.toISOString(), end: period.end.toISOString(), deliveries: 0, deliveryFees: 0, earned: 0, paid: 0, pending: 0 };
        row.deliveries++; row.deliveryFees += order.deliveryFee; row.earned += order.payable; row.paid += order.paid; row.pending += order.pending; rows.set(period.key, row);
      }
      return [...rows.values()].sort((a, b) => b.start.localeCompare(a.start));
    };
    res.json(ok({
      partner: { id: String(partner._id), name: partner.name, deliveryPayoutPercent: partner.deliveryPayoutPercent ?? 90, settlementFrequency: partner.settlementFrequency ?? "WEEKLY" },
      orders, daily: group("DAILY"), weekly: group("WEEKLY"),
      payouts: payouts.map((p: any) => ({ id: String(p._id), frequency: p.frequency, periodKey: p.periodKey, amount: p.payoutAmount, paymentMethod: p.paymentMethod, paymentReference: p.paymentReference, notes: p.notes, paidAt: p.paidAt, deliveries: p.orderAllocations.length })),
      totals: orders.reduce((t, row) => ({ deliveryFees: t.deliveryFees + row.deliveryFee, earned: t.earned + row.payable, paid: t.paid + row.paid, pending: t.pending + row.pending }), { deliveryFees: 0, earned: 0, paid: 0, pending: 0 }),
    }));
  } catch (error) { res.status(500).json(fail("PARTNER_SETTLEMENTS_UNAVAILABLE", error instanceof Error ? error.message : "Unable to load partner settlements")); }
});

adminRouter.post("/finance/partner-settlements", async (req: AuthedRequest, res) => {
  if (!canAdmin(req.user!)) return res.status(403).json(fail("FORBIDDEN", "Only Super Admin can record partner payouts."));
  const body = req.body ?? {};
  const partnerId = String(body.partnerId ?? "");
  const frequency = String(body.frequency ?? "") as SettlementFrequency;
  const selections = Array.isArray(body.allocations) ? body.allocations : [];
  const paymentMethod = String(body.paymentMethod ?? "");
  const allocationsRequested = [...new Map(selections.filter((x: any) => ["FOOD", "STORE", "SERVICE"].includes(String(x.source))).map((x: any) => [`${x.source}:${String(x.orderId)}`, { source: String(x.source), orderId: String(x.orderId) }])).values()];
  if (!partnerId || !["PER_ORDER", "DAILY", "WEEKLY"].includes(frequency) || !allocationsRequested.length || allocationsRequested.length > 500) return res.status(400).json(fail("INVALID_SETTLEMENT", "Choose a partner, settlement period, and eligible deliveries."));
  if (frequency === "PER_ORDER" && allocationsRequested.length !== 1) return res.status(400).json(fail("INVALID_SETTLEMENT", "Per-delivery payments must select exactly one delivery."));
  if (!["BANK_TRANSFER", "UPI", "CASH", "OTHER"].includes(paymentMethod)) return res.status(400).json(fail("INVALID_PAYMENT_METHOD", "Choose a valid payment method."));
  try {
    const partner: any = await User.findOne({ _id: partnerId, role: "DELIVERY_PARTNER" }).lean();
    if (!partner) return res.status(404).json(fail("PARTNER_NOT_FOUND", "Delivery partner not found."));
    const ids = allocationsRequested.map((x: any) => x.orderId);
    const [food, services] = await Promise.all([
      Order.find({ _id: { $in: ids }, partnerId: partner._id, status: "DELIVERED" }).lean(),
      ServiceOrder.find({ _id: { $in: ids }, partnerId: partner._id, status: { $in: ["DELIVERED", "COMPLETED"] } }).lean(),
    ]);
    const payoutPercent = Number(partner.deliveryPayoutPercent ?? 90);
    const allRows = partnerEarningsRows(food, services, new Map([[String(partner._id), payoutPercent]]));
    const sourceRows = new Map(allRows.map((row) => [`${row.source}:${row.orderId}`, row]));
    const rows = allocationsRequested.map((x: any) => sourceRows.get(`${x.source}:${x.orderId}`)).filter(Boolean) as any[];
    if (rows.length !== allocationsRequested.length) return res.status(409).json(fail("ORDERS_NOT_ELIGIBLE", "One or more deliveries are missing, not completed, or belong to another partner."));
    const periods = rows.map((row) => settlementPeriod(new Date(row.deliveredAt), frequency));
    if (new Set(periods.map((p) => p.key)).size !== 1) return res.status(400).json(fail("MIXED_SETTLEMENT_PERIOD", "Select deliveries from one settlement period at a time."));
    const amount = body.amount === undefined || body.amount === null || body.amount === "" ? rows.reduce((sum, row) => sum + row.pending, 0) : Number(body.amount);
    const available = rows.reduce((sum, row) => sum + row.pending, 0);
    if (!Number.isFinite(amount) || amount <= 0 || amount > available) return res.status(400).json(fail("INVALID_SETTLEMENT_AMOUNT", `Payment must be greater than zero and no more than ₹${available}.`));
    let rest = Math.round(amount * 100) / 100;
    const allocations: any[] = [];
    for (const row of [...rows].sort((a, b) => a.deliveredAt.localeCompare(b.deliveredAt))) {
      if (rest <= 0) break;
      const value = Math.round(Math.min(row.pending, rest) * 100) / 100;
      if (value > 0) allocations.push({ source: row.source, orderId: row.orderId, orderNumber: row.orderNumber, amount: value });
      rest = Math.round((rest - value) * 100) / 100;
    }
    if (rest > 0) return res.status(409).json(fail("SETTLEMENT_BALANCE_CHANGED", "Refresh this partner balance and try again."));
    const period = periods[0];
    const session = await Order.db.startSession();
    let settlement: any;
    try {
      await session.withTransaction(async () => {
        for (const allocation of allocations) {
          const isFood = allocation.source === "FOOD";
          const Model: any = isFood ? Order : ServiceOrder;
          const path = isFood ? "bill.partnerSettlementPaid" : "details.partnerSettlementPaid";
          const payablePath = isFood ? "$bill.deliveryPartnerPayout" : "$details.partnerPayout";
          const allocationRow = rows.find((row) => row.source === allocation.source && row.orderId === allocation.orderId)!;
          if (allocationRow.estimated) {
            const payoutPath = isFood ? "bill.deliveryPartnerPayout" : "details.partnerPayout";
            const percentPath = isFood ? "bill.partnerPayoutPercent" : "details.partnerPayoutPercent";
            const initialized = await Model.updateOne({
              _id: allocation.orderId,
              partnerId: partner._id,
              status: isFood ? "DELIVERED" : { $in: ["DELIVERED", "COMPLETED"] },
              [percentPath]: null,
            }, { $set: { [payoutPath]: allocationRow.payable, [percentPath]: payoutPercent } }, { session });
            if (initialized.modifiedCount !== 1) throw new Error("SETTLEMENT_BALANCE_CHANGED");
          }
          const updated = await Model.updateOne({ _id: allocation.orderId, partnerId: partner._id, status: isFood ? "DELIVERED" : { $in: ["DELIVERED", "COMPLETED"] }, $expr: { $lte: [{ $add: [{ $ifNull: [`$${path}`, 0] }, allocation.amount] }, { $ifNull: [payablePath, 0] }] } }, { $inc: { [path]: allocation.amount } }, { session });
          if (updated.modifiedCount !== 1) throw new Error("SETTLEMENT_BALANCE_CHANGED");
        }
        [settlement] = await PartnerSettlement.create([{
          tenantId: partner.tenantId ?? null, partnerId: partner._id, partnerName: partner.name, frequency, periodKey: frequency === "PER_ORDER" ? rows[0].orderNumber : period.key,
          periodStart: period.start, periodEnd: period.end, orderAllocations: allocations, payoutAmount: amount, paymentMethod,
          paymentReference: String(body.paymentReference ?? "").trim().slice(0, 120) || null, notes: String(body.notes ?? "").trim().slice(0, 500), recordedBy: req.user!._id,
        }], { session });
        await recordSettlement("partner",settlement,[...food,...services],req.user!,session);
      });
    } finally { await session.endSession(); }
    await audit(req, "partner.settlement.record", "partner_settlement", String(settlement._id), null, { partnerId, frequency, amount, allocations });
    res.status(201).json(ok({ settlement: { id: String(settlement._id), amount: settlement.payoutAmount, frequency, periodKey: settlement.periodKey, paidAt: settlement.paidAt } }, "Partner payment recorded"));
  } catch (error) {
    const conflict = error instanceof Error && error.message === "SETTLEMENT_BALANCE_CHANGED";
    res.status(conflict ? 409 : 500).json(fail(conflict ? "SETTLEMENT_BALANCE_CHANGED" : "SETTLEMENT_RECORD_FAILED", conflict ? "Refresh this partner balance and try again." : error instanceof Error ? error.message : "Unable to record partner payment"));
  }
});

// percentage things and everything should handle from admin only") --------

adminRouter.get("/pricing-settings", async (_req, res) => {
  try {
    res.json(ok({ pricing: await getPricingSettings() }));
  } catch (e) {
    res.status(500).json(fail("PRICING_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load pricing settings"));
  }
});

adminRouter.patch("/pricing-settings", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const patch: Record<string, number> = {};
    for (const field of ["deliveryFee", "deliveryBaseKm", "deliveryBaseFee", "deliveryAdditionalPerKm", "defaultDeliveryPayoutPercent", "platformFee", "taxRatePercent", "restaurantDiscountThreshold", "restaurantDiscountAmount", "vendorCommissionPercent", "deliveryPartnerPayout"]) {
      if (body[field] === undefined) continue;
      const value = Number(body[field]);
      if (!Number.isFinite(value) || value < 0) return res.status(400).json(fail("INVALID_VALUE", `${field} must be a non-negative number.`));
      if ((field === "taxRatePercent" || field === "vendorCommissionPercent" || field === "defaultDeliveryPayoutPercent") && value > 100) return res.status(400).json(fail("INVALID_VALUE", `${field} cannot exceed 100%.`));
      patch[field] = value;
    }
    const before = await getPricingSettings();
    const pricing = await updatePricingSettings(patch);
    await audit(req, "pricing.update", "pricing_settings", "food", before, pricing);
    res.json(ok({ pricing }, "Pricing updated"));
  } catch (e) {
    res.status(500).json(fail("PRICING_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update pricing settings"));
  }
});

// --- Recommendation engine settings ----------------------------------------
// Admin-editable knobs for the personalization engine (counts, cache TTL,
// min-signal threshold and the scoring weights). Mirrors the pricing-settings
// pattern so the engine can be tuned without a redeploy.

adminRouter.get("/recommendations-settings", async (_req, res) => {
  try {
    res.json(ok({ recommendations: await getRecSettings() }));
  } catch (e) {
    res.status(500).json(fail("REC_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load recommendation settings"));
  }
});

adminRouter.patch("/recommendations-settings", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const patch: Record<string, unknown> = {};
    const num = (field: string, min: number, max: number) => {
      if (body[field] === undefined) return;
      const value = Number(body[field]);
      if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${field} must be a number between ${min} and ${max}.`);
      patch[field] = value;
    };
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
    num("count", 1, 50);
    num("fallbackCount", 1, 20);
    num("cacheSeconds", 0, 3600);
    num("minSignal", 0, 100000);
    if (body.weights && typeof body.weights === "object") {
      const w: Record<string, unknown> = {};
      for (const key of ["search", "view", "addToCart", "purchase", "favorite"]) {
        if ((body.weights as Record<string, unknown>)[key] !== undefined) w[key] = Number((body.weights as Record<string, unknown>)[key]);
      }
      if ((body.weights as Record<string, unknown>).recencyHalfLifeDays !== undefined) w.recencyHalfLifeDays = Number((body.weights as Record<string, unknown>).recencyHalfLifeDays);
      if (Object.keys(w).length) patch.weights = w;
    }
    const before = await getRecSettings();
    const recommendations = await updateRecSettings(patch);
    await audit(req, "recommendations.update", "recommendations_settings", "recommendations", before, recommendations);
    res.json(ok({ recommendations }, "Recommendation settings updated"));
  } catch (e) {
    res.status(400).json(fail("REC_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update recommendation settings"));
  }
});

// --- Automation control center foundation ---------------------------------
adminRouter.get("/automation/settings", async (_req, res) => {
  try {
    const automation = await getAutomationSettings();
    res.json(ok({ automation, settings: automation }));
  } catch (e) {
    res.status(500).json(fail("AUTOMATION_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load automation settings"));
  }
});

adminRouter.patch("/automation/settings", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const before = await getAutomationSettings();
    const automation = await updateAutomationSettings({
      featureFlags: body.featureFlags,
      dispatch: body.dispatch,
      vendor: body.vendor,
    });
    await audit(req, "automation.update", "setting", "automation", before, automation);
    res.json(ok({ automation, settings: automation }, "Automation settings updated"));
  } catch (e) {
    res.status(500).json(fail("AUTOMATION_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update automation settings"));
  }
});

adminRouter.get("/service-pricing", async (_req, res) => {
  try {
    const rows = await PricingRule.find().sort({ _id: 1 }).lean();
    res.json(ok({
      pricing: rows.map((row: any) => ({
        service: row._id,
        baseFare: row.baseFare,
        perKm: row.perKm,
        platformFee: row.platformFee,
        partnerPayoutPercent: row.partnerPayoutPercent ?? 80,
        firstRidePromoEnabled: row._id === "Bike Taxi" ? row.firstRidePromoEnabled !== false : false,
        firstRidePromoTotal: row.firstRidePromoTotal ?? 9,
        firstRidePromoMaxKm: row.firstRidePromoMaxKm ?? 3,
      })),
    }));
  } catch (e) {
    res.status(500).json(fail("SERVICE_PRICING_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load service pricing"));
  }
});

adminRouter.patch("/service-pricing/:service", async (req: AuthedRequest, res) => {
  try {
    const service = req.params.service === "Bike Taxi" ? "Bike Taxi" : req.params.service === "Parcel" ? "Parcel" : "";
    if (!service) return res.status(400).json(fail("INVALID_SERVICE", "Only Bike Taxi and Parcel pricing can be edited here."));
    const body = req.body ?? {};
    const patch: Record<string, number | boolean> = {};
    for (const field of ["baseFare", "perKm", "platformFee", "partnerPayoutPercent"]) {
      if (body[field] === undefined) continue;
      const value = Number(body[field]);
      if (!Number.isFinite(value) || value < 0) return res.status(400).json(fail("INVALID_VALUE", `${field} must be a non-negative number.`));
      if (field === "partnerPayoutPercent" && value > 100) return res.status(400).json(fail("INVALID_VALUE", "partnerPayoutPercent cannot exceed 100%."));
      patch[field] = value;
    }
    if (service === "Bike Taxi") {
      if (body.firstRidePromoEnabled !== undefined) patch.firstRidePromoEnabled = Boolean(body.firstRidePromoEnabled);
      for (const field of ["firstRidePromoTotal", "firstRidePromoMaxKm"]) {
        if (body[field] === undefined) continue;
        const value = Number(body[field]);
        if (!Number.isFinite(value) || value < 0) return res.status(400).json(fail("INVALID_VALUE", `${field} must be a non-negative number.`));
        patch[field] = value;
      }
    }
    if (!Object.keys(patch).length) return res.status(400).json(fail("NO_CHANGES", "Enter at least one pricing value."));
    const before = await PricingRule.findById(service).lean();
    const pricing = await PricingRule.findByIdAndUpdate(service, patch, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
    await audit(req, "service_pricing.update", "pricing", service, before, pricing);
    res.json(ok({ pricing }, "Service pricing updated"));
  } catch (e) {
    res.status(500).json(fail("SERVICE_PRICING_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update service pricing"));
  }
});

// --- Coupons (platform-wide discount codes) --------------------------------

const couponDTO = (c: any) => ({
  id: String(c._id),
  code: c.code,
  title: c.title,
  description: c.description ?? "",
  service: c.service || "Food",
  type: c.type,
  value: c.value,
  minOrder: c.minOrder,
  maxDiscount: c.maxDiscount ?? null,
  active: c.active,
  firstOrderOnly: Boolean(c.firstOrderOnly),
  maxDistanceKm: c.maxDistanceKm ?? null,
  startsAt: c.startsAt ?? null,
  endsAt: c.endsAt ?? null,
  targetRestaurantIds: (c.targetRestaurantIds ?? []).map(String),
  targetFoodItemIds: (c.targetFoodItemIds ?? []).map(String),
  targetProductIds: (c.targetProductIds ?? []).map(String),
  targetCustomerIds: (c.targetCustomerIds ?? []).map(String),
  triggerCategoryKeys: c.triggerCategoryKeys ?? [],
  giftFoodItemIds: (c.giftFoodItemIds ?? []).map(String),
  giftProductIds: (c.giftProductIds ?? []).map(String),
  giftLabel: c.giftLabel ?? "",
  giftQuantity: c.giftQuantity ?? 1,
  giftCategoryKey: c.giftCategoryKey ?? "",
  showOnHome: c.showOnHome !== false,
});

function parseOptionalDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new Error("Enter a valid date.");
  return date;
}

async function validateCouponTargets(body: Record<string, unknown>, service: CouponService, allowLegacyMissingRestaurants = false) {
  const targetRestaurantIds = [...new Set(Array.isArray(body.targetRestaurantIds) ? body.targetRestaurantIds.map(String).filter(Boolean) : [])];
  const targetFoodItemIds = [...new Set(Array.isArray(body.targetFoodItemIds) ? body.targetFoodItemIds.map(String).filter(Boolean) : [])];
  const targetProductIds = [...new Set(Array.isArray(body.targetProductIds) ? body.targetProductIds.map(String).filter(Boolean) : [])];
  const targetCustomerIds = [...new Set(Array.isArray(body.targetCustomerIds) ? body.targetCustomerIds.map(String).filter(Boolean) : [])];
  const targetCustomerPhones: string[] = [];
  if (Array.isArray(body.targetCustomerPhones)) {
    for (const value of body.targetCustomerPhones) {
      const normalized = normalizePhoneNumber(String(value));
      if (!normalized.valid) throw new Error(normalized.error);
      if (!targetCustomerPhones.includes(normalized.normalized)) targetCustomerPhones.push(normalized.normalized);
    }
  }
  const triggerCategoryKeys = [...new Set(Array.isArray(body.triggerCategoryKeys) ? body.triggerCategoryKeys.map((k) => String(k).trim()).filter(Boolean) : [])];
  const giftFoodItemIds = [...new Set(Array.isArray(body.giftFoodItemIds) ? body.giftFoodItemIds.map(String).filter(Boolean) : [])];
  const giftProductIds = [...new Set(Array.isArray(body.giftProductIds) ? body.giftProductIds.map(String).filter(Boolean) : [])];
  const giftLabel = String(body.giftLabel ?? "").trim();
  const giftQuantity = Math.max(1, Math.floor(Number(body.giftQuantity) || 1));
  const giftCategoryKey = String(body.giftCategoryKey ?? "").trim();

  if (targetCustomerPhones.length) {
    const customers = await User.find({ role: "CUSTOMER", phone: { $in: targetCustomerPhones } }, { _id: 1, phone: 1 }).lean();
    if (customers.length !== targetCustomerPhones.length) throw new Error("One or more target customer mobile numbers were not found.");
    targetCustomerIds.push(...customers.map((customer: any) => String(customer._id)));
  }
  if (targetCustomerIds.length) {
    const customers = await User.find({ _id: { $in: targetCustomerIds }, role: "CUSTOMER" }, { _id: 1 }).lean();
    if (customers.length !== targetCustomerIds.length) throw new Error("One or more target customer IDs were not found.");
  }

  if (service === "Food") {
    const restaurants = targetRestaurantIds.length ? await Restaurant.find({ _id: { $in: targetRestaurantIds } }, { _id: 1 }).lean() : [];
    // Existing coupons can retain restaurant ids after a restaurant is removed.
    // Keep those inert legacy references when editing the coupon so unrelated
    // fields remain editable; new coupons still require valid restaurants.
    if (restaurants.length !== targetRestaurantIds.length && !allowLegacyMissingRestaurants) throw new Error("One or more selected restaurants no longer exist.");

    const foods = targetFoodItemIds.length ? await FoodItem.find({ _id: { $in: targetFoodItemIds } }, { _id: 1, restaurantId: 1 }).lean() : [];
    if (foods.length !== targetFoodItemIds.length) throw new Error("One or more selected food items no longer exist.");
    if (foods.length && !targetRestaurantIds.length) throw new Error("Select the restaurant before selecting its food items.");
    const restaurantSet = new Set(targetRestaurantIds);
    if (foods.some((food: any) => !restaurantSet.has(String(food.restaurantId)))) {
      throw new Error("Every selected food item must belong to a selected restaurant.");
    }

    const gifts = giftFoodItemIds.length ? await FoodItem.find({ _id: { $in: giftFoodItemIds } }, { _id: 1, restaurantId: 1 }).lean() : [];
    if (gifts.length !== giftFoodItemIds.length) throw new Error("One or more gift food items no longer exist.");
    if (gifts.length && targetRestaurantIds.length && gifts.some((food: any) => !restaurantSet.has(String(food.restaurantId)))) {
      throw new Error("Gift food items must belong to a selected restaurant.");
    }
  } else if (STORE_COUPON_SERVICES.has(service)) {
    const products = targetProductIds.length ? await Product.find({ _id: { $in: targetProductIds } }, { _id: 1, service: 1 }).lean() : [];
    if (products.length !== targetProductIds.length) throw new Error("One or more selected products no longer exist.");
    if (products.some((p: any) => p.service !== service)) throw new Error(`Every selected product must belong to ${service}.`);

    const gifts = giftProductIds.length ? await Product.find({ _id: { $in: giftProductIds } }, { _id: 1 }).lean() : [];
    if (gifts.length !== giftProductIds.length) throw new Error("One or more gift products no longer exist.");
  } else if (targetRestaurantIds.length || targetFoodItemIds.length || targetProductIds.length) {
    throw new Error("Ride coupons do not use restaurant or product targets.");
  }

  return {
    targetRestaurantIds: service === "Food" ? targetRestaurantIds : [],
    targetFoodItemIds: service === "Food" ? targetFoodItemIds : [],
    targetProductIds: STORE_COUPON_SERVICES.has(service) ? targetProductIds : [],
    targetCustomerIds: [...new Set(targetCustomerIds)],
    triggerCategoryKeys,
    giftFoodItemIds: service === "Food" ? giftFoodItemIds : [],
    giftProductIds: STORE_COUPON_SERVICES.has(service) ? giftProductIds : [],
    giftLabel,
    giftQuantity,
    giftCategoryKey,
  };
}

function validateCouponTypeForService(type: string, service: CouponService) {
  if (!(COUPON_TYPES as readonly string[]).includes(type)) {
    throw new Error("Type must be PERCENT, FLAT, FREE_DELIVERY, FREE_ITEM, FIXED_FARE or FREE_SUBSCRIPTION.");
  }
  if (type === "FREE_SUBSCRIPTION" && service !== "Fresh365") throw new Error("FREE_SUBSCRIPTION coupons are only for Fresh365.");
  if (service === "Fresh365" && !["FREE_SUBSCRIPTION", "PERCENT", "FLAT"].includes(type)) throw new Error("Fresh365 coupons support FREE_SUBSCRIPTION, PERCENT or FLAT only.");
  if (type === "FIXED_FARE" && !RIDE_COUPON_SERVICES.has(service)) {
    throw new Error("FIXED_FARE coupons are only for Bike Taxi or Parcel.");
  }
  if (type === "FREE_ITEM" && (service === "Food" || STORE_COUPON_SERVICES.has(service)) === false) {
    throw new Error("FREE_ITEM coupons are only for Food or store services.");
  }
  if (type === "FREE_DELIVERY" && RIDE_COUPON_SERVICES.has(service)) {
    throw new Error("FREE_DELIVERY is not valid for rides.");
  }
}

const PUSH_CAMPAIGN_AUDIENCES = ["ALL", "NEW_30_DAYS", "WITH_ORDERS", "NO_ORDERS"] as const;

function campaignScope(req: AuthedRequest) {
  const user: any = req.user;
  const tenantId = user?.role === "SUPER_ADMIN" ? String(req.query.tenantId ?? "").trim().toLowerCase() || null : user?.tenantId ?? null;
  const requestedBranch = String(req.query.branchId ?? "").trim();
  const branchId = requestedBranch || (user?.role === "BRANCH_ADMIN" ? String(user.branchId ?? "") : "") || null;
  return { tenantId, branchId };
}

adminRouter.get("/campaigns", async (req: AuthedRequest, res) => {
  try {
    const scope = campaignScope(req);
    const campaigns = await PushCampaign.find({ ...(scope.tenantId ? { tenantId: scope.tenantId } : {}), ...(scope.branchId ? { branchId: scope.branchId } : {}) }).sort({ createdAt: -1 }).limit(200).lean();
    res.json(ok({ campaigns: campaigns.map((c: any) => ({ ...c, id: String(c._id) })) }));
  } catch (e) { res.status(500).json(fail("CAMPAIGNS_UNAVAILABLE", e instanceof Error ? e.message : "Could not load campaigns")); }
});

adminRouter.get("/campaigns/audience-counts", async (req: AuthedRequest, res) => {
  try {
    const scope = campaignScope(req);
    const customerFilter: any = { role: "CUSTOMER", status: { $ne: "SUSPENDED" }, ...(scope.tenantId ? { tenantId: scope.tenantId } : {}), ...(scope.branchId ? { branchId: scope.branchId } : {}) };
    const withOrders = await Order.distinct("customerId", { ...(scope.tenantId ? { tenantId: scope.tenantId } : {}), ...(scope.branchId ? { branchId: scope.branchId } : {}), status: { $nin: ["CANCELLED_BY_ADMIN", "CANCELLED_BY_CUSTOMER", "VENDOR_REJECTED", "AUTO_CANCELLED"] } });
    const [all, recent, ordered, notOrdered] = await Promise.all([
      User.countDocuments(customerFilter),
      User.countDocuments({ ...customerFilter, createdAt: { $gte: new Date(Date.now() - 30 * 86400000) } }),
      User.countDocuments({ ...customerFilter, _id: { $in: withOrders } }),
      User.countDocuments({ ...customerFilter, _id: { $nin: withOrders } }),
    ]);
    const customerIds = await User.distinct("_id", customerFilter);
    const registeredDevices = await DeviceToken.countDocuments({ userId: { $in: customerIds }, appType: "customer", active: { $ne: false } });
    res.json(ok({ audiences: { ALL: all, NEW_30_DAYS: recent, WITH_ORDERS: ordered, NO_ORDERS: notOrdered }, registeredDevices }));
  } catch (e) { res.status(500).json(fail("CAMPAIGN_AUDIENCES_UNAVAILABLE", e instanceof Error ? e.message : "Could not load audience counts")); }
});

adminRouter.post("/campaigns", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const title = String(body.title ?? "").trim();
    const message = String(body.body ?? "").trim();
    const audience = String(body.audience ?? "ALL");
    if (title.length < 2 || title.length > 100 || !message || message.length > 300) return res.status(400).json(fail("INVALID_CAMPAIGN", "Enter a title (2–100 characters) and message (up to 300 characters)."));
    if (!PUSH_CAMPAIGN_AUDIENCES.includes(audience as any)) return res.status(400).json(fail("INVALID_AUDIENCE", "Choose a supported customer audience."));
    const scheduledAt = body.scheduledAt ? new Date(String(body.scheduledAt)) : null;
    if (scheduledAt && (Number.isNaN(scheduledAt.getTime()) || scheduledAt.getTime() <= Date.now())) return res.status(400).json(fail("INVALID_SCHEDULE", "Scheduled time must be in the future."));
    if (body.sendNow && scheduledAt) return res.status(400).json(fail("INVALID_SEND_TIME", "Choose send now or schedule for later, not both."));
    const appType=body.appType??"customer";
    const requestedScope = campaignScope(req);
    const tenantId= req.user!.role === "SUPER_ADMIN" ? (body.tenantId ?? null) : requestedScope.tenantId;
    const branchId= req.user!.role === "SUPER_ADMIN" ? (body.branchId ?? null) : (body.branchId ?? requestedScope.branchId);
    const cooldownHours=body.cooldownHours??0;
    if (appType!=="customer" && req.user!.role!=="SUPER_ADMIN") return res.status(403).json(fail("FORBIDDEN","Only Super Admin can target vendor or partner apps."));
    if (!["customer","vendor","partner"].includes(appType) || !Number.isInteger(cooldownHours)||cooldownHours<0||cooldownHours>8760 ||
      (appType!=="customer" && !["ALL","NEW_30_DAYS"].includes(audience)) || (tenantId && audience==="NO_ORDERS") ||
      (tenantId!=null && (typeof tenantId!=="string" || !tenantId.trim())) || (branchId!=null && (!tenantId || typeof branchId!=="string" || !/^[a-f0-9]{24}$/i.test(branchId))))
      return res.status(400).json(fail("INVALID_TARGET","Check app, audience, location and cooldown."));
    const {Tenant,Branch}=await import("../models.js");
    if (req.user!.role === "BRANCH_ADMIN" && branchId && !(req.user as any).assignedBranchIds?.map(String).includes(String(branchId))) return res.status(403).json(fail("FORBIDDEN", "This branch is outside your assignment."));
    if ((tenantId && !await Tenant.exists({tenantId,status:"ACTIVE"})) || (branchId && !await Branch.exists({_id:branchId,tenantId,status:"ACTIVE"}))) return res.status(400).json(fail("INVALID_LOCATION","Choose an active franchise and branch."));
    const campaign: any = await PushCampaign.create({
      tenantId,branchId,appType,cooldownHours,
      title, body: message, audience, imageUrl: String(body.imageUrl ?? "").trim() || null,
      offerTitle: String(body.offerTitle ?? "").trim(), offerDescription: String(body.offerDescription ?? "").trim(),
      offerCode: String(body.offerCode ?? "").trim(), deepLink: String(body.deepLink ?? "").trim(),
      scheduledAt, status: scheduledAt ? "SCHEDULED" : "DRAFT", createdBy: req.user!._id,
    });
    await audit(req, "campaign.create", "push_campaign", String(campaign._id), null, { title, audience, scheduledAt });
    if (body.sendNow) {
      const claimed = await PushCampaign.findOneAndUpdate({ _id: campaign._id, status: "DRAFT" }, { $set: { status: "SENDING" } }, { new: true });
      if (claimed) void sendPushCampaign(campaign._id, true);
    }
    const fresh = await PushCampaign.findById(campaign._id).lean();
    res.status(201).json(ok({ campaign: fresh ? { ...fresh, id: String((fresh as any)._id) } : null }, body.sendNow ? "Campaign created and sending" : scheduledAt ? "Campaign scheduled" : "Campaign saved as draft"));
  } catch (e) { res.status(500).json(fail("CAMPAIGN_CREATE_FAILED", e instanceof Error ? e.message : "Could not create campaign")); }
});

adminRouter.patch("/campaigns/:id", async (req: AuthedRequest, res) => {
  try {
    const prior: any = await PushCampaign.findById(req.params.id).lean();
    if (!prior) return res.status(404).json(fail("CAMPAIGN_NOT_FOUND", "Campaign not found."));
    if (!["DRAFT", "SCHEDULED", "PAUSED"].includes(prior.status)) return res.status(409).json(fail("CAMPAIGN_LOCKED", "A campaign that is sending or has completed cannot be edited."));
    const body = req.body ?? {};
    const scheduledAt = body.scheduledAt ? new Date(String(body.scheduledAt)) : null;
    if (scheduledAt && (Number.isNaN(scheduledAt.getTime()) || scheduledAt.getTime() <= Date.now())) return res.status(400).json(fail("INVALID_SCHEDULE", "Scheduled time must be in the future."));
    const set: Record<string, unknown> = {};
    for (const key of ["title", "body", "imageUrl", "offerTitle", "offerDescription", "offerCode", "deepLink"]) if (body[key] !== undefined) set[key] = body[key];
    if (body.audience !== undefined) {
      if ((prior.tenantId && body.audience==="NO_ORDERS") || (prior.appType && prior.appType!=="customer" && !["ALL","NEW_30_DAYS"].includes(body.audience))) return res.status(400).json(fail("INVALID_AUDIENCE","Select a compatible audience."));
      if (!PUSH_CAMPAIGN_AUDIENCES.includes(String(body.audience) as any)) return res.status(400).json(fail("INVALID_AUDIENCE", "Choose a supported customer audience."));
      set.audience = body.audience;
    }
    set.scheduledAt = scheduledAt;
    set.status = scheduledAt ? "SCHEDULED" : "DRAFT";
    const campaign: any = await PushCampaign.findOneAndUpdate({ _id: req.params.id, status: prior.status }, { $set: set }, { new: true }).lean();
    if (!campaign) return res.status(409).json(fail("CAMPAIGN_CHANGED", "Campaign changed while saving; refresh and try again."));
    await audit(req, "campaign.update", "push_campaign", req.params.id, prior, campaign);
    res.json(ok({ campaign: { ...campaign, id: String(campaign._id) } }, "Campaign updated"));
  } catch (e) { res.status(500).json(fail("CAMPAIGN_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update campaign")); }
});

adminRouter.post("/campaigns/:id/send", async (req: AuthedRequest, res) => {
  try {
    const campaign: any = await PushCampaign.findOneAndUpdate({ _id: req.params.id, status: { $in: ["DRAFT", "SCHEDULED", "PAUSED", "FAILED"] } }, { $set: { status: "SENDING", lastError: null, scheduledAt: null } }, { new: true }).lean();
    if (!campaign) return res.status(409).json(fail("CAMPAIGN_NOT_SENDABLE", "Campaign is missing, already sending, or has already been sent."));
    await audit(req, "campaign.send", "push_campaign", req.params.id, { status: campaign.status }, { status: "SENDING" });
    void sendPushCampaign(campaign._id, true);
    res.json(ok({ campaign: { ...campaign, id: String(campaign._id), status: "SENDING" } }, "Campaign send started"));
  } catch (e) { res.status(500).json(fail("CAMPAIGN_SEND_FAILED", e instanceof Error ? e.message : "Could not start campaign")); }
});

adminRouter.post("/campaigns/:id/pause", async (req: AuthedRequest, res) => {
  try {
    const campaign: any = await PushCampaign.findOneAndUpdate({ _id: req.params.id, status: "SCHEDULED" }, { $set: { status: "PAUSED" } }, { new: true }).lean();
    if (!campaign) return res.status(409).json(fail("CAMPAIGN_NOT_PAUSABLE", "Only scheduled campaigns can be paused."));
    await audit(req, "campaign.pause", "push_campaign", req.params.id, { status: "SCHEDULED" }, { status: "PAUSED" });
    res.json(ok({ campaign: { ...campaign, id: String(campaign._id) } }, "Campaign paused"));
  } catch (e) { res.status(500).json(fail("CAMPAIGN_PAUSE_FAILED", e instanceof Error ? e.message : "Could not pause campaign")); }
});

adminRouter.get("/coupons", async (_req, res) => {
  try {
    const coupons = await Coupon.find().sort({ createdAt: -1 }).lean();
    res.json(ok({ coupons: coupons.map(couponDTO) }));
  } catch (e) {
    res.status(500).json(fail("COUPONS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load coupons"));
  }
});

adminRouter.post("/coupons", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const code = String(body.code ?? "").trim().toUpperCase();
    const type = String(body.type ?? "") as CouponType;
    const service = String(body.service ?? "Food") as CouponService;
    const value = Number(body.value);

    if (code.length < 3) return res.status(400).json(fail("INVALID_CODE", "Enter a coupon code (at least 3 characters)."));
    if (!(COUPON_SERVICES as readonly string[]).includes(service)) return res.status(400).json(fail("INVALID_SERVICE", "Choose a valid service category."));
    try {
      validateCouponTypeForService(type, service);
    } catch (error) {
      return res.status(400).json(fail("INVALID_TYPE", error instanceof Error ? error.message : "Invalid coupon type."));
    }
    if (type === "FREE_DELIVERY" || type === "FREE_ITEM" || type === "FREE_SUBSCRIPTION") {
      // value unused / optional
    } else if (!Number.isFinite(value) || value <= 0) {
      return res.status(400).json(fail("INVALID_VALUE", "Enter a discount value greater than 0."));
    }
    if (type === "PERCENT" && value > 100) return res.status(400).json(fail("INVALID_VALUE", "A percentage discount cannot exceed 100."));
    if (type === "FREE_ITEM" && !(Array.isArray(body.giftFoodItemIds) && body.giftFoodItemIds.length) && !(Array.isArray(body.giftProductIds) && body.giftProductIds.length) && !String(body.giftLabel ?? "").trim() && !String(body.giftCategoryKey ?? "").trim()) {
      return res.status(400).json(fail("INVALID_GIFT", "Configure at least one gift item, gift category, or gift label."));
    }
    if (await Coupon.exists({ code })) return res.status(409).json(fail("CODE_TAKEN", "A coupon with this code already exists."));

    let targets;
    try {
      targets = await validateCouponTargets(body, service);
    } catch (error) {
      return res.status(400).json(fail("INVALID_TARGETS", error instanceof Error ? error.message : "Invalid offer targets."));
    }

    let startsAt: Date | null = null;
    let endsAt: Date | null = null;
    try {
      startsAt = parseOptionalDate(body.startsAt);
      endsAt = parseOptionalDate(body.endsAt);
    } catch (error) {
      return res.status(400).json(fail("INVALID_DATES", error instanceof Error ? error.message : "Invalid schedule."));
    }

    const coupon = await Coupon.create({
      code,
      title: body.title ?? code,
      description: body.description ?? "",
      service,
      type,
      value: type === "FREE_DELIVERY" || type === "FREE_ITEM" || type === "FREE_SUBSCRIPTION" ? 0 : value,
      minOrder: Number(body.minOrder) || 0,
      maxDiscount: body.maxDiscount !== undefined && body.maxDiscount !== null && body.maxDiscount !== "" ? Number(body.maxDiscount) : null,
      active: body.active !== false,
      firstOrderOnly: body.firstOrderOnly === true,
      maxDistanceKm: body.maxDistanceKm !== undefined && body.maxDistanceKm !== null && body.maxDistanceKm !== "" ? Number(body.maxDistanceKm) : null,
      startsAt,
      endsAt,
      ...targets,
      showOnHome: body.showOnHome !== false,
    });

    await audit(req, "coupon.create", "coupon", String(coupon._id), null, couponDTO(coupon.toObject()));
    res.json(ok({ coupon: couponDTO(coupon.toObject()) }, "Coupon created"));
  } catch (e) {
    res.status(500).json(fail("COUPON_CREATE_FAILED", e instanceof Error ? e.message : "Could not create coupon"));
  }
});

adminRouter.patch("/coupons/:id", async (req: AuthedRequest, res) => {
  try {
    const coupon = await Coupon.findById(req.params.id);
    if (!coupon) return res.status(404).json(fail("COUPON_NOT_FOUND", "Coupon not found"));

    const before = couponDTO(coupon.toObject());
    const body = req.body ?? {};
    if (body.title !== undefined) coupon.title = body.title;
    if (body.description !== undefined) coupon.description = body.description;
    if (body.service !== undefined) {
      const service = String(body.service) as CouponService;
      if (!(COUPON_SERVICES as readonly string[]).includes(service)) return res.status(400).json(fail("INVALID_SERVICE", "Choose a valid service category."));
      (coupon as any).service = service;
    }
    if (body.type !== undefined) {
      const type = String(body.type) as CouponType;
      try {
        validateCouponTypeForService(type, ((coupon as any).service || "Food") as CouponService);
      } catch (error) {
        return res.status(400).json(fail("INVALID_TYPE", error instanceof Error ? error.message : "Invalid coupon type."));
      }
      coupon.type = type;
    }
    if (body.value !== undefined) {
      const value = Number(body.value);
      if (!Number.isFinite(value) || value < 0) return res.status(400).json(fail("INVALID_VALUE", "Enter a valid discount value."));
      if (coupon.type === "PERCENT" && value > 100) return res.status(400).json(fail("INVALID_VALUE", "A percentage discount cannot exceed 100."));
      coupon.value = value;
    }
    if (body.minOrder !== undefined) coupon.minOrder = Number(body.minOrder) || 0;
    if (body.maxDiscount !== undefined) (coupon as any).maxDiscount = body.maxDiscount === null || body.maxDiscount === "" ? null : Number(body.maxDiscount);
    if (typeof body.active === "boolean") coupon.active = body.active;
    if (typeof body.showOnHome === "boolean") (coupon as any).showOnHome = body.showOnHome;
    if (typeof body.firstOrderOnly === "boolean") (coupon as any).firstOrderOnly = body.firstOrderOnly;
    if (body.maxDistanceKm !== undefined) (coupon as any).maxDistanceKm = body.maxDistanceKm === null || body.maxDistanceKm === "" ? null : Number(body.maxDistanceKm);
    try {
      if (body.startsAt !== undefined) (coupon as any).startsAt = parseOptionalDate(body.startsAt);
      if (body.endsAt !== undefined) (coupon as any).endsAt = parseOptionalDate(body.endsAt);
    } catch (error) {
      return res.status(400).json(fail("INVALID_DATES", error instanceof Error ? error.message : "Invalid schedule."));
    }

    const targetFields = ["targetRestaurantIds", "targetFoodItemIds", "targetProductIds", "triggerCategoryKeys", "giftFoodItemIds", "giftProductIds", "giftLabel", "giftQuantity", "giftCategoryKey"];
    if (targetFields.some((field) => body[field] !== undefined)) {
      try {
        const merged = {
          targetRestaurantIds: body.targetRestaurantIds ?? (coupon as any).targetRestaurantIds,
          targetFoodItemIds: body.targetFoodItemIds ?? (coupon as any).targetFoodItemIds,
          targetProductIds: body.targetProductIds ?? (coupon as any).targetProductIds,
          triggerCategoryKeys: body.triggerCategoryKeys ?? (coupon as any).triggerCategoryKeys,
          giftFoodItemIds: body.giftFoodItemIds ?? (coupon as any).giftFoodItemIds,
          giftProductIds: body.giftProductIds ?? (coupon as any).giftProductIds,
          giftLabel: body.giftLabel ?? (coupon as any).giftLabel,
          giftQuantity: body.giftQuantity ?? (coupon as any).giftQuantity,
          giftCategoryKey: body.giftCategoryKey ?? (coupon as any).giftCategoryKey,
        };
        const targets = await validateCouponTargets(merged, ((coupon as any).service || "Food") as CouponService, true);
        Object.assign(coupon as any, targets);
      } catch (error) {
        return res.status(400).json(fail("INVALID_TARGETS", error instanceof Error ? error.message : "Invalid offer targets."));
      }
    }

    await coupon.save();
    await audit(req, "coupon.edit", "coupon", req.params.id, before, couponDTO(coupon.toObject()));
    res.json(ok({ coupon: couponDTO(coupon.toObject()) }, "Coupon updated"));
  } catch (e) {
    res.status(500).json(fail("COUPON_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update coupon"));
  }
});

adminRouter.delete("/coupons/:id", async (req: AuthedRequest, res) => {
  try {
    const coupon = await Coupon.findByIdAndDelete(req.params.id);
    if (!coupon) return res.status(404).json(fail("COUPON_NOT_FOUND", "Coupon not found"));
    await audit(req, "coupon.delete", "coupon", req.params.id, couponDTO(coupon.toObject()), null);
    res.json(ok({ deleted: true }, "Coupon deleted"));
  } catch (e) {
    res.status(500).json(fail("COUPON_DELETE_FAILED", e instanceof Error ? e.message : "Could not delete coupon"));
  }
});

// --- Per-restaurant offers ("50% OFF", "FREE DELIVERY" banners) ------------

adminRouter.post("/restaurants/:id/offers", async (req: AuthedRequest, res) => {
  try {
    const title = String(req.body?.title ?? "").trim();
    if (title.length < 2) return res.status(400).json(fail("INVALID_TITLE", "Enter an offer title."));

    const restaurant = await Restaurant.findByIdAndUpdate(
      req.params.id,
      { $push: { offers: { title, description: req.body?.description ?? null } } },
      { new: true },
    );
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));

    await audit(req, "offer.create", "restaurant", req.params.id, null, { title });
    res.json(ok({ restaurant: toRestaurantDTO(restaurant.toObject()) }, "Offer added"));
  } catch (e) {
    res.status(500).json(fail("OFFER_CREATE_FAILED", e instanceof Error ? e.message : "Could not add this offer"));
  }
});

adminRouter.delete("/restaurants/:id/offers/:offerId", async (req: AuthedRequest, res) => {
  try {
    const restaurant = await Restaurant.findByIdAndUpdate(
      req.params.id,
      { $pull: { offers: { _id: req.params.offerId } } },
      { new: true },
    );
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));

    await audit(req, "offer.delete", "restaurant", req.params.id, { offerId: req.params.offerId }, null);
    res.json(ok({ restaurant: toRestaurantDTO(restaurant.toObject()) }, "Offer removed"));
  } catch (e) {
    res.status(500).json(fail("OFFER_DELETE_FAILED", e instanceof Error ? e.message : "Could not remove this offer"));
  }
});

// --- Menu items (spec: admin must be able to manage everything, not just
// wait for a vendor to log into the separate Vendor App) --------------------

adminRouter.get("/food-catalog-items", async (req, res) => {
  try {
    const category = String(req.query.category ?? "").trim();
    const uncategorized = String(req.query.uncategorized ?? "") === "true";
    const filter: Record<string, unknown> = {};
    if (category && !uncategorized) {
      const requestedCategory = normalizedFoodCategoryLabel(category);
      const storedKeys = await FoodItem.distinct("categoryKey", { categoryKey: { $type: "string", $ne: "" } });
      const equivalentKeys = storedKeys.filter((key: unknown) => normalizedFoodCategoryLabel(key) === requestedCategory);
      filter.categoryKey = equivalentKeys.length
        ? { $in: equivalentKeys }
        : { $regex: `^${escapeRegex(category)}$`, $options: "i" };
    }
    else if (uncategorized) filter.$or = [{ categoryKey: { $exists: false } }, { categoryKey: null }, { categoryKey: "" }];

    const items = await FoodItem.find(filter).sort({ categoryKey: 1, name: 1 }).limit(2000).lean();
    const restaurantIds = [...new Set(items.map((item: any) => String(item.restaurantId)))];
    const restaurants = restaurantIds.length
      ? await Restaurant.find({ _id: { $in: restaurantIds } }, { name: 1, imageUrl: 1 }).lean()
      : [];
    const restaurantsById = new Map((restaurants as any[]).map((restaurant) => [String(restaurant._id), restaurant]));

    res.json(ok({ items: items.map((item: any) => {
      const restaurant: any = restaurantsById.get(String(item.restaurantId));
      return {
        id: String(item._id),
        restaurantId: String(item.restaurantId),
        restaurantName: restaurant?.name ?? "Restaurant",
        restaurantImageUrl: restaurant ? documentImageUrl(restaurant) : null,
        categoryKey: item.categoryKey ?? "",
        name: item.name,
        description: item.description ?? "",
        imageUrl: documentImageUrl(item),
        price: Number(item.price ?? 0),
        discountPercent: Number(item.discountPercent ?? 0),
        veg: Boolean(item.veg),
        available: Boolean(item.available),
      };
    }) }));
  } catch (e) {
    res.status(500).json(fail("FOOD_CATALOG_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load restaurant dishes"));
  }
});

adminRouter.get("/restaurants/:id/menu", async (req, res) => {
  try {
    const restaurant = await Restaurant.findById(req.params.id, { _id: 1 }).lean();
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));
    const items = await FoodItem.find({ restaurantId: restaurant._id }).sort({ name: 1 }).lean();
    res.json(ok({ items: items.map(toFoodItemDTO) }));
  } catch (e) {
    res.status(500).json(fail("MENU_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load this restaurant's menu"));
  }
});

adminRouter.post("/restaurants/:id/menu", async (req: AuthedRequest, res) => {
  try {
    const restaurant = await Restaurant.findById(req.params.id);
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));

    const item = await createFoodItem(restaurant, req.body);
    await audit(req, "menu_item.create", "food_item", String(item._id), null, { restaurantId: req.params.id, name: item.name });
    res.json(ok({ item: toFoodItemDTO(item.toObject()) }, "Menu item created"));
  } catch (e) {
    if (e instanceof MenuItemError) return res.status(e.status).json(fail(e.code, e.message));
    res.status(500).json(fail("MENU_ITEM_CREATE_FAILED", e instanceof Error ? e.message : "Could not create menu item"));
  }
});

adminRouter.patch("/restaurants/:id/menu/:itemId", async (req: AuthedRequest, res) => {
  try {
    const item = await FoodItem.findOne({ _id: req.params.itemId, restaurantId: req.params.id });
    if (!item) return res.status(404).json(fail("ITEM_NOT_FOUND", "Menu item not found"));

    const before = item.toObject();
    const updated = await updateFoodItem(item, req.body ?? {});
    await audit(req, "menu_item.edit", "food_item", req.params.itemId, before, updated.toObject());
    res.json(ok({ item: toFoodItemDTO(updated.toObject()) }, "Menu item updated"));
  } catch (e) {
    if (e instanceof MenuItemError) return res.status(e.status).json(fail(e.code, e.message));
    res.status(500).json(fail("MENU_ITEM_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update menu item"));
  }
});

adminRouter.delete("/restaurants/:id/menu/:itemId", async (req: AuthedRequest, res) => {
  try {
    const item = await FoodItem.findOneAndDelete({ _id: req.params.itemId, restaurantId: req.params.id });
    if (!item) return res.status(404).json(fail("ITEM_NOT_FOUND", "Menu item not found"));
    await recordCatalogDeletion({ tenantId: item.tenantId, branchId: item.branchId, service: "Food", collection: "menus", recordId: item._id });
    await audit(req, "menu_item.delete", "food_item", req.params.itemId, { name: item.name }, null);
    res.json(ok({ deleted: true }, "Menu item removed"));
  } catch (e) {
    res.status(500).json(fail("MENU_ITEM_DELETE_FAILED", e instanceof Error ? e.message : "Could not remove this menu item"));
  }
});

// --- Legacy multi-service products (Grocery/Mart/Vegetables) --------------
// Distinct from FoodItem above — see models.ts's note on the two catalog
// shapes. The portal's own /api/goocart previously could only adjust stock
// on products a seed script created; admin can now create/edit/delete them
// directly like any other catalog entry.

const catalogServices = ["Food", "Grocery", "Vegetables", "Mart", "Medicine", "Meat"] as const;

function productCategoryFromVirtualId(id: string): { service: string; key: string; source: "product" | "restaurant-cuisine" } | null {
  const cuisinePrefix = "restaurant-cuisine-";
  if (id.startsWith(cuisinePrefix)) {
    const key = id.slice(cuisinePrefix.length);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(key)) return null;
    return { service: "Food", key, source: "restaurant-cuisine" };
  }
  const prefix = "product-category:";
  if (!id.startsWith(prefix)) return null;
  const value = id.slice(prefix.length);
  const separator = value.indexOf(":");
  if (separator <= 0) return null;
  const service = value.slice(0, separator);
  const key = value.slice(separator + 1);
  if (!(catalogServices as readonly string[]).includes(service) || !key) return null;
  return { service, key, source: "product" };
}
function normalizedFoodCategoryLabel(value: unknown): string {
  return String(value ?? "")
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .toLocaleLowerCase();
}
function isPlaceholderFoodCategory(value: unknown): boolean {
  const normalized = normalizedFoodCategoryLabel(value);
  return !normalized || /^(uncategorized|un categorised|misc|miscellaneous|other|others|dummy|test|sample|default)$/.test(normalized);
}
function foodCategoryDisplayLabel(value: unknown): string {
  const normalized = normalizedFoodCategoryLabel(value);
  const familiar = new Map([
    ["tiffin", "Tiffins"], ["tiffins", "Tiffins"],
    ["pizza", "Pizzas"], ["pizzas", "Pizzas"],
    ["burger", "Burgers"], ["burgers", "Burgers"],
    ["biryani", "Biryani"], ["biryanis", "Biryani"],
    ["starter", "Starters"], ["starters", "Starters"],
  ]);
  if (familiar.has(normalized)) return familiar.get(normalized)!;
  return String(value ?? "").trim().replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/\s+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
async function updateRestaurantCuisineKey(key: string, replacement: string | null) {
  const restaurants = await Restaurant.find({ cuisines: { $exists: true, $ne: [] } }, { cuisines: 1 }).lean();
  for (const restaurant of restaurants as any[]) {
    const cuisines = (restaurant.cuisines ?? []) as string[];
    const next = cuisines.flatMap((cuisine) => {
      const cuisineKey = cuisine.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      if (cuisineKey !== key) return [cuisine];
      return replacement ? [replacement] : [];
    });
    if (next.length !== cuisines.length || next.some((value, index) => value !== cuisines[index])) {
      await Restaurant.updateOne({ _id: restaurant._id }, { $set: { cuisines: next } });
    }
  }
}
function storedImageUrl(value: any): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (Array.isArray(value)) { for (const item of value) { const found = storedImageUrl(item); if (found) return found; } return null; }
  if (!value || typeof value !== "object") return null;
  for (const key of ["url", "src", "secure_url", "secureUrl", "publicUrl", "imageUrl", "image_url", "image", "icon", "photo", "images", "thumbnail", "path"]) {
    const found = storedImageUrl(value[key]); if (found) return found;
  }
  return null;
}
function documentImageUrl(document: any): string | null {
  for (const key of ["imageUrl", "image_url", "image", "icon", "photo", "images"]) { const found = storedImageUrl(document?.[key]); if (found) return found; }
  return null;
}
const catalogCategoryDTO = (c: any) => ({ id: String(c._id), service: c.service, key: c.key, label: c.label, imageUrl: documentImageUrl(c), sortOrder: c.sortOrder ?? 0 });
const catalogServiceCategoryDTO = (c: any) => ({ id: String(c._id), key: c.key, label: c.label, imageUrl: documentImageUrl(c), sortOrder: c.sortOrder ?? 0 });

const catalogImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp)$/i.test(file.mimetype)) cb(null, true);
    else cb(new Error("Only JPEG, PNG, or WebP images are allowed."));
  },
});

adminRouter.post("/uploads/catalog-image", (req, res, next) => {
  catalogImageUpload.single("file")(req as never, res as never, (err: unknown) => {
    if (err) return res.status(400).json(fail("UPLOAD_FAILED", err instanceof Error ? err.message : "Image upload failed."));
    next();
  });
}, async (req: AuthedRequest, res) => {
  try {
    const file = (req as AuthedRequest & { file?: Express.Multer.File }).file;
    if (!file?.buffer?.length) return res.status(400).json(fail("INVALID_IMAGE", "Choose an image file to upload."));
    const scope = String(req.body?.scope ?? "general");
    const uploaded = await uploadCatalogImage(file.buffer, file.mimetype, scope);
    await audit(req, "catalog_image.upload", "image", uploaded.key, null, { imageUrl: uploaded.imageUrl, scope });
    res.json(ok({ imageUrl: uploaded.imageUrl }, "Catalog image uploaded"));
  } catch (e) {
    const message = e instanceof Error ? e.message : "Could not upload this image.";
    const status = /Unsupported image|Only JPEG/i.test(message) ? 400 : 500;
    res.status(status).json(fail("UPLOAD_FAILED", message));
  }
});

// Top-level catalog shelves are separate from the product subcategories
// managed below under /product-categories.
adminRouter.get("/catalog-categories", async (_req, res) => {
  try {
    const rows = await CatalogServiceCategory.find().sort({ sortOrder: 1, label: 1 }).lean();
    res.json(ok({ categories: rows.map(catalogServiceCategoryDTO) }));
  } catch (e) {
    res.status(500).json(fail("CATALOG_CATEGORIES_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load catalog categories"));
  }
});

adminRouter.post("/catalog-categories", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const label = String(body.label ?? body.name ?? "").trim();
    const key = String(body.key ?? label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")).trim().toLowerCase();
    const imageUrl = body.imageUrl ? String(body.imageUrl) : null;
    if (label.length < 2 || !key) return res.status(400).json(fail("INVALID_CATEGORY", "Enter a category name and key."));
    if (key.length > 100 || !/^[a-z0-9][a-z0-9_-]*$/.test(key)) return res.status(400).json(fail("INVALID_CATEGORY_KEY", "Use letters, numbers, hyphens or underscores for the category key."));
    if (imageUrl && imageUrl.length > 1_500_000) return res.status(400).json(fail("IMAGE_TOO_LARGE", "Choose a smaller category image."));
    const category = await CatalogServiceCategory.create({ key, label, imageUrl, sortOrder: Number(body.sortOrder) || 0 });
    await audit(req, "catalog_category.create", "catalog_service_category", String(category._id), null, catalogServiceCategoryDTO(category));
    res.status(201).json(ok({ category: catalogServiceCategoryDTO(category) }, "Catalog category created"));
  } catch (e) {
    if ((e as any)?.code === 11000) return res.status(409).json(fail("CATEGORY_EXISTS", "That catalog category key already exists."));
    res.status(500).json(fail("CATALOG_CATEGORY_CREATE_FAILED", e instanceof Error ? e.message : "Could not create catalog category"));
  }
});

adminRouter.patch("/catalog-categories/:id", async (req: AuthedRequest, res) => {
  try {
    const virtual = productCategoryFromVirtualId(req.params.id);
    if (virtual) {
      const body = req.body ?? {};
      const category = await CatalogCategory.findOne({ service: virtual.service, key: virtual.key });
      const label = String(body.label ?? body.name ?? category?.label ?? virtual.key).trim();
      const key = String(body.key ?? virtual.key).trim().toLowerCase();
      const imageUrl = body.imageUrl !== undefined ? (body.imageUrl ? String(body.imageUrl) : null) : category?.imageUrl ?? null;
      const sortOrder = body.sortOrder !== undefined ? Number(body.sortOrder) || 0 : category?.sortOrder ?? 0;
      if (label.length < 2 || !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(key)) return res.status(400).json(fail("INVALID_CATEGORY", "Enter a valid category name and key."));
      if (imageUrl && imageUrl.length > 1_500_000) return res.status(400).json(fail("IMAGE_TOO_LARGE", "Choose a smaller category image."));
      const before = category?.toObject() ?? { service: virtual.service, key: virtual.key, source: virtual.source };
      const saved = category ?? new CatalogCategory({ service: virtual.service, key: virtual.key, label });
      saved.service = virtual.service as any;
      saved.key = key;
      saved.label = label;
      saved.imageUrl = imageUrl;
      saved.sortOrder = sortOrder;
      await saved.save();
      if (key !== virtual.key) await Product.updateMany({ service: virtual.service, category: virtual.key }, { $set: { category: key } });
      if (virtual.service === "Food" && key !== virtual.key) await updateRestaurantCuisineKey(virtual.key, label);
      await audit(req, "product_category.edit", "product_category", String(saved._id), before, saved.toObject());
      return res.json(ok({ category: catalogCategoryDTO(saved) }, "Catalog category updated"));
    }
    const category = await CatalogServiceCategory.findById(req.params.id);
    if (!category) return res.status(404).json(fail("CATEGORY_NOT_FOUND", "Catalog category not found."));
    const before = category.toObject();
    const body = req.body ?? {};
    if (body.label !== undefined || body.name !== undefined) category.label = String(body.label ?? body.name).trim();
    if (body.key !== undefined) category.key = String(body.key).trim().toLowerCase();
    if (body.imageUrl !== undefined) category.imageUrl = body.imageUrl ? String(body.imageUrl) : null;
    if (body.sortOrder !== undefined) category.sortOrder = Number(body.sortOrder) || 0;
    if (category.label.length < 2 || !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(category.key)) return res.status(400).json(fail("INVALID_CATEGORY", "Enter a valid category name and key."));
    if (category.imageUrl && category.imageUrl.length > 1_500_000) return res.status(400).json(fail("IMAGE_TOO_LARGE", "Choose a smaller category image."));
    await category.save();
    await audit(req, "catalog_category.edit", "catalog_service_category", req.params.id, before, category.toObject());
    res.json(ok({ category: catalogServiceCategoryDTO(category) }, "Catalog category updated"));
  } catch (e) {
    if ((e as any)?.code === 11000) return res.status(409).json(fail("CATEGORY_EXISTS", "That catalog category key already exists."));
    res.status(500).json(fail("CATALOG_CATEGORY_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update catalog category"));
  }
});

adminRouter.delete("/catalog-categories/:id", async (req: AuthedRequest, res) => {
  try {
    const virtual = productCategoryFromVirtualId(req.params.id);
    if (virtual) {
      const category = await CatalogCategory.findOneAndDelete({ service: virtual.service, key: virtual.key });
      await Product.updateMany({ service: virtual.service, category: virtual.key }, { $set: { category: "" } });
      if (virtual.service === "Food") await updateRestaurantCuisineKey(virtual.key, null);
      await audit(req, "product_category.delete", "product_category", String(category?._id ?? req.params.id), category ? catalogCategoryDTO(category) : { service: virtual.service, key: virtual.key, source: virtual.source }, null);
      return res.json(ok({ deleted: true }, "Catalog category deleted"));
    }
    const category = await CatalogServiceCategory.findById(req.params.id);
    if (!category) return res.status(404).json(fail("CATEGORY_NOT_FOUND", "Catalog category not found."));
    const serviceNames = [category.key, category.label];
    if (await Product.exists({ service: { $in: serviceNames } }) || await CatalogCategory.exists({ service: { $in: serviceNames } })) {
      return res.status(409).json(fail("CATEGORY_IN_USE", "Remove or move this category's products and subcategories before deleting it."));
    }
    await category.deleteOne();
    await audit(req, "catalog_category.delete", "catalog_service_category", req.params.id, catalogServiceCategoryDTO(category), null);
    res.json(ok({ deleted: true }, "Catalog category deleted"));
  } catch (e) {
    res.status(500).json(fail("CATALOG_CATEGORY_DELETE_FAILED", e instanceof Error ? e.message : "Could not delete catalog category"));
  }
});

adminRouter.get("/product-categories", async (req, res) => {
  try {
    const service = String(req.query.service ?? "");
    const filter: Record<string, unknown> = {};
    if (service) filter.service = service;
    const [rows, productCategories, foodItemCategories] = await Promise.all([
      CatalogCategory.find(filter).sort({ service: 1, sortOrder: 1, label: 1 }).lean(),
      Product.aggregate([
        { $match: { ...(service ? { service } : {}), category: { $type: "string", $ne: "" } } },
        { $group: { _id: { service: "$service", key: "$category" }, imageUrl: { $first: "$imageUrl" } } },
        { $sort: { "_id.service": 1, "_id.key": 1 } },
      ]).option({ maxTimeMS: 8000 }),
      service && service.toLowerCase() === "food"
        ? FoodItem.aggregate([
            { $match: { categoryKey: { $type: "string", $ne: "" } } },
            { $group: { _id: "$categoryKey", imageUrl: { $first: "$imageUrl" } } },
            { $sort: { _id: 1 } },
          ]).option({ maxTimeMS: 8000 })
        : Promise.resolve([]),
    ]);

    // Customer shelves include categories directly from products so older
    // catalogs don't require a separate category document for every key.
    // Return the same product-derived categories to Admin so each shelf can
    // be selected and its products managed there too.
    const categories = new Map<string, any>();
    for (const row of rows as any[]) {
      const key = `${row.service}:${row.key}`;
      categories.set(key, { ...row, imageUrl: documentImageUrl(row) });
    }
    for (const row of productCategories as any[]) {
      const rowService = String(row._id.service);
      const rowKey = String(row._id.key);
      const key = `${rowService}:${rowKey}`;
      const saved = categories.get(key);
      if (saved) {
        if (!saved.imageUrl) saved.imageUrl = documentImageUrl({ imageUrl: row.imageUrl });
        continue;
      }
      categories.set(key, {
        _id: `product-category:${key}`,
        service: rowService,
        key: rowKey,
        label: rowKey.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/\b\w/g, (c: string) => c.toUpperCase()),
        imageUrl: documentImageUrl({ imageUrl: row.imageUrl }),
        sortOrder: 10_000,
        source: "product",
      });
    }
    for (const row of foodItemCategories as any[]) {
      const rowKey = String(row._id);
      const key = `Food:${rowKey}`;
      const saved = categories.get(key);
      if (saved) {
        if (!saved.imageUrl) saved.imageUrl = documentImageUrl({ imageUrl: row.imageUrl });
        continue;
      }
      categories.set(key, {
        _id: `product-category:Food:${rowKey}`,
        service: "Food",
        key: rowKey,
        label: rowKey.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/\b\w/g, (c: string) => c.toUpperCase()),
        imageUrl: documentImageUrl({ imageUrl: row.imageUrl }),
        sortOrder: 10_000,
        source: "food-item",
      });
    }

    let categoryRows = [...categories.values()];
    if (service.toLowerCase() === "food") {
      // Food categories are sourced from both saved admin categories and menu
      // items. Collapse case/spacing variants into one visible shelf and keep
      // the stored menu records untouched. Placeholder products remain
      // manageable through the dedicated uncategorized filter.
      const unique = new Map<string, any>();
      for (const category of categoryRows) {
        if (category.service !== "Food" || isPlaceholderFoodCategory(category.label ?? category.key)) continue;
        const normalized = normalizedFoodCategoryLabel(category.label ?? category.key);
        const existing = unique.get(normalized);
        if (!existing || (category.source !== "food-item" && existing.source === "food-item") || category.sortOrder < existing.sortOrder) {
          unique.set(normalized, { ...category, label: foodCategoryDisplayLabel(category.label ?? category.key) });
        }
      }
      categoryRows = [...categoryRows.filter((category) => category.service !== "Food"), ...unique.values()];
    }
    const result = categoryRows.sort((a, b) => a.service.localeCompare(b.service) || a.sortOrder - b.sortOrder || a.label.localeCompare(b.label));
    res.json(ok({ categories: result.map((category) => ({
      id: String(category._id), service: category.service, key: category.key,
      label: category.label, imageUrl: category.imageUrl ?? null,
      sortOrder: category.sortOrder ?? 0, ...(category.source ? { source: category.source } : {}),
    })) }));
  } catch (e) {
    res.status(500).json(fail("CATEGORIES_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load categories"));
  }
});

adminRouter.post("/product-categories", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const service = String(body.service ?? "");
    const label = String(body.label ?? "").trim();
    const key = String(body.key ?? label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")).trim();
    const imageUrl = body.imageUrl ? String(body.imageUrl) : null;
    if (!(catalogServices as readonly string[]).includes(service)) return res.status(400).json(fail("INVALID_SERVICE", "Choose a valid catalog service."));
    if (label.length < 2 || !key) return res.status(400).json(fail("INVALID_CATEGORY", "Enter a category name."));
    if (imageUrl && imageUrl.length > 1_500_000) return res.status(400).json(fail("IMAGE_TOO_LARGE", "Choose a smaller category image."));
    const category = await CatalogCategory.create({ service, key, label, imageUrl, sortOrder: Number(body.sortOrder) || 0 });
    await audit(req, "product_category.create", "product_category", String(category._id), null, catalogCategoryDTO(category));
    res.json(ok({ category: catalogCategoryDTO(category) }, "Category created"));
  } catch (e) {
    if ((e as any)?.code === 11000) return res.status(409).json(fail("CATEGORY_EXISTS", "That category already exists for this service."));
    res.status(500).json(fail("CATEGORY_CREATE_FAILED", e instanceof Error ? e.message : "Could not create category"));
  }
});

adminRouter.patch("/product-categories/:id", async (req: AuthedRequest, res) => {
  try {
    const virtual = productCategoryFromVirtualId(req.params.id);
    const category = virtual
      ? await CatalogCategory.findOne({ service: virtual.service, key: virtual.key })
      : await CatalogCategory.findById(req.params.id);
    if (!category && !virtual) return res.status(404).json(fail("CATEGORY_NOT_FOUND", "Category not found."));
    if (!category && virtual) {
      const body = req.body ?? {};
      const label = String(body.label ?? "").trim();
      const key = String(body.key ?? virtual.key).trim();
      const imageUrl = body.imageUrl ? String(body.imageUrl) : null;
      const sortOrder = Number(body.sortOrder) || 0;
      if (label.length < 2 || !key) return res.status(400).json(fail("INVALID_CATEGORY", "Enter a category name."));
      if (imageUrl && imageUrl.length > 1_500_000) return res.status(400).json(fail("IMAGE_TOO_LARGE", "Choose a smaller category image."));
      const promoted = await CatalogCategory.create({ service: virtual.service, key, label, imageUrl, sortOrder });
      if (key !== virtual.key) await Product.updateMany({ service: virtual.service, category: virtual.key }, { $set: { category: key } });
      if (virtual.service === "Food" && key !== virtual.key) await FoodItem.updateMany({ categoryKey: virtual.key }, { $set: { categoryKey: key } });
      if (virtual.source === "restaurant-cuisine" && key !== virtual.key) await updateRestaurantCuisineKey(virtual.key, label);
      await audit(req, "product_category.edit", "product_category", String(promoted._id), { service: virtual.service, key: virtual.key }, promoted.toObject());
      return res.json(ok({ category: catalogCategoryDTO(promoted) }, "Category updated"));
    }
    if (!category) return res.status(404).json(fail("CATEGORY_NOT_FOUND", "Category not found."));
    const before = category.toObject();
    const body = req.body ?? {};
    if (body.label !== undefined) category.label = String(body.label).trim();
    if (body.key !== undefined) category.key = String(body.key).trim();
    if (body.imageUrl !== undefined) category.imageUrl = body.imageUrl ? String(body.imageUrl) : null;
    if (body.sortOrder !== undefined) category.sortOrder = Number(body.sortOrder) || 0;
    if (category.label.length < 2 || !category.key) return res.status(400).json(fail("INVALID_CATEGORY", "Enter a category name."));
    if (category.imageUrl && category.imageUrl.length > 1_500_000) return res.status(400).json(fail("IMAGE_TOO_LARGE", "Choose a smaller category image."));
    await category.save();
    if (before.key !== category.key) await Product.updateMany({ service: category.service, category: before.key }, { $set: { category: category.key } });
    if (category.service === "Food" && before.key !== category.key) await FoodItem.updateMany({ categoryKey: before.key }, { $set: { categoryKey: category.key } });
    if (category.service === "Food" && before.key !== category.key) await updateRestaurantCuisineKey(String(before.key), category.label);
    await audit(req, "product_category.edit", "product_category", req.params.id, before, category.toObject());
    res.json(ok({ category: catalogCategoryDTO(category) }, "Category updated"));
  } catch (e) {
    if ((e as any)?.code === 11000) return res.status(409).json(fail("CATEGORY_EXISTS", "That category already exists for this service."));
    res.status(500).json(fail("CATEGORY_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update category"));
  }
});

adminRouter.delete("/product-categories/:id", async (req: AuthedRequest, res) => {
  try {
    const virtual = productCategoryFromVirtualId(req.params.id);
    const category = virtual
      ? await CatalogCategory.findOneAndDelete({ service: virtual.service, key: virtual.key })
      : await CatalogCategory.findByIdAndDelete(req.params.id);
    if (!category && !virtual) return res.status(404).json(fail("CATEGORY_NOT_FOUND", "Category not found."));
    const service = category?.service ?? virtual!.service;
    const key = category?.key ?? virtual!.key;
    await Product.updateMany({ service, category: key }, { $set: { category: "" } });
    if (service === "Food") await FoodItem.updateMany({ categoryKey: key }, { $set: { categoryKey: "" } });
    if (service === "Food") await updateRestaurantCuisineKey(key, null);
    if (category) await recordCatalogDeletion({ tenantId: category.tenantId, service: category.service, collection: "categories", recordId: category._id });
    await audit(req, "product_category.delete", "product_category", req.params.id, category ? catalogCategoryDTO(category) : { service, key, source: "product" }, null);
    res.json(ok({ deleted: true }, "Category deleted"));
  } catch (e) {
    res.status(500).json(fail("CATEGORY_DELETE_FAILED", e instanceof Error ? e.message : "Could not delete category"));
  }
});

const productDTO = (p: any) => ({
  sku:p.sku??null, brand:p.brand??null, barcode:p.barcode??null, lowStock:p.lowStock??null,
  listingState:p.listingState??"APPROVED",startsAt:p.startsAt??null,endsAt:p.endsAt??null,
  branchId:p.branchId?String(p.branchId):null,tenantId:p.tenantId??null,
  id: String(p._id),
  service: p.service,
  vendorId: p.vendorId ? String(p.vendorId) : null,
  vendorName: p.vendorName,
  name: p.name,
  description: p.description,
  imageUrl: documentImageUrl(p),
  price: p.price,
  // Keep the legacy field for existing Admin/customer builds while exposing
  // the clearer canonical base-price field for quantity-option pricing.
  comboPrice: p.price,
  basePrice: p.price,
  mrp: p.mrp ?? null,
  unit: p.unit ?? null,
  variants: (p.variants ?? []).map((v: any) => ({ key: v.key, name: v.name, unit: v.unit ?? "", price: Number(v.price) })),
  // `quantity` is the pack/quantity label (for example "2 x 500 g"); stock
  // remains the separately managed inventory count.
  quantity: p.unit ?? null,
  category: p.category ?? "",
  prescriptionRequired: Boolean(p.prescriptionRequired ?? false),
  stock: p.stock,
  rating: p.rating,
  eta: p.eta,
});

adminRouter.get("/products", async (req, res) => {
  try {
    const filter: Record<string, unknown> = {};
    if (req.query.service) filter.service = String(req.query.service);
    if (req.query.category !== undefined) {
      // Empty string = uncategorized / miscellaneous products for that service.
      filter.category = String(req.query.category);
    }
    if (req.query.sku) filter.sku=String(req.query.sku).trim().toUpperCase();
    if (req.query.listingState) filter.listingState=String(req.query.listingState);
    if (req.query.branchId) filter.branchId=String(req.query.branchId);
    const products = await Product.find(filter).sort({ name: 1 }).lean();
    res.json(ok({ products: products.map(productDTO) }));
  } catch (e) {
    res.status(500).json(fail("PRODUCTS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load products"));
  }
});

// Flat food-item list for banner offer pickers (FOOD service PRODUCTS banners).
adminRouter.get("/food-items", async (_req, res) => {
  try {
    const items = await FoodItem.find({ available: true }).sort({ name: 1 }).limit(10_000).lean();
    const restaurantIds = [...new Set(items.map((i: any) => String(i.restaurantId)))];
    const restaurants = restaurantIds.length
      ? await Restaurant.find({ _id: { $in: restaurantIds } }, { name: 1 }).lean()
      : [];
    const names = new Map(restaurants.map((r: any) => [String(r._id), r.name as string]));
    res.json(
      ok({
        items: items.map((i: any) => ({
          id: String(i._id),
          name: i.name,
          price: i.price,
          restaurantId: String(i.restaurantId),
          restaurantName: names.get(String(i.restaurantId)) ?? "Restaurant",
          imageUrl: documentImageUrl(i),
          veg: Boolean(i.veg),
          available: i.available !== false,
          variants: (i.variants ?? []).map((variant: any) => ({ key: variant.key, name: variant.name, price: variant.price })),
        })),
      }),
    );
  } catch (e) {
    res.status(500).json(fail("FOOD_ITEMS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load food items"));
  }
});

adminRouter.post("/products", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const name = String(body.name ?? "").trim();
    const service = String(body.service ?? "");
    const price = Number(body.basePrice ?? body.price);
    const mrp = body.mrp === undefined || body.mrp === null || body.mrp === "" ? null : Number(body.mrp);
    const variants = Array.isArray(body.variants) ? body.variants.map((v: any, index: number) => ({ key: String(v.key || `option-${index + 1}`), name: String(v.name ?? "").trim(), unit: String(v.unit ?? "").trim(), price: Number(v.price) })) : [];

    if (name.length < 2) return res.status(400).json(fail("INVALID_NAME", "Enter a product name."));
    if (!["Grocery", "Vegetables", "Mart", "Medicine", "Meat"].includes(service)) return res.status(400).json(fail("INVALID_SERVICE", "Service must be Grocery, Vegetables, Mart or Medicine."));
    if (!Number.isFinite(price) || price <= 0) return res.status(400).json(fail("INVALID_PRICE", "Enter a valid price."));
    if (mrp !== null && (!Number.isFinite(mrp) || mrp < price)) return res.status(400).json(fail("INVALID_MRP", "MRP must be greater than or equal to the combo price."));
    if (variants.some((v: any) => !v.name || !Number.isFinite(v.price) || v.price < 0)) return res.status(400).json(fail("INVALID_VARIANTS", "Each quantity option needs a name and a valid price."));

    let branchId: any = null;
    const tenantId = (req.user as any)?.tenantId ?? (req.user?.role === "SUPER_ADMIN" ? String(body.tenantId ?? "").trim().toLowerCase() : "");
    if (tenantId) {
      const branch: any = body.branchId ? await Branch.findOne({ _id: body.branchId, tenantId, status: "ACTIVE" }).lean() : null;
      const assigned = (req.user as any)?.assignedBranchIds?.map(String) ?? [];
      if (!branch || (req.user?.role === "BRANCH_ADMIN" && !assigned.includes(String(branch._id)))) return res.status(400).json(fail("BRANCH_REQUIRED", "Choose an active branch in your authorized franchise."));
      branchId = branch._id;
    }

    // Admin acts as the vendor of record for these platform-run catalogs —
    // there is no separate vendor-app login for this legacy service line.
    const product = await Product.create({
      ...(tenantId ? { tenantId, branchId } : {}),
      service,
      vendorId: req.user!._id,
      vendorName: "Goocart Local Store",
      name,
      description: body.description ?? "",
      imageUrl: body.imageUrl || null,
      price,
      mrp,
      unit: String(body.quantity ?? body.unit ?? ""),
      variants,
      category: body.category ? String(body.category) : "",
      prescriptionRequired: body.prescriptionRequired === true,
      stock: Number(body.stock) || 0,
      eta: body.eta || "30–45 min",
    });

    await audit(req, "product.create", "product", String(product._id), null, { name, service });
    res.json(ok({ product: productDTO(product.toObject()) }, "Product created"));
  } catch (e) {
    res.status(500).json(fail("PRODUCT_CREATE_FAILED", e instanceof Error ? e.message : "Could not create product"));
  }
});

adminRouter.patch("/products/:id", async (req: AuthedRequest, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json(fail("PRODUCT_NOT_FOUND", "Product not found"));

    const before = product.toObject();
    const body = req.body ?? {};
    if (body.branchId !== undefined && String(body.branchId) !== String(product.branchId ?? "")) {
      const branch: any = await Branch.findOne({ _id: body.branchId, tenantId: product.tenantId, status: "ACTIVE" }).lean();
      const assigned = (req.user as any)?.assignedBranchIds?.map(String) ?? [];
      if (!branch || (req.user?.role === "BRANCH_ADMIN" && !assigned.includes(String(branch._id)))) return res.status(400).json(fail("INVALID_BRANCH", "Choose an active branch in your authorized franchise."));
      product.branchId = branch._id;
    }
    if (body.name !== undefined) product.name = String(body.name).trim();
    if (body.description !== undefined) product.description = String(body.description);
    if (body.imageUrl !== undefined) product.imageUrl = body.imageUrl || null;
    if (body.basePrice !== undefined || body.price !== undefined) {
      const price = Number(body.basePrice ?? body.price);
      if (!Number.isFinite(price) || price <= 0) return res.status(400).json(fail("INVALID_PRICE", "Enter a valid price."));
      product.price = price;
    }
    if (body.stock !== undefined) {
      const stock = Number(body.stock);
      if (!Number.isFinite(stock) || stock < 0) return res.status(400).json(fail("INVALID_STOCK", "Stock cannot be negative."));
      product.stock = stock;
    }
    if (body.mrp !== undefined) {
      const mrp = body.mrp === null || body.mrp === "" ? null : Number(body.mrp);
      if (mrp !== null && (!Number.isFinite(mrp) || mrp < 0)) return res.status(400).json(fail("INVALID_MRP", "MRP cannot be negative."));
      product.mrp = mrp;
    }
    if (body.quantity !== undefined || body.unit !== undefined) product.unit = String(body.quantity ?? body.unit ?? "");
    if (body.variants !== undefined) {
      if (!Array.isArray(body.variants)) return res.status(400).json(fail("INVALID_VARIANTS", "Product options must be a list."));
      const variants = body.variants.map((v: any, index: number) => ({ key: String(v.key || `option-${index + 1}`), name: String(v.name ?? "").trim(), unit: String(v.unit ?? "").trim(), price: Number(v.price) }));
      if (variants.some((v: any) => !v.name || !Number.isFinite(v.price) || v.price < 0)) return res.status(400).json(fail("INVALID_VARIANTS", "Each product option needs a name and a valid price."));
      product.variants = variants as any;
    }
    if (body.category !== undefined) product.category = String(body.category);
    if (body.prescriptionRequired !== undefined) product.prescriptionRequired = body.prescriptionRequired === true;
    if (body.eta !== undefined) product.eta = String(body.eta);
    if (product.mrp !== null && product.mrp !== undefined && product.mrp < product.price) {
      return res.status(400).json(fail("INVALID_MRP", "MRP must be greater than or equal to the combo price."));
    }

    await product.save();
    await audit(req, "product.edit", "product", req.params.id, before, product.toObject());
    res.json(ok({ product: productDTO(product.toObject()) }, "Product updated"));
  } catch (e) {
    res.status(500).json(fail("PRODUCT_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update product"));
  }
});

adminRouter.delete("/products/:id", async (req: AuthedRequest, res) => {
  try {
    const product = await Product.findByIdAndDelete(req.params.id);
    if (!product) return res.status(404).json(fail("PRODUCT_NOT_FOUND", "Product not found"));
    await recordCatalogDeletion({ tenantId: product.tenantId, branchId: product.branchId, service: product.service, collection: "products", recordId: product._id });
    await audit(req, "product.delete", "product", req.params.id, { name: product.name }, null);
    res.json(ok({ deleted: true }, "Product deleted"));
  } catch (e) {
    res.status(500).json(fail("PRODUCT_DELETE_FAILED", e instanceof Error ? e.message : "Could not delete product"));
  }
});

// --- Home banners -----------------------------------------------------------
// Admin-managed promo carousel shown on the customer home screen, right below
// the search bar. Distinct from Coupon: banners are image-first display
// content, not functional discount codes. Each banner belongs to one service
// tab (FOOD / GROCERY / …) so the customer app can show the right carousel.

const BANNER_SERVICES = ["FOOD", "GROCERY", "VEGETABLES", "MART", "MEDICINE", "BIKE_TAXI", "PARCEL"] as const;
type BannerService = (typeof BANNER_SERVICES)[number];

function parseBannerService(raw: unknown): BannerService | null {
  const value = String(raw ?? "").trim().toUpperCase();
  return BANNER_SERVICES.includes(value as BannerService) ? (value as BannerService) : null;
}

function isHttpImageUrl(url: string): boolean {
  if (!url || url.startsWith("data:")) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

const bannerDTO = (b: any) => {
  const maxCustomers = Number(b.maxCustomers ?? 0);
  const claimsCount = Number(b.claimsCount ?? 0);
  const remaining = maxCustomers > 0 ? Math.max(0, maxCustomers - claimsCount) : null;
  const ended = Boolean(b.endsAt && new Date(b.endsAt).getTime() <= Date.now());
  const exhausted = maxCustomers > 0 && claimsCount >= maxCustomers;
  const deal = {
    dealType: b.dealType ?? "NONE",
    dealValue: Number(b.dealValue ?? 0),
    buyQty: Number(b.buyQty ?? 1),
    getQty: Number(b.getQty ?? 1),
  };
  return {
    id: String(b._id),
    service: b.service,
    imageUrl: b.imageUrl,
    title: b.title,
    subtitle: b.subtitle,
    linkType: b.linkType,
    linkTargetId: b.linkTargetId,
    productIds: (b.productIds ?? []).map(String),
    offerItems: (b.offerItems ?? []).map((item: any) => ({ productId: String(item.productId), price: Number(item.price), quantity: Number(item.quantity ?? 1), unit: item.unit ?? "" })),
    giftRestaurantIds: (b.giftRestaurantIds?.length ? b.giftRestaurantIds : (b.giftTiers ?? []).flatMap((tier: any) => (tier.gifts ?? []).map((gift: any) => gift.restaurantId))).map(String),
    giftTiers: (b.giftTiers ?? []).map((tier: any) => ({
      minimumOrder: Number(tier.minimumOrder),
      bottleSizeMl: Number(tier.bottleSizeMl), quantity: tier.quantity ?? 1,
      gifts: (tier.gifts ?? []).map((gift: any) => ({ restaurantId: String(gift.restaurantId), foodItemId: String(gift.foodItemId), variantKey: gift.variantKey ?? null })),
    })),
    ...deal,
    dealLabel: b.offerItems?.length ? "Custom item price and quantity"
      : b.dealType === "FOOD_GIFT_TIERS"
      ? [...(b.giftTiers ?? [])].sort((a: any, z: any) => Number(a.minimumOrder) - Number(z.minimumOrder)).map((tier: any) => `${Number(tier.minimumOrder)}+: ${Number(tier.bottleSizeMl) === 1000 ? "1 L" : `${Number(tier.bottleSizeMl)} ml`} free`).join(" · ")
      : bannerDealLabel(deal),
    maxCustomers,
    claimsCount,
    remainingCustomers: remaining,
    endsAt: b.endsAt ? new Date(b.endsAt).toISOString() : null,
    offerOpen: Boolean(b.active) && !ended && !exhausted,
    active: b.active,
    sortOrder: b.sortOrder,
  };
};

function parseBannerProductIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((id) => String(id ?? "").trim()).filter(Boolean))];
}

function parseBannerOfferItems(raw: unknown, productIds: string[], requireAll: boolean) {
  if (!Array.isArray(raw)) return requireAll ? { error: "Set a separate offer price and quantity for every selected vegetable." } : { items: [] as any[] };
  const selected = new Set(productIds);
  const seen = new Set<string>();
  const items: { productId: string; price: number; quantity: number; unit: string }[] = [];
  for (const value of raw as any[]) {
    const productId = String(value?.productId ?? "").trim();
    const price = Number(value?.price);
    const quantity = Number(value?.quantity);
    if (!productId || !selected.has(productId) || seen.has(productId)) return { error: "Offer prices must match the selected vegetables exactly." };
    if (!Number.isFinite(price) || price < 0) return { error: "Enter a valid offer price for every selected vegetable." };
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > 100000) return { error: "Offer pack quantity must be greater than 0 and no more than 100,000." };
    seen.add(productId);
    const unit = String(value?.unit ?? "").trim().slice(0, 50);
    if (!unit) return { error: "Enter the unit for every vegetable pack (for example, kg or g)." };
    items.push({ productId, price: Math.round(price * 100) / 100, quantity: Math.round(quantity * 1000) / 1000, unit });
  }
  if (requireAll && (items.length !== productIds.length || productIds.some((id) => !seen.has(id)))) {
    return { error: "Set a separate offer price and quantity for every selected vegetable." };
  }
  return { items };
}

import { validateGiftTiers } from "../lib/gifts.js";
import { recordSettlement } from "./financeOperations.js";
async function parseFoodGiftTiers(raw: unknown, rawRestaurantIds: unknown, requireRestaurants = false) {
  if (!Array.isArray(raw)) throw new Error("Configure a reward tier.");
  validateGiftTiers(raw);
  const tiers = raw.map((value: any) => {
    const minimumOrder = Number(value?.minimumOrder);
    const bottleSizeMl = Number(value?.bottleSizeMl);
    if (!Number.isFinite(minimumOrder) || minimumOrder < 1) throw new Error("Each drink tier needs a valid minimum order amount.");
    const gifts = Array.isArray(value?.gifts) ? value.gifts.map((gift: any) => ({
      restaurantId: String(gift?.restaurantId ?? "").trim(),
      foodItemId: String(gift?.foodItemId ?? "").trim(),
      variantKey: gift?.variantKey ? String(gift.variantKey) : null,
    })) : [];
    if (gifts.some((gift: any) => !/^[a-f\d]{24}$/i.test(gift.restaurantId) || !/^[a-f\d]{24}$/i.test(gift.foodItemId))) throw new Error("Choose a valid menu item for each restaurant and drink size.");
    if (new Set(gifts.map((gift: any) => gift.restaurantId)).size !== gifts.length) throw new Error("A restaurant can have only one gift item per drink size.");
    return { minimumOrder, bottleSizeMl, quantity:value.quantity??1, gifts };
  });
  const explicitIds = Array.isArray(rawRestaurantIds) ? rawRestaurantIds.map((id) => String(id ?? "").trim()).filter(Boolean) : [];
  const restaurantIds = [...new Set(explicitIds.length ? explicitIds : tiers.flatMap((tier: any) => tier.gifts.map((gift: any) => gift.restaurantId)))];
  if (restaurantIds.some((id) => !/^[a-f\d]{24}$/i.test(id))) throw new Error("Choose valid restaurants for this offer.");
  if (requireRestaurants && !restaurantIds.length) throw new Error("Choose at least one restaurant for this drink offer.");
  const foundRestaurants = restaurantIds.length ? await Restaurant.countDocuments({ _id: { $in: restaurantIds } }) : 0;
  if (foundRestaurants !== restaurantIds.length) throw new Error("One or more selected restaurants no longer exist.");

  // Validate legacy per-restaurant menu gift mappings when editing an older offer.
  const legacyGifts = tiers.flatMap((tier: any) => tier.gifts);
  const ids = [...new Set(legacyGifts.map((gift: any) => gift.foodItemId))];
  const items = ids.length ? await FoodItem.find({ _id: { $in: ids } }, { restaurantId: 1, available: 1, variants: 1, addonGroups: 1 }).lean() : [];
  const byId = new Map(items.map((item: any) => [String(item._id), item]));
  for (const gift of legacyGifts) {
    const item: any = byId.get(gift.foodItemId);
    if (!item || item.available === false || String(item.restaurantId) !== gift.restaurantId) throw new Error("A selected legacy drink item is unavailable or belongs to a different restaurant.");
    if (gift.variantKey && !(item.variants ?? []).some((variant: any) => variant.key === gift.variantKey)) throw new Error("A selected legacy drink size option no longer exists.");
    if ((item.addonGroups ?? []).some((group: any) => group.required)) throw new Error("Legacy gift items cannot require customers to pay for an add-on.");
  }
  return { tiers, restaurantIds };
}

function parseMaxCustomers(raw: unknown): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, 10_000);
}

function parseEndsAt(raw: unknown): Date | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const d = new Date(String(raw));
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseComboOfferWindowDate(raw: unknown): Date | null | { error: string } {
  if (raw === null || raw === undefined || raw === "") return null;
  const date = new Date(String(raw));
  return Number.isNaN(date.getTime()) ? { error: "Enter a valid offer start or end time." } : date;
}

const bannerUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/^image\/(jpeg|jpg|png|webp|gif)$/i.test(file.mimetype)) cb(null, true);
    else cb(new Error("Only JPEG, PNG, WebP, or GIF images are allowed."));
  },
});

// Multipart upload → S3. Returns { imageUrl } for BannerForm to save on the Banner doc.
adminRouter.post("/uploads/banner", (req, res, next) => {
  bannerUpload.single("file")(req as never, res as never, (err: unknown) => {
    if (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      return res.status(400).json(fail("UPLOAD_FAILED", message));
    }
    next();
  });
}, async (req: AuthedRequest, res) => {
  try {
    const file = (req as AuthedRequest & { file?: Express.Multer.File }).file;
    if (!file?.buffer?.length) {
      return res.status(400).json(fail("INVALID_IMAGE", "Choose an image file to upload."));
    }
    const serviceRaw = String((req.body as { service?: string })?.service ?? req.query.service ?? "")
      .trim()
      .toUpperCase();
    if (!isBannerService(serviceRaw)) {
      return res.status(400).json(fail("INVALID_SERVICE", "Pass service (FOOD, GROCERY, …) with the upload."));
    }
    const { imageUrl, key } = await uploadBannerImage(file.buffer, file.mimetype, serviceRaw);
    await audit(req, "banner.upload", "banner", key, null, { imageUrl, service: serviceRaw });
    res.json(ok({ imageUrl }, "Banner image uploaded"));
  } catch (e) {
    const message = e instanceof Error ? e.message : "Could not upload banner image";
    const status = /Unsupported image|Only JPEG/i.test(message) ? 400 : 500;
    res.status(status).json(fail("UPLOAD_FAILED", message));
  }
});

adminRouter.get("/banners", async (req, res) => {
  try {
    const filter: Record<string, unknown> = {};
    const service = parseBannerService(req.query.service);
    if (service) filter.service = service;
    const banners = await Banner.find(filter).sort({ sortOrder: 1, createdAt: 1 }).lean();
    res.json(ok({ banners: banners.map(bannerDTO) }));
  } catch (e) {
    res.status(500).json(fail("BANNERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load banners"));
  }
});

adminRouter.post("/banners", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const imageUrl = String(body.imageUrl ?? "").trim();
    if (!imageUrl) return res.status(400).json(fail("INVALID_IMAGE", "Upload a banner image."));
    if (!isHttpImageUrl(imageUrl)) {
      return res.status(400).json(fail("INVALID_IMAGE", "Banner image must be an http(s) URL (upload to S3 first)."));
    }
    const service = parseBannerService(body.service);
    if (!service) return res.status(400).json(fail("INVALID_SERVICE", "Pick a service category for this banner."));
    const linkType = ["NONE", "RESTAURANT", "SERVICE", "PRODUCTS"].includes(body.linkType) ? body.linkType : "NONE";
    const productIds = linkType === "PRODUCTS" ? parseBannerProductIds(body.productIds) : [];
    if (linkType === "PRODUCTS" && !productIds.length) {
      return res.status(400).json(fail("INVALID_PRODUCTS", "Select at least one product for this offer banner."));
    }
    if (linkType === "PRODUCTS" && productIds.length) {
      if (service === "FOOD") {
        const found = await FoodItem.countDocuments({ _id: { $in: productIds } });
        if (found !== productIds.length) {
          return res.status(400).json(fail("INVALID_PRODUCTS", "One or more selected food items no longer exist."));
        }
      } else {
        const found = await Product.countDocuments({ _id: { $in: productIds } });
        if (found !== productIds.length) {
          return res.status(400).json(fail("INVALID_PRODUCTS", "One or more selected products no longer exist."));
        }
      }
    }
    let offerItems: any[] = [];
    if (service === "VEGETABLES" && linkType === "PRODUCTS") {
      const vegetableCount = await Product.countDocuments({ _id: { $in: productIds }, service: "Vegetables" });
      if (vegetableCount !== productIds.length) return res.status(400).json(fail("INVALID_PRODUCTS", "Select products from the Vegetables catalog."));
      const parsedOfferItems = parseBannerOfferItems(body.offerItems, productIds, true);
      if ("error" in parsedOfferItems) return res.status(400).json(fail("INVALID_OFFER_ITEMS", parsedOfferItems.error ?? "Set a valid price, pack quantity, and unit for each vegetable."));
      offerItems = parsedOfferItems.items;
    }

    const requestedDealType = String(body.dealType ?? "NONE").toUpperCase();
    if (requestedDealType === "FOOD_GIFT_TIERS" && (service !== "FOOD" || linkType !== "NONE")) return res.status(400).json(fail("INVALID_GIFT_OFFER", "The tiered drink offer is a display-only banner for the Food service."));
    const deal = linkType === "PRODUCTS" || requestedDealType === "FOOD_GIFT_TIERS" ? parseBannerDeal(body) : parseBannerDeal({ dealType: "NONE" });
    if ("error" in deal) return res.status(400).json(fail("INVALID_DEAL", deal.error));
    if (deal.dealType === "FIXED_PRICE" && (service === "FOOD" || productIds.length !== 15)) {
      return res.status(400).json(fail("INVALID_BUNDLE", "A fixed-price combo needs exactly 15 selected store products; Food banners cannot use this offer type."));
    }
    let giftTiers: any[] = [];
    let giftRestaurantIds: string[] = [];
    if (deal.dealType === "FOOD_GIFT_TIERS") {
      try {
        const parsed = await parseFoodGiftTiers(body.giftTiers, body.giftRestaurantIds, body.active !== false);
        giftTiers = parsed.tiers;
        giftRestaurantIds = parsed.restaurantIds;
      }
      catch (e) { return res.status(400).json(fail("INVALID_GIFT_OFFER", e instanceof Error ? e.message : "Invalid drink gift configuration.")); }
      if (body.active !== false && await Banner.exists({ service: "FOOD", dealType: "FOOD_GIFT_TIERS", active: true })) return res.status(409).json(fail("FOOD_GIFT_OFFER_EXISTS", "An active platform-wide Food drink offer already exists. Edit that banner instead."));
    }

    const banner = await Banner.create({
      imageUrl,
      service,
      title: body.title || "",
      subtitle: body.subtitle || "",
      linkType,
      linkTargetId: linkType === "NONE" || linkType === "PRODUCTS" ? null : String(body.linkTargetId ?? "").trim() || null,
      productIds,
      offerItems,
      giftRestaurantIds,
      dealType: deal.dealType,
      dealValue: deal.dealValue,
      buyQty: deal.buyQty,
      getQty: deal.getQty,
      giftTiers,
      maxCustomers: parseMaxCustomers(body.maxCustomers),
      claimsCount: 0,
      claimedBy: [],
      endsAt: parseEndsAt(body.endsAt),
      active: body.active !== false,
      sortOrder: Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0,
    });

    await audit(req, "banner.create", "banner", String(banner._id), null, { title: banner.title, service: banner.service, productIds, dealType: deal.dealType });
    res.json(ok({ banner: bannerDTO(banner.toObject()) }, "Banner created"));
  } catch (e) {
    res.status(500).json(fail("BANNER_CREATE_FAILED", e instanceof Error ? e.message : "Could not create banner"));
  }
});

adminRouter.patch("/banners/:id", async (req: AuthedRequest, res) => {
  try {
    const banner = await Banner.findById(req.params.id);
    if (!banner) return res.status(404).json(fail("BANNER_NOT_FOUND", "Banner not found"));

    const before = banner.toObject();
    const body = req.body ?? {};
    if (body.imageUrl !== undefined) {
      const imageUrl = String(body.imageUrl).trim();
      if (!imageUrl) return res.status(400).json(fail("INVALID_IMAGE", "Banner image cannot be empty."));
      if (!isHttpImageUrl(imageUrl)) {
        return res.status(400).json(fail("INVALID_IMAGE", "Banner image must be an http(s) URL (upload to S3 first)."));
      }
      banner.imageUrl = imageUrl;
    }
    if (body.service !== undefined) {
      const service = parseBannerService(body.service);
      if (!service) return res.status(400).json(fail("INVALID_SERVICE", "Pick a valid service category."));
      banner.service = service;
    }
    if (body.title !== undefined) banner.title = String(body.title);
    if (body.subtitle !== undefined) banner.subtitle = String(body.subtitle);
    if (body.linkType !== undefined && ["NONE", "RESTAURANT", "SERVICE", "PRODUCTS"].includes(body.linkType)) {
      banner.linkType = body.linkType;
    }
    if (body.linkTargetId !== undefined) {
      banner.linkTargetId = banner.linkType === "NONE" || banner.linkType === "PRODUCTS"
        ? null
        : String(body.linkTargetId ?? "").trim() || null;
    }
    if (body.productIds !== undefined || body.linkType === "PRODUCTS") {
      const productIds = parseBannerProductIds(body.productIds ?? banner.productIds);
      if (banner.linkType === "PRODUCTS" && !productIds.length) {
        return res.status(400).json(fail("INVALID_PRODUCTS", "Select at least one product for this offer banner."));
      }
      if (productIds.length) {
        const serviceKey = String(banner.service);
        if (serviceKey === "FOOD") {
          const found = await FoodItem.countDocuments({ _id: { $in: productIds } });
          if (found !== productIds.length) {
            return res.status(400).json(fail("INVALID_PRODUCTS", "One or more selected food items no longer exist."));
          }
        } else {
          const found = await Product.countDocuments({ _id: { $in: productIds } });
          if (found !== productIds.length) {
            return res.status(400).json(fail("INVALID_PRODUCTS", "One or more selected products no longer exist."));
          }
        }
      }
      banner.productIds = productIds as any;
    }
    if (banner.service === "VEGETABLES" && banner.linkType === "PRODUCTS") {
      const selectedIds = (banner.productIds ?? []).map(String);
      const vegetableCount = await Product.countDocuments({ _id: { $in: selectedIds }, service: "Vegetables" });
      if (vegetableCount !== selectedIds.length) return res.status(400).json(fail("INVALID_PRODUCTS", "Select products from the Vegetables catalog."));
      if (body.offerItems !== undefined) {
        const parsedOfferItems = parseBannerOfferItems(body.offerItems, selectedIds, true);
        if ("error" in parsedOfferItems) return res.status(400).json(fail("INVALID_OFFER_ITEMS", parsedOfferItems.error ?? "Set a valid price, pack quantity, and unit for each vegetable."));
        banner.offerItems = parsedOfferItems.items as any;
      } else if (body.productIds !== undefined) {
        const selectedIds = new Set((banner.productIds ?? []).map(String));
        banner.offerItems = (banner.offerItems ?? []).filter((item: any) => selectedIds.has(String(item.productId))) as any;
      }
    } else {
      banner.offerItems = [] as any;
    }
    if (body.maxCustomers !== undefined) banner.maxCustomers = parseMaxCustomers(body.maxCustomers);
    if (body.endsAt !== undefined) banner.endsAt = parseEndsAt(body.endsAt) as any;
    if (body.active !== undefined) banner.active = Boolean(body.active);
    if (body.sortOrder !== undefined && Number.isFinite(Number(body.sortOrder))) banner.sortOrder = Number(body.sortOrder);
    const requestedDealType = String(body.dealType ?? banner.dealType ?? "NONE").toUpperCase();
    if (banner.linkType !== "PRODUCTS" && requestedDealType !== "FOOD_GIFT_TIERS") {
      banner.productIds = [] as any;
      banner.giftRestaurantIds = [] as any;
      banner.dealType = "NONE";
      banner.dealValue = 0;
      banner.buyQty = 1;
      banner.getQty = 1;
      banner.giftTiers = [] as any;
    } else if (
      body.dealType !== undefined ||
      body.dealValue !== undefined ||
      body.buyQty !== undefined ||
      body.getQty !== undefined ||
      body.giftTiers !== undefined
    ) {
      const deal = parseBannerDeal({
        dealType: body.dealType ?? banner.dealType,
        dealValue: body.dealValue ?? banner.dealValue,
        buyQty: body.buyQty ?? banner.buyQty,
        getQty: body.getQty ?? banner.getQty,
      });
      if ("error" in deal) return res.status(400).json(fail("INVALID_DEAL", deal.error));
      if (deal.dealType === "FOOD_GIFT_TIERS" && (banner.service !== "FOOD" || banner.linkType !== "NONE")) return res.status(400).json(fail("INVALID_GIFT_OFFER", "The tiered drink offer is a display-only banner for the Food service."));
      if (deal.dealType === "FOOD_GIFT_TIERS" && body.active !== false && await Banner.exists({ _id: { $ne: banner._id }, service: "FOOD", dealType: "FOOD_GIFT_TIERS", active: true })) return res.status(409).json(fail("FOOD_GIFT_OFFER_EXISTS", "Another active platform-wide Food drink offer already exists."));
      if (deal.dealType === "FIXED_PRICE" && (banner.service === "FOOD" || banner.productIds.length !== 15)) {
        return res.status(400).json(fail("INVALID_BUNDLE", "A fixed-price combo needs exactly 15 selected store products; Food banners cannot use this offer type."));
      }
      if (deal.dealType === "FOOD_GIFT_TIERS") {
        try {
          const parsed = await parseFoodGiftTiers(body.giftTiers ?? banner.giftTiers, body.giftRestaurantIds ?? banner.giftRestaurantIds, banner.active !== false);
          banner.giftTiers = parsed.tiers as any;
          banner.giftRestaurantIds = parsed.restaurantIds as any;
        }
        catch (e) { return res.status(400).json(fail("INVALID_GIFT_OFFER", e instanceof Error ? e.message : "Invalid drink gift configuration.")); }
      } else {
        banner.giftTiers = [] as any;
        banner.giftRestaurantIds = [] as any;
      }
      banner.dealType = deal.dealType;
      banner.dealValue = deal.dealValue;
      banner.buyQty = deal.buyQty;
      banner.getQty = deal.getQty;
    }

    await banner.save();
    await audit(req, "banner.edit", "banner", req.params.id, before, banner.toObject());
    res.json(ok({ banner: bannerDTO(banner.toObject()) }, "Banner updated"));
  } catch (e) {
    res.status(500).json(fail("BANNER_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update banner"));
  }
});

adminRouter.delete("/banners/:id", async (req: AuthedRequest, res) => {
  try {
    const banner = await Banner.findByIdAndDelete(req.params.id);
    if (!banner) return res.status(404).json(fail("BANNER_NOT_FOUND", "Banner not found"));
    await recordCatalogDeletion({ tenantId: banner.tenantId, branchId: banner.branchId, service: banner.service, collection: "banners", recordId: banner._id });
    await audit(req, "banner.delete", "banner", req.params.id, { title: banner.title }, null);
    res.json(ok({ deleted: true }, "Banner deleted"));
  } catch (e) {
    res.status(500).json(fail("BANNER_DELETE_FAILED", e instanceof Error ? e.message : "Could not delete banner"));
  }
});

// --- Vegetable Combo Offers (Pick-N fixed price) ---------------------------

adminRouter.get("/combo-offers", async (req, res) => {
  try {
    const filter: Record<string, unknown> = {};
    const service = String(req.query.service ?? "Vegetables").trim() || "Vegetables";
    filter.service = service;
    const offers = await ComboOffer.find(filter).sort({ sortOrder: 1, createdAt: -1 }).lean();
    const productsById = await loadProductsForComboItems(offers.flatMap((o: any) => o.items ?? []));
    res.json(ok({ offers: offers.map((o) => comboOfferDTO(o, productsById)) }));
  } catch (e) {
    res.status(500).json(fail("COMBO_OFFERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load combo offers"));
  }
});

adminRouter.post("/combo-offers", async (req: AuthedRequest, res) => {
  try {
    const body = req.body ?? {};
    const title = String(body.title ?? "").trim() || "Combo Offer";
    const items = parseComboOfferItems(body.items);
    if ("error" in items) return res.status(400).json(fail("INVALID_COMBO_ITEMS", items.error));
    const productError = await assertVegetableProducts(items.map((item) => item.productId));
    if (productError) return res.status(400).json(fail("INVALID_COMBO_ITEMS", productError));
    const maxItems = parseComboMaxItems(body.maxItems, items.length);
    if (typeof maxItems === "object") return res.status(400).json(fail("INVALID_MAX_ITEMS", maxItems.error));
    const comboPrice = parseComboPrice(body.comboPrice);
    if (typeof comboPrice === "object") return res.status(400).json(fail("INVALID_COMBO_PRICE", comboPrice.error));
    const imageUrl = body.imageUrl != null ? String(body.imageUrl).trim() || null : null;
    if (imageUrl && !isHttpImageUrl(imageUrl)) {
      return res.status(400).json(fail("INVALID_IMAGE", "Combo image must be an http(s) URL (upload to S3 first)."));
    }
    const startsAt = parseComboOfferWindowDate(body.startsAt);
    const endsAt = parseComboOfferWindowDate(body.endsAt);
    if (startsAt && "error" in startsAt) return res.status(400).json(fail("INVALID_OFFER_WINDOW", startsAt.error));
    if (endsAt && "error" in endsAt) return res.status(400).json(fail("INVALID_OFFER_WINDOW", endsAt.error));
    if (startsAt && endsAt && startsAt >= endsAt) return res.status(400).json(fail("INVALID_OFFER_WINDOW", "Offer end time must be after its start time."));

    const offer = await ComboOffer.create({
      service: "Vegetables",
      title,
      subtitle: String(body.subtitle ?? "").trim(),
      imageUrl,
      comboPrice,
      maxItems,
      items,
      active: body.active !== false,
      sortOrder: Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0,
      startsAt,
      endsAt,
    });

    await audit(req, "combo_offer.create", "combo_offer", String(offer._id), null, { title, maxItems, comboPrice, itemCount: items.length });
    const productsById = await loadProductsForComboItems(items);
    res.json(ok({ offer: comboOfferDTO(offer.toObject(), productsById) }, "Combo offer created"));
  } catch (e) {
    res.status(500).json(fail("COMBO_OFFER_CREATE_FAILED", e instanceof Error ? e.message : "Could not create combo offer"));
  }
});

adminRouter.patch("/combo-offers/:id", async (req: AuthedRequest, res) => {
  try {
    const offer = await ComboOffer.findById(req.params.id);
    if (!offer) return res.status(404).json(fail("COMBO_OFFER_NOT_FOUND", "Combo offer not found"));
    const before = offer.toObject();
    const body = req.body ?? {};

    if (body.title !== undefined) offer.title = String(body.title ?? "").trim() || "Combo Offer";
    if (body.subtitle !== undefined) offer.subtitle = String(body.subtitle ?? "").trim();
    if (body.imageUrl !== undefined) {
      const imageUrl = String(body.imageUrl ?? "").trim() || null;
      if (imageUrl && !isHttpImageUrl(imageUrl)) {
        return res.status(400).json(fail("INVALID_IMAGE", "Combo image must be an http(s) URL (upload to S3 first)."));
      }
      offer.imageUrl = imageUrl;
    }
    if (body.active !== undefined) offer.active = Boolean(body.active);
    if (body.sortOrder !== undefined && Number.isFinite(Number(body.sortOrder))) offer.sortOrder = Number(body.sortOrder);
    const startsAt = body.startsAt === undefined ? offer.startsAt : parseComboOfferWindowDate(body.startsAt);
    const endsAt = body.endsAt === undefined ? offer.endsAt : parseComboOfferWindowDate(body.endsAt);
    if (startsAt && "error" in startsAt) return res.status(400).json(fail("INVALID_OFFER_WINDOW", startsAt.error));
    if (endsAt && "error" in endsAt) return res.status(400).json(fail("INVALID_OFFER_WINDOW", endsAt.error));
    if (startsAt && endsAt && startsAt >= endsAt) return res.status(400).json(fail("INVALID_OFFER_WINDOW", "Offer end time must be after its start time."));
    if (body.startsAt !== undefined) offer.startsAt = startsAt as Date | null;
    if (body.endsAt !== undefined) offer.endsAt = endsAt as Date | null;

    let nextItems = (offer.items ?? []).map((item: any) => ({
      productId: String(item.productId),
      price: Number(item.price),
      quantity: Number(item.quantity),
      unit: item.unit ?? "",
      variantKey: item.variantKey ?? "",
    }));
    if (body.items !== undefined) {
      const parsed = parseComboOfferItems(body.items);
      if ("error" in parsed) return res.status(400).json(fail("INVALID_COMBO_ITEMS", parsed.error));
      const productError = await assertVegetableProducts(parsed.map((item) => item.productId));
      if (productError) return res.status(400).json(fail("INVALID_COMBO_ITEMS", productError));
      nextItems = parsed.map((item) => ({
        productId: item.productId,
        price: item.price,
        quantity: item.quantity,
        unit: item.unit ?? "",
        variantKey: item.variantKey ?? "",
      }));
      offer.items = nextItems as any;
    }

    const maxItemsRaw = body.maxItems !== undefined ? body.maxItems : offer.maxItems;
    const maxItems = parseComboMaxItems(maxItemsRaw, nextItems.length);
    if (typeof maxItems === "object") return res.status(400).json(fail("INVALID_MAX_ITEMS", maxItems.error));
    offer.maxItems = maxItems;
    if (offer.active && body.items === undefined) {
      const productError = await assertVegetableProducts(nextItems.map((item) => item.productId));
      if (productError) return res.status(400).json(fail("INVALID_COMBO_ITEMS", productError));
    }

    if (body.comboPrice !== undefined) {
      const comboPrice = parseComboPrice(body.comboPrice);
      if (typeof comboPrice === "object") return res.status(400).json(fail("INVALID_COMBO_PRICE", comboPrice.error));
      offer.comboPrice = comboPrice;
    }

    await offer.save();
    await audit(req, "combo_offer.edit", "combo_offer", req.params.id, before, offer.toObject());
    const productsById = await loadProductsForComboItems(nextItems);
    res.json(ok({ offer: comboOfferDTO(offer.toObject(), productsById) }, "Combo offer updated"));
  } catch (e) {
    res.status(500).json(fail("COMBO_OFFER_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update combo offer"));
  }
});

adminRouter.delete("/combo-offers/:id", async (req: AuthedRequest, res) => {
  try {
    const offer = await ComboOffer.findByIdAndDelete(req.params.id);
    if (!offer) return res.status(404).json(fail("COMBO_OFFER_NOT_FOUND", "Combo offer not found"));
    await recordCatalogDeletion({ tenantId: offer.tenantId, branchId: offer.branchId, service: offer.service, collection: "combos", recordId: offer._id });
    await audit(req, "combo_offer.delete", "combo_offer", req.params.id, { title: offer.title }, null);
    res.json(ok({ deleted: true }, "Combo offer deleted"));
  } catch (e) {
    res.status(500).json(fail("COMBO_OFFER_DELETE_FAILED", e instanceof Error ? e.message : "Could not delete combo offer"));
  }
});
