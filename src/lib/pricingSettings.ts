import { Branch, City, PlatformConfiguration, PricingRule, PricingSettings as PricingSettingsModel, Restaurant, Setting, SubscriptionPlan, Tenant } from "../models.js";
import { DEFAULT_PRICING_SETTINGS, type PricingSettings } from "./pricing.js";
import { termExpired } from "./subscription.js";
import { currentTenantScope, runWithTenantScope } from "./tenantContext.js";

const SETTINGS_ID = "food";

export async function getCurrentBusinessConfig(): Promise<Record<string, any>> {
  const scope = currentTenantScope();
  const [globalConfig, tenant, branch] = await Promise.all([
    PlatformConfiguration.findById("global").lean() as Promise<any>,
    scope?.tenantId ? Tenant.findOne({ tenantId: scope.tenantId }).lean() as Promise<any> : Promise.resolve(null),
    scope?.tenantId && scope.branchIds.length === 1 ? Branch.findOne({ _id: scope.branchIds[0], tenantId: scope.tenantId }).lean() as Promise<any> : Promise.resolve(null),
  ]);
  const city = branch?.cityId ? await City.findOne({ _id: branch.cityId, tenantId: scope?.tenantId }).lean() as any : null;
  const vendorId = scope?.vendorId ?? (scope?.role.startsWith("VENDOR_") ? scope.userId : null);
  const vendor = scope?.tenantId && vendorId
    ? await Restaurant.findOne({ tenantId: scope.tenantId, $or: [{ _id: vendorId }, { ownerUserId: vendorId }] }, { config: 1 }).lean() as any
    : null;
  const merge = (base: any, override: any): any => Object.fromEntries(Object.entries({ ...(base ?? {}), ...(override ?? {}) }).map(([key, value]) => [key,
    value && typeof value === "object" && !Array.isArray(value) ? merge(base?.[key], value) : value]));
  const legacyGlobal = globalConfig?.config ? globalConfig.config : (await Setting.findById("tenant_config_global").lean() as any)?.value;
  return merge(merge(merge(merge(legacyGlobal, tenant?.config), city?.config), branch?.config), vendor?.config);
}

export async function getPricingSettings(): Promise<PricingSettings> {
  const doc: any = await PricingSettingsModel.findById(SETTINGS_ID).lean();
  const platform: PricingSettings = !doc ? { ...DEFAULT_PRICING_SETTINGS } : {
    deliveryFee: doc.deliveryFee,
    deliveryBaseKm: doc.deliveryBaseKm ?? DEFAULT_PRICING_SETTINGS.deliveryBaseKm,
    deliveryBaseFee: doc.deliveryBaseFee ?? doc.deliveryFee ?? DEFAULT_PRICING_SETTINGS.deliveryBaseFee,
    deliveryAdditionalPerKm: doc.deliveryAdditionalPerKm ?? DEFAULT_PRICING_SETTINGS.deliveryAdditionalPerKm,
    defaultDeliveryPayoutPercent: doc.defaultDeliveryPayoutPercent ?? DEFAULT_PRICING_SETTINGS.defaultDeliveryPayoutPercent,
    platformFee: doc.platformFee,
    taxRatePercent: doc.taxRatePercent,
    restaurantDiscountThreshold: doc.restaurantDiscountThreshold,
    restaurantDiscountAmount: doc.restaurantDiscountAmount,
    vendorCommissionPercent: doc.vendorCommissionPercent ?? DEFAULT_PRICING_SETTINGS.vendorCommissionPercent,
    deliveryPartnerPayout: doc.deliveryPartnerPayout ?? DEFAULT_PRICING_SETTINGS.deliveryPartnerPayout,
  };
  const config = await getCurrentBusinessConfig();
  const override = config?.pricing?.food;
  if (!override || typeof override !== "object") return platform;
  return { ...platform, ...Object.fromEntries(Object.entries(override).filter(([key, value]) => key in platform && typeof value === "number" && Number.isFinite(value))) };
}

export async function getPricingSnapshot() {
  const pricing = await getPricingSettings();
  const scope = currentTenantScope();
  if (!scope?.tenantId) return { tenantId: null, branchId: null, configVersion: null, pricing };
  const tenant: any = await Tenant.findOne({ tenantId: scope.tenantId }, { configVersion: 1 }).lean();
  return {
    tenantId: scope.tenantId,
    branchId: scope.branchIds.length === 1 ? scope.branchIds[0] : null,
    configVersion: tenant?.configVersion ?? null,
    pricing,
  };
}

export async function getPricingSnapshotForVendor(vendorId: string) {
  const scope = currentTenantScope();
  const pricingScope = scope ? { ...scope, vendorId } : { tenantId: null, role: "SYSTEM", branchIds: [], vendorId, legacyOnly: true };
  return runWithTenantScope(pricingScope, async () => ({ ...(await getPricingSnapshot()), vendorId }));
}

export function serviceConfigKey(service: string): string {
  return service.trim().toUpperCase().replace(/[\s-]+/g, "_");
}

export async function isServiceEnabled(service: string, platformEnabled = true): Promise<boolean> {
  const config = await getCurrentBusinessConfig();
  const key = serviceConfigKey(service);
  const scope = currentTenantScope();
  if (scope?.tenantId) {
    const tenant: any = await Tenant.findOne({ tenantId: scope.tenantId }, { status: 1, services: 1, planId: 1, subscriptionStatus: 1, subscriptionEndsAt: 1, subscriptionGraceEndsAt: 1 }).lean();
    if (!tenant || tenant.status !== "ACTIVE" || (tenant.subscriptionStatus && !["ACTIVE", "TRIAL"].includes(tenant.subscriptionStatus)) || termExpired(tenant)) return false;
    if (!(tenant.services ?? []).includes(key)) return false;
    if (tenant.planId) {
      const plan: any = await SubscriptionPlan.findById(tenant.planId, { active: 1, services: 1 }).lean();
      if (!plan?.active || !(plan.services ?? []).includes(key)) return false;
    }
  }
  const value = config.services?.[key] ?? config.services?.[service];
  const enabled = typeof value === "boolean" ? value : value && typeof value === "object" && typeof value.enabled === "boolean" ? value.enabled : platformEnabled;
  if (!enabled) return false;
  const hours = (value && typeof value === "object" ? value.operatingHours : null) ?? config.operatingHours?.[key] ?? config.operatingHours?.[service];
  if (!hours || typeof hours !== "object") return true;
  const timezone = String(hours.timezone ?? "Asia/Kolkata");
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: timezone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "0";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(part("weekday"));
  if (Array.isArray(hours.days) && !hours.days.includes(weekday)) return false;
  const now = Number(part("hour")) * 60 + Number(part("minute"));
  const parse = (v: unknown) => /^\d{2}:\d{2}$/.test(String(v)) ? Number(String(v).slice(0, 2)) * 60 + Number(String(v).slice(3)) : NaN;
  const open = parse(hours.open ?? hours.start);
  const close = parse(hours.close ?? hours.end);
  if (!Number.isFinite(open) || !Number.isFinite(close)) return false;
  return open <= close ? now >= open && now < close : now >= open || now < close;
}

export async function getServicePricing(service: string): Promise<Record<string, any> | null> {
  const [platformRule, config] = await Promise.all([PricingRule.findById(service).lean() as Promise<any>, getCurrentBusinessConfig()]);
  const override = config.pricing?.services?.[serviceConfigKey(service)] ?? config.pricing?.services?.[service];
  if (!platformRule && !override) return null;
  return { ...(platformRule ?? {}), ...(override && typeof override === "object" ? override : {}) };
}

export async function updatePricingSettings(patch: Partial<PricingSettings>): Promise<PricingSettings> {
  const current = await getPricingSettings();
  // `deliveryFee` is the legacy/admin-facing base fare. Keep the newer
  // distance-pricing field synchronized when an admin edits only that legacy
  // value; an explicit deliveryBaseFee still wins when supplied.
  const next = {
    ...current,
    ...patch,
    ...(patch.deliveryFee !== undefined && patch.deliveryBaseFee === undefined ? { deliveryBaseFee: patch.deliveryFee } : {}),
  };
  await PricingSettingsModel.findByIdAndUpdate(SETTINGS_ID, { $set: next }, { upsert: true });
  return next;
}
