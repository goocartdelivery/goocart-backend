import assert from "node:assert/strict";
import test from "node:test";
import { startTestServer, stopTestServer } from "./harness.mjs";

test("franchise routes and tenant-aware queries isolate data using authenticated scope", async (t) => {
  const { baseUrl } = await startTestServer();
  const [{ Tenant, Branch, Restaurant, User }, { createSession }, { runWithTenantScope }] = await Promise.all([
    import("../dist/models.js"),
    import("../dist/lib/auth.js"),
    import("../dist/lib/tenantContext.js"),
  ]);
  t.after(stopTestServer);

  const [tenantA, tenantB] = await Tenant.create([
    { tenantId: "alpha-city", name: "Alpha", status: "ACTIVE" },
    { tenantId: "beta-city", name: "Beta", status: "ACTIVE" },
  ]);
  const branchA = await Branch.create({ tenantId: tenantA.tenantId, name: "Alpha Main", city: "Alpha City" });
  await Restaurant.create([
    { tenantId: tenantA.tenantId, branchId: branchA._id, slug: "alpha-vendor", name: "Alpha Vendor" },
    { tenantId: tenantB.tenantId, slug: "beta-vendor", name: "Beta Vendor" },
  ]);
  const admin = await User.create({
    email: "franchise-admin@alpha.test", name: "Alpha Admin", role: "FRANCHISE_ADMIN", status: "ACTIVE",
    tenantId: tenantA.tenantId, passwordHash: "unused",
  });
  const token = await createSession(admin._id, {});

  const scopedRestaurants = await runWithTenantScope(
    { tenantId: tenantA.tenantId, role: "FRANCHISE_ADMIN", branchIds: [] },
    () => Restaurant.find().lean(),
  );
  assert.deepEqual(scopedRestaurants.map((row) => row.name), ["Alpha Vendor"]);

  const ownTenant = await fetch(`${baseUrl}/api/v1/tenants/${tenantA.tenantId}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(ownTenant.status, 200);
  const otherTenant = await fetch(`${baseUrl}/api/v1/tenants/${tenantB.tenantId}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(otherTenant.status, 403);

  const ownAdminList = await fetch(`${baseUrl}/api/v1/admin/restaurants`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(ownAdminList.status, 200);
  const response = await ownAdminList.json();
  assert.deepEqual(response.data.restaurants.map((row) => row.name), ["Alpha Vendor"]);
});
