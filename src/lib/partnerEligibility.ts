export const PARTNER_SERVICE_KEYS = ["FOOD", "GROCERY", "VEGETABLES", "MEAT", "BIKE_TAXI", "PARCEL"] as const;
export type PartnerServiceKey = typeof PARTNER_SERVICE_KEYS[number];

const serviceKeyMap: Record<string, PartnerServiceKey> = {
  Food: "FOOD", Grocery: "GROCERY", Mart: "GROCERY", Medicine: "GROCERY",
  Vegetables: "VEGETABLES", Meat: "MEAT", "Bike Taxi": "BIKE_TAXI", Parcel: "PARCEL",
};

export function partnerServiceKey(service: unknown): PartnerServiceKey | null {
  const value = String(service ?? "").trim();
  if (!value) return null;
  return serviceKeyMap[value] ?? Object.entries(serviceKeyMap).find(([key]) => key.toUpperCase() === value.toUpperCase())?.[1] ?? null;
}

/** Old accounts with no explicit service list retain their prior access. */
export function partnerCanAccessServiceJob(partner: any, job: any): boolean {
  const allowed = Array.isArray(partner.partnerAllowedServices) ? partner.partnerAllowedServices : null;
  const requiredService = partnerServiceKey(job.service);
  if (allowed && (!requiredService || !allowed.map((value: unknown) => partnerServiceKey(value)).includes(requiredService))) return false;

  // Legacy partners with no explicit service list retain their historical
  // service visibility. Once a job carries tenant/branch scope, however, both
  // sides must carry matching scope; an unscoped legacy partner cannot cross
  // that boundary.
  if (!job?.tenantId || !job?.branchId) {
    return allowed ? Boolean(requiredService && allowed.map((value: unknown) => partnerServiceKey(value)).includes(requiredService)) : true;
  }
  if (!partner?.tenantId || String(job.tenantId) !== String(partner.tenantId)) return false;
  const assignedBranches = (partner.assignedBranchIds ?? []).map(String);
  if (assignedBranches.length && !assignedBranches.includes(String(job.branchId ?? ""))) return false;
  if (!assignedBranches.length && (!partner.branchId || String(job.branchId) !== String(partner.branchId))) return false;
  return true;
}
