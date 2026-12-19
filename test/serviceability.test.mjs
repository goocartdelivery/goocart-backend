import test from "node:test";
import assert from "node:assert/strict";
import { distanceKm, evaluateBranchCoverage, isCoordinates, isValidServiceabilityConfig } from "../dist/lib/serviceability.js";

test("serviceability validates explicit coordinates and branch-zone rules", () => {
  assert.equal(isCoordinates({ latitude: 17.1, longitude: 81.2 }), true);
  assert.equal(isCoordinates({ latitude: 91, longitude: 0 }), false);
  assert.equal(isValidServiceabilityConfig({ zones: [{ service: "GROCERY", radiusKm: 5, pincodes: ["534447"] }] }), true);
  assert.equal(isValidServiceabilityConfig({ zones: [{ service: "NEW_SERVICE", radiusKm: 5 }] }), true);
  assert.equal(isValidServiceabilityConfig({ zones: [{ service: "bad/service", radiusKm: 5 }] }), false);
});

test("serviceability matches only configured pincodes or radius zones", () => {
  const serviceability = { zones: [{ service: "GROCERY", radiusKm: 3, pincodes: ["534447"] }] };
  assert.deepEqual(evaluateBranchCoverage({ branchLocation: { latitude: 17.1, longitude: 81.2 }, serviceability, service: "Grocery", pincode: "534447" }), {
    available: true, distanceKm: null, reason: "MATCH",
  });
  const near = { latitude: 17.11, longitude: 81.21 };
  const result = evaluateBranchCoverage({ branchLocation: { latitude: 17.1, longitude: 81.2 }, serviceability, service: "GROCERY", customerLocation: near });
  assert.equal(result.available, true);
  assert.ok(result.distanceKm > 0 && result.distanceKm < 3);
  assert.equal(distanceKm({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 1 }) > 100, true);
  assert.equal(evaluateBranchCoverage({ branchLocation: { latitude: 17.1, longitude: 81.2 }, serviceability, service: "FOOD", customerLocation: near }).reason, "NO_ZONE");
});
