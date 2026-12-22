import { Router } from "express";
import { Branch, SubscriptionPlan, Tenant } from "../models.js";
import { fail, ok } from "../lib/http.js";
import { termExpired } from "../lib/subscription.js";
import { isBranchOpen } from "../lib/branchSchedule.js";
import { evaluateBranchCoverage, getMatchingZonePriority, isCoordinates, normalizeServiceKey } from "../lib/serviceability.js";
import { mintServiceabilityProof } from "../lib/serviceabilityProof.js";

export const serviceabilityRouter = Router();

serviceabilityRouter.post("/resolve", async (req, res) => {
  const service = normalizeServiceKey(req.body?.service);
  const pincode = String(req.body?.pincode ?? "").trim();
  const customerLocation = req.body?.location ?? (req.body?.latitude !== undefined || req.body?.longitude !== undefined
    ? { latitude: Number(req.body.latitude), longitude: Number(req.body.longitude) }
    : undefined);
  if (!/^[A-Z0-9][A-Z0-9_]{1,39}$/.test(service)) return res.status(400).json(fail("INVALID_SERVICE", "Provide a valid configured service key."));
  if (customerLocation !== undefined && !isCoordinates(customerLocation)) return res.status(400).json(fail("INVALID_LOCATION", "Provide valid latitude and longitude coordinates."));
  if (pincode && !/^\d{6}$/.test(pincode)) return res.status(400).json(fail("INVALID_PINCODE", "Provide a valid six-digit pincode."));
  if (!customerLocation && !pincode) return res.status(400).json(fail("LOCATION_REQUIRED", "Provide a map location or pincode to check serviceability."));

  try {
    const branches: any[] = await Branch.find({ status: "ACTIVE" }, { tenantId: 1, name: 1, city: 1, address: 1, location: 1, config: 1, schedule: 1 }).lean();
    const tenantIds = [...new Set(branches.map((branch) => branch.tenantId).filter(Boolean))];
    const tenants: any[] = await Tenant.find({ tenantId: { $in: tenantIds }, status: "ACTIVE" }, { tenantId: 1, services: 1, planId: 1, subscriptionStatus: 1, subscriptionEndsAt: 1, subscriptionGraceEndsAt: 1 }).lean();
    const tenantById = new Map(tenants.map((tenant) => [tenant.tenantId, tenant]));
    const planIds = [...new Set(tenants.map((tenant) => tenant.planId).filter(Boolean).map(String))];
    const plans: any[] = planIds.length ? await SubscriptionPlan.find({ _id: { $in: planIds } }, { active: 1, services: 1 }).lean() : [];
    const planById = new Map(plans.map((plan) => [String(plan._id), plan]));
    const candidates = [];
    for (const branch of branches) {
      if (!isBranchOpen(branch.schedule,service)) continue;
      const tenant = tenantById.get(branch.tenantId);
      if (!tenant || !tenant.services?.some((value: unknown) => normalizeServiceKey(value) === service)) continue;
      if (tenant.subscriptionStatus && !["ACTIVE", "TRIAL"].includes(tenant.subscriptionStatus)) continue;
      if (termExpired(tenant)) continue;
      if (tenant.planId) {
        const plan = planById.get(String(tenant.planId));
        if (!plan?.active || !plan.services?.some((value: unknown) => normalizeServiceKey(value) === service)) continue;
      }
      const coverage = evaluateBranchCoverage({
        branchLocation: branch.location,
        serviceability: branch.config?.serviceability,
        service,
        ...(customerLocation ? { customerLocation } : {}),
        pincode,
      });
      if (coverage.available) candidates.push({ branchId: String(branch._id), tenantId: tenant.tenantId, branchName: branch.name, city: branch.city, address: branch.address, priority: getMatchingZonePriority({ serviceability: branch.config?.serviceability, service, branchLocation: branch.location, ...(customerLocation ? { customerLocation } : {}), pincode }), ...coverage });
    }
    candidates.sort((a, b) => b.priority - a.priority || (a.distanceKm ?? Number.MAX_SAFE_INTEGER) - (b.distanceKm ?? Number.MAX_SAFE_INTEGER) || a.branchId.localeCompare(b.branchId));
    const selected = candidates[0] ?? null;
    return res.json(ok({ available: Boolean(selected), service, branch: selected, alternatives: candidates.slice(1, 10),
      message: selected ? null : "This service is not available at your delivery location.",
      serviceabilityToken: selected ? mintServiceabilityProof(selected.branchId, selected.tenantId, service) : null }));
  } catch {
    return res.status(503).json(fail("SERVICEABILITY_UNAVAILABLE", "Unable to check service coverage right now."));
  }
});
