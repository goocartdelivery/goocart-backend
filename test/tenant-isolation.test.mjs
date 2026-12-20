import assert from "node:assert/strict";
import test from "node:test";
import { startTestServer, stopTestServer } from "./harness.mjs";

test("franchise routes and tenant-aware queries isolate data using authenticated scope", async (t) => {
  const { baseUrl } = await startTestServer();
  const [{ Tenant, Branch, Restaurant, Order, User }, { createSession }, { runWithTenantScope }] = await Promise.all([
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
  const [restaurantA, restaurantB] = await Restaurant.create([
    { tenantId: tenantA.tenantId, branchId: branchA._id, slug: "alpha-vendor", name: "Alpha Vendor" },
    { tenantId: tenantB.tenantId, slug: "beta-vendor", name: "Beta Vendor" },
  ]);
  const branchB = await Branch.create({ tenantId: tenantB.tenantId, name: "Beta Main", city: "Beta City" });
  const [customerA, customerB] = await User.create([
    { email: "customer-a@test.local", name: "Customer Alpha", role: "CUSTOMER" },
    { email: "customer-b@test.local", name: "Customer Beta", role: "CUSTOMER" },
  ]);
  await Order.create([
    { orderNumber: "TENANT-A-ORDER", tenantId: tenantA.tenantId, branchId: branchA._id, customerId: customerA._id, restaurantId: restaurantA._id, status: "PLACED", paymentMethod: "COD", paymentStatus: "PENDING", deliveryAddress: {}, deliveryOtp: "111111", pickupOtp: "222222" },
    { orderNumber: "TENANT-B-ORDER", tenantId: tenantB.tenantId, branchId: branchB._id, customerId: customerB._id, restaurantId: restaurantB._id, status: "PLACED", paymentMethod: "COD", paymentStatus: "PENDING", deliveryAddress: {}, deliveryOtp: "333333", pickupOtp: "444444" },
  ]);
  const admin = await User.create({
    email: "franchise-admin@alpha.test", name: "Alpha Admin", role: "FRANCHISE_ADMIN", status: "ACTIVE",
    tenantId: tenantA.tenantId, passwordHash: "unused",
  });
  const token = await createSession(admin._id, {});

  const scopedRestaurants = await runWithTenantScope(
    { tenantId: tenantA.tenantId, role: "FRANCHISE_ADMIN", branchIds: [] },
    () => Restaurant.find().lean().exec(),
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

  const customerList = await fetch(`${baseUrl}/api/v1/admin/customers`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(customerList.status, 200);
  const customerListBody = await customerList.json();
  assert.deepEqual(customerListBody.data.customers.map((row) => row.name), ["Customer Alpha"]);

  const ownCustomer = await fetch(`${baseUrl}/api/v1/admin/customers/${customerA._id}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(ownCustomer.status, 200);
  const otherCustomer = await fetch(`${baseUrl}/api/v1/admin/customers/${customerB._id}`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(otherCustomer.status, 404);
});
