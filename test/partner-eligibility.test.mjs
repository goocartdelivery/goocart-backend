import assert from "node:assert/strict";
import test from "node:test";
import { partnerCanAccessServiceJob, partnerServiceKey } from "../dist/lib/partnerEligibility.js";

test("partner service authorization normalizes supported job services", () => {
  assert.equal(partnerServiceKey("Grocery"), "GROCERY");
  assert.equal(partnerServiceKey("Vegetables"), "VEGETABLES");
  assert.equal(partnerServiceKey("Meat"), "MEAT");
  assert.equal(partnerServiceKey("Bike Taxi"), "BIKE_TAXI");
  assert.equal(partnerServiceKey("Parcel"), "PARCEL");
  assert.equal(partnerCanAccessServiceJob({ partnerAllowedServices: ["PARCEL"] }, { service: "Parcel" }), true);
  assert.equal(partnerCanAccessServiceJob({ partnerAllowedServices: ["PARCEL"] }, { service: "Grocery" }), false);
});

test("tenant and branch assignments are enforced for service jobs", () => {
  const partner = { partnerAllowedServices: ["GROCERY"], tenantId: "franchise-a", assignedBranchIds: ["branch-a"] };
  assert.equal(partnerCanAccessServiceJob(partner, { service: "Grocery", tenantId: "franchise-a", branchId: "branch-a" }), true);
  assert.equal(partnerCanAccessServiceJob(partner, { service: "Grocery", tenantId: "franchise-b", branchId: "branch-a" }), false);
  assert.equal(partnerCanAccessServiceJob(partner, { service: "Grocery", tenantId: "franchise-a", branchId: "branch-b" }), false);
});

test("legacy partners retain existing service visibility until Admin sets a list", () => {
  assert.equal(partnerCanAccessServiceJob({}, { service: "Bike Taxi" }), true);
});
