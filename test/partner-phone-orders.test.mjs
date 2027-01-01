import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { startTestServer, stopTestServer, apiGet } from "./harness.mjs";

let db, mongoose;

before(async () => {
  ({ mongoose } = await startTestServer());
  db = await import("../dist/models.js");
});

after(stopTestServer);

test("Admin phone food and service jobs appear in the assigned Partner feeds", async () => {
  const { createSession } = await import("../dist/lib/auth.js");
  const partner = await db.User.create({
    email: `phone-order-partner.${Date.now()}@test.local`,
    name: "Phone Order Partner",
    role: "DELIVERY_PARTNER",
    status: "ACTIVE",
    partnerApprovalStatus: "APPROVED",
  });
  const token = await createSession(partner._id, {});
  const order = await db.Order.create({
    orderNumber: `GOO-FD-PHONE-${Date.now()}`,
    customerId: new mongoose.Types.ObjectId(),
    customerName: "Phone Customer",
    restaurantId: new mongoose.Types.ObjectId(),
    restaurantName: "Phone Order Vendor",
    status: "DELIVERY_PARTNER_ASSIGNED",
    paymentMethod: "COD",
    paymentStatus: "NOT_APPLICABLE",
    bill: { itemTotal: 200, total: 220, deliveryFee: 30 },
    deliveryAddress: { latitude: 17.4, longitude: 81.2, contactName: "Customer" },
    deliveryOtp: "9999",
    pickupOtp: "4821",
    partnerId: partner._id,
    partnerName: partner.name,
    events: [{ event: "ORDER_PLACED", actorType: "admin", metadata: { source: "ADMIN_PHONE_ORDER" } }],
  });
  const serviceJob = await db.ServiceOrder.create({
    reference: `GOO-PCL-PHONE-${Date.now()}`,
    service: "Parcel",
    customerId: new mongoose.Types.ObjectId(),
    customerName: "Parcel Customer",
    status: "PARTNER_ASSIGNED",
    total: 45,
    partnerId: partner._id,
    partnerName: partner.name,
    details: { source: "ADMIN_PHONE_ORDER", pickup: "Sender location", drop: "Receiver location" },
  });

  const foodFeed = await apiGet("/api/v1/orders", token);
  const serviceFeed = await apiGet("/api/v1/partner/service-jobs", token);
  assert.equal(foodFeed.status, 200, JSON.stringify(foodFeed.body));
  assert.equal(serviceFeed.status, 200, JSON.stringify(serviceFeed.body));
  assert.equal(foodFeed.body.data.orders.find((row) => row.id === String(order._id))?.phoneOrder, true);
  assert.equal(serviceFeed.body.data.jobs.find((row) => row.id === String(serviceJob._id))?.phoneOrder, true);
});
