import assert from "node:assert/strict";
import test from "node:test";
import { MongoMemoryServer } from "mongodb-memory-server";
import { seedActiveFranchise } from "./franchise-fixture.mjs";

test("admin category image CRUD is visible in customer catalog before products exist", async (t) => {
  const mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 30_000 } });
  process.env.MONGODB_URI = mongo.getUri();
  process.env.MONGODB_DB = "goocart-product-category-test";
  process.env.AWS_LAMBDA_FUNCTION_NAME = "test";
  process.env.ADMIN_USER_EMAILS = "catalog-admin@test.local";

  const [{ default: app }, { connectDb, disconnectDb }, { Product }] = await Promise.all([
    import(`../dist/index.js?catalog-test=${Date.now()}`),
    import("../dist/lib/db.js"),
    import("../dist/models.js"),
  ]);
  await connectDb();
  await seedActiveFranchise({ tenantId: "category-franchise", branchName: "Category Branch", latitude: 17.4, longitude: 81.2 });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await disconnectDb();
    await mongo.stop();
  });

  async function request(path, { token, method = "GET", body } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, json: await response.json() };
  }

  const signedIn = await request("/api/v1/auth/token", {
    method: "POST",
    body: { mode: "signup", email: "catalog-admin@test.local", name: "Catalog Admin", password: "CatalogPass#2026" },
  });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.json));
  const token = signedIn.json.data.token;
  const firstImage = "data:image/jpeg;base64,dGVzdA==";

  const created = await request("/api/v1/admin/product-categories", {
    token, method: "POST", body: { service: "Grocery", label: "Local Bakery", key: "local-bakery", imageUrl: firstImage },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  const categoryId = created.json.data.category.id;
  assert.equal(created.json.data.category.imageUrl, firstImage);

  const customerBeforeProducts = await request("/api/v1/customer/services/GROCERY/categories?lat=17.4&lng=81.2");
  assert.equal(customerBeforeProducts.status, 200);
  assert.deepEqual(customerBeforeProducts.json.data.categories[0], { key: "local-bakery", label: "Local Bakery", imageUrl: firstImage });

  await Product.create({ service: "Grocery", vendorId: signedIn.json.data.user.id, vendorName: "Goocart", name: "Test Bread", category: "local-bakery", price: 40, stock: 4 });
  const edited = await request(`/api/v1/admin/product-categories/${categoryId}`, {
    token, method: "PATCH", body: { label: "Fresh Bakery", key: "fresh-bakery", imageUrl: "data:image/jpeg;base64,bmV3" },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.json));
  assert.equal(edited.json.data.category.label, "Fresh Bakery");
  const customerAfterEdit = await request("/api/v1/customer/services/GROCERY/categories?lat=17.4&lng=81.2");
  assert.equal(customerAfterEdit.json.data.categories[0].key, "fresh-bakery");
  assert.equal(customerAfterEdit.json.data.categories[0].imageUrl, "data:image/jpeg;base64,bmV3");

  const deleted = await request(`/api/v1/admin/product-categories/${categoryId}`, { token, method: "DELETE" });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
  const customerAfterDelete = await request("/api/v1/customer/services/GROCERY/categories?lat=17.4&lng=81.2");
  assert.deepEqual(customerAfterDelete.json.data.categories, []);
  const product = await Product.findOne({ name: "Test Bread" }).lean();
  assert.equal(product.category, "");

  // Product-derived categories use synthetic IDs until an admin promotes them
  // to saved category records. Editing or deleting those IDs must not send the
  // synthetic string to Mongoose's ObjectId-based findById methods.
  await Product.create({ service: "Grocery", vendorId: signedIn.json.data.user.id, vendorName: "Goocart", name: "Bakery Test Item", category: "bakery", price: 20, stock: 3 });
  const derived = await request("/api/v1/admin/product-categories?service=Grocery", { token });
  assert.equal(derived.status, 200, JSON.stringify(derived.json));
  const virtualBakery = derived.json.data.categories.find((category) => category.key === "bakery");
  assert.equal(virtualBakery.id, "product-category:Grocery:bakery");
  assert.equal(virtualBakery.source, "product");

  const promoted = await request(`/api/v1/admin/product-categories/${encodeURIComponent(virtualBakery.id)}`, {
    token, method: "PATCH", body: { label: "Bakery", key: "baked-goods", imageUrl: null },
  });
  assert.equal(promoted.status, 200, JSON.stringify(promoted.json));
  assert.equal(promoted.json.data.category.key, "baked-goods");
  const renamedProduct = await Product.findOne({ name: "Bakery Test Item" }).lean();
  assert.equal(renamedProduct.category, "baked-goods");

  await Product.create({ service: "Grocery", vendorId: signedIn.json.data.user.id, vendorName: "Goocart", name: "Dairy Test Item", category: "dairy", price: 25, stock: 2 });
  const withDairy = await request("/api/v1/admin/product-categories?service=Grocery", { token });
  const virtualDairy = withDairy.json.data.categories.find((category) => category.key === "dairy");
  assert.equal(virtualDairy.id, "product-category:Grocery:dairy");
  const removed = await request(`/api/v1/admin/product-categories/${encodeURIComponent(virtualDairy.id)}`, { token, method: "DELETE" });
  assert.equal(removed.status, 200, JSON.stringify(removed.json));
  const uncategorizedProduct = await Product.findOne({ name: "Dairy Test Item" }).lean();
  assert.equal(uncategorizedProduct.category, "");
});
