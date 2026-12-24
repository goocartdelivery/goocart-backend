// Proves the reservation-backed grocery/mart checkout: two customers racing
// for the last unit of stock can never both succeed, a multi-item cart that
// fails partway never leaves earlier items silently decremented, and the
// expiry sweep gives abandoned holds back to stock.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startTestServer, stopTestServer, apiPost, signupUser } from "./harness.mjs";
import { seedActiveFranchise, scopedProductFields } from "./franchise-fixture.mjs";

let fixture;

before(async () => {
  await startTestServer();
  fixture = await seedActiveFranchise({ tenantId: "inventory-franchise", branchName: "Inventory Branch", latitude: 17.4, longitude: 81.2 });
  const { Setting } = await import("../dist/models.js");
  await Setting.updateOne({ _id: "store_location" }, { $set: { value: { latitude: 17.4, longitude: 81.2 } } }, { upsert: true });
});

after(async () => {
  await stopTestServer();
});

async function seedProduct(overrides = {}) {
  const mongoose = (await import("mongoose")).default;
  const { Product } = await import("../dist/models.js");
  return Product.create({
    service: "Grocery",
    vendorId: new mongoose.Types.ObjectId(),
    vendorName: "Test Grocer",
    name: "Test Milk 1L",
    price: 60,
    stock: 1,
    ...scopedProductFields(fixture),
    ...overrides,
  });
}

test("two customers racing for the last unit: exactly one order succeeds", async () => {
  const product = await seedProduct({ stock: 1 });
  const [buyerA, buyerB] = await Promise.all([signupUser("Buyer A"), signupUser("Buyer B")]);

  const address = { latitude: 17.4, longitude: 81.2, area: "Test Area" };
  const placeOrder = (token) =>
    apiPost("/api/v1/customer/service-orders", { service: "GROCERY", items: [{ productId: String(product._id), quantity: 1 }], address }, token);

  const [resultA, resultB] = await Promise.all([placeOrder(buyerA.token), placeOrder(buyerB.token)]);

  const outcomes = [resultA, resultB];
  const succeeded = outcomes.filter((r) => r.status === 200);
  const failed = outcomes.filter((r) => r.status === 409);

  assert.equal(succeeded.length, 1, "exactly one of the two concurrent buyers must win the last unit");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].body.error.code, "OUT_OF_STOCK");

  const { Product, Reservation } = await import("../dist/models.js");
  const freshProduct = await Product.findById(product._id).lean();
  assert.equal(freshProduct.stock, 0, "stock must land at exactly 0, never negative");

  const reservations = await Reservation.find({ productId: product._id }).lean();
  assert.equal(reservations.length, 1, "only the winning attempt should have created a reservation");
  assert.equal(reservations[0].status, "CONSUMED");
});

test("a multi-item cart that fails on one line leaves every line's stock untouched", async () => {
  const inStock = await seedProduct({ name: "In-stock item", stock: 5 });
  const outOfStock = await seedProduct({ name: "Out-of-stock item", stock: 0 });
  const { token } = await signupUser("Cart Buyer");

  const { status, body } = await apiPost(
    "/api/v1/customer/service-orders",
    { service: "GROCERY", items: [{ productId: String(inStock._id), quantity: 2 }, { productId: String(outOfStock._id), quantity: 1 }], address: { latitude: 17.4, longitude: 81.2 } },
    token,
  );

  assert.equal(status, 409);
  assert.equal(body.error.code, "OUT_OF_STOCK");

  const { Product, Reservation } = await import("../dist/models.js");
  const freshInStock = await Product.findById(inStock._id).lean();
  assert.equal(freshInStock.stock, 5, "the in-stock line must not have been decremented when a later line in the same cart failed");

  const reservations = await Reservation.find({ productId: inStock._id }).lean();
  assert.equal(reservations.length, 0, "no reservation should exist for a cart that never completed");
});

test("expiry sweep releases an abandoned hold back to stock", async () => {
  const { sweepExpiredReservations } = await import("../dist/lib/inventory.js");
  const mongoose = (await import("mongoose")).default;
  const { Product, Reservation } = await import("../dist/models.js");

  const product = await seedProduct({ stock: 3 });
  await Product.updateOne({ _id: product._id }, { $inc: { stock: -1 } }); // simulate the hold's decrement
  const stale = await Reservation.create({
    tenantId: fixture.tenantId,
    branchId: fixture.branchId,
    productId: product._id,
    vendorId: product.vendorId,
    quantity: 1,
    customerId: new mongoose.Types.ObjectId(),
    status: "RESERVED",
    expiresAt: new Date(Date.now() - 60_000), // already expired
  });

  const releasedCount = await sweepExpiredReservations();
  assert.ok(releasedCount >= 1);

  const freshProduct = await Product.findById(product._id).lean();
  assert.equal(freshProduct.stock, 3, "stock must be restored to its pre-hold value");

  const freshReservation = await Reservation.findById(stale._id).lean();
  assert.equal(freshReservation.status, "EXPIRED");
});

test("one-store vegetable combo creates one ₹239 COD order and a retry consumes stock once", async () => {
  const mongoose = (await import("mongoose")).default;
  const { ComboOffer, PricingSettings, Product, Reservation, ServiceOrder } = await import("../dist/models.js");
  const { DEFAULT_PRICING_SETTINGS } = await import("../dist/lib/pricing.js");
  await PricingSettings.updateOne({ _id: "food" }, { $set: { ...DEFAULT_PRICING_SETTINGS, platformFee: 10, taxRatePercent: 0, restaurantDiscountThreshold: 999999 } }, { upsert: true });

  const vendorId = new mongoose.Types.ObjectId();
  const first = await seedProduct({ service: "Vegetables", vendorId, vendorName: "Test Vegetable Store", name: "Tomatoes", price: 100, stock: 3 });
  const second = await seedProduct({ service: "Vegetables", vendorId, vendorName: "Test Vegetable Store", name: "Onions", price: 160, stock: 3 });
  const offer = await ComboOffer.create({ service: "Vegetables", title: "Pick two", comboPrice: 199, maxItems: 2, active: true, items: [{ productId: first._id, price: 100, quantity: 1 }, { productId: second._id, price: 160, quantity: 1 }] });
  const { token } = await signupUser("Combo Buyer");
  const payload = { service: "VEGETABLES", items: [{ productId: String(first._id), quantity: 1 }, { productId: String(second._id), quantity: 1 }], comboOfferId: String(offer._id), comboProductIds: [String(first._id), String(second._id)], address: { latitude: 17.4, longitude: 81.2 }, paymentMethod: "COD", idempotencyKey: "combo-fixture-239" };

  const placed = await apiPost("/api/v1/customer/service-orders", payload, token);
  assert.equal(placed.status, 200, JSON.stringify(placed.body.error ?? {}));
  assert.equal(placed.body.data.order.total, 239);
  assert.equal(placed.body.data.order.details.bill.itemTotal, 260);
  assert.equal(placed.body.data.order.details.bill.couponDiscount, 61);
  assert.equal(placed.body.data.order.details.bill.deliveryFee, 30);
  assert.equal(placed.body.data.order.details.bill.platformFee, 10);
  assert.equal(placed.body.data.order.details.items.length, 2);
  assert.equal(String((await ServiceOrder.findById(placed.body.data.order.id)).vendorId), String(vendorId));

  const retried = await apiPost("/api/v1/customer/service-orders", payload, token);
  assert.equal(retried.status, 200);
  assert.equal(retried.body.data.order.id, placed.body.data.order.id);
  assert.equal((await ServiceOrder.find({ customerId: (await ServiceOrder.findById(placed.body.data.order.id)).customerId })).length, 1);
  assert.equal((await Product.findById(first._id)).stock, 2);
  assert.equal((await Product.findById(second._id)).stock, 2);
  assert.equal(await Reservation.countDocuments({ orderId: placed.body.data.order.id, status: "CONSUMED" }), 2);
});

test("an existing mixed-store combo is rejected before any stock reservation", async () => {
  const mongoose = (await import("mongoose")).default;
  const { ComboOffer, Reservation } = await import("../dist/models.js");
  const first = await seedProduct({ service: "Vegetables", vendorId: new mongoose.Types.ObjectId(), name: "Store A tomatoes", price: 100, stock: 2 });
  const second = await seedProduct({ service: "Vegetables", vendorId: new mongoose.Types.ObjectId(), name: "Store B onions", price: 160, stock: 2 });
  const offer = await ComboOffer.create({ service: "Vegetables", title: "Legacy mixed combo", comboPrice: 199, maxItems: 2, active: true, items: [{ productId: first._id, price: 100, quantity: 1 }, { productId: second._id, price: 160, quantity: 1 }] });
  const { token } = await signupUser("Mixed Combo Buyer");
  const result = await apiPost("/api/v1/customer/service-orders", { service: "VEGETABLES", items: [{ productId: String(first._id), quantity: 1 }, { productId: String(second._id), quantity: 1 }], comboOfferId: String(offer._id), comboProductIds: [String(first._id), String(second._id)], address: { latitude: 17.4, longitude: 81.2 }, paymentMethod: "COD" }, token);
  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, "COMBO_STORE_MISMATCH");
  assert.equal(await Reservation.countDocuments({ productId: { $in: [first._id, second._id] } }), 0);
});
