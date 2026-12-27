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

test("customer branch fallback rejects a stale cross-tenant assignment", async (t) => {
  process.env.JWT_SECRET ||= "local-test-only-serviceability-signing-key";
  const { baseUrl } = await startTestServer();
  t.after(stopTestServer);
  const [{ User, Branch, Tenant }, { createSession }] = await Promise.all([
    import("../dist/models.js"),
    import("../dist/lib/auth.js"),
  ]);
  await Tenant.create([
    { tenantId: "fallback-franchise-a", name: "Fallback A", status: "ACTIVE", services: ["FOOD"] },
    { tenantId: "fallback-franchise-b", name: "Fallback B", status: "ACTIVE", services: ["FOOD"] },
  ]);
  const [ownedBranch, foreignBranch] = await Branch.create([
    { tenantId: "fallback-franchise-a", name: "Owned", city: "Fixture", location: { latitude: 17.1, longitude: 81.2 } },
    { tenantId: "fallback-franchise-b", name: "Foreign", city: "Fixture", location: { latitude: 17.2, longitude: 81.3 } },
  ]);
  const user = await User.create({
    email: `fallback-${Date.now()}@test.local`, name: "Scoped customer", role: "CUSTOMER", status: "ACTIVE",
    tenantId: "fallback-franchise-a", branchId: foreignBranch._id,
  });
  const token = await createSession(user._id, { ip: "127.0.0.1", userAgent: "test" });
  const rejected = await fetch(`${baseUrl}/health`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).error.code, "BRANCH_SCOPE_INVALID");

  await User.updateOne({ _id: user._id }, { $set: { branchId: ownedBranch._id } });
  const accepted = await fetch(`${baseUrl}/health`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(accepted.status, 200);
});

test("catalog deletion tombstones retain scoped records for later sync", async (t) => {
  const { mongoose } = await startTestServer();
  t.after(stopTestServer);
  const [{ CatalogChange }, { recordCatalogDeletion }] = await Promise.all([
    import("../dist/models.js"),
    import("../dist/lib/catalogChanges.js"),
  ]);
  const branchId = new mongoose.Types.ObjectId();
  const recordId = new mongoose.Types.ObjectId();
  await recordCatalogDeletion({
    tenantId: "tombstone-franchise",
    branchId,
    service: "GROCERY",
    collection: "products",
    recordId,
  });
  const tombstone = await CatalogChange.findOne({ tenantId: "tombstone-franchise", recordId }).lean();
  assert.equal(tombstone.collectionName, "products");
  assert.equal(String(tombstone.branchId), String(branchId));
  assert.equal(tombstone.service, "Grocery");
  assert.equal(tombstone.event, "DELETED");
});
