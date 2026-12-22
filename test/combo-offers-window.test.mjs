import assert from "node:assert/strict";
import test from "node:test";
import { applyComboOfferDeal, comboProductOwnershipError, isComboOfferOpen } from "../dist/lib/comboOffers.js";
import { Types } from "mongoose";

const now = new Date("2026-12-18T12:00:00.000Z");

test("vegetable combo activation windows fail closed before start and after expiry", () => {
  assert.equal(isComboOfferOpen({ active: true }, now), true);
  assert.equal(isComboOfferOpen({ active: false }, now), false);
  assert.equal(isComboOfferOpen({ active: true, startsAt: "2026-12-18T12:00:01Z" }, now), false);
  assert.equal(isComboOfferOpen({ active: true, startsAt: "2026-12-18T11:00:00Z", endsAt: "2026-12-18T13:00:00Z" }, now), true);
  assert.equal(isComboOfferOpen({ active: true, endsAt: now.toISOString() }, now), false);
  assert.equal(isComboOfferOpen({ active: true, endsAt: "not-a-date" }, now), false);
});

test("Pick-N combo discount applies only for exact distinct selection and configured quantities", () => {
  const offer = {
    comboPrice: 60,
    maxItems: 2,
    items: [
      { productId: "a", price: 40, quantity: 1 },
      { productId: "b", price: 50, quantity: 1 },
      { productId: "c", price: 30, quantity: 2 },
    ],
  };
  const lines = [
    { productId: "a", unitPrice: 40, quantity: 1, lineTotal: 40 },
    { productId: "b", unitPrice: 50, quantity: 1, lineTotal: 50 },
  ];
  assert.deepEqual(applyComboOfferDeal(offer, lines, ["a", "b"]), { discount: 30, label: "Pick 2 for ₹60" });
  assert.equal(applyComboOfferDeal(offer, lines, ["a"]).discount, 0);
  assert.equal(applyComboOfferDeal(offer, lines, ["a", "b", "c"]).discount, 0);
  assert.equal(applyComboOfferDeal(offer, [{ ...lines[0], quantity: 2 }, lines[1]], ["a", "b"]).discount, 0);
});

test("combo pool requires one real store, franchise, and branch", () => {
  const vendorId = new Types.ObjectId();
  const branchId = new Types.ObjectId();
  const first = { vendorId, tenantId: "franchise-a", branchId };
  assert.equal(comboProductOwnershipError([first, { vendorId: { _id: vendorId }, tenantId: "franchise-a", branchId: String(branchId) }]), null);
  assert.match(comboProductOwnershipError([first, { ...first, vendorId: new Types.ObjectId() }]), /same store/);
  assert.match(comboProductOwnershipError([first, { ...first, tenantId: "franchise-b" }]), /same franchise and branch/);
  assert.match(comboProductOwnershipError([first, { ...first, branchId: new Types.ObjectId() }]), /same franchise and branch/);
  assert.match(comboProductOwnershipError([first, { ...first, vendorId: null }]), /same store/);
});

test("₹260 vegetable combo applies one ₹61 discount for ₹239 final charge", () => {
  const offer = { comboPrice: 199, maxItems: 2, items: [{ productId: "a", price: 100, quantity: 1 }, { productId: "b", price: 160, quantity: 1 }] };
  const lines = [{ productId: "a", unitPrice: 100, quantity: 1, lineTotal: 100 }, { productId: "b", unitPrice: 160, quantity: 1, lineTotal: 160 }];
  const deal = applyComboOfferDeal(offer, lines, ["a", "b"]);
  assert.equal(deal.discount, 61);
  assert.equal(260 - deal.discount + 30 + 10, 239);
});
