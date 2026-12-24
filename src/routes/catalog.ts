import { Router } from "express";
import { Types } from "mongoose";
import { Banner, Coupon, FoodItem, Product, Restaurant } from "../models.js";
import { ok, fail, escapeRegex } from "../lib/http.js";
import { getPricingSettings } from "../lib/pricingSettings.js";
import { bannerDealLabel, isBannerOfferOpen, loadBannerOfferItems, remainingClaims } from "../lib/bannerOffers.js";
import { estimateDeliveryWindow, haversineKm, isValidCoordinate, ORDER_PREPARATION_MINUTES, parseCoordinate } from "../lib/geo.js";
import { getRestaurantRatingSummaries } from "../lib/ratings.js";
import { CustomerLocationError, customerBranchOrTenantScopeFilter, customerBranchScopeFilter, resolveNearestCustomerBranch, withCustomerLocationScope } from "../lib/customerLocationScope.js";
import { validServiceRadiusKm } from "../lib/serviceability.js";

export const catalogRouter = Router();

type CatalogCacheEntry = { expiresAt: number; body: unknown };
const restaurantListCache = new Map<string, CatalogCacheEntry>();
const RESTAURANT_CACHE_TTL_MS = 30_000;
const RESTAURANT_CACHE_MAX_ENTRIES = 100;

function restaurantCacheKey(req: any): string {
  return [
    req.originalUrl,
    req.get?.("x-goocart-branch") ?? "",
    req.get?.("x-goocart-service") ?? "",
    req.user?.tenantId ?? "public",
    (req.user?.assignedBranchIds ?? []).join(","),
  ].join("|");
}

function cacheRestaurantList(key: string, body: unknown): void {
  if (restaurantListCache.size >= RESTAURANT_CACHE_MAX_ENTRIES) {
    const oldest = restaurantListCache.keys().next().value;
    if (oldest) restaurantListCache.delete(oldest);
  }
  restaurantListCache.set(key, { expiresAt: Date.now() + RESTAURANT_CACHE_TTL_MS, body });
}

// Catalog cards only need these fields.  Legacy records occasionally contain
// base64/blob data in imageUrl; returning that value makes a small restaurant
// list take ~20 seconds.  The aggregation projection below drops anything
// that is not a normal-sized URL while preserving valid S3/HTTP URLs.
const RESTAURANT_CARD_FIELDS = {
  _id: 1, name: 1, rating: 1, ratingCount: 1, foodRating: 1,
  foodRatingCount: 1, cuisines: 1, deliveryTimeMin: 1, deliveryTimeMax: 1,
  priceForOne: 1, priceForTwo: 1, vegOnly: 1, isOpen: 1, area: 1,
  address: 1, latitude: 1, longitude: 1, locationSource: 1,
  locationCapturedAt: 1, manualOrderAcceptance: 1, autoAcceptanceMode: 1,
  temporaryBusyMode: 1, maxSimultaneousOrders: 1, maximumQueue: 1, serviceRadiusKm: 1, status: 1,
  imageUrl: {
    $cond: [
      { $eq: [{ $type: "$imageUrl" }, "string"] },
      { $cond: [{ $lte: [{ $strLenBytes: "$imageUrl" }, 2048] }, "$imageUrl", null] },
      null,
    ],
  },
};

const FOOD_CARD_FIELDS = {
  _id: 1, restaurantId: 1, categoryKey: 1, name: 1, description: 1,
  price: 1, discountPercent: 1, veg: 1, rating: 1, ratingCount: 1,
  bestseller: 1, available: 1, variants: 1, addonGroups: 1,
  imageUrl: {
    $cond: [
      { $eq: [{ $type: "$imageUrl" }, "string"] },
      { $cond: [{ $lte: [{ $strLenBytes: "$imageUrl" }, 2048] }, "$imageUrl", null] },
      null,
    ],
  },
};

function boundedLimit(value: unknown, fallback: number, maximum: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), maximum) : fallback;
}

// Mongoose casts branchId strings for find(), but aggregation pipelines do
// not. Convert the scoped branch IDs before using a $match pipeline.
function aggregationScopeFilter(filter: Record<string, any>): Record<string, any> {
  const branchIds = filter.branchId?.$in;
  if (!Array.isArray(branchIds)) return filter;
  return {
    ...filter,
    branchId: {
      ...filter.branchId,
      $in: branchIds
        .filter((value: unknown) => Types.ObjectId.isValid(String(value)))
        .map((value: unknown) => new Types.ObjectId(String(value))),
    },
  };
}
const allowAdminCatalogWithoutLocation = (req: any) => ["SUPER_ADMIN", "FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(String(req.user?.role ?? ""));

function storedImageUrl(value: any): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (Array.isArray(value)) { for (const item of value) { const found = storedImageUrl(item); if (found) return found; } return null; }
  if (!value || typeof value !== "object") return null;
  for (const key of ["url", "src", "secure_url", "secureUrl", "publicUrl", "imageUrl", "image_url", "image", "icon", "photo", "images", "thumbnail", "path"]) {
    const found = storedImageUrl(value[key]); if (found) return found;
  }
  return null;
}
function documentImageUrl(document: any): string | null {
  if (document && Object.prototype.hasOwnProperty.call(document, "imageUrl") && (document.imageUrl === null || document.imageUrl === "")) return null;
  for (const key of ["imageUrl", "image_url", "image", "icon", "photo", "images"]) { const found = storedImageUrl(document?.[key]); if (found) return found; }
  return null;
}

async function withLiveRestaurantRatings(rows: any[]) {
  const summaries = await getRestaurantRatingSummaries(rows.map((row) => row._id));
  return rows.map((row) => {
    const summary = summaries.get(String(row._id));
    return {
      ...row,
      rating: summary?.rating ?? 0,
      ratingCount: summary?.ratingCount ?? 0,
      foodRating: summary?.foodRating ?? 0,
      foodRatingCount: summary?.foodRatingCount ?? 0,
    };
  });
}

// Shapes below match the DTOs the mobile app already consumes, so switching
// the backend from D1 to MongoDB needs no client changes.
type CustomerLocation = { latitude: number; longitude: number };

export function customerLocationFromQuery(query: Record<string, unknown>): CustomerLocation | undefined {
  const rawLat = query.latitude ?? query.lat;
  const rawLng = query.longitude ?? query.lng;
  if (rawLat === undefined && rawLng === undefined) return undefined;
  const latitude = parseCoordinate(rawLat);
  const longitude = parseCoordinate(rawLng);
  if (latitude === null || longitude === null || !isValidCoordinate(latitude, longitude)) throw new Error("INVALID_CUSTOMER_LOCATION");
  return { latitude, longitude };
}

function toRestaurantDTO(r: any, customerLocation?: CustomerLocation) {
  const hasVendorLocation = isValidCoordinate(Number(r.latitude), Number(r.longitude));
  const distanceKm = customerLocation && hasVendorLocation
    ? Math.round(haversineKm(customerLocation, { latitude: Number(r.latitude), longitude: Number(r.longitude) }) * 10) / 10
    : null;
  const eta = distanceKm !== null
    ? estimateDeliveryWindow(distanceKm)
    : { min: ORDER_PREPARATION_MINUTES, max: ORDER_PREPARATION_MINUTES + 10 };
  return {
    id: String(r._id),
    name: r.name,
    imageUrl: documentImageUrl(r),
    rating: r.rating,
    ratingCount: r.ratingCount,
    foodRating: r.foodRating ?? 0,
    foodRatingCount: r.foodRatingCount ?? 0,
    cuisines: r.cuisines ?? [],
    deliveryTimeMin: eta.min,
    deliveryTimeMax: eta.max,
    // Never show the stored legacy static distance; a value is present only
    // when both this customer's location and the restaurant GPS are available.
    distanceKm,
    priceForOne: r.priceForOne,
    priceForTwo: r.priceForTwo,
    vegOnly: r.vegOnly,
    isOpen: r.isOpen,
    area: r.area,
    address: r.address ?? "",
    latitude: r.latitude,
    longitude: r.longitude,
    locationSource: r.locationSource ?? "UNKNOWN",
    locationCapturedAt: r.locationCapturedAt ?? null,
    locationDetails: r.locationDetails ?? null,
    serviceRadiusKm: validServiceRadiusKm(r.serviceRadiusKm),
    offers: (r.offers ?? []).map((o: any) => ({ id: String(o._id), title: o.title, description: o.description ?? null })),
    manualOrderAcceptance: r.manualOrderAcceptance !== false,
    autoAcceptanceMode: r.autoAcceptanceMode ?? (r.manualOrderAcceptance === false ? "AUTOMATIC" : "MANUAL"),
    temporaryBusyMode: Boolean(r.temporaryBusyMode),
    maxSimultaneousOrders: r.maxSimultaneousOrders ?? 12,
    averagePreparationMinutes: ORDER_PREPARATION_MINUTES,
    maximumQueue: r.maximumQueue ?? 20,
    status: r.status ?? "ACTIVE",
  };
}

function toFoodItemDTO(f: any) {
  return {
    id: String(f._id),
    restaurantId: String(f.restaurantId),
    categoryId: f.categoryKey,
    name: f.name,
    description: f.description,
    imageUrl: documentImageUrl(f),
    price: f.price,
    discountPercent: f.discountPercent || 0,
    veg: f.veg,
    rating: f.rating || null,
    ratingCount: f.ratingCount || null,
    bestseller: f.bestseller,
    available: f.available,
    variants: (f.variants ?? []).map((v: any) => ({ id: v.key, name: v.name, price: v.price })),
    addonGroups: (f.addonGroups ?? []).map((g: any) => ({
      id: g.key,
      name: g.name,
      required: g.required,
      multiSelect: g.multiSelect,
      max: g.maxSelect ?? null,
      options: (g.options ?? []).map((o: any) => ({ id: o.key, name: o.name, price: o.price })),
    })),
  };
}

catalogRouter.get("/restaurants", async (req, res) => {
  try {
    const cacheKey = restaurantCacheKey(req);
    const cached = restaurantListCache.get(cacheKey);
    // Detail responses contain live menu availability. Do not serve a stale
    // menu after an Admin/Vendor changes an item; the list endpoint remains
    // cached, while this endpoint is read-through.
    if (cached) restaurantListCache.delete(cacheKey);
    const customerLocation = customerLocationFromQuery(req.query as Record<string, unknown>);
    return await withCustomerLocationScope("FOOD", customerLocation, async () => {
      const q = String(req.query.q ?? "").trim();
      const filter: Record<string, unknown> = { ...customerBranchScopeFilter(), status: "ACTIVE", isOpen: { $in: [true, false] } };

      if (q) filter.$or = [{ name: { $regex: escapeRegex(q), $options: "i" } }, { cuisines: { $regex: escapeRegex(q), $options: "i" } }];
      if (req.query.vegOnly === "true") filter.vegOnly = true;
      if (req.query.cuisine) filter.cuisines = { $regex: escapeRegex(String(req.query.cuisine)), $options: "i" };
      if (req.query.withOffers === "true") filter["offers.0"] = { $exists: true };

    const limit = boundedLimit(req.query.limit, 50, 100);
    let catalogRows = await Restaurant.aggregate([
      { $match: aggregationScopeFilter(filter) },
      { $project: {
        ...RESTAURANT_CARD_FIELDS,
        ...(req.query.withOffers === "true" ? { offers: 1 } : {}),
      } },
      { $sort: { isOpen: -1 } },
      { $limit: limit },
    ]);
    // Compatibility fallback for legacy Mongo deployments where aggregation
    // does not cast an older branchId shape correctly. Keep the response fast
    // by excluding only the known oversized image field.
    if (!catalogRows.length) {
      catalogRows = await Restaurant.find(filter)
        .select("-imageUrl -config -bankDetails")
        .sort({ isOpen: -1 })
        .limit(limit)
        .lean();
    }
    const rows = await withLiveRestaurantRatings(catalogRows);
      let restaurants = rows
        .map((row: any) => toRestaurantDTO(row, customerLocation))
        .filter((row: any) => {
          const configuredRadius = validServiceRadiusKm(row.serviceRadiusKm);
          const radius = configuredRadius ?? 10;
          return row.distanceKm !== null && row.distanceKm <= radius;
        })
        .filter((row: any) => !req.query.minRating || row.rating >= Number(req.query.minRating))
        .filter((row: any) => !req.query.maxDeliveryMinutes || row.deliveryTimeMax <= Number(req.query.maxDeliveryMinutes));
      restaurants = restaurants.sort((a: any, b: any) => (a.distanceKm ?? Number.POSITIVE_INFINITY) - (b.distanceKm ?? Number.POSITIVE_INFINITY));
    const body = ok({ restaurants });
    cacheRestaurantList(cacheKey, body);
    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=30");
    res.json(body);
    }, allowAdminCatalogWithoutLocation(req));
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    if (e instanceof Error && e.message === "INVALID_CUSTOMER_LOCATION") return res.status(400).json(fail("INVALID_LOCATION", "Provide valid customer latitude and longitude."));
    res.status(500).json(fail("CATALOG_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load restaurants"));
  }
});

catalogRouter.get("/restaurants/:id", async (req, res) => {
  try {
    const cacheKey = `detail|${restaurantCacheKey(req)}`;
    const cached = restaurantListCache.get(cacheKey);
    if (cached) restaurantListCache.delete(cacheKey);
    const customerLocation = customerLocationFromQuery(req.query as Record<string, unknown>);
    return await withCustomerLocationScope("FOOD", customerLocation, async () => {
      // Use a scoped find for the detail endpoint. Besides avoiding an
      // ObjectId cast edge case in aggregation, this keeps the normal
      // Mongoose tenant/branch guard in the same path as other catalog reads.
      const foundRestaurant = await Restaurant.findOne({
        ...customerBranchScopeFilter(),
        _id: req.params.id,
        status: "ACTIVE",
      }).lean().catch(() => null);
      if (!foundRestaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));
      const [restaurant] = await withLiveRestaurantRatings([foundRestaurant]);
      const dto = toRestaurantDTO(restaurant, customerLocation);
      const radius = validServiceRadiusKm((restaurant as any).serviceRadiusKm);
      if (radius === null || dto.distanceKm === null || dto.distanceKm > radius) return res.status(404).json(fail("RESTAURANT_UNAVAILABLE", "This restaurant does not deliver to your location."));

      const items = await FoodItem.find({ ...customerBranchScopeFilter(), restaurantId: restaurant._id })
        .sort({ bestseller: -1, name: 1 }).limit(100).lean();
      const categories = (restaurant.categories ?? [])
      .slice()
      .sort((a: any, b: any) => a.sortOrder - b.sortOrder)
      .map((c: any) => ({ id: c.key, name: c.name }));

      const body = ok({ restaurant: dto, categories, items: items.map(toFoodItemDTO) });
      res.json(body);
    }, allowAdminCatalogWithoutLocation(req));
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    if (e instanceof Error && e.message === "INVALID_CUSTOMER_LOCATION") return res.status(400).json(fail("INVALID_LOCATION", "Provide valid customer latitude and longitude."));
    res.status(500).json(fail("CATALOG_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load restaurant"));
  }
});

catalogRouter.get("/search", async (req, res) => {
  try {
    const customerLocation = customerLocationFromQuery(req.query as Record<string, unknown>);
    const q = String(req.query.q ?? "").trim();
    if (!q) return res.json(ok({ restaurants: [], items: [] }));
    return await withCustomerLocationScope("FOOD", customerLocation, async () => {

    // Cap query time so a slow/unreachable MongoDB fails fast instead of
    // hanging until the mobile client aborts with a TIMEOUT redbox.
    const scope = customerBranchScopeFilter();
    const [restaurants, items] = await Promise.all([
      Restaurant.aggregate([
        { $match: { ...aggregationScopeFilter(scope), status: "ACTIVE", $or: [{ name: { $regex: escapeRegex(q), $options: "i" } }, { cuisines: { $regex: escapeRegex(q), $options: "i" } }] } },
        { $project: RESTAURANT_CARD_FIELDS },
        { $limit: 24 },
      ]).option({ maxTimeMS: 8000 }),
      FoodItem.find({ ...scope, name: { $regex: escapeRegex(q), $options: "i" } })
        .select("_id restaurantId categoryKey name description price discountPercent veg rating ratingCount bestseller available variants addonGroups imageUrl")
        .sort({ bestseller: -1 }).limit(40).maxTimeMS(8000).lean(),
    ]);

    // One lookup for the restaurant names the matched dishes belong to.
    const names = new Map<string, string>();
    if (items.length) {
      const owners = await Restaurant.find({ ...scope, _id: { $in: items.map((i: any) => i.restaurantId) } }, { name: 1 }).lean();
      owners.forEach((o: any) => names.set(String(o._id), o.name));
    }

    const liveRestaurants = await withLiveRestaurantRatings(restaurants as any[]);
    const scopedRestaurants = liveRestaurants.filter((row: any) => {
      const dto = toRestaurantDTO(row, customerLocation);
      const radius = validServiceRadiusKm(row.serviceRadiusKm);
      return radius !== null && dto.distanceKm !== null && dto.distanceKm <= radius;
    }, allowAdminCatalogWithoutLocation(req));
    const allowedRestaurantIds = new Set(scopedRestaurants.map((row: any) => String(row._id)));
    res.json(
      ok({
        restaurants: scopedRestaurants
          .map((row: any) => toRestaurantDTO(row, customerLocation))
          .sort((a: any, b: any) => customerLocation
            ? (a.distanceKm ?? Number.POSITIVE_INFINITY) - (b.distanceKm ?? Number.POSITIVE_INFINITY)
            : b.rating - a.rating),
        items: items.filter((i: any) => allowedRestaurantIds.has(String(i.restaurantId))).map((i: any) => ({
          id: String(i._id),
          restaurantId: String(i.restaurantId),
          restaurantName: names.get(String(i.restaurantId)) ?? "",
          name: i.name,
          price: i.price,
          veg: i.veg,
          imageUrl: documentImageUrl(i),
        })),
      }),
    );
    });
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    if (e instanceof Error && e.message === "INVALID_CUSTOMER_LOCATION") return res.status(400).json(fail("INVALID_LOCATION", "Provide valid customer latitude and longitude."));
    res.status(500).json(fail("SEARCH_UNAVAILABLE", e instanceof Error ? e.message : "Search failed"));
  }
});

// Dishes scoped to a food subcategory. Feed it the subcategory's keyword list
// (e.g. "biryani rice mandi dum") and it returns the real, available dishes
// that match those keywords by name/description OR belong to a restaurant
// whose name/cuisines match — i.e. the "Food + Biryani" query the app's
// subcategory grid needs, driven entirely from database data.
catalogRouter.get("/dishes", async (req, res) => {
  try {
    const raw = String(req.query.q ?? "").trim();
    if (!raw) return res.json(ok({ items: [] }));
    const terms = raw.split(/\s+/).filter(Boolean);
    const regex = new RegExp(terms.map(escapeRegex).join("|"), "i");
    const customerLocation = customerLocationFromQuery(req.query as Record<string, unknown>);
    return await withCustomerLocationScope("FOOD", customerLocation, async () => {

    const scope = customerBranchScopeFilter();
    const [restaurants, items] = await Promise.all([
      Restaurant.aggregate([
        { $match: { ...aggregationScopeFilter(scope), status: "ACTIVE", $or: [{ name: regex }, { cuisines: regex }] } },
        { $project: RESTAURANT_CARD_FIELDS },
        { $limit: 24 },
      ]).option({ maxTimeMS: 8000 }),
      FoodItem.find({ ...scope, $or: [{ name: regex }, { description: regex }], available: true })
        .select("_id restaurantId categoryKey name description price discountPercent veg rating ratingCount bestseller available variants addonGroups imageUrl")
        .sort({ bestseller: -1, rating: -1 }).limit(80).lean(),
    ]);

    const liveRestaurants = await withLiveRestaurantRatings(restaurants as any[]);
    const names = new Map<string, string>();
    const restaurantIds = [...new Set([...restaurants.map((r: any) => String(r._id)), ...items.map((i: any) => String(i.restaurantId))])];
    if (restaurantIds.length) {
      const owners = await Restaurant.find({ _id: { $in: restaurantIds } }, { name: 1 }).lean();
      owners.forEach((o: any) => names.set(String(o._id), o.name));
    }

    const matchingRestaurantIds = new Set(liveRestaurants.filter((r: any) => {
      const dto = toRestaurantDTO(r, customerLocation);
      const radius = validServiceRadiusKm(r.serviceRadiusKm);
      return radius !== null && dto.distanceKm !== null && dto.distanceKm <= radius;
    }).map((r: any) => String(r._id)));
    const dishes = items
      .filter((i: any) => matchingRestaurantIds.has(String(i.restaurantId)) || regex.test(i.name))
      .slice(0, 48)
      .map((i: any) => ({
        id: String(i._id),
        restaurantId: String(i.restaurantId),
        restaurantName: names.get(String(i.restaurantId)) ?? "",
        categoryId: i.categoryKey,
        name: i.name,
        description: i.description,
        imageUrl: documentImageUrl(i),
        price: i.price,
        discountPercent: i.discountPercent || 0,
        veg: i.veg,
        bestseller: i.bestseller,
        rating: i.rating || null,
      }));

    res.json(ok({ items: dishes }));
    }, allowAdminCatalogWithoutLocation(req));
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("DISHES_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load dishes"));
  }
});

catalogRouter.get("/coupons", async (req, res) => {
  try {
    const serviceFilter = String(req.query.service ?? "").trim();
    let scope: { tenantId: string; branchId: { $in: string[] } };
    try {
      scope = customerBranchScopeFilter();
    } catch (error) {
      // Authenticated customers may already have a branch assignment even
      // when the request did not include a GPS proof header.
      const user: any = (req as any).user;
      if (user?.tenantId && user?.branchId) {
        scope = { tenantId: String(user.tenantId), branchId: { $in: [String(user.branchId)] } };
      } else {
        const location = customerLocationFromQuery(req.query as Record<string, unknown>);
        if (!location) throw error;
        const resolved = await resolveNearestCustomerBranch("FOOD", location);
        if (!resolved) throw new CustomerLocationError("SERVICE_UNAVAILABLE", "This service is not available at your delivery location.");
        scope = { tenantId: String(resolved.tenant.tenantId), branchId: { $in: [String(resolved.branch._id)] } };
      }
    }
    const filter: Record<string, unknown> = {
      $or: [scope, { tenantId: null, branchId: null }],
      active: true,
    };
    if (serviceFilter) filter.service = serviceFilter;
    const now = new Date();
    filter.$and = [
      { $or: [{ startsAt: null }, { startsAt: { $exists: false } }, { startsAt: { $lte: now } }] },
      { $or: [{ endsAt: null }, { endsAt: { $exists: false } }, { endsAt: { $gt: now } }] },
    ];
    const rows = await Coupon.find(filter).lean();
    const restaurantIds = [...new Set(rows.flatMap((c: any) => (c.targetRestaurantIds ?? []).map(String)))];
    const foodItemIds = [...new Set(rows.flatMap((c: any) => [...(c.targetFoodItemIds ?? []), ...(c.giftFoodItemIds ?? [])].map(String)))];
    const productIds = [...new Set(rows.flatMap((c: any) => [...(c.targetProductIds ?? []), ...(c.giftProductIds ?? [])].map(String)))];
    const scopedBranchIds = scope.branchId.$in.filter((id) => Types.ObjectId.isValid(String(id))).map((id) => new Types.ObjectId(String(id)));
    const explicitTenantFilter = { $or: [
      { tenantId: scope.tenantId, branchId: { $in: scopedBranchIds } },
      { tenantId: scope.tenantId, branchId: null },
      { tenantId: null, branchId: null },
    ] };
    // This route can resolve a public GPS branch locally without replacing
    // the request's AsyncLocalStorage context. Use explicit collection
    // predicates for the enrichment lookups so the resolved tenant/branch is
    // still enforced without the legacy public guard masking scoped records.
    const toObjectIds = (ids: string[]) => ids.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
    const foodItems = foodItemIds.length ? await FoodItem.collection.find({ ...explicitTenantFilter, _id: { $in: toObjectIds(foodItemIds) } }, { projection: { restaurantId: 1, name: 1, price: 1, veg: 1, imageUrl: 1 } }).toArray() : [];
    const products = productIds.length ? await Product.collection.find({ ...explicitTenantFilter, _id: { $in: toObjectIds(productIds) } }, { projection: { name: 1, service: 1, price: 1, imageUrl: 1 } }).toArray() : [];
    const foodRestaurantIds = foodItems.map((f: any) => String(f.restaurantId));
    const restaurants = [...new Set([...restaurantIds, ...foodRestaurantIds])].length
      ? await Restaurant.collection.find({ ...explicitTenantFilter, _id: { $in: toObjectIds([...new Set([...restaurantIds, ...foodRestaurantIds])]) } }, { projection: { name: 1 } }).toArray()
      : [];
    const restaurantNames = new Map(restaurants.map((r: any) => [String(r._id), r.name]));
    const foodItemNames = new Map(foodItems.map((f: any) => [String(f._id), f.name]));
    const foodItemsById = new Map(foodItems.map((f: any) => [String(f._id), f]));
    const productNames = new Map(products.map((p: any) => [String(p._id), p.name]));
    res.json(
      ok({
        coupons: rows.map((c: any) => ({
          code: c.code,
          title: c.title,
          description: c.description,
          service: c.service || "Food",
          type: c.type,
          value: c.value,
          minOrder: c.minOrder,
          startsAt: c.startsAt ?? null,
          endsAt: c.endsAt ?? null,
          maxDiscount: c.maxDiscount ?? null,
          firstOrderOnly: Boolean(c.firstOrderOnly),
          maxDistanceKm: c.maxDistanceKm ?? null,
          targetRestaurantIds: (c.targetRestaurantIds ?? []).map(String),
          targetRestaurantNames: (c.targetRestaurantIds ?? []).map((id: unknown) => restaurantNames.get(String(id))).filter(Boolean),
          targetFoodItemIds: (c.targetFoodItemIds ?? []).map(String),
          targetFoodItemNames: (c.targetFoodItemIds ?? []).map((id: unknown) => foodItemNames.get(String(id))).filter(Boolean),
          targetFoodItems: (c.targetFoodItemIds ?? [])
            .map((id: unknown) => foodItemsById.get(String(id)))
            .filter(Boolean)
            .map((f: any) => ({
              id: String(f._id),
              restaurantId: String(f.restaurantId),
              restaurantName: restaurantNames.get(String(f.restaurantId)) ?? "",
              name: f.name,
              price: f.price,
              veg: f.veg,
              imageUrl: documentImageUrl(f),
            })),
          targetProductIds: (c.targetProductIds ?? []).map(String),
          targetProductNames: (c.targetProductIds ?? []).map((id: unknown) => productNames.get(String(id))).filter(Boolean),
          triggerCategoryKeys: c.triggerCategoryKeys ?? [],
          giftFoodItemIds: (c.giftFoodItemIds ?? []).map(String),
          giftProductIds: (c.giftProductIds ?? []).map(String),
          giftLabel: c.giftLabel ?? "",
          giftQuantity: c.giftQuantity ?? 1,
          giftCategoryKey: c.giftCategoryKey ?? "",
          showOnHome: c.showOnHome !== false,
        })),
      }),
    );
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("COUPONS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load coupons"));
  }
});

const BANNER_SERVICES = ["FOOD", "GROCERY", "VEGETABLES", "MART", "MEDICINE", "BIKE_TAXI", "PARCEL"] as const;

// Read-only, public: the home-screen promo carousel for one service tab
// (admin-managed — see admin.ts's /banners). Requires ?service=FOOD etc.
// Exhausted first-N product offers are filtered out so they leave the carousel.
catalogRouter.get("/banners", async (req, res) => {
  try {
    const service = String(req.query.service ?? "").trim().toUpperCase();
    if (!BANNER_SERVICES.includes(service as (typeof BANNER_SERVICES)[number])) {
      return res.status(400).json(fail("INVALID_SERVICE", "Pass a valid service query (e.g. ?service=FOOD)."));
    }
    const rows = await Banner.find({ ...customerBranchOrTenantScopeFilter(), active: true, service }).sort({ sortOrder: 1, createdAt: 1 }).lean();
    const banners = rows
      .filter((b: any) => (b.linkType === "PRODUCTS" || b.dealType === "FOOD_GIFT_TIERS" ? isBannerOfferOpen(b) : true))
      .map((b: any) => {
        const deal = {
          dealType: b.dealType ?? "NONE",
          dealValue: Number(b.dealValue ?? 0),
          buyQty: Number(b.buyQty ?? 1),
          getQty: Number(b.getQty ?? 1),
        };
        const giftLabel = b.dealType === "FOOD_GIFT_TIERS"
          ? [...(b.giftTiers ?? [])].sort((a: any, z: any) => Number(a.minimumOrder) - Number(z.minimumOrder)).map((tier: any) => `${Number(tier.minimumOrder)}+: ${Number(tier.bottleSizeMl) === 1000 ? "1 L" : `${Number(tier.bottleSizeMl)} ml`} free`).join(" · ")
          : null;
        return {
          id: String(b._id),
          service: b.service,
          imageUrl: b.imageUrl,
          title: b.title,
          subtitle: b.subtitle,
          linkType: b.linkType,
          linkTargetId: b.linkTargetId,
          giftRestaurantIds: (b.giftRestaurantIds?.length ? b.giftRestaurantIds : (b.giftTiers ?? []).flatMap((tier: any) => (tier.gifts ?? []).map((gift: any) => gift.restaurantId))).map(String),
          productCount: Array.isArray(b.productIds) ? b.productIds.length : 0,
          ...deal,
          dealLabel: giftLabel || bannerDealLabel(deal),
          maxCustomers: Number(b.maxCustomers ?? 0),
          remainingCustomers: remainingClaims(b),
          endsAt: b.endsAt ? new Date(b.endsAt).toISOString() : null,
        };
      });
    res.json(ok({ banners }));
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("BANNERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load banners"));
  }
});

// Curated product list for a PRODUCTS banner. Returns soldOut when the
// first-N customer limit (or end date) has been reached.
catalogRouter.get("/banners/:id", async (req, res) => {
  try {
    const banner: any = await Banner.findOne({ ...customerBranchOrTenantScopeFilter(), _id: req.params.id }).lean();
    if (!banner || !banner.active) {
      return res.status(404).json(fail("BANNER_NOT_FOUND", "This offer is no longer available."));
    }
    const open = banner.linkType === "PRODUCTS" || banner.dealType === "FOOD_GIFT_TIERS" ? isBannerOfferOpen(banner) : true;
    const products = banner.linkType === "PRODUCTS" && open ? await loadBannerOfferItems(banner) : [];

    res.json(
      ok({
        banner: {
          id: String(banner._id),
          service: banner.service,
          imageUrl: banner.imageUrl,
          title: banner.title,
          subtitle: banner.subtitle,
          linkType: banner.linkType,
          linkTargetId: banner.linkTargetId,
          giftRestaurantIds: (banner.giftRestaurantIds?.length ? banner.giftRestaurantIds : (banner.giftTiers ?? []).flatMap((tier: any) => (tier.gifts ?? []).map((gift: any) => gift.restaurantId))).map(String),
          dealType: banner.dealType ?? "NONE",
          dealValue: Number(banner.dealValue ?? 0),
          buyQty: Number(banner.buyQty ?? 1),
          getQty: Number(banner.getQty ?? 1),
          dealLabel: bannerDealLabel({
            dealType: banner.dealType ?? "NONE",
            dealValue: Number(banner.dealValue ?? 0),
            buyQty: Number(banner.buyQty ?? 1),
            getQty: Number(banner.getQty ?? 1),
          }),
          maxCustomers: Number(banner.maxCustomers ?? 0),
          claimsCount: Number(banner.claimsCount ?? 0),
          remainingCustomers: remainingClaims(banner),
          endsAt: banner.endsAt ? new Date(banner.endsAt).toISOString() : null,
          soldOut: banner.linkType === "PRODUCTS" && !open,
        },
        products,
      }),
    );
  } catch (e) {
    if (e instanceof CustomerLocationError) return res.status(e.code === "LOCATION_REQUIRED" ? 400 : 409).json(fail(e.code, e.message));
    res.status(500).json(fail("BANNER_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load this offer"));
  }
});

// Read-only, public: so the app can show the customer the fees/discount
// rule that will actually be charged (admin-controlled — see
// admin.ts's /pricing-settings) instead of a value baked into the client.
catalogRouter.get("/pricing-settings", async (_req, res) => {
  try {
    const settings = await getPricingSettings();
    res.json(ok({ pricing: settings }));
  } catch (e) {
    res.status(500).json(fail("PRICING_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load pricing"));
  }
});

export { toRestaurantDTO, toFoodItemDTO };
