import assert from "node:assert/strict";
import test from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";
import { seedActiveFranchise } from "./franchise-fixture.mjs";

test("Fresh365 eligibility, quote and idempotent subscription creation use tenant and branch scope", async (t) => {
  const mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 30_000 } });
  process.env.MONGODB_URI = mongo.getUri(); process.env.MONGODB_DB = "goocart-fresh365-core-test"; process.env.AWS_LAMBDA_FUNCTION_NAME = "test"; process.env.ADMIN_USER_EMAILS = "fresh365-admin@test.local";
  const [{ default: app }, { connectDb, disconnectDb }, models] = await Promise.all([import(`../dist/index.js?fresh365=${Date.now()}`), import("../dist/lib/db.js"), import("../dist/models.js")]);
  await connectDb(); const fixture = await seedActiveFranchise({ tenantId: "fresh365-franchise", branchName: "Fresh365 Branch", latitude: 17.4, longitude: 81.2 });
  const server = app.listen(0, "127.0.0.1"); await new Promise((resolve) => server.once("listening", resolve)); const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); await disconnectDb(); await mongo.stop(); });
  const request = async (path, token, body) => { const response = await fetch(`${base}${path}`, { method: body ? "POST" : "GET", headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: response.status, body: await response.json() }; };
  const adminSignup = await request("/api/v1/auth/token", null, { mode: "signup", email: "fresh365-admin@test.local", name: "Fresh365 Admin", password: "Fresh365Pass#2026" });
  await models.User.updateOne({ _id: adminSignup.body.data.user.id }, { $set: { tenantId: fixture.tenantId, branchId: fixture.branchId, assignedBranchIds: [fixture.branchId] } });
  const plan = await models.Fresh365PlanVersion.create({ tenantId: fixture.tenantId, code: "FRESH365_GOLD_DUO", package: "DUO", tier: "GOLD", memberLimit: 2, pricePaise: 99900, validityDays: 28, version: 1, lifecycle: "PUBLISHED", active: true, publishedAt: new Date(), benefits: { entitlements: { mainVegetable: { grams: 350, incrementGrams: 50, maxVarieties: 3 } } } });
  const customerSignup = await request("/api/v1/auth/token", null, { mode: "signup", email: "fresh365-customer@test.local", name: "Fresh365 Customer", password: "Fresh365Pass#2026" });
  await models.User.updateOne({ _id: customerSignup.body.data.user.id }, { $set: { tenantId: fixture.tenantId, branchId: fixture.branchId, assignedBranchIds: [fixture.branchId] } });
  const token = customerSignup.body.data.token; const address = { latitude: fixture.latitude, longitude: fixture.longitude, pincode: "534447" };
  const eligible = await request("/api/v1/fresh365/eligibility", token, { address }); assert.equal(eligible.status, 200, JSON.stringify(eligible.body));
  const quote = await request("/api/v1/fresh365/subscriptions/quote", token, { planVersionId: String(plan._id), address }); assert.equal(quote.status, 200, JSON.stringify(quote.body)); assert.equal(quote.body.data.quote.amountPaise, 99900);
  const payload = { planVersionId: String(plan._id), address, idempotencyKey: "fresh365-core-1" }; const first = await request("/api/v1/fresh365/subscriptions", token, payload); const second = await request("/api/v1/fresh365/subscriptions", token, payload);
  assert.equal(first.status, 201, JSON.stringify(first.body)); assert.equal(second.status, 200, JSON.stringify(second.body)); assert.equal(second.body.data.subscription._id, first.body.data.subscription._id);
});
