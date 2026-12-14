import { Router } from "express";
import { FoodItem, Order, Restaurant, VendorSettlement } from "../models.js";
import { requireRole, canVendor, hasVendorPermission, type AuthedRequest } from "../lib/auth.js";
import { ok, fail } from "../lib/http.js";
import { toFoodItemDTO, toRestaurantDTO } from "./catalog.js";
import { createFoodItem, updateFoodItem, MenuItemError } from "../lib/menuItems.js";
import { computeVendorStats } from "../lib/vendorStats.js";
import { getPricingSettings } from "../lib/pricingSettings.js";
import { financialsForVendorOrders, settlementPeriod, type SettlementFrequency } from "../lib/vendorSettlement.js";

export const vendorRouter = Router();
vendorRouter.use(requireRole(canVendor, "Vendor access required"));

/**
 * A vendor login is scoped to its restaurant either by being the legacy
 * "owner" (Restaurant.ownerUserId) or, for anyone admin created afterwards
 * (managers, staff), by User.vendorId — never by a restaurant id taken from
 * the request. A vendor cannot act on another vendor's store just by
 * guessing/supplying its id.
 */
async function ownedRestaurant(user: { _id: unknown; vendorId?: unknown }) {
  if (user.vendorId) {
    const byVendorId = await Restaurant.findById(user.vendorId);
    if (byVendorId) return byVendorId;
  }
  return Restaurant.findOne({ ownerUserId: user._id });
}

function requireVendorPermission(permission: string, message: string) {
  return (req: AuthedRequest, res: any, next: any) => {
    if (!hasVendorPermission(req.user!, permission)) {
      return res.status(403).json(fail("FORBIDDEN", message));
    }
    next();
  };
}

vendorRouter.get("/restaurant", async (req: AuthedRequest, res) => {
  try {
    const restaurant = await ownedRestaurant(req.user!);
    res.json(ok({ restaurant: restaurant ? toRestaurantDTO(restaurant.toObject()) : null }));
  } catch (e) {
    res.status(500).json(fail("RESTAURANT_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load your restaurant"));
  }
});

vendorRouter.patch("/restaurant", requireVendorPermission("CAN_MANAGE_PRODUCTS", "You don't have permission to change store settings."), async (req: AuthedRequest, res) => {
  try {
    const restaurant = await ownedRestaurant(req.user!);
    if (!restaurant) return res.status(404).json(fail("NOT_ASSIGNED", "No restaurant is linked to your account yet. Ask an admin to assign one."));

    const body = req.body ?? {};
    if (typeof body.isOpen === "boolean") restaurant.isOpen = body.isOpen;
    if (body.area !== undefined) restaurant.area = String(body.area);
    if (body.deliveryTimeMin !== undefined) {
      const v = Number(body.deliveryTimeMin);
      if (!Number.isFinite(v) || v < 0) return res.status(400).json(fail("INVALID_DELIVERY_TIME", "Delivery time must be a non-negative number."));
      restaurant.deliveryTimeMin = v;
    }
    if (body.deliveryTimeMax !== undefined) {
      const v = Number(body.deliveryTimeMax);
      if (!Number.isFinite(v) || v < 0) return res.status(400).json(fail("INVALID_DELIVERY_TIME", "Delivery time must be a non-negative number."));
      restaurant.deliveryTimeMax = v;
    }

    await restaurant.save();
    res.json(ok({ restaurant: toRestaurantDTO(restaurant.toObject()) }, "Restaurant updated"));
  } catch (e) {
    res.status(500).json(fail("RESTAURANT_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update restaurant"));
  }
});

vendorRouter.get("/menu", async (req: AuthedRequest, res) => {
  try {
    const restaurant = await ownedRestaurant(req.user!);
    if (!restaurant) return res.json(ok({ items: [] }));
    const items = await FoodItem.find({ restaurantId: restaurant._id }).sort({ name: 1 }).lean();
    res.json(ok({ items: items.map(toFoodItemDTO) }));
  } catch (e) {
    res.status(500).json(fail("MENU_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load your menu"));
  }
});

vendorRouter.post("/menu", requireVendorPermission("CAN_MANAGE_PRODUCTS", "You don't have permission to add menu items."), async (req: AuthedRequest, res) => {
  try {
    const restaurant = await ownedRestaurant(req.user!);
    if (!restaurant) return res.status(404).json(fail("NOT_ASSIGNED", "No restaurant is linked to your account yet. Ask an admin to assign one."));

    const item = await createFoodItem(restaurant, req.body);
    res.json(ok({ item: toFoodItemDTO(item.toObject()) }, "Menu item created"));
  } catch (e) {
    if (e instanceof MenuItemError) return res.status(e.status).json(fail(e.code, e.message));
    res.status(500).json(fail("MENU_ITEM_CREATE_FAILED", e instanceof Error ? e.message : "Could not create menu item"));
  }
});

vendorRouter.patch("/menu/:id", async (req: AuthedRequest, res) => {
  try {
    const restaurant = await ownedRestaurant(req.user!);
    if (!restaurant) return res.status(404).json(fail("NOT_ASSIGNED", "No restaurant is linked to your account yet."));

    // Ownership check happens on the query itself, not after fetching by id
    // alone — a vendor cannot patch another store's item by id-guessing.
    const item = await FoodItem.findOne({ _id: req.params.id, restaurantId: restaurant._id });
    if (!item) return res.status(404).json(fail("ITEM_NOT_FOUND", "Menu item not found"));

    const body = req.body ?? {};
    const touchesPrice = body.price !== undefined;
    const touchesStock = typeof body.available === "boolean";
    const touchesDetails = body.name !== undefined || body.description !== undefined || typeof body.veg === "boolean";
    if (touchesPrice && !hasVendorPermission(req.user!, "CAN_MANAGE_PRICES")) {
      return res.status(403).json(fail("FORBIDDEN", "You don't have permission to change prices."));
    }
    if (touchesStock && !hasVendorPermission(req.user!, "CAN_MANAGE_STOCK")) {
      return res.status(403).json(fail("FORBIDDEN", "You don't have permission to change stock/availability."));
    }
    if (touchesDetails && !hasVendorPermission(req.user!, "CAN_MANAGE_PRODUCTS")) {
      return res.status(403).json(fail("FORBIDDEN", "You don't have permission to edit menu items."));
    }

    const updated = await updateFoodItem(item, body);
    res.json(ok({ item: toFoodItemDTO(updated.toObject()) }, "Menu item updated"));
  } catch (e) {
    if (e instanceof MenuItemError) return res.status(e.status).json(fail(e.code, e.message));
    res.status(500).json(fail("MENU_ITEM_UPDATE_FAILED", e instanceof Error ? e.message : "Could not update menu item"));
  }
});

vendorRouter.delete("/menu/:id", requireVendorPermission("CAN_MANAGE_PRODUCTS", "You don't have permission to remove menu items."), async (req: AuthedRequest, res) => {
  try {
    const restaurant = await ownedRestaurant(req.user!);
    if (!restaurant) return res.status(404).json(fail("NOT_ASSIGNED", "No restaurant is linked to your account yet."));

    const item = await FoodItem.findOneAndDelete({ _id: req.params.id, restaurantId: restaurant._id });
    if (!item) return res.status(404).json(fail("ITEM_NOT_FOUND", "Menu item not found"));

    res.json(ok({ deleted: true }, "Menu item removed"));
  } catch (e) {
    res.status(500).json(fail("MENU_ITEM_DELETE_FAILED", e instanceof Error ? e.message : "Could not remove this menu item"));
  }
});

vendorRouter.get("/dashboard", async (req: AuthedRequest, res) => {
  try {
    const restaurant = await ownedRestaurant(req.user!);
    if (!restaurant) return res.status(404).json(fail("NOT_ASSIGNED", "No restaurant is linked to your account yet. Ask an admin to assign one."));

    const commissionFallback = restaurant.commissionPercent ?? (await getPricingSettings()).vendorCommissionPercent;
    const [stats, menuCount] = await Promise.all([
      computeVendorStats(restaurant._id, new Date(), commissionFallback),
      FoodItem.countDocuments({ restaurantId: restaurant._id }),
    ]);

    const cuisines = (restaurant.cuisines ?? []) as string[];

    res.json(ok({
      vendor: {
        id: String(restaurant._id),
        name: req.user!.name ?? "Vendor",
        role: req.user!.role ?? "VENDOR_OWNER",
        businessName: restaurant.name,
        category: cuisines[0] ?? restaurant.businessType ?? "",
        location: restaurant.area ?? "",
        imageUrl: restaurant.imageUrl ?? null,
        isAcceptingOrders: restaurant.isOpen ?? true,
        settlementFrequency: restaurant.settlementFrequency ?? "WEEKLY",
        commissionPercent: restaurant.commissionPercent ?? (await getPricingSettings()).vendorCommissionPercent,
      },
      stats: {
        // Backward-compatible flat keys (home screen + orders reuse these).
        todayOrders: stats.today.orders,
        todayRevenue: stats.today.revenue,
        pendingOrders: stats.lifetime.pending,
        completedOrders: stats.today.completed,
        newOrders: stats.lifetime.pending,
        // Structured windows + series for Dashboard and Analytics.
        today: stats.today,
        month: stats.month,
        lifetime: stats.lifetime,
        series: stats.series,
        topItems: stats.topItems,
      },
      quickActions: {
        menuCount,
      },
    }, "Dashboard loaded"));
  } catch (e) {
    res.status(500).json(fail("DASHBOARD_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load dashboard"));
  }
});

vendorRouter.get("/settlements", requireVendorPermission("CAN_VIEW_REPORTS", "You don't have permission to view vendor settlements."), async (req: AuthedRequest, res) => {
  try {
    const restaurant = await ownedRestaurant(req.user!);
    if (!restaurant) return res.status(404).json(fail("NOT_ASSIGNED", "No restaurant is linked to your account yet."));
    const pricing = await getPricingSettings();
    const [orders, payouts] = await Promise.all([
      Order.find({ restaurantId: restaurant._id, status: "DELIVERED" }).sort({ updatedAt: -1 }).limit(5000).lean(),
      VendorSettlement.find({ vendorId: restaurant._id }).sort({ paidAt: -1 }).limit(500).lean(),
    ]);
    const financials = await financialsForVendorOrders(orders, restaurant.commissionPercent ?? pricing.vendorCommissionPercent);
    const group = (frequency: SettlementFrequency) => {
      const rows = new Map<string, any>();
      for (const order of financials) {
        const period = settlementPeriod(new Date(order.deliveredAt), frequency);
        const row = rows.get(period.key) ?? { key: period.key, start: period.start.toISOString(), end: period.end.toISOString(), orders: 0, merchandiseValue: 0, discounts: 0, commission: 0, payable: 0, paid: 0, pending: 0 };
        row.orders += 1; row.merchandiseValue += order.merchandiseValue; row.discounts += order.discounts; row.commission += order.commission; row.payable += order.payable; row.paid += order.paid; row.pending += order.pending;
        rows.set(period.key, row);
      }
      return [...rows.values()].sort((a, b) => b.start.localeCompare(a.start));
    };
    res.json(ok({
      frequency: (restaurant.settlementFrequency ?? "WEEKLY") as SettlementFrequency,
      commissionPercent: restaurant.commissionPercent ?? pricing.vendorCommissionPercent,
      orders: financials,
      daily: group("DAILY"),
      weekly: group("WEEKLY"),
      payouts: payouts.map((payout: any) => ({ id: String(payout._id), frequency: payout.frequency, periodKey: payout.periodKey, amount: payout.payoutAmount, paymentMethod: payout.paymentMethod, paymentReference: payout.paymentReference, notes: payout.notes, paidAt: payout.paidAt, orders: payout.orderAllocations?.length ?? 0 })),
      totals: financials.reduce((totals, row) => ({ merchandiseValue: totals.merchandiseValue + row.merchandiseValue, discounts: totals.discounts + row.discounts, commission: totals.commission + row.commission, payable: totals.payable + row.payable, paid: totals.paid + row.paid, pending: totals.pending + row.pending }), { merchandiseValue: 0, discounts: 0, commission: 0, payable: 0, paid: 0, pending: 0 }),
    }));
  } catch (error) {
    res.status(500).json(fail("SETTLEMENTS_UNAVAILABLE", error instanceof Error ? error.message : "Unable to load settlements"));
  }
});
