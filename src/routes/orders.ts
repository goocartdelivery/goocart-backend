import { Router } from "express";
import { AuditLog, Banner, Branch, FoodItem, Order, Restaurant, SubscriptionPlan, Tenant, User, nextSequence } from "../models.js";
import { calculateBill, type CouponRule } from "../lib/pricing.js";
import { assertCouponEligible, loadActiveCoupon, resolveFoodGiftLines, toCouponRule, CouponError } from "../lib/coupons.js";
import { getPricingSnapshotForVendor } from "../lib/pricingSettings.js";
import { getPricingSettings } from "../lib/pricingSettings.js";
import { canTransition, generateOrderNumber, generateOtp, TERMINAL_STATUSES, type OrderStatus } from "../lib/orderState.js";
import { canAdmin, canPartner, canTelecaller, canVendor, hasVendorPermission, requireAuth, type AuthedRequest } from "../lib/auth.js";
import { ok, fail } from "../lib/http.js";
import { claimDelivery, broadcastDeliveryOffer, notifyNearbyPartnersOrderAccepted, unassignPartner, clearOrderTimers } from "../lib/delivery.js";
import { emitOrderUpdate, emitToPartner } from "../lib/realtime.js";
import { notifyUser, notifyUsers } from "../lib/push.js";
import { getAutomationSettings } from "../lib/automationSettings.js";
import { applyBannerDeal, isBannerOfferOpen, loadBannerForCheckout, recordBannerClaim } from "../lib/bannerOffers.js";
import { estimateDeliveryWindow, haversineKm, isValidCoordinate, ORDER_PREPARATION_MINUTES, parseCoordinate } from "../lib/geo.js";
import { getPartnerRatingSummary } from "../lib/ratings.js";
import { financialsForVendorOrders } from "../lib/vendorSettlement.js";
import { refundRazorpayPayment, completeRazorpayIntent, createRazorpayPaymentIntent, findRazorpayIntent, RazorpayError, verifyRazorpayPayment } from "../lib/razorpay.js";
import { refreshPartnerBusy } from "../lib/partnerCapacity.js";
import { OperationError } from "../lib/operations.js";
import { holdReward, rewardAvailable } from "../lib/rewardPool.js";
import { giftProgress } from "../lib/gifts.js";
import { termExpired } from "../lib/subscription.js";
import { isBranchOpen } from "../lib/branchSchedule.js";
import { currentTenantScope } from "../lib/tenantContext.js";
import { evaluateBranchCoverage, getMatchingZonePriority, isCoordinates, normalizeServiceKey, validServiceRadiusKm } from "../lib/serviceability.js";

export const ordersRouter = Router();
const canTenantAdmin = (user: { role: string }) => user.role === "FRANCHISE_ADMIN" || user.role === "BRANCH_ADMIN";

const VALID_PAYMENT = ["UPI", "GPAY", "PHONEPE", "PAYTM", "CARD", "NETBANKING", "WALLET", "COD"];

type CheckoutBranchResolution = { tenantId: string | null; branchId: unknown | null; error?: { status: number; code: string; message: string } };

async function resolveFoodCheckoutBranch(restaurant: any, deliveryAddress: unknown): Promise<CheckoutBranchResolution> {
  const tenantId = String(restaurant.tenantId ?? "").trim().toLowerCase();
  if (!tenantId) return { tenantId: null, branchId: null, error: { status: 409, code: "FRANCHISE_REQUIRED", message: "This restaurant is not assigned to an active franchise branch." } };

  const error = (status: number, code: string, message: string): CheckoutBranchResolution => ({ tenantId, branchId: null, error: { status, code, message } });
  const tenant: any = await Tenant.findOne({ tenantId, status: "ACTIVE" }).lean();
  if (!tenant) return error(409, "FRANCHISE_UNAVAILABLE", "This franchise is not accepting orders right now.");
  const service = "FOOD";
  if (!(tenant.services ?? []).some((value: unknown) => normalizeServiceKey(value) === service)) return error(409, "SERVICE_UNAVAILABLE", "Food ordering is not enabled for this franchise.");
  if (tenant.subscriptionStatus && !["ACTIVE", "TRIAL"].includes(tenant.subscriptionStatus)) return error(409, "SUBSCRIPTION_INACTIVE", "This franchise subscription is not active.");
  if (termExpired(tenant)) return error(409, "SUBSCRIPTION_EXPIRED", "This franchise subscription has expired.");
  if (tenant.planId) {
    const plan: any = await SubscriptionPlan.findById(tenant.planId).lean();
    if (!plan?.active || !(plan.services ?? []).some((value: unknown) => normalizeServiceKey(value) === service)) return error(409, "PLAN_SERVICE_UNAVAILABLE", "Food ordering is not included in this franchise plan.");
  }

  const address = deliveryAddress && typeof deliveryAddress === "object" ? deliveryAddress as Record<string, unknown> : {};
  const rawPincode = address.pincode ?? address.postalCode ?? address.postal_code ?? address.zip;
  const pincode = String(rawPincode ?? "").replace(/\s/g, "");
  if (rawPincode !== undefined && pincode && !/^\d{6}$/.test(pincode)) return error(400, "INVALID_PINCODE", "Enter a valid six-digit delivery pincode.");
  const rawLat = address.latitude;
  const rawLng = address.longitude;
  const hasAnyCoordinate = rawLat !== undefined && rawLat !== null && rawLat !== "" || rawLng !== undefined && rawLng !== null && rawLng !== "";
  const hasCoordinates = rawLat !== undefined && rawLat !== null && rawLng !== undefined && rawLng !== null && rawLat !== "" && rawLng !== "";
  if (hasAnyCoordinate && !hasCoordinates) return error(400, "INVALID_LOCATION", "Enter both delivery coordinates.");
  const customerLocation = hasCoordinates ? { latitude: Number(rawLat), longitude: Number(rawLng) } : undefined;
  if (hasCoordinates && !isCoordinates(customerLocation)) return error(400, "INVALID_LOCATION", "Enter valid delivery coordinates.");
  if (!customerLocation) return error(400, "DELIVERY_LOCATION_REQUIRED", "A valid map location is required to place this order.");
  if (!restaurant.branchId) return error(409, "RESTAURANT_BRANCH_REQUIRED", "This restaurant is not assigned to a service branch yet.");

  const branches: any[] = await Branch.find({
    tenantId,
    status: "ACTIVE",
    ...(restaurant.branchId ? { _id: restaurant.branchId } : {}),
  }, { tenantId: 1, name: 1, city: 1, location: 1, config: 1, schedule: 1 }).lean();
  const allowed = currentTenantScope()?.branchIds ?? [];
  const eligible = branches.filter(b => (!allowed.length || allowed.includes(String(b._id))) && isBranchOpen(b.schedule,service)).map((branch) => ({
    branch,
    coverage: evaluateBranchCoverage({ branchLocation: branch.location, serviceability: branch.config?.serviceability, service, ...(customerLocation ? { customerLocation } : {}), pincode }),
  })).filter((candidate) => candidate.coverage.available).map((candidate) => ({
    ...candidate,
    priority: getMatchingZonePriority({ serviceability: candidate.branch.config?.serviceability, service, branchLocation: candidate.branch.location, ...(customerLocation ? { customerLocation } : {}), pincode }),
  }));
  eligible.sort((a, b) => b.priority - a.priority
    || (a.coverage.distanceKm ?? Number.MAX_SAFE_INTEGER) - (b.coverage.distanceKm ?? Number.MAX_SAFE_INTEGER)
    || String(a.branch._id).localeCompare(String(b.branch._id)));
  if (!eligible.length) return error(409, "BRANCH_NOT_SERVICEABLE", "This restaurant is not available for the selected delivery area.");
  return { tenantId, branchId: eligible[0].branch._id };
}

// A vendor is not left waiting forever on the customer's behalf: no response
// within this window surfaces as an escalation to admin (spec section 43).
export const MANUAL_ACCEPTANCE_TIMEOUT_MINUTES = Number(process.env.MANUAL_ACCEPTANCE_TIMEOUT_MINUTES) || 5;

class OrderError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

async function resolveVendorAutomation(restaurant: any): Promise<{ mode: "MANUAL" | "AUTOMATIC" | "SMART_AUTOMATIC"; preparationMinutes: number; reason: string }> {
  const settings = await getAutomationSettings();
  const rawMode = restaurant.autoAcceptanceMode as "MANUAL" | "AUTOMATIC" | "SMART_AUTOMATIC" | undefined;
  const mode = (restaurant.manualOrderAcceptance === false && (!rawMode || rawMode === "MANUAL") ? "AUTOMATIC" : rawMode ?? "MANUAL") as "MANUAL" | "AUTOMATIC" | "SMART_AUTOMATIC";
  const preparationMinutes = ORDER_PREPARATION_MINUTES;

  if (mode === "AUTOMATIC") return { mode, preparationMinutes, reason: "Restaurant configured for automatic acceptance." };
  if (mode !== "SMART_AUTOMATIC" || !settings.vendor.smartAutoAcceptEnabled) return { mode: "MANUAL", preparationMinutes, reason: "Restaurant configured for manual acceptance." };

  if (!restaurant.isOpen || restaurant.status !== "ACTIVE") return { mode: "MANUAL", preparationMinutes, reason: "Restaurant is not active/open." };
  if (restaurant.temporaryBusyMode) return { mode: "MANUAL", preparationMinutes, reason: "Restaurant busy mode is on." };

  const activeCount = await Order.countDocuments({
    restaurantId: restaurant._id,
    status: { $nin: ["DELIVERED", "VENDOR_REJECTED", "CANCELLED_BY_CUSTOMER", "CANCELLED_BY_ADMIN", "AUTO_CANCELLED", "EXPIRED"] },
  });
  const maxActive = Number(restaurant.maxSimultaneousOrders ?? settings.vendor.defaultMaxSimultaneousOrders);
  const maxQueue = Number(restaurant.maximumQueue ?? settings.vendor.defaultMaximumQueue);
  if (activeCount >= Math.min(maxActive, maxQueue)) return { mode: "MANUAL", preparationMinutes, reason: "Kitchen queue is full." };

  return { mode, preparationMinutes, reason: "Kitchen is open and below configured capacity." };
}

/**
 * Re-prices every line from the database. Client-supplied prices are ignored
 * entirely, so a tampered request cannot buy a ₹340 biryani for ₹1.
 */
async function priceLines(restaurantId: string, requested: any[]) {
  if (!Array.isArray(requested) || requested.length === 0) throw new OrderError("EMPTY_CART", "Your cart is empty.");

  const lines = [];
  for (const line of requested) {
    const quantity = Math.floor(Number(line.quantity));
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      throw new OrderError("INVALID_QUANTITY", "Item quantity must be between 1 and 50.");
    }

    const item: any = await FoodItem.findById(line.foodItemId).lean().catch(() => null);
    if (!item) throw new OrderError("ITEM_NOT_FOUND", "An item in your cart no longer exists.");
    if (String(item.restaurantId) !== String(restaurantId)) {
      throw new OrderError("MULTI_VENDOR_CART", "All items must come from the same restaurant.", 409);
    }
    if (!item.available) throw new OrderError("ITEM_UNAVAILABLE", `${item.name} is currently unavailable.`, 409);

    let basePrice = item.price;
    let variant = null;
    if (line.variantId) {
      const v = (item.variants ?? []).find((x: any) => x.key === line.variantId);
      if (!v) throw new OrderError("VARIANT_NOT_FOUND", `That option for ${item.name} is no longer available.`, 409);
      basePrice = v.price;
      variant = { key: v.key, name: v.name, price: v.price };
    }

    const addons = [];
    for (const addonId of line.addonIds ?? []) {
      const found = (item.addonGroups ?? []).flatMap((g: any) => g.options ?? []).find((o: any) => o.key === addonId);
      if (!found) throw new OrderError("ADDON_NOT_FOUND", `An extra on ${item.name} is no longer available.`, 409);
      addons.push({ key: found.key, name: found.name, price: found.price });
    }

    for (const group of (item.addonGroups ?? []).filter((g: any) => g.required)) {
      const keys = (group.options ?? []).map((o: any) => o.key);
      if (!addons.some((a) => keys.includes(a.key))) {
        throw new OrderError("MISSING_REQUIRED_OPTION", `Please choose ${group.name} for ${item.name}.`);
      }
    }

    const unitPrice = basePrice + addons.reduce((s, a) => s + a.price, 0);
    lines.push({
      foodItemId: item._id,
      categoryKey: item.categoryKey ?? null,
      name: item.name,
      imageUrl: item.imageUrl,
      veg: item.veg,
      quantity,
      unitPrice,
      lineTotal: Math.round(unitPrice * quantity),
      variant,
      addons,
    });
  }
  return lines;
}

async function resolveCoupon(code: string | null | undefined, restaurantId: string, lines: any[], userId?: string | null): Promise<{ rule: CouponRule | null; giftLines: any[] }> {
  if (!code) return { rule: null, giftLines: [] };
  try {
    const doc = await loadActiveCoupon(code);
    const cartLines = lines.filter((line) => !line.isFreeGift).map((line) => ({
      id: String(line.foodItemId),
      categoryKey: line.categoryKey ?? null,
      lineTotal: Number(line.lineTotal || 0),
      restaurantId,
    }));
    const subtotal = cartLines.reduce((sum, line) => sum + line.lineTotal, 0);
    const { eligibleSubtotal } = await assertCouponEligible(doc, {
      service: "Food",
      userId,
      subtotal,
      restaurantId,
      lines: cartLines,
    });
    if (doc.type === "FREE_ITEM") {
      const giftLines = await resolveFoodGiftLines(doc, restaurantId);
      return { rule: null, giftLines };
    }
    if (doc.type === "FIXED_FARE") {
      throw new CouponError("COUPON_NOT_APPLICABLE", "This offer is for rides, not food orders.");
    }
    return { rule: toCouponRule(doc, eligibleSubtotal), giftLines: [] };
  } catch (error) {
    if (error instanceof CouponError) throw new OrderError(error.code, error.message, error.status);
    throw error;
  }
}

/** Every vendor login tied to a restaurant: the owner plus any staff. */
async function vendorRecipients(restaurantId: unknown): Promise<any[]> {
  const restaurant: any = await Restaurant.findById(restaurantId, { ownerUserId: 1 }).lean();
  const staff = await User.find({ vendorId: restaurantId }, { _id: 1, role: 1, vendorPermissions: 1 }).lean();
  if (restaurant?.ownerUserId && !staff.some((s: any) => String(s._id) === String(restaurant.ownerUserId))) {
    const owner = await User.findById(restaurant.ownerUserId, { _id: 1, role: 1, vendorPermissions: 1 }).lean();
    if (owner) staff.push(owner as any);
  }
  return staff;
}

async function drinkReward(restaurantId:string,subtotal:number,customerId:unknown) {
  const campaigns=await Banner.find({service:"FOOD",dealType:"FOOD_GIFT_TIERS",active:true}).sort({createdAt:1,_id:1}).lean();
  const progress=giftProgress(campaigns.filter(isBannerOfferOpen),restaurantId,subtotal);
  const gift=progress.applied;
  if(!gift) return {...progress,line:null,available:false};
  const campaign=campaigns.find(c=>String(c._id)===String(progress.campaignId));
  if(!await rewardAvailable(campaign?.tenantId,progress.campaignId,gift.quantity,customerId)) return {...progress,applied:null,line:null,available:false};
  const item:any=gift.foodItemId?await FoodItem.findOne({_id:gift.foodItemId,restaurantId,available:true}).lean():null;
  const variant=gift.variantKey?item?.variants?.find((v:any)=>v.key===gift.variantKey):null;
  if(gift.foodItemId && (!item || (gift.variantKey && !variant) || item.addonGroups?.some((g:any)=>g.required)))
    return {...progress,applied:null,line:null,available:false};
  const size=gift.bottleSizeMl%1000===0?gift.bottleSizeMl/1000+" L":gift.bottleSizeMl+" ml";
  return {...progress,available:true,line:{
    foodItemId:item?._id??null,name:item?.name??"Free "+size+" drink",imageUrl:item?.imageUrl??null,
    veg:item?.veg??true,quantity:gift.quantity,unitPrice:0,lineTotal:0,
    variant:variant?{key:variant.key,name:variant.name,price:0}:null,addons:[],isFreeGift:true,
    campaignId:progress.campaignId
  }};
}

ordersRouter.post("/reward-preview",requireAuth,async(req:AuthedRequest,res)=>{
  try {
    const restaurant=await Restaurant.findById(req.body?.restaurantId).select("_id").lean().catch(()=>null);
    if(!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND","Restaurant unavailable."));
    if(!Array.isArray(req.body.items)||req.body.items.length>100) return res.status(400).json(fail("INVALID_CART","Check your items."));
    const lines=await priceLines(String(restaurant._id),req.body.items);
    const subtotal=lines.reduce((n,item)=>n+item.lineTotal,0);
    return res.json(ok({subtotal,...await drinkReward(String(restaurant._id),subtotal,req.user!._id)}));
  }catch(e){
    if(e instanceof OrderError) return res.status(e.status).json(fail(e.code,e.message));
    return res.status(503).json(fail("PREVIEW_UNAVAILABLE","Unable to preview rewards."));
  }
});

ordersRouter.post("/", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const proof = {
      intentId: String(req.body?.paymentIntentId ?? "").trim(),
      paymentId: String(req.body?.razorpayPaymentId ?? "").trim(),
      signature: String(req.body?.razorpaySignature ?? "").trim(),
    };
    let body = req.body ?? {};
    let paymentIntent: any = null;
    if (proof.intentId) {
      paymentIntent = await findRazorpayIntent(proof.intentId, req.user!._id, "FOOD");
      if (!paymentIntent) return res.status(404).json(fail("PAYMENT_INTENT_NOT_FOUND", "This payment attempt has expired. Please start checkout again."));
      body = paymentIntent.payload ?? {};
    }

    // Idempotency (spec section 48): a double-tapped "Place Order" or a
    // client retry after a dropped response must never create a second
    // order. If the caller sends the same key twice, the order already
    // created for it is returned as-is instead of creating another.
    const idempotencyKey = body.idempotencyKey ? String(body.idempotencyKey).slice(0, 128) : paymentIntent?.idempotencyKey ?? null;
    if (idempotencyKey) {
      const existing = await Order.findOne({ customerId: req.user!._id, idempotencyKey }).lean();
      if (existing) {
        if (paymentIntent && existing.razorpayOrderId !== paymentIntent.razorpayOrderId) return res.status(409).json(fail("PAYMENT_CONFLICT","Checkout reference belongs to an earlier order."));
        return res.json(ok({ order: toOrderDTO(existing, req.user!) }, "Order already placed"));
      }
    }

    const restaurant: any = await Restaurant.findById(body.restaurantId).lean().catch(() => null);
    if (!restaurant) return res.status(404).json(fail("RESTAURANT_NOT_FOUND", "Restaurant not found"));
    if (!restaurant.isOpen) return res.status(409).json(fail("RESTAURANT_CLOSED", `${restaurant.name} is not accepting orders right now.`));
    if (restaurant.status && restaurant.status !== "ACTIVE") {
      return res.status(409).json(fail("RESTAURANT_UNAVAILABLE", `${restaurant.name} is not accepting orders right now.`));
    }

    const paymentMethod = String(body.paymentMethod ?? "");
    if (!VALID_PAYMENT.includes(paymentMethod)) return res.status(400).json(fail("INVALID_PAYMENT_METHOD", "Choose a valid payment method."));
    if (!body.deliveryAddress) return res.status(400).json(fail("ADDRESS_REQUIRED", "A delivery address is required."));
    const checkoutBranch = await resolveFoodCheckoutBranch(restaurant, body.deliveryAddress);
    if (checkoutBranch.error) return res.status(checkoutBranch.error.status).json(fail(checkoutBranch.error.code, checkoutBranch.error.message));

    const lines = await priceLines(String(restaurant._id), body.items);
    const foodSubtotal = lines.reduce((sum: number, line: any) => sum + Number(line.lineTotal || 0), 0);
    const reward = await drinkReward(String(restaurant._id),foodSubtotal,req.user!._id);
    if (reward.line) lines.push(reward.line as any);
    const couponResult = await resolveCoupon(body.couponCode, String(restaurant._id), lines, String(req.user!._id));
    for (const gift of couponResult.giftLines) lines.push(gift);
    const coupon = couponResult.rule;
    const appliedCouponCode = coupon?.code ?? (couponResult.giftLines.length ? String(body.couponCode).trim().toUpperCase() : null);
    const pricingSnapshot = await getPricingSnapshotForVendor(String(restaurant._id));
    const pricingSettings = { ...pricingSnapshot.pricing, ...(restaurant.commissionPercent === null || restaurant.commissionPercent === undefined ? {} : { vendorCommissionPercent: restaurant.commissionPercent }) };
    pricingSnapshot.pricing = pricingSettings;
    const addressCoordinates = body.deliveryAddress && typeof body.deliveryAddress === "object"
      ? { latitude: parseCoordinate(body.deliveryAddress.latitude), longitude: parseCoordinate(body.deliveryAddress.longitude) }
      : null;
    const vendorCoordinates = { latitude: Number(restaurant.latitude), longitude: Number(restaurant.longitude) };
    const hasCoordinates = Boolean(addressCoordinates && addressCoordinates.latitude !== null && addressCoordinates.longitude !== null
      && isValidCoordinate(addressCoordinates.latitude!, addressCoordinates.longitude!)
      && isValidCoordinate(vendorCoordinates.latitude, vendorCoordinates.longitude));
    if (!hasCoordinates) return res.status(409).json(fail("VENDOR_LOCATION_REQUIRED", "The restaurant or delivery address has no valid GPS coordinates."));
    const initialDistanceKm = hasCoordinates
      ? haversineKm({ latitude: addressCoordinates!.latitude!, longitude: addressCoordinates!.longitude! }, vendorCoordinates)
      : null;
    const restaurantRadiusKm = validServiceRadiusKm(restaurant.serviceRadiusKm);
    if (restaurantRadiusKm === null || initialDistanceKm === null || initialDistanceKm > restaurantRadiusKm) {
      return res.status(409).json(fail("RESTAURANT_NOT_SERVICEABLE", "This restaurant does not deliver to the selected location."));
    }
    let bill = { ...calculateBill(lines, coupon, Number(body.tip) || 0, pricingSettings, initialDistanceKm), deliveryDistanceKm: initialDistanceKm };

    // Banner PRODUCTS deals (%, ₹ off, free delivery, buy-X-get-Y) stack after
    // coupon pricing and only apply to offered menu items on this banner.
    const checkoutBannerId = String(body.bannerId ?? "").trim();
    if (checkoutBannerId) {
      const bannerDoc = await loadBannerForCheckout(checkoutBannerId);
      if (bannerDoc) {
        const dealResult = applyBannerDeal(
          {
            dealType: bannerDoc.dealType ?? "NONE",
            dealValue: Number(bannerDoc.dealValue ?? 0),
            buyQty: Number(bannerDoc.buyQty ?? 1),
            getQty: Number(bannerDoc.getQty ?? 1),
          },
          lines.map((line: any) => ({
            productId: String(line.foodItemId),
            unitPrice: Number(line.unitPrice),
            quantity: Number(line.quantity),
            lineTotal: Number(line.lineTotal),
          })),
          (bannerDoc.productIds ?? []).map(String),
        );
        if (dealResult.discount > 0 || dealResult.freeDelivery) {
          const deliveryFee = dealResult.freeDelivery ? 0 : bill.deliveryFee;
          const couponDiscount = bill.couponDiscount + dealResult.discount;
          const taxableBase = Math.max(0, bill.itemTotal - bill.restaurantDiscount - couponDiscount);
          const taxes = Math.round(taxableBase * (pricingSettings.taxRatePercent / 100));
          const vendorCommission = Math.round(bill.itemTotal * (pricingSettings.vendorCommissionPercent / 100));
          const deliveryPartnerPayout = Math.round(deliveryFee * pricingSettings.defaultDeliveryPayoutPercent / 100);
          bill = {
            ...bill,
            couponDiscount,
            deliveryFee,
            taxes,
            vendorCommission,
            deliveryPartnerPayout,
            partnerPayoutPercent: pricingSettings.defaultDeliveryPayoutPercent,
            vendorPayable: Math.max(0, taxableBase - vendorCommission),
            platformNetRevenue: Math.round(bill.platformFee + deliveryFee + vendorCommission - deliveryPartnerPayout),
            total: Math.round(taxableBase + deliveryFee + bill.platformFee + taxes + bill.tip),
          };
        }
      }
    }

    if (paymentMethod !== "COD") {
      if (!paymentIntent) {
        const prepared = await createRazorpayPaymentIntent({
          customerId: req.user!._id,
          scope: "FOOD",
          amountRupees: bill.total,
          idempotencyKey,
          payload: body,
        });
        if (prepared.completed) {
          const priorOrder = await Order.findOne({ customerId: req.user!._id, idempotencyKey: prepared.intent.idempotencyKey }).lean();
          if (priorOrder) return res.json(ok({ order: toOrderDTO(priorOrder, req.user!) }, "Order already placed"));
          return res.status(409).json(fail("PAYMENT_ALREADY_COMPLETED", "This payment attempt is already complete. Contact support if you were charged."));
        }
        return res.json(ok({ paymentRequired: true, payment: prepared.payment }, "Continue to secure payment"));
      }
      await verifyRazorpayPayment({ intent: paymentIntent, paymentId: proof.paymentId, signature: proof.signature, expectedAmountRupees: bill.total });
    }

    const orderNumber = generateOrderNumber(await nextSequence("orderNumber"));
    const now = new Date();
    const estimatedDelivery = initialDistanceKm !== null
      ? estimateDeliveryWindow(initialDistanceKm).max
      : ORDER_PREPARATION_MINUTES;

    // Spec sections 15-18: the vendor's own setting decides whether this
    // order needs a human to press Accept, or the backend accepts it for
    // them immediately. Either way the order exists in Mongo before either
    // path runs — nothing here is simulated client-side.
    const vendorAutomation = await resolveVendorAutomation(restaurant);
    const manualAcceptanceRequired = vendorAutomation.mode === "MANUAL";
    const initialStatus: OrderStatus = manualAcceptanceRequired ? "PLACED" : "VENDOR_ACCEPTED";
    const predictedReadyAt = initialStatus === "VENDOR_ACCEPTED" ? new Date(now.getTime() + vendorAutomation.preparationMinutes * 60_000) : null;
    const dispatchAt = predictedReadyAt ? new Date(predictedReadyAt.getTime() - Math.max(1, Math.min(10, Math.round(vendorAutomation.preparationMinutes / 3))) * 60_000) : null;

    const events = [{ event: "ORDER_PLACED", actorType: "customer", actorId: req.user!._id, at: now }];
    if (manualAcceptanceRequired) {
      events.push({ event: "VENDOR_NOTIFIED", actorType: "system", actorId: null, at: now } as any);
    } else {
      events.push({ event: "ORDER_AUTO_ACCEPTED", eventType: "ORDER_ACCEPTED", oldStatus: "PLACED", newStatus: "VENDOR_ACCEPTED", actorType: "system", actorId: null, at: now, metadata: { mode: vendorAutomation.mode, reason: vendorAutomation.reason } } as any);
    }

    let order;
    try {
      const createOrder = async (session?: import("mongoose").ClientSession) => {
        const [created] = await Order.create([
        {
          orderNumber,
          configVersion: pricingSnapshot.configVersion,
          pricingSnapshot: { ...pricingSnapshot, capturedAt: new Date() },
          customerId: req.user!._id,
          customerName: req.user!.name,
          restaurantId: restaurant._id,
          ...(checkoutBranch.tenantId ? { tenantId: checkoutBranch.tenantId, branchId: checkoutBranch.branchId } : {}),
          restaurantName: restaurant.name,
          restaurantArea: restaurant.area,
          restaurantLatitude: restaurant.latitude,
          restaurantLongitude: restaurant.longitude,
          status: initialStatus,
          paymentMethod,
          paymentStatus: paymentMethod === "COD" ? "NOT_APPLICABLE" : "PAID",
          paymentProvider: paymentMethod === "COD" ? null : "RAZORPAY",
          razorpayOrderId: paymentIntent?.razorpayOrderId ?? null,
          razorpayPaymentId: paymentIntent?.razorpayPaymentId ?? null,
          couponCode: appliedCouponCode,
          instructions: Array.isArray(body.instructions) ? body.instructions : [],
          bill,
          deliveryAddress: body.deliveryAddress,
          deliveryOtp: generateOtp(),
          pickupOtp: generateOtp(),
          estimatedDeliveryMinutes: estimatedDelivery,
          liveEtaMinutes: estimatedDelivery,
          remainingDistanceKm: initialDistanceKm === null ? null : Math.round(initialDistanceKm * 10) / 10,
          averagePreparationMinutes: ORDER_PREPARATION_MINUTES,
          predictedReadyAt,
          dispatchAt,
          items: lines,
          // Only set when provided — see the schema comment on why an
          // absent key (not a null one) is what makes the sparse unique
          // index behave correctly for orders placed without one.
          ...(idempotencyKey ? { idempotencyKey } : {}),
          manualAcceptanceRequired,
          manualAcceptanceDeadlineAt: manualAcceptanceRequired ? new Date(now.getTime() + MANUAL_ACCEPTANCE_TIMEOUT_MINUTES * 60_000) : null,
          autoAccepted: !manualAcceptanceRequired,
          statusHistory: [
            { status: "PLACED", actorId: req.user!._id, actorRole: req.user!.role, at: now },
            ...(manualAcceptanceRequired ? [] : [{ status: "VENDOR_ACCEPTED", actorId: null, actorRole: "system", at: now }]),
          ],
          events: [
            { event: "ORDER_PLACED", eventType: "ORDER_CREATED", oldStatus: null, newStatus: "PLACED", actorType: "customer", actorId: req.user!._id, at: now },
            ...events.filter((event: any) => event.event !== "ORDER_PLACED"),
          ],
        },
        ], {session});
        if (session && reward.line) await holdReward(created,session);
        if (paymentIntent) await completeRazorpayIntent(paymentIntent, "Order", created._id,session);
        return created;
      };
      order = (reward.line || paymentIntent) ? await Order.db.transaction(session=>createOrder(session)) : await createOrder();
    } catch (e: any) {
      if(e instanceof OperationError && paymentIntent) await refundRazorpayPayment(paymentIntent);
      // Two requests carrying the same idempotency key raced past the
      // check above and both tried to insert — the unique index lets only
      // one through. The loser fetches and returns the winner's order
      // rather than erroring, so the client still sees a success either way.
      if (idempotencyKey && e?.code === 11000) {
        const winner = await Order.findOne({ customerId: req.user!._id, idempotencyKey }).lean();
        if (winner) return res.json(ok({ order: toOrderDTO(winner, req.user!) }, "Order already placed"));
      }
      throw e;
    }


    await AuditLog.create({
      actorId: req.user!._id,
      actorRole: req.user!.role,
      action: "order.create",
      entityType: "order",
      entityId: String(order._id),
      after: { orderNumber, total: bill.total },
    });

    // First-N FOOD banner offers: count this customer when the cart came from
    // a PRODUCTS banner and includes at least one offered menu item.
    const bannerId = String(body.bannerId ?? "").trim();
    if (bannerId) {
      try {
        await recordBannerClaim({
          bannerId,
          customerId: req.user!._id,
          orderedProductIds: lines.map((line: any) => line.foodItemId ? String(line.foodItemId) : "").filter(Boolean),
        });
      } catch {
        // Claim bookkeeping must never fail a successful order.
      }
    }

    const dto = toOrderDTO(order.toObject(), req.user!);
    emitOrderUpdate(order, manualAcceptanceRequired ? "order:new" : "order:update", { order: dto, eventType: manualAcceptanceRequired ? "ORDER_CREATED" : "ORDER_ACCEPTED" });

    void notifyUser(req.user!._id, "Order placed", `Your order ${orderNumber} has been placed.`, { type: "ORDER_PLACED", orderId: String(order._id) }, "ORDER");

    const recipients = await vendorRecipients(restaurant._id);
    if (manualAcceptanceRequired) {
      const actionable = recipients.filter((r) => hasVendorPermission(r, "CAN_ACCEPT_ORDER"));
      const viewOnly = recipients.filter((r) => !hasVendorPermission(r, "CAN_ACCEPT_ORDER"));
      void notifyUsers(actionable.map((r) => r._id), "New Order — Accept required", `${orderNumber} • Item value ₹${bill.itemTotal} • ${lines.length} items`, { type: "ORDER_NEW", orderId: String(order._id), actionable: true }, "VENDOR");
      void notifyUsers(viewOnly.map((r) => r._id), "New Order Received", `${orderNumber} • Item value ₹${bill.itemTotal}`, { type: "ORDER_NEW", orderId: String(order._id), actionable: false }, "VENDOR");
    } else {
      void notifyUsers(recipients.map((r) => r._id), "New Order Received", `${orderNumber} • Automatically Accepted`, { type: "ORDER_AUTO_ACCEPTED", orderId: String(order._id) }, "VENDOR");
      void notifyNearbyPartnersOrderAccepted(order.toObject()).catch((error) => console.error("[delivery] partner pre-alert failed", error));
    }

    res.json(ok({ order: dto }, "Order placed"));
  } catch (e) {
    if (e instanceof OrderError || e instanceof OperationError) return res.status(e.status).json(fail(e.code, e.message));
    if (e instanceof RazorpayError) return res.status(e.status).json(fail(e.code, e.message));
    res.status(500).json(fail("ORDER_FAILED", e instanceof Error ? e.message : "Could not place order"));
  }
});

ordersRouter.get("/", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const user = req.user!;
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    let filter: Record<string, unknown>;
    const vendorCommissionByRestaurant = new Map<string, number | null>();
    let platformCommissionPercent = 0;

    if (canAdmin(user) || canTenantAdmin(user)) filter = {};
    else if (canVendor(user)) {
      const [owned, pricing] = await Promise.all([
        Restaurant.find({ $or: [{ ownerUserId: user._id }, { _id: (user as any).vendorId ?? null }] }, { _id: 1, commissionPercent: 1 }).lean(),
        getPricingSettings(),
      ]);
      for (const row of owned as any[]) vendorCommissionByRestaurant.set(String(row._id), row.commissionPercent ?? null);
      platformCommissionPercent = pricing.vendorCommissionPercent;
      filter = { restaurantId: { $in: owned.map((r: any) => r._id) } };
    } else if (canPartner(user)) {
      // A partner sees jobs actually offered to them (still within the
      // active offer window) plus anything already assigned to them —
      // never every unclaimed order platform-wide.
      filter = {
        $or: [
          { partnerId: user._id },
          { partnerId: null, deliveryOfferStatus: "OFFERING", deliveryOfferedPartnerIds: user._id, deliveryOfferExpiresAt: { $gt: new Date() } },
        ],
      };
    } else filter = { customerId: user._id };

    const rows = await Order.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    res.json(ok({ orders: rows.map((r: any) => {
      const commissionFallback = canVendor(user)
        ? vendorCommissionByRestaurant.get(String(r.restaurantId)) ?? platformCommissionPercent
        : undefined;
      const dto: any = toOrderDTO(r, user, commissionFallback);
      // The query is already scoped to this vendor's own restaurant(s). Give
      // owners who predate vendorId linking the handoff code on their order too.
      if (canVendor(user)) dto.pickupOtp = r.pickupOtp ?? null;
      return dto;
    }) }));
  } catch (e) {
    res.status(500).json(fail("ORDERS_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load orders"));
  }
});

ordersRouter.get("/:id", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const order: any = await Order.findById(req.params.id).lean().catch(() => null);
    if (!order) return res.status(404).json(fail("ORDER_NOT_FOUND", "Order not found"));
    if (!(await mayView(req.user!, order))) return res.status(403).json(fail("FORBIDDEN", "This order is outside your scope"));
    let commissionFallback: number | undefined;
    if (canVendor(req.user!)) {
      const [restaurant, pricing] = await Promise.all([
        Restaurant.findById(order.restaurantId, { commissionPercent: 1 }).lean(),
        getPricingSettings(),
      ]);
      commissionFallback = (restaurant as any)?.commissionPercent ?? pricing.vendorCommissionPercent;
    }
    const dto: any = toOrderDTO(order, req.user!, commissionFallback);
    // mayView() already verified this vendor owns the restaurant, including
    // older owner accounts that have no vendorId set on their user document.
    if (canVendor(req.user!)) dto.pickupOtp = order.pickupOtp ?? null;
    // Only fetched for this single-order view (not the list endpoint above)
    // to avoid an N+1 lookup — the customer sees who's delivering and what
    // to look for, matching every other delivery app's tracking screen.
    if (dto.deliveryPartner && order.partnerId) {
      const partner: any = await User.findById(order.partnerId, { photoUrl: 1, vehicleType: 1, vehicleNumber: 1, partnerRating: 1, partnerRatingCount: 1 }).lean().catch(() => null);
      if (partner) {
        const rating = await getPartnerRatingSummary(order.partnerId);
        dto.deliveryPartner = {
          ...dto.deliveryPartner,
          photoUrl: partner.photoUrl ?? null,
          vehicleType: partner.vehicleType ?? null,
          vehicleNumber: partner.vehicleNumber ?? null,
          partnerRating: rating.rating,
          partnerRatingCount: rating.ratingCount,
        };
      }
    }
    res.json(ok({ order: dto }));
  } catch (e) {
    res.status(500).json(fail("ORDER_UNAVAILABLE", e instanceof Error ? e.message : "Unable to load order"));
  }
});

// Permission required, per target status, for a vendor-side actor. Owners
// bypass this (hasVendorPermission always returns true for VENDOR_OWNER).
const VENDOR_STATUS_PERMISSION: Partial<Record<OrderStatus, string>> = {
  VENDOR_ACCEPTED: "CAN_ACCEPT_ORDER",
  VENDOR_REJECTED: "CAN_REJECT_ORDER",
  PREPARING: "CAN_UPDATE_ORDER_STATUS",
  READY_FOR_PICKUP: "CAN_MARK_READY",
};

ordersRouter.post("/:id/transition", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const user = req.user!;
    if (canTenantAdmin(user) && !currentTenantScope()?.branchIds?.length) {
      return res.status(409).json(fail("BRANCH_CONTEXT_REQUIRED", "Select an authorized branch before changing a live order."));
    }
    const to = String(req.body?.to ?? "") as OrderStatus;
    const order: any = await Order.findById(req.params.id).catch(() => null);
    if (!order) return res.status(403).json(fail("FORBIDDEN", "This delivery is outside your scope"));

    const group = await transitionGroup(user, order);
    if (!group) return res.status(403).json(fail("FORBIDDEN", "This order is outside your scope"));

    const from = order.status as OrderStatus;
    if (group === "partner" && to === "DELIVERY_PARTNER_ASSIGNED" && order.partnerId) return res.status(409).json(fail("ORDER_ALREADY_ASSIGNED", "This delivery has already been accepted by another delivery partner."));
    if (!canTransition(group, from, to)) return res.status(409).json(fail("INVALID_TRANSITION", `${from} cannot move to ${to}`));

    if (group === "vendor") {
      const permission = VENDOR_STATUS_PERMISSION[to];
      if (permission && !hasVendorPermission(user, permission)) {
        return res.status(403).json(fail("FORBIDDEN", `Your account does not have permission to do this (${permission} required).`));
      }
    }

    // A manual-acceptance order can only be accepted/rejected while the
    // acceptance window is still open. After the deadline the order is no
    // longer available (the acceptance watchdog also expires it, but this
    // guard closes the race before the next sweep).
    if (group === "vendor" && from === "PLACED" && (to === "VENDOR_ACCEPTED" || to === "VENDOR_REJECTED")) {
      if (order.manualAcceptanceRequired && order.manualAcceptanceDeadlineAt && new Date(order.manualAcceptanceDeadlineAt).getTime() <= Date.now()) {
        return res.status(409).json(fail("ORDER_EXPIRED", "This order is no longer available."));
      }
    }

    // Delivery assignment is the one transition with a real concurrency
    // hazard (multiple partners racing for one job), so it is delegated
    // entirely to claimDelivery()'s atomic guarded update rather than the
    // generic findOneAndUpdate below.
    if (group === "partner" && to === "DELIVERY_PARTNER_ASSIGNED") {
      const result = await claimDelivery(String(order._id), user as any);
      if (!result.ok) {
        const messages: Record<string, [number, string]> = {
          ORDER_NOT_FOUND: [404, "Order not found"],
          OFFER_EXPIRED: [409, "This delivery offer has expired."],
          ORDER_ALREADY_ASSIGNED: [409, "This delivery has already been accepted by another delivery partner."],
          PARTNER_NOT_ELIGIBLE: [409, "Go online before accepting a delivery."],
          PARTNER_LOCATION_STALE: [409, "Refresh your GPS location before accepting a delivery."],
          PARTNER_HAS_ACTIVE_TASK: [409, "Complete your current task before accepting another."],
          PARTNER_CAPACITY_REACHED: [409, "You have reached your active food order limit."],
          PARTNER_CAPACITY_BUSY: [409, "Another assignment is being processed. Refresh and try again."],
        };
        const [status, message] = messages[result.code] ?? [500, "Could not accept this delivery."];
        return res.status(status).json(fail(result.code, message));
      }
      return res.json(ok({ order: toOrderDTO(result.order, user) }, "Delivery accepted"));
    }

    // Pickup is only confirmed by the code the vendor holds — a partner
    // cannot self-report a collection that never happened.
    if (to === "PICKED_UP" && group === "partner" && String(req.body?.code ?? "").trim() !== order.pickupOtp) {
      return res.status(401).json(fail("INVALID_CODE", "That pickup code is incorrect"));
    }
    // Delivery is only confirmed by the OTP the customer holds.
    if (to === "DELIVERED" && group === "partner" && String(req.body?.code ?? "").trim() !== order.deliveryOtp) {
      return res.status(401).json(fail("INVALID_CODE", "That verification PIN is incorrect"));
    }

    const now = new Date();
    const update: Record<string, unknown> = { status: to };
    if (to === "PREPARING" || to === "VENDOR_ACCEPTED") {
      const prep = ORDER_PREPARATION_MINUTES;
      update.predictedReadyAt = new Date(now.getTime() + prep * 60_000);
    }
    const push: Record<string, unknown> = {
      statusHistory: { status: to, actorId: user._id, actorRole: user.role, at: now },
      events: { event: to, eventType: eventTypeForStatus(to), oldStatus: from, newStatus: to, actorType: group, actorId: user._id, at: now },
    };

    const updated = await Order.findOneAndUpdate({ _id: order._id, status: from }, { $set: update, $push: push }, { new: true });

    if (!updated) return res.status(409).json(fail("CONFLICT", "That order was just updated by someone else. Refresh and try again."));

    // A partner finishing (or a terminal state clearing their assignment)
    // frees them up for the next job.
    if (updated.partnerId && (to === "DELIVERED" || TERMINAL_STATUSES.includes(to))) {
      if (to === "DELIVERED") await User.updateOne({ _id: updated.partnerId }, { $inc: { partnerCompletedDeliveries: 1 } });
      await refreshPartnerBusy(updated.partnerId);
    }
    if (TERMINAL_STATUSES.includes(to)) {
      clearOrderTimers(updated._id);
      if (!updated.partnerId && updated.deliveryOfferStatus === "OFFERING") {
        updated.deliveryOfferStatus = "EXPIRED";
        await updated.save();
      }
    }

    await AuditLog.create({
      actorId: user._id,
      actorRole: user.role,
      action: "order.transition",
      entityType: "order",
      entityId: String(order._id),
      before: { status: from },
      after: { status: to },
    });

    emitOrderUpdate(updated, "order:update", { orderId: String(updated._id), status: to, eventType: eventTypeForStatus(to) });
    void sendTransitionPush(updated, to, group);
    if (to === "DELIVERED") {
      void notifyUser(updated.customerId, "How was your order?", "Your order was delivered. Tap to rate the products and delivery.", { type: "REVIEW_REMINDER", orderId: String(updated._id) }, "ORDER");
    }

    if (group === "vendor" && to === "VENDOR_ACCEPTED") {
      void notifyNearbyPartnersOrderAccepted(updated.toObject()).catch((error) => console.error("[delivery] partner pre-alert failed", error));
    }

    // Send an early heads-up after acceptance so nearby partners can position
    // themselves during preparation. The actionable offer and atomic claim
    // still open only when the vendor marks the food ready.
    if (group === "vendor" && to === "READY_FOR_PICKUP") {
      void broadcastDeliveryOffer(updated._id).catch((error) => console.error("[delivery] offer broadcast failed", error));
    }

    res.json(ok({ order: toOrderDTO(updated, user) }, "Status updated"));
  } catch (e) {
    res.status(500).json(fail("TRANSITION_FAILED", e instanceof Error ? e.message : "Could not update order"));
  }
});

// Customer/admin cancellation, or an admin override, may need to free a
// partner who was already on the job (spec section 42).
ordersRouter.post("/:id/cancel", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const user = req.user!;
    if (canTenantAdmin(user) && !currentTenantScope()?.branchIds?.length) {
      return res.status(409).json(fail("BRANCH_CONTEXT_REQUIRED", "Select an authorized branch before cancelling a live order."));
    }
    const order: any = await Order.findById(req.params.id);
    if (!order) return res.status(404).json(fail("ORDER_NOT_FOUND", "Order not found"));

    const group = canAdmin(user) || canTenantAdmin(user) || canTelecaller(user) ? "admin" : String(user._id) === String(order.customerId) ? "customer" : null;
    if (!group) return res.status(403).json(fail("FORBIDDEN", "This order is outside your scope"));

    const to: OrderStatus = group === "admin" ? "CANCELLED_BY_ADMIN" : "CANCELLED_BY_CUSTOMER";
    const from = order.status as OrderStatus;
    if (!canTransition(group, from, to)) {
      return res.status(409).json(fail("CANNOT_CANCEL", "This order can no longer be cancelled."));
    }

    // A customer may cancel while the platform is still searching for a
    // delivery partner (READY_FOR_PICKUP), but only before a partner has
    // actually claimed the job — once assigned the order is in-flight.
    if (group === "customer" && from === "READY_FOR_PICKUP" && order.partnerId) {
      return res.status(409).json(fail("CANNOT_CANCEL", "A delivery partner has been assigned to this order."));
    }

    const now = new Date();
    const previousPartnerId = order.partnerId;
    const reinstatedRefund =
      order.paymentStatus === "PAID" && (order.refund?.status ?? "NONE") === "NONE" ? { amount: order.bill?.total ?? 0, status: "PENDING" as const, at: now } : order.refund ?? null;
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, status: from },
      {
        $set: {
          status: to,
          ...(reinstatedRefund ? { refund: reinstatedRefund } : {}),
          ...(order.partnerId ? { deliveryOfferStatus: "EXPIRED" } : {}),
          cancellationReason: req.body?.reason ?? null,
          ...(group === "customer" && from === "READY_FOR_PICKUP" ? { autoCancelDeadlineAt: null } : {}),
        },
        $push: {
          statusHistory: { status: to, actorId: user._id, actorRole: user.role, at: now },
          events: { event: to, actorType: group, actorId: user._id, at: now, metadata: { reason: req.body?.reason ?? null } },
        },
      },
      { new: true },
    );
    if (!updated) return res.status(409).json(fail("CONFLICT", "That order was just updated by someone else."));

    clearOrderTimers(updated._id);
    if (previousPartnerId) await User.updateOne({ _id: previousPartnerId }, { $set: { partnerBusy: false } });

    // If the order was still being offered to partners, close the live offers
    // so nobody tries to claim a cancelled job.
    for (const offeredId of updated.deliveryOfferedPartnerIds ?? []) {
      if (String(offeredId) === String(previousPartnerId)) continue;
      emitToPartner(offeredId, "delivery:offer_closed", { orderId: String(updated._id), reason: "CANCELLED" });
    }

    await AuditLog.create({ actorId: user._id, actorRole: user.role, action: "order.cancel", entityType: "order", entityId: String(order._id), before: { status: from }, after: { status: to, reason: updated.cancellationReason } });

    emitOrderUpdate(updated, "order:update", { orderId: String(updated._id), status: to });
    void notifyUser(updated.customerId, "Order cancelled", `Order ${updated.orderNumber} was cancelled.`, { type: "ORDER_CANCELLED", orderId: String(updated._id) }, "ORDER");
    if (previousPartnerId) void notifyUser(previousPartnerId, "Delivery cancelled", `Order ${updated.orderNumber} was cancelled.`, { type: "DELIVERY_CANCELLED", orderId: String(updated._id) }, "DELIVERY");

    res.json(ok({ order: toOrderDTO(updated, user) }, "Order cancelled"));
  } catch (e) {
    res.status(500).json(fail("CANCEL_FAILED", e instanceof Error ? e.message : "Could not cancel order"));
  }
});

// A partner going offline, or the app detecting they've stalled, releases
// them from an in-progress job and restarts the search for someone else.
ordersRouter.post("/:id/release-partner", requireAuth, async (req: AuthedRequest, res) => {
  try {
    const user = req.user!;
    if (canTenantAdmin(user) && !currentTenantScope()?.branchIds?.length) {
      return res.status(409).json(fail("BRANCH_CONTEXT_REQUIRED", "Select an authorized branch before releasing a live order."));
    }
    const order: any = await Order.findById(req.params.id).lean();
    if (!order) return res.status(404).json(fail("ORDER_NOT_FOUND", "Order not found"));
    const isOwnJob = canPartner(user) && String(order.partnerId) === String(user._id);
    if (!isOwnJob && !canAdmin(user) && !canTenantAdmin(user)) return res.status(403).json(fail("FORBIDDEN", "This order is outside your scope"));

    await unassignPartner(order._id, req.body?.reason ?? "PARTNER_RELEASED");
    if (isOwnJob) await User.updateOne({ _id: user._id }, { $set: { partnerBusy: false } });

    res.json(ok(null, "Released"));
  } catch (e) {
    res.status(500).json(fail("RELEASE_FAILED", e instanceof Error ? e.message : "Could not release this delivery"));
  }
});

async function sendTransitionPush(order: any, to: OrderStatus, group: string): Promise<void> {
  const CUSTOMER_MESSAGES: Partial<Record<OrderStatus, string>> = {
    VENDOR_ACCEPTED: "Your order has been accepted by the restaurant.",
    PREPARING: "The restaurant is preparing your order.",
    READY_FOR_PICKUP: "Your order is ready and waiting for pickup.",
    DELIVERY_PARTNER_ASSIGNED: "A delivery partner has been assigned to your order.",
    PICKED_UP: "Your order has been picked up.",
    ON_THE_WAY: "Your order is on the way.",
    ARRIVED: "Your delivery partner has arrived.",
    DELIVERED: "Your order has been delivered. Enjoy!",
    VENDOR_REJECTED: "The restaurant was unable to accept your order.",
  };
  const message = CUSTOMER_MESSAGES[to];
  if (message) void notifyUser(order.customerId, `Order ${order.orderNumber}`, message, { type: "ORDER_STATUS", orderId: String(order._id), status: to }, "ORDER");

  if (group === "partner" && ["GOING_TO_VENDOR", "ARRIVED_AT_VENDOR"].includes(to)) {
    void notifyUsers(
      (await vendorRecipients(order.restaurantId)).map((r) => r._id),
      "Delivery partner update",
      to === "ARRIVED_AT_VENDOR" ? "Your delivery partner has arrived to collect the order." : "A delivery partner is on the way to collect the order.",
      { type: "PARTNER_STATUS", orderId: String(order._id), status: to },
      "VENDOR",
    );
  }
}

function eventTypeForStatus(status: OrderStatus): string {
  const map: Partial<Record<OrderStatus, string>> = {
    PLACED: "ORDER_CREATED",
    VENDOR_ACCEPTED: "ORDER_ACCEPTED",
    VENDOR_REJECTED: "ORDER_REJECTED",
    PREPARING: "ORDER_PREPARING",
    READY_FOR_PICKUP: "ORDER_READY",
    DELIVERY_PARTNER_ASSIGNED: "PARTNER_ASSIGNED",
    GOING_TO_VENDOR: "PARTNER_ARRIVING_AT_STORE",
    ARRIVED_AT_VENDOR: "PARTNER_AT_STORE",
    PICKED_UP: "ORDER_PICKED_UP",
    ON_THE_WAY: "ORDER_OUT_FOR_DELIVERY",
    ARRIVED: "ORDER_ARRIVING",
    DELIVERED: "ORDER_DELIVERED",
    CANCELLED_BY_ADMIN: "ORDER_CANCELLED",
    CANCELLED_BY_CUSTOMER: "ORDER_CANCELLED",
    EXPIRED: "ORDER_EXPIRED",
  };
  return map[status] ?? status;
}

async function mayView(user: any, order: any): Promise<boolean> {
  if (canAdmin(user) || canTenantAdmin(user)) return true;
  if (String(user._id) === String(order.customerId)) return true;
  if (canPartner(user)) return String(order.partnerId) === String(user._id) || (order.deliveryOfferedPartnerIds ?? []).some((id: unknown) => String(id) === String(user._id));
  if (canVendor(user)) return Boolean(await Restaurant.exists({ _id: order.restaurantId, ownerUserId: user._id })) || String(user.vendorId) === String(order.restaurantId);
  return false;
}

async function transitionGroup(user: any, order: any): Promise<string | null> {
  if (String(user._id) === String(order.customerId)) return "customer";
  const ownsVendor = String(user.vendorId ?? "") === String(order.restaurantId) || (await Restaurant.exists({ _id: order.restaurantId, ownerUserId: user._id }));
  if (canVendor(user) && ownsVendor) return "vendor";
  // A delivery partner may act only after the order has been offered to them,
  // or while they own the accepted delivery. Keep offered partners in scope
  // after another partner wins so claimDelivery() can return the expected
  // ORDER_ALREADY_ASSIGNED conflict instead of a misleading 403.
  const wasOfferedToPartner = (order.deliveryOfferedPartnerIds ?? []).some(
    (id: unknown) => String(id) === String(user._id),
  );
  const assignedToPartner = String(order.partnerId ?? "") === String(user._id);
  const offerIsOpen = order.deliveryOfferStatus === "OFFERING" && !order.partnerId;
  const preOfferStateCheck = !order.partnerId && !offerIsOpen;
  if (canPartner(user) && (assignedToPartner || wasOfferedToPartner || preOfferStateCheck)) return "partner";
  if (canAdmin(user) || canTenantAdmin(user)) return "admin";
  return null;
}

export function toOrderDTO(o: any, viewer: any, vendorCommissionFallback?: number) {
  // Keep the delivery PIN with the customer. The partner must ask for it
  // after arriving and enter it manually; it is never returned in their API data.
  const isCustomer = String(viewer._id) === String(o.customerId);
  const seesOtp = isCustomer;
  // The pickup code is the vendor's proof of handoff — only the vendor sees
  // it. The partner must be told it in person/on a vendor screen and type it
  // in; an assigned partner reading it from their own order view would make
  // the check meaningless.
  const seesPickupOtp = canAdmin(viewer) || canTenantAdmin(viewer) || String(viewer.vendorId ?? "") === String(o.restaurantId);
  const requiredCodeStep = canPartner(viewer)
    ? o.status === "ARRIVED_AT_VENDOR" ? "PICKUP" : o.status === "ARRIVED" ? "DELIVERY" : null
    : null;

  return {
    id: String(o._id),
    orderNumber: o.orderNumber,
    serviceType: "FOOD" as const,
    customerId: String(o.customerId),
    customerName: o.customerName,
    restaurantId: String(o.restaurantId),
    restaurantName: o.restaurantName,
    restaurantArea: o.restaurantArea,
    restaurantLatitude: o.restaurantLatitude,
    restaurantLongitude: o.restaurantLongitude,
    status: o.status,
    phoneOrder: (o.events ?? []).some((event: any) => event?.metadata?.source === "ADMIN_PHONE_ORDER"),
    requiredCodeStep,
    manualAcceptanceRequired: o.manualAcceptanceRequired ?? true,
    manualAcceptanceDeadlineAt: o.manualAcceptanceDeadlineAt ?? null,
    autoAccepted: Boolean(o.autoAccepted),
    deliveryOfferStatus: o.deliveryOfferStatus ?? "NONE",
    autoCancelDeadlineAt: o.autoCancelDeadlineAt ?? null,
    deliveryPartnerAssignedAt: o.deliveryPartnerAssignedAt ?? null,
    autoCancellationAt: o.autoCancellationAt ?? null,
    cancellationReason: o.cancellationReason ?? null,
    refund: o.refund
      ? { amount: o.refund.amount ?? null, status: o.refund.status ?? "NONE", at: o.refund.at ?? null }
      : null,
    paymentMethod: o.paymentMethod,
    paymentStatus: o.paymentStatus,
    couponCode: o.couponCode,
    instructions: o.instructions ?? [],
    // Vendors see merchandise sales and their own commission/net payout only.
    // Customer delivery, tax, platform charges and the customer grand total
    // must never be presented as vendor earnings.
    bill: canVendor(viewer)
      ? (() => {
          const financial = financialsForVendorOrders([o], vendorCommissionFallback ?? Number(o.bill?.vendorCommissionPercent ?? 0))[0];
          return {
            itemTotal: Number(o.bill?.itemTotal ?? 0),
            restaurantDiscount: Number(o.bill?.restaurantDiscount ?? 0),
            couponDiscount: Number(o.bill?.couponDiscount ?? 0),
            vendorCommissionPercent: financial.commissionPercent,
            vendorCommission: financial.commission,
            vendorPayable: financial.payable,
            settlementPaid: financial.paid,
          };
        })()
      : o.bill,
    deliveryAddress: o.deliveryAddress,
    deliveryOtp: seesOtp ? o.deliveryOtp : null,
    pickupOtp: seesPickupOtp ? o.pickupOtp : null,
    estimatedDeliveryMinutes: o.estimatedDeliveryMinutes,
    liveEtaMinutes: o.liveEtaMinutes ?? null,
    remainingDistanceKm: o.remainingDistanceKm ?? null,
    deliveryPartner: o.partnerId
      ? { id: String(o.partnerId), name: o.partnerName, latitude: null as number | null, longitude: null as number | null }
      : null,
    items: (o.items ?? []).map((i: any) => ({
      lineId: String(i._id),
      foodItemId: i.foodItemId ? String(i.foodItemId) : null,
      name: i.name,
      imageUrl: i.imageUrl,
      veg: i.veg,
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      lineTotal: i.lineTotal,
      isFreeGift: Boolean(i.isFreeGift),
      selectedVariant: i.variant ? { id: i.variant.key, name: i.variant.name, price: i.variant.price } : null,
      selectedAddons: (i.addons ?? []).map((a: any) => ({ id: a.key, name: a.name, price: a.price })),
    })),
    statusHistory: (o.statusHistory ?? []).map((h: any) => ({ status: h.status, at: h.at })),
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}
