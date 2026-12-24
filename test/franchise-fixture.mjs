import { Types } from "mongoose";

export async function seedActiveFranchise({ tenantId = "test-franchise", branchName = "Test Branch", latitude = 17.117022, longitude = 81.295422 } = {}) {
  const { Tenant, Branch } = await import("../dist/models.js");
  const tenant = await Tenant.create({ tenantId, name: "Test Franchise", status: "ACTIVE", subscriptionStatus: "ACTIVE", services: ["FOOD", "GROCERY", "VEGETABLES", "FRESH365"], location: { city: "Jangareddygudem", state: "Andhra Pradesh", country: "India", timezone: "Asia/Kolkata" } });
  const zones = ["FOOD", "GROCERY", "VEGETABLES", "FRESH365"].map((service) => ({ service, active: true, priority: 10, radiusKm: 3 }));
  const branch = await Branch.create({ tenantId: tenant.tenantId, name: branchName, city: "Jangareddygudem", status: "ACTIVE", location: { latitude, longitude }, config: { serviceability: { zones } } });
  return { tenant, branch, tenantId: tenant.tenantId, branchId: branch._id, latitude, longitude, restaurantScope: { tenantId: tenant.tenantId, branchId: branch._id } };
}

export function scopedRestaurantFields(fixture) {
  return { tenantId: fixture.tenantId, branchId: fixture.branchId, serviceRadiusKm: 3 };
}

export function scopedProductFields(fixture) {
  return { tenantId: fixture.tenantId, branchId: fixture.branchId };
}
