import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { startTestServer, stopTestServer, apiGet } from "./harness.mjs";

let db, mongoose, partner, partnerToken, customer, customerToken, branchId;

before(async () => {
  ({ mongoose } = await startTestServer());
  db = await import("../dist/models.js");
  const { createSession } = await import("../dist/lib/auth.js");
  await db.Tenant.create({ tenantId: "ratings-city", name: "Ratings Test Franchise", status: "ACTIVE", subscriptionStatus: "ACTIVE", services: ["FOOD", "GROCERY", "BIKE_TAXI", "PARCEL", "FRESH365"] });
  branchId = (await db.Branch.create({ tenantId: "ratings-city", name: `Ratings ${Date.now()}`, city: "Ratings City" }))._id;
  partner = await db.User.create({ email: `ratings.partner.${Date.now()}@test.local`, name: "Partner With Feedback", role: "DELIVERY_PARTNER", status: "ACTIVE", partnerApprovalStatus: "APPROVED", tenantId: "ratings-city", branchId });
  customer = await db.User.create({ email: `ratings.customer.${Date.now()}@test.local`, name: "Private Customer Name", role: "CUSTOMER", status: "ACTIVE", tenantId: "ratings-city" });
  partnerToken = await createSession(partner._id, {});
  customerToken = await createSession(customer._id, {});
});

after(stopTestServer);

test("partner ratings are verified, service-scoped and do not expose customer data", async () => {
  const foodOrderId = new mongoose.Types.ObjectId();
  await db.OrderRating.create({ tenantId: "ratings-city", branchId, orderId: foodOrderId, customerId: customer._id, restaurantId: new mongoose.Types.ObjectId(), partnerId: partner._id, foodStars: 4, restaurantStars: 4, deliveryPartnerStars: 5, comment: "Do not expose this customer comment." });

  const ride = await db.ServiceOrder.create({ tenantId: "ratings-city", branchId, customerId: customer._id, partnerId: partner._id, reference: "SYN-RIDE", service: "Bike Taxi", status: "DELIVERED", total: 100 });
  const grocery = await db.ServiceOrder.create({ tenantId: "ratings-city", branchId, customerId: customer._id, partnerId: partner._id, reference: "SYN-GROCERY", service: "Grocery", status: "DELIVERED", total: 100 });
  const rideReview = await db.Review.create({ tenantId: "ratings-city", branchId, subjectType: "SERVICE_ORDER", subjectId: ride._id, orderId: ride._id, customerId: customer._id, service: ride.service, stars: 4, tags: ["ON_TIME", "private customer data"], status: "APPROVED" });
  await db.Review.create({ tenantId: "ratings-city", branchId, subjectType: "SERVICE_ORDER", subjectId: grocery._id, orderId: grocery._id, customerId: customer._id, service: grocery.service, stars: 3, tags: ["CAREFUL_HANDLING"], status: "APPROVED" });

  const fresh365Id = new mongoose.Types.ObjectId();
  await db.Fresh365Delivery.create({ tenantId: "ratings-city", branchId, subscriptionId: new mongoose.Types.ObjectId(), customerId: customer._id, deliveryDate: new Date(), storeId: new mongoose.Types.ObjectId(), packageCode: `SYN-${Date.now()}`, qrTokenHash: "synthetic-hash", partnerId: partner._id, status: "DELIVERED", _id: fresh365Id });
  await db.Review.create({ tenantId: "ratings-city", branchId, subjectType: "FRESH365_DELIVERY", subjectId: fresh365Id, customerId: customer._id, service: "Fresh365", stars: 3, tags: ["POLITE"], status: "APPROVED" });

  const anotherPartner = await db.User.create({ email: `ratings.other.${Date.now()}@test.local`, name: "Other Partner", role: "DELIVERY_PARTNER", status: "ACTIVE" });
  await db.OrderRating.create({ orderId: new mongoose.Types.ObjectId(), customerId: customer._id, restaurantId: new mongoose.Types.ObjectId(), partnerId: anotherPartner._id, foodStars: 1, restaurantStars: 1, deliveryPartnerStars: 1 });

  const result = await apiGet("/api/v1/partner/ratings?limit=100", partnerToken);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.summary.count, 4, JSON.stringify(result.body.data));
  assert.equal(result.body.data.summary.rating, 3.8);
  assert.ok(result.body.data.services.some((row) => row.service === "Food"));
  assert.ok(result.body.data.services.some((row) => row.service === "Bike Taxi"));
  assert.ok(result.body.data.services.some((row) => row.service === "Grocery"));
  assert.ok(result.body.data.services.some((row) => row.service === "Fresh365"));
  assert.ok(result.body.data.history.some((row) => row.id === String(rideReview._id) && row.tags.includes("ON_TIME")));
  assert.ok(result.body.data.history.every((row) => !("customerId" in row) && !("customerName" in row) && !("comment" in row) && !("photos" in row)));
  assert.ok(!JSON.stringify(result.body.data).includes("Private Customer Name"));
  assert.ok(!JSON.stringify(result.body.data).includes("Do not expose this customer comment."));
  assert.ok(!JSON.stringify(result.body.data).includes("private customer data"));
  assert.equal((await apiGet("/api/v1/partner/ratings", customerToken)).status, 403);
});
