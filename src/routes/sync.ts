import { Router } from "express";
import crypto from "node:crypto";
import mongoose from "mongoose";
import { Banner, Branch, CatalogCategory, CatalogChange, ComboOffer, FoodItem, Fresh365PlanVersion, Fresh365ProductRule, Product, Restaurant } from "../models.js";
import { fail, ok } from "../lib/http.js";
import { currentTenantScope } from "../lib/tenantContext.js";
import { CustomerLocationError, withCustomerLocationScope } from "../lib/customerLocationScope.js";

/**
 * Cache-first catalog contracts. These endpoints deliberately return only
 * public catalog data and always scope it to the verified tenant/branch.
 * Cursors are opaque and contain no authority: the server re-checks the
 * tenant, branch and service on every request.
 */
export const syncRouter = Router();

const MAX_ROWS = 10_000;
const CURSOR_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SERVICE_ALIASES: Record<string, string> = {
  FOOD: "Food",
  GROCERY: "Grocery",
  VEGETABLES: "Vegetables",
  MART: "Mart",
  MEDICINE: "Medicine",
  MEAT: "Meat",
};
const PRODUCT_SERVICES = new Set(["Grocery", "Vegetables", "Mart", "Medicine", "Meat"]);

type SyncScope = { tenantId: string; branchId: string; service: string };
type Cursor = { v: 1; at: string; tenantId: string; branchId: string; service: string; counts?: Record<string, number> };

function normalizeService(value: unknown): string {
  const key = String(value ?? "").trim().toUpperCase();
  return SERVICE_ALIASES[key] ?? "";
}

function encodeCursor(input: Cursor): string {
  return Buffer.from(JSON.stringify(input), "utf8").toString("base64url");
}

function decodeCursor(value: unknown): Cursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(String(value), "base64url").toString("utf8")) as Cursor;
    if (parsed?.v !== 1 || !parsed.at || !parsed.tenantId || !parsed.branchId || !parsed.service) return null;
    const date = new Date(parsed.at);
    if (!Number.isFinite(date.getTime()) || Date.now() - date.getTime() > CURSOR_MAX_AGE_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

function branchFilter(scope: SyncScope) {
  return { tenantId: scope.tenantId, branchId: new mongoose.Types.ObjectId(scope.branchId) };
}

function bannerFilter(scope: SyncScope) {
  return { tenantId: scope.tenantId, service: scope.service, branchId: { $in: [new mongoose.Types.ObjectId(scope.branchId), null] } };
}

function etag(value: unknown): string {
  return `W/\"${crypto.createHash("sha1").update(JSON.stringify(value)).digest("hex")}\"`;
}

function setSyncHeaders(res: any, body: unknown, req?: any): boolean {
  const tag = etag(body);
  res.setHeader("Cache-Control", "private, max-age=30, stale-while-revalidate=60");
  res.setHeader("Vary", "Authorization, x-goocart-branch, x-goocart-service, x-goocart-serviceability");
  res.setHeader("ETag", tag);
  if (req?.get("if-none-match") === tag) {
    res.status(304).end();
    return true;
  }
  return false;
}

async function resolveScope(req: any, service: string, callback: (scope: SyncScope) => Promise<any>) {
  const existing = currentTenantScope();
  if (existing?.tenantId && existing.branchIds?.length) {
    return callback({ tenantId: existing.tenantId, branchId: String(existing.branchIds[0]), service });
  }
  const latitude = Number(req.query?.latitude);
  const longitude = Number(req.query?.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new CustomerLocationError("LOCATION_REQUIRED", "Choose a delivery location before synchronizing the catalog.");
  }
  return withCustomerLocationScope(service.toUpperCase(), { latitude, longitude }, async (branch: any) => {
    if (!branch?._id || !branch.tenantId) throw new CustomerLocationError("SERVICE_UNAVAILABLE", "This service is not available at your delivery location.");
    return callback({ tenantId: String(branch.tenantId), branchId: String(branch._id), service });
  });
}

async function collectionVersion(model: any, filter: Record<string, unknown>) {
  const [count, latest] = await Promise.all([
    model.countDocuments(filter),
    model.findOne(filter, { updatedAt: 1, createdAt: 1 }).sort({ updatedAt: -1, createdAt: -1 }).lean(),
  ]);
  return { count, updatedAt: latest?.updatedAt ?? latest?.createdAt ?? null };
}

async function loadSnapshot(scope: SyncScope) {
  const exact = branchFilter(scope);
  const isFood = scope.service === "Food";
  const product = PRODUCT_SERVICES.has(scope.service);
  const [restaurants, menus, products, categories, banners, combos, plans, rules] = await Promise.all([
    isFood ? Restaurant.find({ ...exact, status: "ACTIVE" }).sort({ isOpen: -1, name: 1 }).limit(MAX_ROWS).lean() : Promise.resolve([]),
    isFood ? FoodItem.find({ ...exact, available: { $ne: false } }).sort({ restaurantId: 1, name: 1 }).limit(MAX_ROWS).lean() : Promise.resolve([]),
    product ? Product.find({ ...exact, service: scope.service, listingState: { $in: [null, "APPROVED"] } }).sort({ vendorName: 1, name: 1 }).limit(MAX_ROWS).lean() : Promise.resolve([]),
    CatalogCategory.find({ $or: [{ tenantId: scope.tenantId, branchId: exact.branchId }, { tenantId: scope.tenantId, branchId: null }, { tenantId: null, branchId: null }], service: scope.service }).sort({ sortOrder: 1, label: 1 }).limit(MAX_ROWS).lean(),
    Banner.find({ ...bannerFilter(scope) }).sort({ createdAt: -1 }).limit(MAX_ROWS).lean(),
    ComboOffer.find({ ...exact, service: scope.service, active: true }).sort({ sortOrder: 1, createdAt: -1 }).limit(MAX_ROWS).lean(),
    Fresh365PlanVersion.find({ tenantId: scope.tenantId, lifecycle: "PUBLISHED", active: true }).sort({ createdAt: -1 }).limit(100).lean(),
    Fresh365ProductRule.find({ tenantId: scope.tenantId, branchId: exact.branchId, active: true }).limit(MAX_ROWS).lean(),
  ]);
  return { restaurants, menus, products, categories, banners, combos, fresh365Plans: plans, fresh365Rules: rules };
}

async function loadDelta(scope: SyncScope, after: Date) {
  const exact = branchFilter(scope);
  const changed = { $gt: after };
  const isFood = scope.service === "Food";
  const product = PRODUCT_SERVICES.has(scope.service);
  const [restaurants, menus, products, categories, banners, combos, plans, rules, tombstones] = await Promise.all([
    isFood ? Restaurant.find({ ...exact, updatedAt: changed }).limit(MAX_ROWS).lean() : Promise.resolve([]),
    isFood ? FoodItem.find({ ...exact, updatedAt: changed }).limit(MAX_ROWS).lean() : Promise.resolve([]),
    product ? Product.find({ ...exact, service: scope.service, updatedAt: changed }).limit(MAX_ROWS).lean() : Promise.resolve([]),
    CatalogCategory.find({ $or: [{ tenantId: scope.tenantId, branchId: exact.branchId }, { tenantId: scope.tenantId, branchId: null }, { tenantId: null, branchId: null }], service: scope.service, updatedAt: changed }).limit(MAX_ROWS).lean(),
    Banner.find({ ...bannerFilter(scope), updatedAt: changed }).limit(MAX_ROWS).lean(),
    ComboOffer.find({ ...exact, service: scope.service, updatedAt: changed }).limit(MAX_ROWS).lean(),
    Fresh365PlanVersion.find({ tenantId: scope.tenantId, updatedAt: changed }).limit(100).lean(),
    Fresh365ProductRule.find({ tenantId: scope.tenantId, branchId: exact.branchId, updatedAt: changed }).limit(MAX_ROWS).lean(),
    CatalogChange.find({ tenantId: scope.tenantId, service: scope.service, branchId: { $in: [exact.branchId, null] }, occurredAt: changed }, { collectionName: 1, recordId: 1, event: 1, occurredAt: 1 }).sort({ occurredAt: 1 }).limit(MAX_ROWS).lean(),
  ]);
  const deletes: Record<string, string[]> = { restaurants: [], menus: [], products: [], categories: [], banners: [], combos: [], fresh365Plans: [], fresh365Rules: [] };
  for (const tombstone of tombstones as any[]) {
    if (Object.prototype.hasOwnProperty.call(deletes, tombstone.collectionName)) deletes[tombstone.collectionName].push(String(tombstone.recordId));
  }
  return {
    upserts: { restaurants, menus, products, categories, banners, combos, fresh365Plans: plans, fresh365Rules: rules },
    deletes,
    deletesSupported: true,
  };
}

syncRouter.get("/manifest", async (req, res) => {
  try {
    const service = normalizeService(req.query.service ?? req.get("x-goocart-service") ?? "FOOD");
    if (!service) return res.status(400).json(fail("INVALID_SERVICE", "Provide a supported catalog service."));
    return await resolveScope(req, service, async (scope) => {
      const exact = branchFilter(scope);
      const [branch, restaurants, menus, products, categories, banners, combos, fresh365Plans, fresh365Rules] = await Promise.all([
        Branch.findById(scope.branchId, { _id: 1, name: 1, status: 1, updatedAt: 1 }).lean(),
        collectionVersion(Restaurant, scope.service === "Food" ? { ...exact, status: "ACTIVE" } : { _id: null }),
        collectionVersion(FoodItem, scope.service === "Food" ? exact : { _id: null }),
        collectionVersion(Product, PRODUCT_SERVICES.has(scope.service) ? { ...exact, service: scope.service } : { _id: null }),
        collectionVersion(CatalogCategory, { tenantId: scope.tenantId, service: scope.service }),
        collectionVersion(Banner, bannerFilter(scope)),
        collectionVersion(ComboOffer, { ...exact, service: scope.service, active: true }),
        collectionVersion(Fresh365PlanVersion, { tenantId: scope.tenantId, lifecycle: "PUBLISHED", active: true }),
        collectionVersion(Fresh365ProductRule, { tenantId: scope.tenantId, branchId: exact.branchId, active: true }),
      ]);
      const latest = [branch?.updatedAt, restaurants.updatedAt, menus.updatedAt, products.updatedAt, categories.updatedAt, banners.updatedAt, combos.updatedAt, fresh365Plans.updatedAt, fresh365Rules.updatedAt].filter(Boolean).map((x) => new Date(x as any).getTime()).reduce((a, b) => Math.max(a, b), Date.now());
      const counts = { restaurants: restaurants.count, menus: menus.count, products: products.count, categories: categories.count, banners: banners.count, combos: combos.count, fresh365Plans: fresh365Plans.count, fresh365Rules: fresh365Rules.count };
      const cursor = encodeCursor({ v: 1, at: new Date(latest).toISOString(), tenantId: scope.tenantId, branchId: scope.branchId, service: scope.service, counts });
      const body = ok({ schemaVersion: 1, tenantId: scope.tenantId, branchId: scope.branchId, service: scope.service, branch, generatedAt: new Date().toISOString(), cursor, collections: { restaurants, menus, products, categories, banners, combos }, fullResyncRequired: false, deltaSupported: true, deletesSupported: true });
      if (setSyncHeaders(res, body, req)) return;
      res.json(body);
    });
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("SYNC_MANIFEST_UNAVAILABLE", "Unable to build the catalog synchronization manifest."));
  }
});

syncRouter.get("/bootstrap", async (req, res) => {
  try {
    const service = normalizeService(req.query.service ?? req.get("x-goocart-service") ?? "FOOD");
    if (!service) return res.status(400).json(fail("INVALID_SERVICE", "Provide a supported catalog service."));
    return await resolveScope(req, service, async (scope) => {
      const snapshot = await loadSnapshot(scope);
      const generatedAt = new Date().toISOString();
      const cursor = encodeCursor({ v: 1, at: generatedAt, tenantId: scope.tenantId, branchId: scope.branchId, service: scope.service, counts: { restaurants: snapshot.restaurants.length, menus: snapshot.menus.length, products: snapshot.products.length, categories: snapshot.categories.length, banners: snapshot.banners.length, combos: snapshot.combos.length, fresh365Plans: snapshot.fresh365Plans.length, fresh365Rules: snapshot.fresh365Rules.length } });
      const body = ok({ schemaVersion: 1, tenantId: scope.tenantId, branchId: scope.branchId, service: scope.service, generatedAt, cursor, fullResync: true, ...snapshot });
      if (setSyncHeaders(res, body, req)) return;
      res.json(body);
    });
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("SYNC_BOOTSTRAP_UNAVAILABLE", "Unable to download the catalog bootstrap."));
  }
});

syncRouter.get("/delta", async (req, res) => {
  try {
    const cursor = decodeCursor(req.query.cursor);
    if (!cursor) return res.status(409).json(fail("SYNC_CURSOR_EXPIRED", "The catalog cursor is missing or expired. Request a fresh bootstrap."));
    const service = normalizeService(req.query.service ?? cursor.service);
    if (!service || service !== cursor.service) return res.status(409).json(fail("SYNC_SCOPE_CHANGED", "The catalog scope changed. Request a fresh bootstrap."));
    return await resolveScope(req, service, async (scope) => {
      if (scope.tenantId !== cursor.tenantId || scope.branchId !== cursor.branchId) return res.status(409).json(fail("SYNC_SCOPE_CHANGED", "The selected branch changed. Request a fresh bootstrap."));
      const changes = await loadDelta(scope, new Date(cursor.at));
      const currentCounts = await Promise.all([
        collectionVersion(Restaurant, scope.service === "Food" ? { ...branchFilter(scope), status: "ACTIVE" } : { _id: null }),
        collectionVersion(FoodItem, scope.service === "Food" ? branchFilter(scope) : { _id: null }),
        collectionVersion(Product, PRODUCT_SERVICES.has(scope.service) ? { ...branchFilter(scope), service: scope.service } : { _id: null }),
        collectionVersion(CatalogCategory, { tenantId: scope.tenantId, service: scope.service }),
        collectionVersion(Banner, bannerFilter(scope)),
        collectionVersion(ComboOffer, { ...branchFilter(scope), service: scope.service, active: true }),
      ]);
      const countNames = ["restaurants", "menus", "products", "categories", "banners", "combos", "fresh365Plans", "fresh365Rules"];
      const deletionDetected = Boolean(cursor.counts && countNames.some((name, index) => currentCounts[index].count < Number(cursor.counts?.[name] ?? currentCounts[index].count)));
      const generatedAt = new Date().toISOString();
      const nextCursor = encodeCursor({ v: 1, at: generatedAt, tenantId: scope.tenantId, branchId: scope.branchId, service: scope.service, counts: Object.fromEntries(countNames.map((name, index) => [name, currentCounts[index].count])) });
      const body = ok({ schemaVersion: 1, tenantId: scope.tenantId, branchId: scope.branchId, service: scope.service, generatedAt, cursor: nextCursor, hasMore: false, fullResyncRequired: deletionDetected, ...changes });
      if (setSyncHeaders(res, body, req)) return;
      res.json(body);
    });
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("SYNC_DELTA_UNAVAILABLE", "Unable to download catalog changes."));
  }
});

