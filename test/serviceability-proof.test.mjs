import assert from "node:assert/strict";
import test from "node:test";
import { startTestServer, stopTestServer } from "./harness.mjs";

test("resolved serviceability proof scopes public requests to the selected branch", async (t) => {
  process.env.JWT_SECRET ||= "local-test-only-serviceability-signing-key";
  const { baseUrl } = await startTestServer();
  t.after(stopTestServer);
  const { Tenant, Branch } = await import("../dist/models.js");
  await Tenant.create([
    { tenantId: "proof-franchise-a", name: "Proof A", status: "ACTIVE", services: ["FOOD"] },
    { tenantId: "proof-franchise-b", name: "Proof B", status: "ACTIVE", services: ["FOOD"] },
  ]);
  const zone = { serviceability: { zones: [{ service: "FOOD", radiusKm: 5, pincodes: ["534447"] }] } };
  const [nearest, sibling, unrelated] = await Branch.create([
    { tenantId: "proof-franchise-a", name: "Nearest", city: "Fixture", location: { latitude: 17.1, longitude: 81.2 }, config: zone },
    { tenantId: "proof-franchise-a", name: "Sibling", city: "Fixture", location: { latitude: 17.13, longitude: 81.23 }, config: zone },
    { tenantId: "proof-franchise-b", name: "Other franchise", city: "Fixture", location: { latitude: 17.15, longitude: 81.25 }, config: zone },
  ]);
  const resolved = await fetch(`${baseUrl}/api/v1/serviceability/resolve`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ service: "FOOD", location: { latitude: 17.1, longitude: 81.2 }, pincode: "534447" }),
  });
  assert.equal(resolved.status, 200);
  const context = (await resolved.json()).data;
  assert.equal(context.branch.branchId, String(nearest._id));
  const headers = { "x-goocart-service": "FOOD", "x-goocart-serviceability": context.serviceabilityToken };
  assert.equal((await fetch(`${baseUrl}/health`, { headers: { ...headers, "x-goocart-branch": String(nearest._id) } })).status, 200);
  assert.equal((await fetch(`${baseUrl}/health`, { headers: { "x-goocart-branch": String(nearest._id) } })).status, 403);
  const alteredToken = `A${context.serviceabilityToken.slice(1)}`;
  assert.equal((await fetch(`${baseUrl}/health`, { headers: { ...headers, "x-goocart-serviceability": alteredToken, "x-goocart-branch": String(nearest._id) } })).status, 403);
  for (const branch of [sibling, unrelated]) {
    assert.equal((await fetch(`${baseUrl}/health`, { headers: { ...headers, "x-goocart-branch": String(branch._id) } })).status, 403);
  }
  assert.equal((await fetch(`${baseUrl}/health`, { headers: { ...headers, "x-goocart-service": "GROCERY", "x-goocart-branch": String(nearest._id) } })).status, 403);
  assert.equal((await fetch(`${baseUrl}/health?branchId=${sibling._id}`, { headers: { ...headers, "x-goocart-branch": String(nearest._id) } })).status, 403);
  await Branch.updateOne({ _id: nearest._id }, { $set: { "schedule.closed": true } });
  assert.equal((await fetch(`${baseUrl}/health`, { headers: { ...headers, "x-goocart-branch": String(nearest._id) } })).status, 409);
  await Branch.updateOne({ _id: nearest._id }, { $set: { status: "INACTIVE" } });
  assert.equal((await fetch(`${baseUrl}/health`, { headers: { ...headers, "x-goocart-branch": String(nearest._id) } })).status, 404);
});
