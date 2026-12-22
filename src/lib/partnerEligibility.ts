export const PARTNER_SERVICE_KEYS = ["FOOD", "GROCERY", "VEGETABLES", "MEAT", "BIKE_TAXI", "PARCEL"] as const;
export type PartnerServiceKey = typeof PARTNER_SERVICE_KEYS[number];

const serviceKeyMap: Record<string, PartnerServiceKey> = {
  Food: "FOOD", Grocery: "GROCERY", Mart: "GROCERY", Medicine: "GROCERY",
  Vegetables: "VEGETABLES", Meat: "MEAT", "Bike Taxi": "BIKE_TAXI", Parcel: "PARCEL",
};

export function partnerServiceKey(service: unknown): PartnerServiceKey | null {
  return serviceKeyMap[String(service)] ?? null;
}

/** Old accounts with no explicit service list retain their prior access. */
export function partnerCanAccessServiceJob(partner: any, job: any): boolean {
  // A dispatch job without an assigned branch is never eligible for customer
  // delivery. This prevents legacy/global records from crossing tenant or
  // branch boundaries by accident.
  if (!job?.branchId || !job?.tenantId || !partner?.tenantId) return false;
  const allowed = Array.isArray(partner.partnerAllowedServices) ? partner.partnerAllowedServices : null;
  const requiredService = partnerServiceKey(job.service);
  if (allowed && (!requiredService || !allowed.includes(requiredService))) return false;
  if (String(job.tenantId) !== String(partner.tenantId)) return false;
  const assignedBranches = (partner.assignedBranchIds ?? []).map(String);
  if (assignedBranches.length && !assignedBranches.includes(String(job.branchId ?? ""))) return false;
  if (!assignedBranches.length && (!partner.branchId || String(job.branchId) !== String(partner.branchId))) return false;
  return true;
}
