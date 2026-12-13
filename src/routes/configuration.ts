import { Router } from "express";
import { Tenant } from "../models.js";
import { currentTenantScope } from "../lib/tenantContext.js";
import { getCurrentBusinessConfig } from "../lib/pricingSettings.js";
import { fail, ok } from "../lib/http.js";

export const configurationRouter = Router();

const CLIENT_CONFIG_KEYS = new Set([
  "services", "pricing", "operatingHours", "serviceAreas", "minimumOrderValue", "deliveryRadiusKm",
  "deliveryCharges", "taxes", "cancellationRules", "features", "homepage", "banners", "brand",
  "delivery", "incentives", "version", "support", "storeLocation",
]);
function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => !/(password|secret|token|privatekey|bankdetail|credential|api.?key)/i.test(key)).map(([key, entry]) => [key, redact(entry)]));
  return value;
}

configurationRouter.get("/", async (_req, res) => {
  try {
    const scope = currentTenantScope();
    const config = await getCurrentBusinessConfig();
    const tenant = scope?.tenantId ? await Tenant.findOne({ tenantId: scope.tenantId }, { configVersion: 1 }).lean() as any : null;
    const version = tenant?.configVersion ?? 0;
    const clientConfig = redact(Object.fromEntries(Object.entries(config).filter(([key]) => CLIENT_CONFIG_KEYS.has(key))));
    res.setHeader("ETag", `W/\"${scope?.tenantId ?? "platform"}-${version}\"`);
    res.setHeader("Cache-Control", "private, no-cache, must-revalidate");
    res.json(ok({ tenantId: scope?.tenantId ?? null, branchId: scope?.branchIds.length === 1 ? scope.branchIds[0] : null, version, config: clientConfig }));
  } catch (e) { res.status(500).json(fail("CONFIGURATION_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load app configuration")); }
});
