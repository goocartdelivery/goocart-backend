import assert from "node:assert/strict";
import test from "node:test";
import { signupUser, startTestServer, stopTestServer } from "./harness.mjs";

test("franchise food checkout resolves and stores an eligible branch, and rejects an uncovered address", async (t) => {
  const { baseUrl } = await startTestServer();
  const [{ Tenant, Branch, Restaurant, FoodItem, Order }, { user, token }] = await Promise.all([
    import("../dist/models.js"),
    signupUser("Branch Checkout Customer"),
  ]);
  t.after(stopTestServer);

  const tenant = await Tenant.create({ tenantId: "checkout-franchise", name: "Checkout Franchise", status: "ACTIVE", services: ["FOOD"] });
  const branch = await Branch.create({
    tenantId: tenant.tenantId,
    name: "Checkout Branch",
    city: "Test City",
    location: { latitude: 17.1, longitude: 81.2 },
    config: { serviceability: { zones: [{ service: "FOOD", radiusKm: 3, pincodes: ["534447"], priority: 5 }] } },
  });
  const restaurant = await Restaurant.create({
    slug: "checkout-branch-vendor",
    name: "Checkout Vendor",
    tenantId: tenant.tenantId,
    branchId: branch._id,
    isOpen: true,
    status: "ACTIVE",
    latitude: 17.1,
    longitude: 81.2,
    categories: [{ key: "mains", name: "Mains", sortOrder: 1 }],
  });
  const item = await FoodItem.create({ slug: "checkout-branch-meal", tenantId: tenant.tenantId, branchId: branch._id, restaurantId: restaurant._id, categoryKey: "mains", name: "Checkout Meal", price: 120, veg: true, available: true });
  const payload = {
    restaurantId: String(restaurant._id),
    paymentMethod: "COD",
    deliveryAddress: { label: "Home", line1: "Test Street", city: "Test City", pincode: "534447", latitude: 17.11, longitude: 81.21 },
    items: [{ foodItemId: String(item._id), quantity: 1, addonIds: [] }],
  };
  const resolved = await fetch(`${baseUrl}/api/v1/serviceability/resolve`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ service: "FOOD", location: { latitude: 17.11, longitude: 81.21 }, pincode: "534447" }),
  });
  const context = (await resolved.json()).data;
  assert.equal(context.branch.branchId, String(branch._id));
  assert.ok(context.serviceabilityToken);
  const request = (body) => fetch(`${baseUrl}/api/v1/orders`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-goocart-branch": String(branch._id),
      "x-goocart-service": "FOOD", "x-goocart-serviceability": context.serviceabilityToken },
    body: JSON.stringify(body),
  });

  const accepted = await request(payload);
  const acceptedBody = await accepted.json();
  assert.equal(accepted.status, 200, JSON.stringify(acceptedBody));
  const saved = await Order.findById(acceptedBody.data.order.id).lean();
  assert.equal(String(saved.tenantId), tenant.tenantId);
  assert.equal(String(saved.branchId), String(branch._id));

  const rejected = await request({ ...payload, idempotencyKey: "outside-branch", deliveryAddress: { ...payload.deliveryAddress, pincode: "500001", latitude: 20, longitude: 80 } });
  const rejectedBody = await rejected.json();
  assert.equal(rejected.status, 409, JSON.stringify(rejectedBody));
  assert.equal(rejectedBody.error.code, "BRANCH_NOT_SERVICEABLE");
  assert.equal(await Order.countDocuments({ customerId: user.id }), 1);
  const invalidLocation = await request({ ...payload, idempotencyKey: "partial-coordinate", deliveryAddress: { ...payload.deliveryAddress, latitude: 17.11, longitude: undefined } });
  const invalidLocationBody = await invalidLocation.json();
  assert.equal(invalidLocation.status, 400, JSON.stringify(invalidLocationBody));
  assert.equal(invalidLocationBody.error.code, "INVALID_LOCATION");
});
