import { Branch, SubscriptionPlan, Tenant } from "../models.js";
import { isBranchOpen } from "./branchSchedule.js";
import { isCoordinates, evaluateBranchCoverage, getMatchingZonePriority, normalizeServiceKey, type Coordinates } from "./serviceability.js";
import { termExpired } from "./subscription.js";
import { currentTenantScope, runWithTenantScope, type TenantRequestScope } from "./tenantContext.js";

export class CustomerLocationError extends Error {
  constructor(public code: "LOCATION_REQUIRED" | "SERVICE_UNAVAILABLE", message: string) {
    super(message);
    this.name = "CustomerLocationError";
  }
}

/** Resolve the one active branch that covers a customer's GPS position. */
export async function resolveNearestCustomerBranch(service: string, location: Coordinates, pincode = "") {
  const normalizedService = normalizeServiceKey(service);
  const branches: any[] = await Branch.find({ status: "ACTIVE" }, { tenantId: 1, name: 1, city: 1, address: 1, location: 1, config: 1, schedule: 1 }).lean();
  const tenantIds = [...new Set(branches.map((branch) => branch.tenantId).filter(Boolean))];
  const tenants: any[] = tenantIds.length ? await Tenant.find({ tenantId: { $in: tenantIds }, status: "ACTIVE" }, { tenantId: 1, services: 1, planId: 1, subscriptionStatus: 1, subscriptionEndsAt: 1, subscriptionGraceEndsAt: 1 }).lean() : [];
  const tenantById = new Map(tenants.map((tenant) => [tenant.tenantId, tenant]));
  const planIds = [...new Set(tenants.map((tenant) => tenant.planId).filter(Boolean).map(String))];
  const plans: any[] = planIds.length ? await SubscriptionPlan.find({ _id: { $in: planIds } }, { active: 1, services: 1 }).lean() : [];
  const planById = new Map(plans.map((plan) => [String(plan._id), plan]));
  const candidates: any[] = [];
  for (const branch of branches) {
    if (!isBranchOpen(branch.schedule, normalizedService)) continue;
    const tenant = tenantById.get(branch.tenantId);
    if (!tenant || !tenant.services?.some((value: unknown) => normalizeServiceKey(value) === normalizedService)) continue;
    if (tenant.subscriptionStatus && !["ACTIVE", "TRIAL"].includes(tenant.subscriptionStatus)) continue;
    if (termExpired(tenant)) continue;
    if (tenant.planId) {
      const plan = planById.get(String(tenant.planId));
      if (!plan?.active || !plan.services?.some((value: unknown) => normalizeServiceKey(value) === normalizedService)) continue;
    }
    const coverage = evaluateBranchCoverage({ branchLocation: branch.location, serviceability: branch.config?.serviceability, service: normalizedService, customerLocation: location, pincode });
    if (!coverage.available) continue;
    candidates.push({ branch, tenant, priority: getMatchingZonePriority({ serviceability: branch.config?.serviceability, service: normalizedService, branchLocation: branch.location, customerLocation: location, pincode }), ...coverage });
  }
  candidates.sort((a, b) => b.priority - a.priority || (a.distanceKm ?? Number.MAX_SAFE_INTEGER) - (b.distanceKm ?? Number.MAX_SAFE_INTEGER) || String(a.branch._id).localeCompare(String(b.branch._id)));
  const selected = candidates[0];
  return selected ? { branch: selected.branch, tenant: selected.tenant, distanceKm: selected.distanceKm ?? null } : null;
}

/** Run a public/customer route under the branch selected by GPS. */
export async function withCustomerLocationScope<T>(service: string, location: Coordinates | undefined, callback: (branch: any | null) => Promise<T>, allowWithoutLocation = false): Promise<T> {
  const existing = currentTenantScope();
  if (existing?.branchIds?.length) {
    if (allowWithoutLocation && !location) return callback(null);
    if (!location || !isCoordinates(location)) throw new CustomerLocationError("LOCATION_REQUIRED", "Choose a delivery location before browsing this service.");
    return callback(null);
  }
  // Admin and internal operational screens may inspect the full catalog
  // without a customer delivery location. Customer/public reads must resolve
  // a branch so they never receive out-of-area data.
  if (allowWithoutLocation && !location) return callback(null);
  if (!location || !isCoordinates(location)) throw new CustomerLocationError("LOCATION_REQUIRED", "Choose a delivery location before browsing this service.");
  const resolved = await resolveNearestCustomerBranch(service, location);
  if (!resolved) throw new CustomerLocationError("SERVICE_UNAVAILABLE", "This service is not available at your delivery location.");
  const scope: TenantRequestScope = {
    tenantId: resolved.tenant.tenantId,
    role: existing?.role ?? "PUBLIC",
    branchIds: [String(resolved.branch._id)],
    ...(existing?.userId ? { userId: existing.userId } : {}),
  };
  return runWithTenantScope(scope, () => callback(resolved.branch));
}

/** Explicit customer catalog predicates. Model-level tenant inheritance is
 * useful for admin migrations, but customer reads must be exact-branch only. */
export function customerBranchScopeFilter(): { tenantId: string; branchId: { $in: string[] } } {
  const scope = currentTenantScope();
  if (!scope?.tenantId || !scope.branchIds?.length) {
    throw new CustomerLocationError("LOCATION_REQUIRED", "Choose a delivery location before browsing this service.");
  }
  return { tenantId: scope.tenantId, branchId: { $in: scope.branchIds } };
}

/**
 * Scope records that are either explicitly assigned to the selected branch or
 * published tenant-wide (legacy/admin records with no branchId). This is used
 * only for content such as banners; operational/catalog records remain exact
 * branch scoped so a customer never receives out-of-area inventory.
 */
export function customerBranchOrTenantScopeFilter(): { tenantId: string; branchId: { $in: Array<string | null> } } {
  const scope = currentTenantScope();
  if (!scope?.tenantId || !scope.branchIds?.length) {
    throw new CustomerLocationError("LOCATION_REQUIRED", "Choose a delivery location before browsing this service.");
  }
  return { tenantId: scope.tenantId, branchId: { $in: [...scope.branchIds, null] } };
}

