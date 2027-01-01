// import mongoose, { Schema, model, InferSchemaType } from "mongoose";

// // The relational schema had 25 tables. In MongoDB the tightly-coupled
// // one-to-many relations are embedded (a restaurant's offers and menu
// // categories; an order's items and status history) because they are always
// // read together and never queried independently. Genuine entities that are
// // queried on their own — users, sessions, restaurants, food items, orders —
// // stay as top-level collections.

// const opts = { timestamps: true, versionKey: false } as const;

// // --- Identity -------------------------------------------------------------

// // A customer's saved delivery addresses. Always read and written together
// // with the owning user (never queried on their own), so this is embedded
// // rather than a top-level "Address" collection.
// const addressSchema = new Schema(
//   {
//     label: { type: String, enum: ["Home", "Work", "Other"], default: "Home" },
//     house: { type: String, default: "" },
//     street: { type: String, default: "" },
//     landmark: { type: String, default: "" },
//     area: { type: String, default: "" },
//     city: { type: String, default: "" },
//     pincode: { type: String, default: "" },
//     // Mandatory for delivery assignment and live tracking — validated in the
//     // route layer, not the schema, so a legacy row missing them isn't lost.
//     latitude: { type: Number, required: true },
//     longitude: { type: Number, required: true },
//     contactName: { type: String, default: "" },
//     contactPhone: { type: String, default: "" },
//     isDefault: { type: Boolean, default: false },
//   },
//   { timestamps: true },
// );

// const userSchema = new Schema(
//   {
//     email: { type: String, required: true, unique: true, lowercase: true, trim: true },
//     username: { type: String, default: undefined, lowercase: true, trim: true },
//     // Leave absent for email-only accounts. A unique sparse index ignores a
//     // missing field, but MongoDB treats an explicit null as an indexed value.
//     phone: { type: String, default: undefined },
//     passwordHash: { type: String, default: null },
//     name: { type: String, required: true },
//     role: { type: String, required: true, default: "CUSTOMER", index: true },
//     status: { type: String, required: true, default: "ACTIVE" },
//     emailVerifiedAt: { type: Date, default: null },
//     phoneVerifiedAt: { type: Date, default: null },
//     lastLoginAt: { type: Date, default: null },

//     // Firebase Phone Auth identity — populated on first Firebase login so
//     // subsequent logins can skip the phone-number lookup.
//     firebaseUid: { type: String, default: null },

//     // --- Customer -----------------------------------------------------
//     addresses: { type: [addressSchema], default: [] },

//     // --- Vendor App user (VENDOR_OWNER / VENDOR_MANAGER / VENDOR_STAFF) ----
//     // The restaurant this login belongs to. Owners are also referenced by
//     // Restaurant.ownerUserId (kept for backward compatibility); vendorId is
//     // the source of truth for "which staff belong to which vendor" so one
//     // restaurant can have many logins without touching that field.
//     vendorId: { type: Schema.Types.ObjectId, ref: "Restaurant", default: null, index: true },
//     staffTitle: { type: String, default: null },
//     // Admin-assigned capabilities, e.g. CAN_ACCEPT_ORDER, CAN_MANAGE_PRODUCTS.
//     // VENDOR_OWNER implicitly has every permission (see hasVendorPermission
//     // in lib/auth.ts) regardless of what is stored here.
//     vendorPermissions: { type: [String], default: [] },

//     // --- Delivery Partner App user -------------------------------------
//     vehicleType: { type: String, default: null },
//     vehicleNumber: { type: String, default: null },
//     licenceNumber: { type: String, default: null },
//     rcNumber: { type: String, default: null },
//     aadhaarNumber: { type: String, default: null },
//     panNumber: { type: String, default: null },
//     bankDetails: { type: Schema.Types.Mixed, default: null },
//     photoUrl: { type: String, default: null },
//     partnerApprovalStatus: { type: String, default: "APPROVED" }, // PENDING | APPROVED | REJECTED
//     partnerOnline: { type: Boolean, default: false },
//     // A partner with an active delivery cannot be offered another one.
//     partnerBusy: { type: Boolean, default: false },
//     partnerAcceptanceRate: { type: Number, default: 1 },
//     partnerRecentRejectionRate: { type: Number, default: 0 },
//     partnerRating: { type: Number, default: 5 },
//     partnerCompletedDeliveries: { type: Number, default: 0 },
//     partnerLastAssignedAt: { type: Date, default: null },
//     partnerLastOnlineAt: { type: Date, default: null },
//     currentLatitude: { type: Number, default: null },
//     currentLongitude: { type: Number, default: null },
//     locationUpdatedAt: { type: Date, default: null },

//     // GeoJSON point kept in sync by pre-save middleware below — enables
//     // $geoNear aggregation for efficient partner proximity queries.
//     location: {
//       type: { type: String, enum: ["Point"], default: "Point" },
//       coordinates: { type: [Number], default: null },
//     },
//   },
//   opts,
// );
// userSchema.index({ username: 1 }, { unique: true, sparse: true });
// userSchema.index({ phone: 1 }, { unique: true, sparse: true });
// userSchema.index({ location: "2dsphere" });
// userSchema.index({ role: 1, partnerOnline: 1, partnerApprovalStatus: 1, partnerBusy: 1 });
// userSchema.index({ role: 1, partnerOnline: 1, location: "2dsphere" });
// userSchema.index({ firebaseUid: 1 }, { unique: true, sparse: true });

// // Keep the GeoJSON location field in sync whenever currentLatitude /
// // currentLongitude change — either via save() or updateOne() (the
// // pre-save hook only fires for save(); updateOne uses a middleware).
// userSchema.pre("save", function (next) {
//   const doc = this as any;
//   if (doc.currentLatitude != null && doc.currentLongitude != null) {
//     doc.location = { type: "Point", coordinates: [doc.currentLongitude, doc.currentLatitude] };
//   } else if (!doc.location?.coordinates?.length) {
//     // Clear malformed GeoJSON for users without GPS coords — prevents
//     // "Can't extract geo keys" errors on save().
//     doc.location = undefined;
//   }
//   next();
// });
// userSchema.pre("updateOne", function (next) {
//   const update = this.getUpdate() as any;
//   if (!update) { next(); return; }
//   const $set = update.$set ?? update;
//   if ($set?.currentLatitude != null && $set?.currentLongitude != null) {
//     $set.location = { type: "Point", coordinates: [$set.currentLongitude, $set.currentLatitude] };
//   } else if ($set?.currentLatitude != null || $set?.currentLongitude != null) {
//     // Only one coordinate changed — we need the other from the document.
//     // This is handled by the caller ensuring both are always set together.
//   }
//   // If location exists but has no coordinates, clear it to prevent geo errors.
//   if ($set?.location && !$set?.location?.coordinates?.length) {
//     $set.location = undefined;
//   }
//   next();
// });

// const sessionSchema = new Schema(
//   {
//     userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     tokenHash: { type: String, required: true, unique: true },
//     expiresAt: { type: Date, required: true },
//     revokedAt: { type: Date, default: null },
//     ip: String,
//     userAgent: String,
//   },
//   opts,
// );
// // Expired sessions are removed by Mongo itself rather than a cleanup job.
// sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// const otpSchema = new Schema(
//   {
//     identifier: { type: String, required: true, index: true },
//     purpose: { type: String, required: true },
//     codeHash: { type: String, required: true },
//     attempts: { type: Number, default: 0 },
//     expiresAt: { type: Date, required: true },
//     consumedAt: { type: Date, default: null },
//   },
//   opts,
// );
// otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// const roleSchema = new Schema(
//   { _id: { type: String }, label: String, description: String, permissions: [String] },
//   { versionKey: false },
// );

// // --- Catalog --------------------------------------------------------------

// // _id (default true) so admin can address a single offer to edit/delete it,
// // not just push/replace the whole array.
// const offerSchema = new Schema({ title: { type: String, required: true }, description: { type: String, default: null } });
// const categorySchema = new Schema({ key: { type: String, required: true }, name: { type: String, required: true }, sortOrder: { type: Number, default: 0 } }, { _id: false });

// const restaurantSchema = new Schema(
//   {
//     slug: { type: String, required: true, unique: true },
//     name: { type: String, required: true, index: true },
//     imageUrl: { type: String, default: null },
//     ownerUserId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
//     rating: { type: Number, default: 0 },
//     ratingCount: { type: Number, default: 0 },
//     cuisines: { type: [String], default: [] },
//     deliveryTimeMin: { type: Number, default: 30 },
//     deliveryTimeMax: { type: Number, default: 45 },
//     distanceKm: { type: Number, default: 0 },
//     priceForOne: { type: Number, default: null },
//     priceForTwo: { type: Number, default: null },
//     vegOnly: { type: Boolean, default: false },
//     isOpen: { type: Boolean, default: true, index: true },
//     area: { type: String, default: "" },
//     latitude: { type: Number, default: 0 },
//     longitude: { type: Number, default: 0 },
//     offers: { type: [offerSchema], default: [] },
//     categories: { type: [categorySchema], default: [] },

//     // Business details an admin captures when onboarding a vendor.
//     address: { type: String, default: "" },
//     businessType: { type: String, default: null },
//     gst: { type: String, default: null },
//     pan: { type: String, default: null },
//     bankDetails: { type: Schema.Types.Mixed, default: null },
//     // Per-vendor commission override, as a percent (0-100). null = use the
//     // platform-wide default from pricing settings.
//     commissionPercent: { type: Number, default: null },
//     openingTime: { type: String, default: null },
//     closingTime: { type: String, default: null },
//     serviceRadiusKm: { type: Number, default: 8 },
//     status: { type: String, default: "ACTIVE", index: true }, // ACTIVE | SUSPENDED | DISABLED

//     // The vendor-level toggle from spec section 15. true = an authorized
//     // vendor user must press Accept before the order (and delivery
//     // broadcast) proceeds; false = the backend accepts automatically.
//     manualOrderAcceptance: { type: Boolean, default: true },
//     autoAcceptanceMode: { type: String, enum: ["MANUAL", "AUTOMATIC", "SMART_AUTOMATIC"], default: "MANUAL" },
//     temporaryBusyMode: { type: Boolean, default: false },
//     maxSimultaneousOrders: { type: Number, default: 12 },
//     averagePreparationMinutes: { type: Number, default: 25 },
//     maximumQueue: { type: Number, default: 20 },
//   },
//   opts,
// );
// // Backs the catalog search endpoint.
// restaurantSchema.index({ name: "text", cuisines: "text" });

// const variantSchema = new Schema({ key: { type: String, required: true }, name: String, price: Number, sortOrder: { type: Number, default: 0 } }, { _id: false });
// const addonSchema = new Schema({ key: { type: String, required: true }, name: String, price: Number }, { _id: false });
// const addonGroupSchema = new Schema(
//   {
//     key: { type: String, required: true },
//     name: String,
//     required: { type: Boolean, default: false },
//     multiSelect: { type: Boolean, default: true },
//     maxSelect: { type: Number, default: null },
//     options: { type: [addonSchema], default: [] },
//   },
//   { _id: false },
// );

// const foodItemSchema = new Schema(
//   {
//     slug: { type: String, required: true, unique: true },
//     restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true, index: true },
//     categoryKey: { type: String, required: true },
//     name: { type: String, required: true, index: true },
//     description: { type: String, default: "" },
//     imageUrl: { type: String, default: null },
//     price: { type: Number, required: true },
//     veg: { type: Boolean, default: true },
//     rating: { type: Number, default: 0 },
//     ratingCount: { type: Number, default: 0 },
//     bestseller: { type: Boolean, default: false },
//     available: { type: Boolean, default: true },
//     discountPercent: { type: Number, default: 0 },
//     variants: { type: [variantSchema], default: [] },
//     addonGroups: { type: [addonGroupSchema], default: [] },
//   },
//   opts,
// );
// foodItemSchema.index({ name: "text" });

// const couponSchema = new Schema(
//   {
//     code: { type: String, required: true, unique: true, uppercase: true },
//     title: String,
//     description: { type: String, default: "" },
//     type: { type: String, enum: ["PERCENT", "FLAT", "FREE_DELIVERY"], required: true },
//     value: { type: Number, default: 0 },
//     minOrder: { type: Number, default: 0 },
//     maxDiscount: { type: Number, default: null },
//     active: { type: Boolean, default: true },
//     // Empty targets mean platform-wide. When restaurants are selected the
//     // coupon only works for orders from those restaurants; selected food
//     // items narrow the discounted subtotal even further.
//     targetRestaurantIds: { type: [Schema.Types.ObjectId], ref: "Restaurant", default: [] },
//     targetFoodItemIds: { type: [Schema.Types.ObjectId], ref: "FoodItem", default: [] },
//     showOnHome: { type: Boolean, default: true },
//   },
//   opts,
// );

// // --- Orders ---------------------------------------------------------------

// const orderItemSchema = new Schema(
//   {
//     foodItemId: { type: Schema.Types.ObjectId, ref: "FoodItem", required: true },
//     name: String,
//     imageUrl: { type: String, default: null },
//     veg: Boolean,
//     quantity: { type: Number, required: true },
//     unitPrice: { type: Number, required: true },
//     lineTotal: { type: Number, required: true },
//     variant: { type: { key: String, name: String, price: Number }, default: null, _id: false },
//     addons: { type: [{ key: String, name: String, price: Number }], default: [], _id: false },
//   },
//   { _id: true },
// );

// const statusEventSchema = new Schema(
//   { status: { type: String, required: true }, actorId: { type: Schema.Types.ObjectId, default: null }, actorRole: String, at: { type: Date, default: Date.now } },
//   { _id: false },
// );

// // The immutable operational timeline (spec section 38) — distinct from
// // statusHistory above, which is the smaller customer-facing progress list.
// // This one carries system events too (VENDOR_NOTIFIED, DELIVERY_OFFER_*,
// // GPS_TRACKING_STARTED) with the actor and free-form metadata, and nothing
// // ever mutates or removes an entry once appended.
// const orderEventSchema = new Schema(
//   {
//     event: { type: String, required: true },
//     eventType: { type: String, default: null },
//     oldStatus: { type: String, default: null },
//     newStatus: { type: String, default: null },
//     actorType: { type: String, required: true }, // customer | vendor | partner | admin | system
//     actorId: { type: Schema.Types.ObjectId, default: null },
//     at: { type: Date, default: Date.now },
//     metadata: { type: Schema.Types.Mixed, default: null },
//   },
//   { _id: false },
// );

// const orderSchema = new Schema(
//   {
//     orderNumber: { type: String, required: true, unique: true },
//     customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     customerName: String,
//     restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true, index: true },
//     restaurantName: String,
//     restaurantArea: { type: String, default: "" },
//     restaurantLatitude: { type: Number, default: 0 },
//     restaurantLongitude: { type: Number, default: 0 },
//     status: { type: String, required: true, default: "PLACED", index: true },
//     paymentMethod: { type: String, required: true },
//     paymentStatus: { type: String, required: true },
//     couponCode: { type: String, default: null },
//     instructions: { type: [String], default: [] },
//     bill: {
//       itemTotal: Number,
//       restaurantDiscount: { type: Number, default: 0 },
//       couponDiscount: { type: Number, default: 0 },
//       deliveryFee: { type: Number, default: 0 },
//       platformFee: { type: Number, default: 0 },
//       taxes: { type: Number, default: 0 },
//       tip: { type: Number, default: 0 },
//       vendorCommission: { type: Number, default: 0 },
//       vendorPayable: { type: Number, default: 0 },
//       deliveryPartnerPayout: { type: Number, default: 0 },
//       platformNetRevenue: { type: Number, default: 0 },
//       total: Number,
//     },
//     deliveryAddress: { type: Schema.Types.Mixed, required: true },
//     deliveryOtp: { type: String, required: true },
//     // Vendor-facing handoff code: the delivery partner must key this in
//     // (given to them verbally/on-screen by the vendor) before PICKED_UP is
//     // accepted, so a partner cannot self-report a collection that never
//     // happened. Never sent to the customer or an unassigned partner.
//     pickupOtp: { type: String, required: true },
//     estimatedDeliveryMinutes: { type: Number, default: 30 },
//     predictedReadyAt: { type: Date, default: null },
//     dispatchAt: { type: Date, default: null },
//     partnerEtaToStoreMinutes: { type: Number, default: null },
//     partnerId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
//     partnerName: { type: String, default: null },
//     items: { type: [orderItemSchema], default: [] },
//     statusHistory: { type: [statusEventSchema], default: [] },
//     events: { type: [orderEventSchema], default: [] },

//     // A client-generated key so a retried or double-tapped "Place Order"
//     // request returns the order already created instead of creating a
//     // second one (spec section 48). Scoped per customer, not global — two
//     // different customers using the same key string is not a collision.
//     // Deliberately NO default: the sparse unique index below only excludes
//     // documents where the field is absent, not documents where it's null,
//     // so an order placed without a key must never have this path set at all.
//     idempotencyKey: { type: String },

//     // --- Vendor acceptance (spec sections 15-18, 43) --------------------
//     manualAcceptanceRequired: { type: Boolean, default: true },
//     manualAcceptanceDeadlineAt: { type: Date, default: null },
//     autoAccepted: { type: Boolean, default: false },

//     // --- Delivery offer / atomic assignment (spec sections 25-30, 41-42) --
//     // NONE: not yet broadcast. OFFERING: sent to eligible partners, first to
//     // accept wins. ASSIGNED: partnerId is authoritative. EXPIRED: nobody
//     // accepted in time (retried with a wider radius or escalated to admin).
//     deliveryOfferStatus: { type: String, default: "NONE", index: true },
//     deliveryOfferedPartnerIds: { type: [Schema.Types.ObjectId], default: [] },
//     deliveryOfferStartedAt: { type: Date, default: null },
//     deliveryOfferExpiresAt: { type: Date, default: null },
//     deliveryOfferRadiusKm: { type: Number, default: null },
//     deliveryOfferAttempts: { type: Number, default: 0 },

//     // --- Partner-search auto-cancellation & cancellation bookkeeping --------
//     // A customer must not be left waiting indefinitely for a delivery partner
//     // who never accepts (spec section 14). The 5-minute countdown starts the
//     // moment the platform begins searching for a partner (READY_FOR_PICKUP)
//     // and auto-cancels the order if no partner has been assigned by then.
//     autoCancelDeadlineAt: { type: Date, default: null },
//     autoCancellationAt: { type: Date, default: null },
//     // When the (first) partner was assigned — used to prove an order was
//     // successfully delivered/picked up before any 5-minute deadline elapsed.
//     deliveryPartnerAssignedAt: { type: Date, default: null },
//     // Why an order reached a cancelled terminal state (user-chosen, admin, or
//     // the auto-cancel reason). Mirrors the latest events[].metadata.reason.
//     cancellationReason: { type: String, default: null },
//     // Refund bookkeeping for prepaid orders that never reached delivery. There
//     // is no wallet/payment-gateway settlement in this codebase, so a refund is
//     // recorded as PENDING and surfaced to ops/admin for manual processing
//     // rather than auto-issued. COD orders record null (nothing to refund).
//     refund: {
//       amount: { type: Number, default: null },
//       status: { type: String, default: "NONE" }, // NONE | PENDING | PROCESSED | FAILED
//       at: { type: Date, default: null },
//     },
//   },
//   opts,
// );
// orderSchema.index({ customerId: 1, createdAt: -1 });
// orderSchema.index({ restaurantId: 1, status: 1 });
// // Backs the vendor dashboard today/month/lifetime range aggregations.
// orderSchema.index({ restaurantId: 1, createdAt: -1 });
// orderSchema.index({ deliveryOfferStatus: 1, deliveryOfferExpiresAt: 1 });
// // A partial unique index, not a sparse one: for a COMPOUND index, "sparse"
// // only excludes a document that is missing every indexed field, and
// // customerId is always present — so a plain sparse index would still treat
// // every order that lacks a key as colliding on {customerId, null}. A partial
// // filter is the correct tool: only documents that genuinely carry a key are
// // indexed at all, and the constraint is per-customer, not platform-wide.
// orderSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true } } });

// // --- Platform -------------------------------------------------------------

// const settingSchema = new Schema({ _id: { type: String }, value: Schema.Types.Mixed }, { versionKey: false, timestamps: true });
// const serviceConfigSchema = new Schema({ _id: { type: String }, enabled: { type: Boolean, default: true } }, { versionKey: false });
// const auditLogSchema = new Schema(
//   {
//     actorId: { type: Schema.Types.ObjectId, default: null },
//     actorRole: String,
//     action: { type: String, index: true },
//     entityType: String,
//     entityId: String,
//     before: Schema.Types.Mixed,
//     after: Schema.Types.Mixed,
//     changedFields: { type: [String], default: [] },
//     requestId: { type: String, default: null },
//   },
//   opts,
// );
// const counterSchema = new Schema({ _id: { type: String }, seq: { type: Number, default: 0 } }, { versionKey: false });

// // One row per device a user has ever logged into from, so a push can reach
// // every phone they use rather than just the most recent one.
// const deviceTokenSchema = new Schema(
//   {
//     userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     token: { type: String, required: true, unique: true },
//     platform: { type: String, default: "unknown" }, // ios | android | web
//     appType: { type: String, enum: ["customer", "vendor", "partner"], required: true },
//     active: { type: Boolean, default: true },
//   },
//   opts,
// );

// const notificationSchema = new Schema(
//   {
//     userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     title: { type: String, required: true },
//     body: { type: String, default: "" },
//     data: { type: Schema.Types.Mixed, default: null },
//     channel: { type: String, default: "GENERAL" },
//     readAt: { type: Date, default: null },
//   },
//   opts,
// );
// notificationSchema.index({ userId: 1, createdAt: -1 });

// // --- Multi-service commerce (vendor/admin portal) --------------------------
// // Distinct from the food catalog above: these back the Grocery, Vegetables,
// // Mart, Bike Taxi and Parcel services the web portal manages, which use a
// // flat product/order shape rather than the richer restaurant menu model.

// const productSchema = new Schema(
//   {
//     service: { type: String, required: true, index: true },
//     vendorId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     vendorName: { type: String, required: true },
//     name: { type: String, required: true },
//     description: { type: String, default: "" },
//     imageUrl: { type: String, default: null },
//     price: { type: Number, required: true, min: 0 },
//     // Selling price is `price`; `mrp` (when set) is the listed/reference
//     // price the customer's strikethrough and discount badge are derived from.
//     mrp: { type: Number, default: null, min: 0 },
//     unit: { type: String, default: "" },
//     // Subcategory key — aligned with the app's HOME_RAW_CATEGORIES (e.g.
//     // "fruits", "dairy", "leafy", "household", "pain-relief"). Empty means
//     // "misc/unlisted".
//     category: { type: String, default: "", index: true },
//     // Prescription medicines (service "Medicine") are delivered only against a
//     // valid prescription. The customer store-order flow enforces this
//     // server-side (requires prescriptionProvided attestation), never trusts a
//     // client-side flag to skip it.
//     prescriptionRequired: { type: Boolean, default: false },
//     stock: { type: Number, required: true, default: 0, min: 0 },
//     rating: { type: Number, default: 0 },
//     eta: { type: String, default: "30–45 min" },
//   },
//   opts,
// );
// productSchema.index({ service: 1, category: 1 });

// // A home-screen promo carousel admin can manage directly — distinct from
// // Coupon, which is a functional discount code rather than a display banner.
// const bannerSchema = new Schema(
//   {
//     imageUrl: { type: String, required: true },
//     title: { type: String, default: "" },
//     subtitle: { type: String, default: "" },
//     linkType: { type: String, enum: ["NONE", "RESTAURANT", "SERVICE"], default: "NONE" },
//     linkTargetId: { type: String, default: null },
//     active: { type: Boolean, default: true },
//     sortOrder: { type: Number, default: 0, index: true },
//   },
//   opts,
// );

// const serviceOrderSchema = new Schema(
//   {
//     reference: { type: String, required: true, unique: true },
//     service: { type: String, required: true, index: true },
//     vendorId: { type: Schema.Types.ObjectId, default: null, index: true },
//     vendorName: { type: String, default: "" },
//     customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     customerName: { type: String, default: "" },
//     partnerId: { type: Schema.Types.ObjectId, default: null, index: true },
//     partnerName: { type: String, default: null },
//     status: { type: String, required: true, index: true },
//     total: { type: Number, required: true },
//     details: { type: Schema.Types.Mixed, default: {} },
//   },
//   opts,
// );
// serviceOrderSchema.index({ createdAt: -1 });

// const vendorOfferSchema = new Schema(
//   {
//     vendorId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     vendorName: { type: String, default: "" },
//     title: { type: String, required: true },
//     code: { type: String, required: true },
//     discountPercent: { type: Number, required: true, min: 1, max: 60 },
//     minOrder: { type: Number, required: true, min: 0 },
//     active: { type: Boolean, default: true },
//   },
//   opts,
// );
// // A code is unique per vendor, not globally — two stores may both run "SAVE10".
// vendorOfferSchema.index({ vendorId: 1, code: 1 }, { unique: true });

// const pricingRuleSchema = new Schema(
//   {
//     _id: { type: String },
//     baseFare: { type: Number, required: true, min: 0 },
//     perKm: { type: Number, required: true, min: 0 },
//     platformFee: { type: Number, required: true, min: 0 },
//     partnerPayoutPercent: { type: Number, required: true, min: 0, max: 100, default: 80 },
//   },
//   { versionKey: false, timestamps: true },
// );

// // Singleton document (_id: "food") the admin edits to control every fee and
// // discount rule calculateBill() applies — nothing about pricing is hardcoded
// // in a way only a redeploy could change (spec: "admin can set the discount
// // thing and percentage things and everything should handle from admin only").
// const pricingSettingsSchema = new Schema(
//   {
//     _id: { type: String },
//     deliveryFee: { type: Number, required: true, min: 0 },
//     platformFee: { type: Number, required: true, min: 0 },
//     taxRatePercent: { type: Number, required: true, min: 0, max: 100 },
//     restaurantDiscountThreshold: { type: Number, required: true, min: 0 },
//     restaurantDiscountAmount: { type: Number, required: true, min: 0 },
//     vendorCommissionPercent: { type: Number, required: true, min: 0, max: 100 },
//     deliveryPartnerPayout: { type: Number, required: true, min: 0 },
//   },
//   { versionKey: false, timestamps: true },
// );

// // A stock hold created atomically alongside the matching Product decrement
// // (see lib/inventory.ts). Exists so overselling is prevented with a real
// // audit trail — not just a bare $inc — and so an abandoned checkout releases
// // its hold back to stock instead of the item staying short forever.
// const reservationSchema = new Schema(
//   {
//     productId: { type: Schema.Types.ObjectId, ref: "Product", required: true, index: true },
//     vendorId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     quantity: { type: Number, required: true, min: 1 },
//     customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     orderId: { type: Schema.Types.ObjectId, ref: "ServiceOrder", default: null, index: true },
//     // RESERVED: stock held, not yet tied to a confirmed order.
//     // CONSUMED: the order this hold was for was confirmed; stock stays decremented.
//     // RELEASED: explicitly returned (checkout abandoned/failed) — stock restored.
//     // EXPIRED: nobody consumed it before expiresAt — stock restored by the sweep.
//     status: { type: String, required: true, default: "RESERVED", index: true },
//     expiresAt: { type: Date, required: true },
//   },
//   opts,
// );
// reservationSchema.index({ status: 1, expiresAt: 1 });

// const orderRatingSchema = new Schema(
//   {
//     orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true, index: true },
//     customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true, index: true },
//     foodStars: { type: Number, required: true, min: 1, max: 5 },
//     restaurantStars: { type: Number, required: true, min: 1, max: 5 },
//     deliveryPartnerStars: { type: Number, min: 0, max: 5, default: 0 },
//     comment: { type: String, default: "" },
//   },
//   opts,
// );
// orderRatingSchema.index({ orderId: 1, customerId: 1 }, { unique: true });

// const supportTicketSchema = new Schema(
//   {
//     ticketNumber: { type: String, required: true, unique: true, index: true },
//     customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     orderId: { type: Schema.Types.ObjectId, ref: "Order", default: null, index: true },
//     category: { type: String, required: true },
//     subject: { type: String, required: true },
//     message: { type: String, default: "" },
//     status: { type: String, enum: ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"], default: "OPEN", index: true },
//   },
//   opts,
// );

// // --- Personalization (Recommendations) -------------------------------------
// // Backend memory for the "Recommended for You" engine. Search queries are
// // aggregated per user+category+normalized query so re-searching the same thing
// // never creates duplicate rows — it just bumps searchCount and lastSearchedAt
// // (spec input: "biryani" repeated 4x -> one row, searchCount 4). Behaviour
// // events are likewise aggregated per user+category+eventType+ref so a product
// // viewed/added/ordered many times is one row with a growing count. Only the
// // minimal signal needed for scoring is stored (no raw payloads), and the
// // recommendation endpoint never returns these rows to the client.

// const userSearchHistorySchema = new Schema(
//   {
//     userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     // "food" | "grocery" | "vegetables" | "mart" — lowercased canonical category.
//     category: { type: String, required: true, index: true },
//     searchQuery: { type: String, required: true },
//     normalizedQuery: { type: String, required: true },
//     searchCount: { type: Number, required: true, default: 1 },
//     firstSearchedAt: { type: Date, required: true, default: Date.now },
//     lastSearchedAt: { type: Date, required: true, default: Date.now },
//   },
//   opts,
// );
// userSearchHistorySchema.index({ userId: 1, category: 1, normalizedQuery: 1 }, { unique: true });
// // For pruning very old history in one efficient operation.
// userSearchHistorySchema.index({ userId: 1, lastSearchedAt: -1 });

// const userBehaviorEventSchema = new Schema(
//   {
//     userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
//     category: { type: String, required: true, index: true },
//     eventType: { type: String, required: true, index: true }, // SEARCH | VIEW_* | ADD_TO_CART | REMOVE_FROM_CART | PURCHASE | FAVORITE
//     // Generic reference to the entity interacted with (productId for store
//     // items, foodItemId or restaurantId for food). Only one of these is set.
//     refType: { type: String, enum: ["product", "foodItem", "restaurant"], default: null },
//     refId: { type: String, default: null },
//     // For SEARCH events: the query that produced this behaviour. Stored on the
//     // event so searches that also led to an interaction reinforce the same
//     // preference tokens.
//     searchQuery: { type: String, default: null },
//     normalizedQuery: { type: String, default: null },
//     count: { type: Number, required: true, default: 0 },
//     lastAt: { type: Date, required: true, default: Date.now },
//   },
//   opts,
// );
// userBehaviorEventSchema.index({ userId: 1, category: 1, eventType: 1, refType: 1, refId: 1 }, { unique: true });
// userBehaviorEventSchema.index({ userId: 1, lastAt: -1 });

// // Singleton (_id: "recommendations") admin-editable knobs for the engine —
// // mirrors the PricingSettings pattern (admin can tune without a redeploy).
// const recSettingsSchema = new Schema(
//   {
//     _id: { type: String },
//     enabled: { type: Boolean, default: true },
//     count: { type: Number, required: true, min: 1, max: 50, default: 10 },
//     fallbackCount: { type: Number, required: true, min: 1, max: 20, default: 6 },
//     cacheSeconds: { type: Number, required: true, min: 0, max: 3600, default: 300 },
//     // Minimum total behaviour signal before personalised results replace the
//     // popularity fallback (0 = personalise as soon as any signal exists).
//     minSignal: { type: Number, required: true, min: 0, default: 1 },
//     // Relative weights for the scoring formula (conceptual only — not exposed).
//     weights: {
//       search: { type: Number, default: 1 },
//       view: { type: Number, default: 0.6 },
//       addToCart: { type: Number, default: 1.5 },
//       purchase: { type: Number, default: 2.5 },
//       favorite: { type: Number, default: 1.2 },
//       recencyHalfLifeDays: { type: Number, default: 14 },
//     },
//   },
//   { versionKey: false, timestamps: true },
// );

// export const Product = model("Product", productSchema);
// export const Banner = model("Banner", bannerSchema);
// export const Reservation = model("Reservation", reservationSchema);
// export const ServiceOrder = model("ServiceOrder", serviceOrderSchema);
// export const VendorOffer = model("VendorOffer", vendorOfferSchema);
// export const PricingRule = model("PricingRule", pricingRuleSchema);
// export const PricingSettings = model("PricingSettings", pricingSettingsSchema);

// export const User = model("User", userSchema);
// export const Session = model("Session", sessionSchema);
// export const Otp = model("Otp", otpSchema);
// export const Role = model("Role", roleSchema);
// export const Restaurant = model("Restaurant", restaurantSchema);
// export const FoodItem = model("FoodItem", foodItemSchema);
// export const Coupon = model("Coupon", couponSchema);
// export const Order = model("Order", orderSchema);
// export const Setting = model("Setting", settingSchema);
// export const ServiceConfig = model("ServiceConfig", serviceConfigSchema);
// export const AuditLog = model("AuditLog", auditLogSchema);
// export const Counter = model("Counter", counterSchema);
// export const DeviceToken = model("DeviceToken", deviceTokenSchema);
// export const Notification = model("Notification", notificationSchema);
// export const OrderRating = model("OrderRating", orderRatingSchema);
// export const SupportTicket = model("SupportTicket", supportTicketSchema);
// export const UserSearchHistory = model("UserSearchHistory", userSearchHistorySchema);
// export const UserBehaviorEvent = model("UserBehaviorEvent", userBehaviorEventSchema);
// export const RecSettings = model("RecSettings", recSettingsSchema);

// export type UserDoc = InferSchemaType<typeof userSchema> & { _id: mongoose.Types.ObjectId };
// export type RestaurantDoc = InferSchemaType<typeof restaurantSchema> & { _id: mongoose.Types.ObjectId };
// export type FoodItemDoc = InferSchemaType<typeof foodItemSchema> & { _id: mongoose.Types.ObjectId };
// export type UserSearchHistoryDoc = InferSchemaType<typeof userSearchHistorySchema> & { _id: mongoose.Types.ObjectId };
// export type UserBehaviorEventDoc = InferSchemaType<typeof userBehaviorEventSchema> & { _id: mongoose.Types.ObjectId };
// export type OrderDoc = InferSchemaType<typeof orderSchema> & { _id: mongoose.Types.ObjectId };

// /** Atomic, gap-free order numbering — the Mongo equivalent of an AUTOINCREMENT. */
// export async function nextSequence(name: string): Promise<number> {
//   const doc = await Counter.findByIdAndUpdate(name, { $inc: { seq: 1 } }, { new: true, upsert: true }).lean();
//   return doc!.seq;
// }

import mongoose, { Schema, model, InferSchemaType } from "mongoose";
import { currentTenantScope } from "./lib/tenantContext.js";

// The relational schema had 25 tables. In MongoDB the tightly-coupled
// one-to-many relations are embedded (a restaurant's offers and menu
// categories; an order's items and status history) because they are always
// read together and never queried independently. Genuine entities that are
// queried on their own — users, sessions, restaurants, food items, orders —
// stay as top-level collections.

const opts = { timestamps: true, versionKey: false } as const;

// --- Identity -------------------------------------------------------------

// A customer's saved delivery addresses. Always read and written together
// with the owning user (never queried on their own), so this is embedded
// rather than a top-level "Address" collection.
const addressSchema = new Schema(
  {
    // Free-text place name (Home / Work / Other / custom like "relatives").
    label: { type: String, required: true, trim: true, default: "Other" },
    house: { type: String, default: "" },
    street: { type: String, default: "" },
    landmark: { type: String, default: "" },
    area: { type: String, default: "" },
    city: { type: String, default: "" },
    pincode: { type: String, default: "" },
    // Mandatory for delivery assignment and live tracking — validated in the
    // route layer, not the schema, so a legacy row missing them isn't lost.
    latitude: { type: Number, required: true },
    longitude: { type: Number, required: true },
    contactName: { type: String, default: "" },
    contactPhone: { type: String, default: "" },
    isDefault: { type: Boolean, default: false },
  },
  { timestamps: true },
);

const userSchema = new Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    username: { type: String, default: undefined, lowercase: true, trim: true },
    // Leave absent for email-only accounts. A unique sparse index ignores a
    // missing field, but MongoDB treats an explicit null as an indexed value.
    phone: { type: String, default: undefined },
    // App account space used by the compound unique phone index. Derived from
    // role in pre-save middleware so separate apps may share a phone number.
    phoneScope: { type: String, enum: ["CUSTOMER", "VENDOR", "PARTNER", "PLATFORM"], default: "CUSTOMER", index: false },
    passwordHash: { type: String, default: null },
    name: { type: String, required: true },
    role: { type: String, required: true, default: "CUSTOMER", index: true },
    status: { type: String, required: true, default: "ACTIVE" },
    // Optional tenant scope. Legacy records remain platform-scoped until a
    // reviewed backfill assigns them to a franchise.
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    cityId: { type: Schema.Types.ObjectId, ref: "City", default: null, index: true },
    assignedBranchIds: { type: [Schema.Types.ObjectId], default: [] },
    operationsRole: { type: String, default: null },
    // Admin portal module capabilities. SUPER_ADMIN remains unrestricted;
    // other admin roles are filtered by this list in the portal/API.
    adminPermissions: { type: [String], default: [] },
    promotionsEnabled: {type:Boolean,default:true},
    // Set true when admin creates/resets a telecaller (or other staff) with a
    // temporary password — the portal blocks work until they pick a new one.
    mustChangePassword: { type: Boolean, default: false },
    emailVerifiedAt: { type: Date, default: null },
    phoneVerifiedAt: { type: Date, default: null },
    lastLoginAt: { type: Date, default: null },

    // Firebase Phone Auth identity — populated on first Firebase login so
    // subsequent logins can skip the phone-number lookup. `default: undefined`
    // (not null) keeps the field genuinely absent for email/password accounts,
    // so the partial unique index below has nothing to index for them.
    firebaseUid: { type: String, default: undefined },

    // --- Customer -----------------------------------------------------
    addresses: { type: [addressSchema], default: [] },

    // --- Vendor App user (VENDOR_OWNER / VENDOR_MANAGER / VENDOR_STAFF) ----
    // The restaurant this login belongs to. Owners are also referenced by
    // Restaurant.ownerUserId (kept for backward compatibility); vendorId is
    // the source of truth for "which staff belong to which vendor" so one
    // restaurant can have many logins without touching that field.
    vendorId: { type: Schema.Types.ObjectId, ref: "Restaurant", default: null, index: true },
    staffTitle: { type: String, default: null },
    // Admin-assigned capabilities, e.g. CAN_ACCEPT_ORDER, CAN_MANAGE_PRODUCTS.
    // VENDOR_OWNER implicitly has every permission (see hasVendorPermission
    // in lib/auth.ts) regardless of what is stored here.
    vendorPermissions: { type: [String], default: [] },

    // --- Delivery Partner App user -------------------------------------
    vehicleType: { type: String, default: null },
    vehicleNumber: { type: String, default: null },
    licenceNumber: { type: String, default: null },
    rcNumber: { type: String, default: null },
    aadhaarNumber: { type: String, default: null },
    panNumber: { type: String, default: null },
    bankDetails: { type: Schema.Types.Mixed, default: null },
    photoUrl: { type: String, default: null },
    partnerApprovalStatus: { type: String, default: "APPROVED" }, // PENDING | APPROVED | REJECTED
    // Admin-controlled service access. Missing values on older partner records
    // retain legacy service visibility; new accounts must set this explicitly.
    partnerAllowedServices: { type: [String], default: undefined },
    deliveryPayoutPercent: { type: Number, default: 90, min: 0, max: 100 },
    settlementFrequency: { type: String, enum: ["PER_ORDER", "DAILY", "WEEKLY"], default: "WEEKLY" },
    partnerOnline: { type: Boolean, default: false },
    // A partner with an active delivery cannot be offered another one.
    partnerBusy: { type: Boolean, default: false },
    partnerCapacityLockToken: { type: String, default: undefined },
    partnerCapacityLockUntil: { type: Date, default: null },
    partnerAcceptanceRate: { type: Number, default: 1 },
    partnerRecentRejectionRate: { type: Number, default: 0 },
    partnerRating: { type: Number, default: 0 },
    partnerRatingCount: { type: Number, default: 0 },
    partnerCompletedDeliveries: { type: Number, default: 0 },
    partnerLastAssignedAt: { type: Date, default: null },
    partnerLastOnlineAt: { type: Date, default: null },
    currentLatitude: { type: Number, default: null },
    currentLongitude: { type: Number, default: null },
    locationUpdatedAt: { type: Date, default: null },

    // GeoJSON point kept in sync by pre-save middleware below — enables
    // $geoNear aggregation for efficient partner proximity queries.
    location: {
      type: { type: String, enum: ["Point"], default: "Point" },
      coordinates: { type: [Number], default: null },
    },
  },
  opts,
);
userSchema.index({ username: 1 }, { unique: true, sparse: true });
userSchema.index(
  { phoneScope: 1, phone: 1 },
  { unique: true, partialFilterExpression: { phone: { $type: "string" } }, name: "phone_scope_phone_unique" },
);
userSchema.index({ location: "2dsphere" });
userSchema.index({ role: 1, partnerOnline: 1, partnerApprovalStatus: 1, partnerBusy: 1 });
userSchema.index({ role: 1, partnerOnline: 1, location: "2dsphere" });
// Partial (not sparse) unique index: sparse only excludes documents where
// the field is MISSING, but a schema default writes `null` explicitly. A
// partial filter on `$type: "string"` excludes null/undefined entirely, so
// any number of email/password users can coexist while Firebase users
// (which do have a real string UID) are still deduplicated.
userSchema.index(
  { firebaseUid: 1 },
  {
    unique: true,
    partialFilterExpression: { firebaseUid: { $type: "string" } },
  },
);

// Keep the GeoJSON location field in sync whenever currentLatitude /
// currentLongitude change — either via save() or updateOne() (the
// pre-save hook only fires for save(); updateOne uses a middleware).
userSchema.pre("save", function (next) {
  const doc = this as any;
  const role = String(doc.role ?? "CUSTOMER");
  doc.phoneScope = role === "CUSTOMER"
    ? "CUSTOMER"
    : ["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"].includes(role)
      ? "VENDOR"
      : role === "DELIVERY_PARTNER"
        ? "PARTNER"
        : "PLATFORM";
  if (doc.currentLatitude != null && doc.currentLongitude != null) {
    doc.location = { type: "Point", coordinates: [doc.currentLongitude, doc.currentLatitude] };
  } else if (!doc.location?.coordinates?.length) {
    // Clear malformed GeoJSON for users without GPS coords — prevents
    // "Can't extract geo keys" errors on save().
    doc.location = undefined;
  }
  next();
});
userSchema.pre("updateOne", function (next) {
  const update = this.getUpdate() as any;
  if (!update) { next(); return; }
  const $set = update.$set ?? update;
  if ($set?.role) {
    const role = String($set.role);
    $set.phoneScope = role === "CUSTOMER"
      ? "CUSTOMER"
      : ["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF"].includes(role)
        ? "VENDOR"
        : role === "DELIVERY_PARTNER"
          ? "PARTNER"
          : "PLATFORM";
  }
  if ($set?.currentLatitude != null && $set?.currentLongitude != null) {
    $set.location = { type: "Point", coordinates: [$set.currentLongitude, $set.currentLatitude] };
  } else if ($set?.currentLatitude != null || $set?.currentLongitude != null) {
    // Only one coordinate changed — we need the other from the document.
    // This is handled by the caller ensuring both are always set together.
  }
  // If location exists but has no coordinates, clear it to prevent geo errors.
  if ($set?.location && !$set?.location?.coordinates?.length) {
    $set.location = undefined;
  }
  next();
});

const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    ip: String,
    userAgent: String,
  },
  opts,
);
// Expired sessions are removed by Mongo itself rather than a cleanup job.
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const otpSchema = new Schema(
  {
    identifier: { type: String, required: true, index: true },
    purpose: { type: String, required: true },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
  },
  opts,
);
otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const roleSchema = new Schema(
  { _id: { type: String }, tenantId: String, active: Boolean, label: String, description: String, permissions: [String] },
  { versionKey: false },
);

// --- Catalog --------------------------------------------------------------

// _id (default true) so admin can address a single offer to edit/delete it,
// not just push/replace the whole array.
const offerSchema = new Schema({ title: { type: String, required: true }, description: { type: String, default: null } });
const categorySchema = new Schema({ key: { type: String, required: true }, name: { type: String, required: true }, sortOrder: { type: Number, default: 0 } }, { _id: false });

const restaurantSchema = new Schema(
  {
    slug: { type: String, required: true, unique: true },
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    cityId: { type: Schema.Types.ObjectId, ref: "City", default: null, index: true },
    config: { type: Schema.Types.Mixed, default: {} },
    name: { type: String, required: true, index: true },
    imageUrl: { type: String, default: null },
    ownerUserId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    rating: { type: Number, default: 0 },
    ratingCount: { type: Number, default: 0 },
    foodRating: { type: Number, default: 0 },
    foodRatingCount: { type: Number, default: 0 },
    cuisines: { type: [String], default: [] },
    deliveryTimeMin: { type: Number, default: 30 },
    deliveryTimeMax: { type: Number, default: 45 },
    distanceKm: { type: Number, default: 0 },
    priceForOne: { type: Number, default: null },
    priceForTwo: { type: Number, default: null },
    vegOnly: { type: Boolean, default: false },
    isOpen: { type: Boolean, default: true, index: true },
    area: { type: String, default: "" },
    latitude: { type: Number, default: 0 },
    longitude: { type: Number, default: 0 },
    locationSource: { type: String, enum: ["GPS", "MANUAL", "GEOCODED", "UNKNOWN"], default: "UNKNOWN" },
    locationCapturedAt: { type: Date, default: null },
    locationDetails: { type: Schema.Types.Mixed, default: null },
    offers: { type: [offerSchema], default: [] },
    categories: { type: [categorySchema], default: [] },

    // Business details an admin captures when onboarding a vendor.
    address: { type: String, default: "" },
    businessType: { type: String, default: null },
    gst: { type: String, default: null },
    pan: { type: String, default: null },
    bankDetails: { type: Schema.Types.Mixed, default: null },
    // Per-vendor commission override, as a percent (0-100). null = use the
    // platform-wide default from pricing settings.
    commissionPercent: { type: Number, default: null },
    settlementFrequency: { type: String, enum: ["PER_ORDER", "DAILY", "WEEKLY"], default: "WEEKLY" },
    openingTime: { type: String, default: null },
    closingTime: { type: String, default: null },
    serviceRadiusKm: { type: Number, default: 8 },
    status: { type: String, default: "ACTIVE", index: true }, // ACTIVE | SUSPENDED | DISABLED

    // The vendor-level toggle from spec section 15. true = an authorized
    // vendor user must press Accept before the order (and delivery
    // broadcast) proceeds; false = the backend accepts automatically.
    manualOrderAcceptance: { type: Boolean, default: true },
    autoAcceptanceMode: { type: String, enum: ["MANUAL", "AUTOMATIC", "SMART_AUTOMATIC"], default: "MANUAL" },
    temporaryBusyMode: { type: Boolean, default: false },
    maxSimultaneousOrders: { type: Number, default: 12 },
    averagePreparationMinutes: { type: Number, default: 10 },
    maximumQueue: { type: Number, default: 20 },
  },
  opts,
);
// Backs the catalog search endpoint.
restaurantSchema.index({ name: "text", cuisines: "text" });
restaurantSchema.index({ tenantId: 1, branchId: 1, status: 1, isOpen: -1 });

const variantSchema = new Schema({ key: { type: String, required: true }, name: String, price: Number, sortOrder: { type: Number, default: 0 } }, { _id: false });
const addonSchema = new Schema({ key: { type: String, required: true }, name: String, price: Number }, { _id: false });
const addonGroupSchema = new Schema(
  {
    key: { type: String, required: true },
    name: String,
    required: { type: Boolean, default: false },
    multiSelect: { type: Boolean, default: true },
    maxSelect: { type: Number, default: null },
    options: { type: [addonSchema], default: [] },
  },
  { _id: false },
);

const foodItemSchema = new Schema(
  {
    slug: { type: String, required: true, unique: true },
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true, index: true },
    categoryKey: { type: String, required: true },
    name: { type: String, required: true, index: true },
    description: { type: String, default: "" },
    imageUrl: { type: String, default: null },
    price: { type: Number, required: true },
    veg: { type: Boolean, default: true },
    rating: { type: Number, default: 0 },
    ratingCount: { type: Number, default: 0 },
    bestseller: { type: Boolean, default: false },
    available: { type: Boolean, default: true },
    discountPercent: { type: Number, default: 0 },
    variants: { type: [variantSchema], default: [] },
    addonGroups: { type: [addonGroupSchema], default: [] },
  },
  opts,
);
foodItemSchema.index({ name: "text" });
foodItemSchema.index({ tenantId: 1, branchId: 1, restaurantId: 1, available: 1, bestseller: -1 });

const COUPON_SERVICES = ["Food", "Grocery", "Vegetables", "Mart", "Medicine", "Meat", "Bike Taxi", "Parcel", "Fresh365"] as const;
const COUPON_TYPES = ["PERCENT", "FLAT", "FREE_DELIVERY", "FREE_ITEM", "FIXED_FARE", "FREE_SUBSCRIPTION"] as const;

const couponSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, uppercase: true },
    tenantId: { type: String, default: null, index: true },
    title: String,
    description: { type: String, default: "" },
    // Legacy coupons without service default to Food so existing codes keep working.
    service: { type: String, enum: COUPON_SERVICES, default: "Food", index: true },
    type: { type: String, enum: COUPON_TYPES, required: true },
    value: { type: Number, default: 0 },
    minOrder: { type: Number, default: 0 },
    maxDiscount: { type: Number, default: null },
    active: { type: Boolean, default: true },
    firstOrderOnly: { type: Boolean, default: false },
    maxDistanceKm: { type: Number, default: null },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
    // Empty targets mean platform-wide within the coupon's service. When
    // restaurants/products/categories are selected the coupon only applies
    // to matching cart lines.
    targetRestaurantIds: { type: [Schema.Types.ObjectId], ref: "Restaurant", default: [] },
    targetFoodItemIds: { type: [Schema.Types.ObjectId], ref: "FoodItem", default: [] },
    targetProductIds: { type: [Schema.Types.ObjectId], ref: "Product", default: [] },
    targetCustomerIds: { type: [Schema.Types.ObjectId], ref: "User", default: [] },
    triggerCategoryKeys: { type: [String], default: [] },
    giftFoodItemIds: { type: [Schema.Types.ObjectId], ref: "FoodItem", default: [] },
    giftProductIds: { type: [Schema.Types.ObjectId], ref: "Product", default: [] },
    giftLabel: { type: String, default: "" },
    giftQuantity: { type: Number, default: 1, min: 1 },
    giftCategoryKey: { type: String, default: "" },
    showOnHome: { type: Boolean, default: true },
  },
  opts,
);
couponSchema.index({ service: 1, active: 1 });

// --- Orders ---------------------------------------------------------------

const orderItemSchema = new Schema(
  {
    campaignId: { type: Schema.Types.ObjectId, ref: "Banner" },
    // Generic promotional gift rows have no matching catalog item.
    foodItemId: { type: Schema.Types.ObjectId, ref: "FoodItem", default: null },
    name: String,
    imageUrl: { type: String, default: null },
    veg: Boolean,
    quantity: { type: Number, required: true },
    unitPrice: { type: Number, required: true },
    lineTotal: { type: Number, required: true },
    isFreeGift: { type: Boolean, default: false },
    variant: { type: { key: String, name: String, price: Number }, default: null, _id: false },
    addons: { type: [{ key: String, name: String, price: Number }], default: [], _id: false },
  },
  { _id: true },
);

const statusEventSchema = new Schema(
  { status: { type: String, required: true }, actorId: { type: Schema.Types.ObjectId, default: null }, actorRole: String, at: { type: Date, default: Date.now } },
  { _id: false },
);

// The immutable operational timeline (spec section 38) — distinct from
// statusHistory above, which is the smaller customer-facing progress list.
// This one carries system events too (VENDOR_NOTIFIED, DELIVERY_OFFER_*,
// GPS_TRACKING_STARTED) with the actor and free-form metadata, and nothing
// ever mutates or removes an entry once appended.
const orderEventSchema = new Schema(
  {
    event: { type: String, required: true },
    eventType: { type: String, default: null },
    oldStatus: { type: String, default: null },
    newStatus: { type: String, default: null },
    actorType: { type: String, required: true }, // customer | vendor | partner | admin | system
    actorId: { type: Schema.Types.ObjectId, default: null },
    at: { type: Date, default: Date.now },
    metadata: { type: Schema.Types.Mixed, default: null },
  },
  { _id: false },
);

const orderSchema = new Schema(
  {
    orderNumber: { type: String, required: true, unique: true },
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    cityId: { type: Schema.Types.ObjectId, ref: "City", default: null, index: true },
    configVersion: { type: Number, default: null },
    pricingSnapshot: { type: Schema.Types.Mixed, default: null },
    customerId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    customerName: String,
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true, index: true },
    restaurantName: String,
    restaurantArea: { type: String, default: "" },
    restaurantLatitude: { type: Number, default: 0 },
    restaurantLongitude: { type: Number, default: 0 },
    status: { type: String, required: true, default: "PLACED", index: true },
    paymentMethod: { type: String, required: true },
    paymentStatus: { type: String, required: true },
    paymentProvider: { type: String, default: null },
    razorpayOrderId: { type: String, default: null },
    razorpayPaymentId: { type: String, default: null },
    couponCode: { type: String, default: null },
    instructions: { type: [String], default: [] },
    bill: {
      itemTotal: Number,
      restaurantDiscount: { type: Number, default: 0 },
      couponDiscount: { type: Number, default: 0 },
      deliveryFee: { type: Number, default: 0 },
      deliveryDistanceKm: { type: Number, default: null, min: 0 },
      platformFee: { type: Number, default: 0 },
      taxes: { type: Number, default: 0 },
      tip: { type: Number, default: 0 },
      vendorCommissionPercent: { type: Number, default: null, min: 0, max: 100 },
      vendorCommission: { type: Number, default: 0 },
      vendorPayable: { type: Number, default: 0 },
      settlementPaid: { type: Number, default: 0, min: 0 },
      deliveryPartnerPayout: { type: Number, default: 0 },
      partnerPayoutPercent: { type: Number, default: null, min: 0, max: 100 },
      partnerSettlementPaid: { type: Number, default: 0, min: 0 },
      platformNetRevenue: { type: Number, default: 0 },
      total: Number,
    },
    deliveryAddress: { type: Schema.Types.Mixed, required: true },
    deliveryOtp: { type: String, required: true },
    // Vendor-facing handoff code: the delivery partner must key this in
    // (given to them verbally/on-screen by the vendor) before PICKED_UP is
    // accepted, so a partner cannot self-report a collection that never
    // happened. Never sent to the customer or an unassigned partner.
    pickupOtp: { type: String, required: true },
    estimatedDeliveryMinutes: { type: Number, default: 10 },
    liveEtaMinutes: { type: Number, default: null },
    remainingDistanceKm: { type: Number, default: null },
    averagePreparationMinutes: { type: Number, default: 10 },
    predictedReadyAt: { type: Date, default: null },
    dispatchAt: { type: Date, default: null },
    partnerEtaToStoreMinutes: { type: Number, default: null },
    partnerId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    partnerName: { type: String, default: null },
    items: { type: [orderItemSchema], default: [] },
    statusHistory: { type: [statusEventSchema], default: [] },
    events: { type: [orderEventSchema], default: [] },

    // A client-generated key so a retried or double-tapped "Place Order"
    // request returns the order already created instead of creating a
    // second one (spec section 48). Scoped per customer, not global — two
    // different customers using the same key string is not a collision.
    // Deliberately NO default: the sparse unique index below only excludes
    // documents where the field is absent, not documents where it's null,
    // so an order placed without a key must never have this path set at all.
    idempotencyKey: { type: String },

    // --- Vendor acceptance (spec sections 15-18, 43) --------------------
    manualAcceptanceRequired: { type: Boolean, default: true },
    manualAcceptanceDeadlineAt: { type: Date, default: null },
    autoAccepted: { type: Boolean, default: false },

    // --- Delivery offer / atomic assignment (spec sections 25-30, 41-42) --
    // NONE: not yet broadcast. OFFERING: sent to eligible partners, first to
    // accept wins. ASSIGNED: partnerId is authoritative. EXPIRED: nobody
    // accepted in time (retried with a wider radius or escalated to admin).
    deliveryOfferStatus: { type: String, default: "NONE", index: true },
    deliveryOfferedPartnerIds: { type: [Schema.Types.ObjectId], default: [] },
    deliveryOfferStartedAt: { type: Date, default: null },
    deliveryOfferExpiresAt: { type: Date, default: null },
    deliveryOfferRadiusKm: { type: Number, default: null },
    deliveryOfferAttempts: { type: Number, default: 0 },

    // --- Partner-search auto-cancellation & cancellation bookkeeping --------
    // A customer must not be left waiting indefinitely for a delivery partner
    // who never accepts (spec section 14). The 5-minute countdown starts the
    // moment the platform begins searching for a partner (READY_FOR_PICKUP)
    // and auto-cancels the order if no partner has been assigned by then.
    autoCancelDeadlineAt: { type: Date, default: null },
    autoCancellationAt: { type: Date, default: null },
    // When the (first) partner was assigned — used to prove an order was
    // successfully delivered/picked up before any 5-minute deadline elapsed.
    deliveryPartnerAssignedAt: { type: Date, default: null },
    // Why an order reached a cancelled terminal state (user-chosen, admin, or
    // the auto-cancel reason). Mirrors the latest events[].metadata.reason.
    cancellationReason: { type: String, default: null },
    // Refund bookkeeping for prepaid orders that never reached delivery. There
    // is no wallet/payment-gateway settlement in this codebase, so a refund is
    // recorded as PENDING and surfaced to ops/admin for manual processing
    // rather than auto-issued. COD orders record null (nothing to refund).
    refund: {
      amount: { type: Number, default: null },
      status: { type: String, default: "NONE" }, // NONE | PENDING | PROCESSED | FAILED
      at: { type: Date, default: null },
    },
  },
  opts,
);
orderSchema.index({ customerId: 1, createdAt: -1 });
orderSchema.index({ restaurantId: 1, status: 1 });
// Backs the vendor dashboard today/month/lifetime range aggregations.
orderSchema.index({ restaurantId: 1, createdAt: -1 });
// Admin / portal global feed: sort by createdAt without a customer/restaurant scope.
orderSchema.index({ createdAt: -1 });
orderSchema.index({ deliveryOfferStatus: 1, deliveryOfferExpiresAt: 1 });
orderSchema.index({ razorpayPaymentId: 1 }, { unique: true, partialFilterExpression: { razorpayPaymentId: { $type: "string" } } });
// A partial unique index, not a sparse one: for a COMPOUND index, "sparse"
// only excludes a document that is missing every indexed field, and
// customerId is always present — so a plain sparse index would still treat
// every order that lacks a key as colliding on {customerId, null}. A partial
// filter is the correct tool: only documents that genuinely carry a key are
// indexed at all, and the constraint is per-customer, not platform-wide.
orderSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $exists: true } } });

// --- Platform -------------------------------------------------------------

const settingSchema = new Schema({ _id: { type: String }, value: Schema.Types.Mixed }, { versionKey: false, timestamps: true });
const platformConfigurationSchema = new Schema({ _id: { type: String }, config: { type: Schema.Types.Mixed, default: {} }, version: { type: Number, default: 0, min: 0 } }, { versionKey: false, timestamps: true });
const serviceConfigSchema = new Schema({ _id: { type: String }, enabled: { type: Boolean, default: true } }, { versionKey: false });
const settlementAllocationSchema = new Schema({
  orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true },
  orderNumber: { type: String, required: true },
  amount: { type: Number, required: true, min: 0.01 },
}, { _id: false });
const vendorSettlementSchema = new Schema({
  tenantId: { type: String, default: null, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
  vendorId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true, index: true },
  vendorName: { type: String, required: true },
  frequency: { type: String, enum: ["PER_ORDER", "DAILY", "WEEKLY"], required: true },
  periodKey: { type: String, required: true },
  periodStart: { type: Date, required: true },
  periodEnd: { type: Date, required: true },
  orderAllocations: { type: [settlementAllocationSchema], required: true },
  merchandiseValue: { type: Number, required: true, min: 0 },
  discounts: { type: Number, required: true, min: 0 },
  commission: { type: Number, required: true, min: 0 },
  payoutAmount: { type: Number, required: true, min: 0.01 },
  paymentMethod: { type: String, enum: ["BANK_TRANSFER", "UPI", "CASH", "OTHER"], required: true },
  paymentReference: { type: String, default: null, maxlength: 120 },
  notes: { type: String, default: "", maxlength: 500 },
  paidAt: { type: Date, required: true, default: Date.now },
  recordedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
}, opts);
vendorSettlementSchema.index({ vendorId: 1, paidAt: -1 });
vendorSettlementSchema.index({ "orderAllocations.orderId": 1 });
const partnerSettlementAllocationSchema = new Schema({
  source: { type: String, enum: ["FOOD", "STORE", "SERVICE"], required: true },
  orderId: { type: Schema.Types.ObjectId, required: true },
  orderNumber: { type: String, required: true },
  amount: { type: Number, required: true, min: 0.01 },
}, { _id: false });
const partnerSettlementSchema = new Schema({
  tenantId: { type: String, default: null, index: true },
  partnerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  partnerName: { type: String, required: true },
  frequency: { type: String, enum: ["PER_ORDER", "DAILY", "WEEKLY"], required: true },
  periodKey: { type: String, required: true },
  periodStart: { type: Date, required: true },
  periodEnd: { type: Date, required: true },
  orderAllocations: { type: [partnerSettlementAllocationSchema], required: true },
  payoutAmount: { type: Number, required: true, min: 0.01 },
  paymentMethod: { type: String, enum: ["BANK_TRANSFER", "UPI", "CASH", "OTHER"], required: true },
  paymentReference: { type: String, default: null, maxlength: 120 },
  notes: { type: String, default: "", maxlength: 500 },
  paidAt: { type: Date, required: true, default: Date.now },
  recordedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
}, opts);
partnerSettlementSchema.index({ partnerId: 1, paidAt: -1 });
partnerSettlementSchema.index({ "orderAllocations.orderId": 1 });
const auditLogSchema = new Schema(
  {
    tenantId: { type: String, default: null, index: true },
    actorId: { type: Schema.Types.ObjectId, default: null },
    actorRole: String,
    action: { type: String, index: true },
    entityType: String,
    entityId: String,
    before: Schema.Types.Mixed,
    after: Schema.Types.Mixed,
    changedFields: { type: [String], default: [] },
    requestId: { type: String, default: null },
  },
  opts,
);
const counterSchema = new Schema({ _id: { type: String }, seq: { type: Number, default: 0 } }, { versionKey: false });

// One row per device a user has ever logged into from, so a push can reach
// every phone they use rather than just the most recent one.
const deviceTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    token: { type: String, required: true, unique: true },
    platform: { type: String, default: "unknown" }, // ios | android | web
    appType: { type: String, enum: ["customer", "vendor", "partner"], required: true },
    active: { type: Boolean, default: true },
  },
  opts,
);

const notificationSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    title: { type: String, required: true },
    body: { type: String, default: "" },
    data: { type: Schema.Types.Mixed, default: null },
    channel: { type: String, default: "GENERAL" },
    readAt: { type: Date, default: null },
    archivedAt: { type: Date, default: null },
  },
  opts,
);
notificationSchema.index({ userId: 1, createdAt: -1 });

const pushCampaignSchema = new Schema({
  tenantId:String,branchId:Schema.Types.ObjectId,
  appType:{type:String,enum:["customer","partner","vendor"],default:"customer"},
  cooldownHours:{type:Number,min:0,max:8760,default:0},
  title: { type: String, required: true, trim: true, maxlength: 100 },
  body: { type: String, required: true, trim: true, maxlength: 300 },
  imageUrl: { type: String, default: null },
  offerTitle: { type: String, default: "", maxlength: 100 },
  offerDescription: { type: String, default: "", maxlength: 300 },
  offerCode: { type: String, default: "", maxlength: 40 },
  deepLink: { type: String, default: "", maxlength: 300 },
  audience: { type: String, enum: ["ALL", "NEW_30_DAYS", "WITH_ORDERS", "NO_ORDERS"], default: "ALL" },
  scheduledAt: { type: Date, default: null },
  status: { type: String, enum: ["DRAFT", "SCHEDULED", "SENDING", "SENT", "PAUSED", "FAILED"], default: "DRAFT", index: true },
  targetUsers: { type: Number, default: 0 },
  acceptedByExpo: { type: Number, default: 0 },
  failed: { type: Number, default: 0 },
  sentAt: { type: Date, default: null },
  lastError: { type: String, default: null },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
}, opts);
pushCampaignSchema.index({ status: 1, scheduledAt: 1 });

// --- Multi-service commerce (vendor/admin portal) --------------------------
// Distinct from the food catalog above: these back the Grocery, Vegetables,
// Mart, Bike Taxi and Parcel services the web portal manages, which use a
// flat product/order shape rather than the richer restaurant menu model.

const productSchema = new Schema(
  {
    listingState: {type:String,enum:["PENDING","APPROVED","REJECTED","HIDDEN"]}, startsAt:Date, endsAt:Date,
    sku: String, barcode: String, brand: String, lowStock: { type: Number, min: 0 },
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    service: { type: String, required: true, index: true },
    vendorId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    vendorName: { type: String, required: true, default: "Goocart Local Store" },
    name: { type: String, required: true },
    description: { type: String, default: "" },
    imageUrl: { type: String, default: null },
    price: { type: Number, required: true, min: 0 },
    // Selling price is `price`; `mrp` (when set) is the listed/reference
    // price the customer's strikethrough and discount badge are derived from.
    mrp: { type: Number, default: null, min: 0 },
    unit: { type: String, default: "" },
    variants: { type: [{ key: { type: String, required: true }, name: { type: String, required: true }, unit: { type: String, default: "" }, price: { type: Number, required: true, min: 0 } }], default: [] },
    // Subcategory key — aligned with the app's HOME_RAW_CATEGORIES (e.g.
    // "fruits", "dairy", "leafy", "household", "pain-relief"). Empty means
    // "misc/unlisted".
    category: { type: String, default: "", index: true },
    // Prescription medicines (service "Medicine") are delivered only against a
    // valid prescription. The customer store-order flow enforces this
    // server-side (requires prescriptionProvided attestation), never trusts a
    // client-side flag to skip it.
    prescriptionRequired: { type: Boolean, default: false },
    stock: { type: Number, required: true, default: 0, min: 0 },
    rating: { type: Number, default: 0 },
    eta: { type: String, default: "30–45 min" },
  },
  opts,
);
productSchema.index({ service: 1, category: 1 });
productSchema.index({ tenantId: 1, branchId: 1, service: 1, available: 1 });
productSchema.index({tenantId:1,branchId:1,vendorId:1,sku:1},{unique:true,partialFilterExpression:{sku:{$type:"string"}}});

// Admin-managed product subcategories, including empty shelves and artwork.
const catalogCategorySchema = new Schema({
  tenantId: { type: String, default: null, index: true },
  service: { type: String, required: true, enum: ["Food", "Grocery", "Vegetables", "Mart", "Medicine", "Meat"], index: true },
  key: { type: String, required: true, trim: true },
  label: { type: String, required: true, trim: true },
  imageUrl: { type: String, default: null },
  sortOrder: { type: Number, default: 0 },
}, opts);
catalogCategorySchema.index({ service: 1, key: 1 }, { unique: true });

// Top-level shelves shown in the admin catalog. These are separate from
// CatalogCategory above, which stores a subcategory within one service.
const catalogServiceCategorySchema = new Schema({
  tenantId: { type: String, default: null, index: true },
  key: { type: String, required: true, trim: true },
  label: { type: String, required: true, trim: true },
  imageUrl: { type: String, default: null },
  sortOrder: { type: Number, default: 0 },
}, opts);
catalogServiceCategorySchema.index({ key: 1 }, { unique: true });

// Durable catalog deletion events consumed by Smart Storage delta sync. This
// collection intentionally has no tenant query guard: every reader must pass
// an explicit tenant/branch/service scope, while tombstones survive the source
// document being removed.
const catalogChangeSchema = new Schema({
  tenantId: { type: String, default: null, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
  service: { type: String, required: true, index: true },
  collectionName: { type: String, required: true, index: true },
  recordId: { type: Schema.Types.ObjectId, required: true },
  event: { type: String, enum: ["DELETED"], required: true },
  occurredAt: { type: Date, default: Date.now, index: true },
}, { versionKey: false });
catalogChangeSchema.index({ tenantId: 1, branchId: 1, service: 1, occurredAt: 1 });
catalogChangeSchema.index({ collectionName: 1, recordId: 1, occurredAt: -1 });

// A home-screen promo carousel admin can manage directly — distinct from
// Coupon, which is a functional discount code rather than a display banner.
// `service` scopes banners to the matching customer home tab (Food, Grocery, …).
const BANNER_SERVICES = ["FOOD", "GROCERY", "VEGETABLES", "MART", "MEDICINE", "BIKE_TAXI", "PARCEL"] as const;
const foodGiftItemSchema = new Schema({
  restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true },
  foodItemId: { type: Schema.Types.ObjectId, ref: "FoodItem", required: true },
  variantKey: { type: String, default: null },
}, { _id: false });
const foodGiftTierSchema = new Schema({
  minimumOrder: { type: Number, required: true, min: 1 },
  bottleSizeMl: { type: Number, required: true, min: 1 },
  quantity: { type: Number, default: 1, min: 1, max: 100 },
  // Generic drink gifts apply at restaurant level; the restaurant supplies
  // the drink and does not need a separate FoodItem in its customer menu.
  gifts: { type: [foodGiftItemSchema], default: [] },
}, { _id: false });
const bannerProductOfferSchema = new Schema({
  productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
  price: { type: Number, required: true, min: 0 },
  quantity: { type: Number, required: true, min: 0.001, max: 100000 },
  unit: { type: String, default: "" },
}, { _id: false });
const bannerSchema = new Schema(
  {
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    imageUrl: { type: String, required: true },
    service: { type: String, required: true, enum: BANNER_SERVICES, index: true },
    title: { type: String, default: "" },
    subtitle: { type: String, default: "" },
    // PRODUCTS: tapping opens a curated offer list (productIds) with optional
    // first-N customer limit. RESTAURANT / SERVICE keep the older deep-links.
    linkType: { type: String, enum: ["NONE", "RESTAURANT", "SERVICE", "PRODUCTS"], default: "NONE" },
    linkTargetId: { type: String, default: null },
    // Offered catalog products / food items (ids interpreted by service).
    productIds: { type: [{ type: Schema.Types.ObjectId, ref: "Product" }], default: [] },
    // Optional per-product offer price and pack quantity, primarily for
    // vegetable banners. These are separate from the catalog's base values.
    offerItems: { type: [bannerProductOfferSchema], default: [] },
    giftRestaurantIds: { type: [{ type: Schema.Types.ObjectId, ref: "Restaurant" }], default: [] },
    // Deal applied when a customer orders from this banner offer.
    // BUY_X_GET_Y uses buyQty/getQty (e.g. 1/1 = B1G1, 2/1 = B2G1).
    dealType: {
      type: String,
      enum: ["NONE", "PERCENT_OFF", "FLAT_OFF", "FIXED_PRICE", "FREE_DELIVERY", "BUY_X_GET_Y", "FOOD_GIFT_TIERS"],
      default: "NONE",
    },
    dealValue: { type: Number, default: 0, min: 0 }, // % or ₹ depending on dealType
    buyQty: { type: Number, default: 1, min: 1 },
    getQty: { type: Number, default: 1, min: 1 },
    giftTiers: { type: [foodGiftTierSchema], default: [] },
    // 0 = unlimited. When > 0, only the first N unique customers who order
    // from this offer "claim" it; after that the banner disappears from the
    // carousel and the offer page reports sold out.
    maxCustomers: { type: Number, default: 0, min: 0 },
    claimsCount: { type: Number, default: 0, min: 0 },
    claimedBy: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: [] },
    endsAt: { type: Date, default: null },
    active: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0, index: true },
  },
  opts,
);
bannerSchema.index({ service: 1, active: 1, sortOrder: 1 });

/** One selectable SKU inside a Pick-N vegetable combo pool. */
const comboOfferItemSchema = new Schema(
  {
    productId: { type: Schema.Types.ObjectId, ref: "Product", required: true },
    price: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 1, default: 1 },
    unit: { type: String, default: "" },
    variantKey: { type: String, default: "" },
  },
  { _id: false },
);

/**
 * Admin-configured Pick-N combo for Vegetables: customer chooses exactly
 * `maxItems` products from `items` and pays the fixed `comboPrice`.
 */
const comboOfferSchema = new Schema(
  {
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    service: { type: String, required: true, default: "Vegetables", index: true },
    title: { type: String, required: true, default: "Combo Offer" },
    subtitle: { type: String, default: "" },
    imageUrl: { type: String, default: null },
    comboPrice: { type: Number, required: true, min: 0 },
    maxItems: { type: Number, required: true, min: 1 },
    items: { type: [comboOfferItemSchema], default: [] },
    active: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 0, index: true },
    startsAt: { type: Date, default: null },
    endsAt: { type: Date, default: null },
  },
  opts,
);
comboOfferSchema.index({ service: 1, active: 1, sortOrder: 1 });

const serviceOrderSchema = new Schema(
  {
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    configVersion: { type: Number, default: null },
    pricingSnapshot: { type: Schema.Types.Mixed, default: null },
    reference: { type: String, required: true, unique: true },
    service: { type: String, required: true, index: true },
    vendorId: { type: Schema.Types.ObjectId, default: null, index: true },
    vendorName: { type: String, default: "" },
    customerId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    customerName: { type: String, default: "" },
    partnerId: { type: Schema.Types.ObjectId, default: null, index: true },
    partnerName: { type: String, default: null },
    status: { type: String, required: true, index: true },
    total: { type: Number, required: true },
    paymentMethod: { type: String, default: "COD" },
    paymentStatus: { type: String, default: "NOT_APPLICABLE" },
    paymentProvider: { type: String, default: null },
    clientIdempotencyKey: { type: String, default: null },
    clientPayloadHash: { type: String, default: null },
    razorpayOrderId: { type: String, default: null },
    razorpayPaymentId: { type: String, default: null },
    details: { type: Schema.Types.Mixed, default: {} },
  },
  opts,
);
serviceOrderSchema.index({ createdAt: -1 });
serviceOrderSchema.index({ customerId: 1, createdAt: -1 });
serviceOrderSchema.index({ customerId: 1, clientIdempotencyKey: 1 }, { unique: true, partialFilterExpression: { clientIdempotencyKey: { $type: "string" } } });
serviceOrderSchema.index(
  { customerId: 1 },
  { unique: true, partialFilterExpression: { service: "Bike Taxi", "details.firstRidePromo.applied": true } },
);

const paymentIntentSchema = new Schema({
  tenantId: {type:String,default:null}, branchId: {type:Schema.Types.ObjectId,default:null}, capturedAt: Date,
  customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  scope: { type: String, enum: ["FOOD", "SERVICE"], required: true },
  idempotencyKey: { type: String, required: true },
  amountPaise: { type: Number, required: true, min: 100 },
  payload: { type: Schema.Types.Mixed, required: true },
  keyId: { type: String, required: true },
  razorpayOrderId: { type: String, default: null },
  razorpayPaymentId: { type: String, default: null },
  reservationIds: { type: [{ type: Schema.Types.ObjectId, ref: "Reservation" }], default: [] },
  refundId: { type: String, default: null },
  status: { type: String, enum: ["CREATING", "PENDING", "VERIFIED", "COMPLETED", "REFUND_PENDING", "REFUND_REVIEW", "REFUNDED", "FAILED"], required: true, default: "CREATING", index: true },
  expiresAt: { type: Date, required: true, index: true },
  cleanupAt: { type: Date, default: null },
  verifiedAt: { type: Date, default: null },
  resourceType: { type: String, enum: ["Order", "ServiceOrder", "Fresh365Subscription", null], default: null },
  resourceId: { type: Schema.Types.ObjectId, default: null },
}, opts);
paymentIntentSchema.index({ customerId: 1, scope: 1, idempotencyKey: 1 }, { unique: true });
paymentIntentSchema.index({ cleanupAt: 1 }, { expireAfterSeconds: 0 });
paymentIntentSchema.index({razorpayOrderId:1});
paymentIntentSchema.index({razorpayPaymentId:1});

const vendorOfferSchema = new Schema(
  {
    tenantId: { type: String, default: null, index: true },
    vendorId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    vendorName: { type: String, default: "" },
    title: { type: String, required: true },
    code: { type: String, required: true },
    discountPercent: { type: Number, required: true, min: 1, max: 60 },
    minOrder: { type: Number, required: true, min: 0 },
    active: { type: Boolean, default: true },
  },
  opts,
);
// A code is unique per vendor, not globally — two stores may both run "SAVE10".
vendorOfferSchema.index({ vendorId: 1, code: 1 }, { unique: true });

const pricingRuleSchema = new Schema(
  {
    tenantId: { type: String, default: null, index: true },
    _id: { type: String },
    baseFare: { type: Number, required: true, min: 0 },
    perKm: { type: Number, required: true, min: 0 },
    platformFee: { type: Number, required: true, min: 0 },
    partnerPayoutPercent: { type: Number, required: true, min: 0, max: 100, default: 80 },
    firstRidePromoEnabled: { type: Boolean, default: true },
    firstRidePromoTotal: { type: Number, default: 9, min: 0 },
    firstRidePromoMaxKm: { type: Number, default: 3, min: 0 },
  },
  { versionKey: false, timestamps: true },
);

// Singleton document (_id: "food") the admin edits to control every fee and
// discount rule calculateBill() applies — nothing about pricing is hardcoded
// in a way only a redeploy could change (spec: "admin can set the discount
// thing and percentage things and everything should handle from admin only").
const pricingSettingsSchema = new Schema(
  {
    _id: { type: String },
    deliveryFee: { type: Number, required: true, min: 0 },
    deliveryBaseKm: { type: Number, default: 3, min: 0 },
    deliveryBaseFee: { type: Number, default: 30, min: 0 },
    deliveryAdditionalPerKm: { type: Number, default: 8, min: 0 },
    defaultDeliveryPayoutPercent: { type: Number, default: 90, min: 0, max: 100 },
    platformFee: { type: Number, required: true, min: 0 },
    taxRatePercent: { type: Number, required: true, min: 0, max: 100 },
    restaurantDiscountThreshold: { type: Number, required: true, min: 0 },
    restaurantDiscountAmount: { type: Number, required: true, min: 0 },
    vendorCommissionPercent: { type: Number, required: true, min: 0, max: 100 },
    deliveryPartnerPayout: { type: Number, required: true, min: 0 },
  },
  { versionKey: false, timestamps: true },
);

// A stock hold created atomically alongside the matching Product decrement
// (see lib/inventory.ts). Exists so overselling is prevented with a real
// audit trail — not just a bare $inc — and so an abandoned checkout releases
// its hold back to stock instead of the item staying short forever.
const reservationSchema = new Schema(
  {
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    productId: { type: Schema.Types.ObjectId, ref: "Product", required: true, index: true },
    vendorId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    quantity: { type: Number, required: true, min: 1 },
    customerId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    orderId: { type: Schema.Types.ObjectId, ref: "ServiceOrder", default: null, index: true },
    // RESERVED: stock held, not yet tied to a confirmed order.
    // CONSUMED: the order this hold was for was confirmed; stock stays decremented.
    // RELEASED: explicitly returned (checkout abandoned/failed) — stock restored.
    // EXPIRED: nobody consumed it before expiresAt — stock restored by the sweep.
    status: { type: String, required: true, default: "RESERVED", index: true },
    expiresAt: { type: Date, required: true },
  },
  opts,
);
reservationSchema.index({ status: 1, expiresAt: 1 });

const orderRatingSchema = new Schema(
  {
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: "Order", required: true, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    restaurantId: { type: Schema.Types.ObjectId, ref: "Restaurant", required: true, index: true },
    partnerId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    foodStars: { type: Number, required: true, min: 1, max: 5 },
    restaurantStars: { type: Number, required: true, min: 1, max: 5 },
    deliveryPartnerStars: { type: Number, min: 0, max: 5, default: 0 },
    comment: { type: String, default: "" },
  },
  opts,
);
orderRatingSchema.index({ orderId: 1, customerId: 1 }, { unique: true });

// Unified verified reviews for catalog products, Fresh365 experiences, and
// Bike Taxi/Parcel service orders. Existing OrderRating remains unchanged for
// restaurant and partner stars; this collection is additive and moderated.
const reviewSchema = new Schema(
  {
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    subjectType: { type: String, required: true, enum: ["PRODUCT", "FRESH365_DELIVERY", "FRESH365_SUBSCRIPTION", "SERVICE_ORDER"] },
    subjectId: { type: Schema.Types.ObjectId, required: true, index: true },
    productId: { type: Schema.Types.ObjectId, ref: "Product", default: null, index: true },
    service: { type: String, default: null, index: true },
    vendorId: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: "ServiceOrder", default: null, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    stars: { type: Number, required: true, min: 1, max: 5 },
    description: { type: String, default: "", maxlength: 2000 },
    tags: { type: [String], default: [] },
    photos: { type: [String], default: [] },
    status: { type: String, enum: ["PENDING", "APPROVED", "REJECTED", "HIDDEN"], default: "PENDING", index: true },
    helpfulCount: { type: Number, default: 0, min: 0 },
    helpfulVoterIds: { type: [{ type: Schema.Types.ObjectId, ref: "User" }], default: [] },
    reportCount: { type: Number, default: 0, min: 0 },
    reports: { type: [{ customerId: { type: Schema.Types.ObjectId, ref: "User" }, reason: String, createdAt: { type: Date, default: Date.now } }], default: [] },
    vendorResponse: { type: { text: String, createdAt: Date, vendorId: { type: Schema.Types.ObjectId, ref: "User" } }, default: null, _id: false },
    moderatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    moderatedAt: { type: Date, default: null },
    moderationReason: { type: String, default: "" },
  },
  opts,
);
reviewSchema.index({ customerId: 1, orderId: 1, subjectType: 1, subjectId: 1 }, { unique: true });
reviewSchema.index({ tenantId: 1, branchId: 1, subjectType: 1, status: 1, createdAt: -1 });
reviewSchema.index({ productId: 1, status: 1, createdAt: -1 });
reviewSchema.index({ vendorId: 1, status: 1, createdAt: -1 });

const supportTicketSchema = new Schema(
  {
    tenantId: { type: String, default: null, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    ticketNumber: { type: String, required: true, unique: true, index: true },
    customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: "Order", default: null, index: true },
    category: { type: String, required: true },
    subject: { type: String, required: true },
    message: { type: String, default: "" },
    status: { type: String, enum: ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"], default: "OPEN", index: true },
  },
  opts,
);

// --- Personalization (Recommendations) -------------------------------------
// Backend memory for the "Recommended for You" engine. Search queries are
// aggregated per user+category+normalized query so re-searching the same thing
// never creates duplicate rows — it just bumps searchCount and lastSearchedAt
// (spec input: "biryani" repeated 4x -> one row, searchCount 4). Behaviour
// events are likewise aggregated per user+category+eventType+ref so a product
// viewed/added/ordered many times is one row with a growing count. Only the
// minimal signal needed for scoring is stored (no raw payloads), and the
// recommendation endpoint never returns these rows to the client.

const userSearchHistorySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    // "food" | "grocery" | "vegetables" | "mart" — lowercased canonical category.
    category: { type: String, required: true, index: true },
    searchQuery: { type: String, required: true },
    normalizedQuery: { type: String, required: true },
    searchCount: { type: Number, required: true, default: 1 },
    firstSearchedAt: { type: Date, required: true, default: Date.now },
    lastSearchedAt: { type: Date, required: true, default: Date.now },
  },
  opts,
);
userSearchHistorySchema.index({ userId: 1, category: 1, normalizedQuery: 1 }, { unique: true });
// For pruning very old history in one efficient operation.
userSearchHistorySchema.index({ userId: 1, lastSearchedAt: -1 });

const userBehaviorEventSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    category: { type: String, required: true, index: true },
    eventType: { type: String, required: true, index: true }, // SEARCH | VIEW_* | ADD_TO_CART | REMOVE_FROM_CART | PURCHASE | FAVORITE
    // Generic reference to the entity interacted with (productId for store
    // items, foodItemId or restaurantId for food). Only one of these is set.
    refType: { type: String, enum: ["product", "foodItem", "restaurant"], default: null },
    refId: { type: String, default: null },
    // For SEARCH events: the query that produced this behaviour. Stored on the
    // event so searches that also led to an interaction reinforce the same
    // preference tokens.
    searchQuery: { type: String, default: null },
    normalizedQuery: { type: String, default: null },
    count: { type: Number, required: true, default: 0 },
    lastAt: { type: Date, required: true, default: Date.now },
  },
  opts,
);
userBehaviorEventSchema.index({ userId: 1, category: 1, eventType: 1, refType: 1, refId: 1 }, { unique: true });
userBehaviorEventSchema.index({ userId: 1, lastAt: -1 });

// Singleton (_id: "recommendations") admin-editable knobs for the engine —
// mirrors the PricingSettings pattern (admin can tune without a redeploy).
const recSettingsSchema = new Schema(
  {
    _id: { type: String },
    enabled: { type: Boolean, default: true },
    count: { type: Number, required: true, min: 1, max: 50, default: 10 },
    fallbackCount: { type: Number, required: true, min: 1, max: 20, default: 6 },
    cacheSeconds: { type: Number, required: true, min: 0, max: 3600, default: 300 },
    // Minimum total behaviour signal before personalised results replace the
    // popularity fallback (0 = personalise as soon as any signal exists).
    minSignal: { type: Number, required: true, min: 0, default: 1 },
    // Relative weights for the scoring formula (conceptual only — not exposed).
    weights: {
      search: { type: Number, default: 1 },
      view: { type: Number, default: 0.6 },
      addToCart: { type: Number, default: 1.5 },
      purchase: { type: Number, default: 2.5 },
      favorite: { type: Number, default: 1.2 },
      recencyHalfLifeDays: { type: Number, default: 14 },
    },
  },
  { versionKey: false, timestamps: true },
);

// Tenant hierarchy is introduced additively. Existing platform records keep
// tenantId=null and continue to use the legacy API until explicitly migrated.
const tenantSchema = new Schema({
  managedOnboarding: { type: Boolean, default: false },
  tenantId: { type: String, required: true, unique: true, lowercase: true, trim: true, match: /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/ },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  status: { type: String, enum: ["PENDING", "ACTIVE", "SUSPENDED", "INACTIVE", "ARCHIVED"], default: "PENDING", index: true },
  plan: { type: String, default: "STANDARD" },
  planId: { type: Schema.Types.ObjectId, ref: "SubscriptionPlan", default: null, index: true },
  subscriptionStatus: { type: String, enum: ["TRIAL", "ACTIVE", "PAST_DUE", "SUSPENDED", "CANCELLED"], default: "TRIAL" },
  subscriptionStartsAt: { type: Date, default: null },
  subscriptionEndsAt: { type: Date, default: null },
  subscriptionGraceEndsAt: {type:Date,default:null},
  subscriptionHistory:[{previous:String,status:String,reason:String,actor:Schema.Types.ObjectId,at:Date}],
  services: { type: [String], default: ["FOOD"] },
  location: { city: { type: String, default: "" }, state: { type: String, default: "" }, country: { type: String, default: "India" }, timezone: { type: String, default: "Asia/Kolkata" } },
  config: { type: Schema.Types.Mixed, default: {} },
  configVersion: { type: Number, default: 1, min: 1 },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  archivedAt: { type: Date, default: null },
}, { timestamps: true, versionKey: false });
tenantSchema.index({ status: 1, createdAt: -1 });

const branchSchema = new Schema({
  homepageRevision: { type: Number, default: 0 },
  schedule: Schema.Types.Mixed,
  tenantId: { type: String, required: true, index: true },
  cityId: { type: Schema.Types.ObjectId, ref: "City", default: null, index: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  status: { type: String, enum: ["ACTIVE", "INACTIVE"], default: "ACTIVE" },
  city: { type: String, required: true, trim: true },
  address: { type: String, default: "" },
  location: { latitude: Number, longitude: Number },
  locationDetails: { type: Schema.Types.Mixed, default: null },
  config: { type: Schema.Types.Mixed, default: {} },
}, { timestamps: true, versionKey: false });
branchSchema.index({ tenantId: 1, name: 1 }, { unique: true });

const citySchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 100 },
  status: { type: String, enum: ["ACTIVE", "INACTIVE"], default: "ACTIVE" },
  config: { type: Schema.Types.Mixed, default: {} },
}, { timestamps: true, versionKey: false });
citySchema.index({ tenantId: 1, name: 1 }, { unique: true });

const tenantConfigHistorySchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  version: { type: Number, required: true },
  scope: { type: String, enum: ["GLOBAL", "FRANCHISE", "CITY", "BRANCH", "VENDOR"], required: true },
  scopeId: { type: String, default: null },
  config: { type: Schema.Types.Mixed, required: true },
  actorId: { type: Schema.Types.ObjectId, ref: "User", default: null },
  changedAt: { type: Date, default: Date.now },
}, { versionKey: false });
tenantConfigHistorySchema.index({ tenantId: 1, version: -1 }, { unique: true });

const subscriptionPlanSchema = new Schema({
  code: { type: String, required: true, unique: true, uppercase: true, trim: true },
  name: { type: String, required: true, trim: true, maxlength: 100 },
  active: { type: Boolean, default: true, index: true },
  services: { type: [String], default: [] },
  features: { type: [String], default: [] },
  maxBranches: { type: Number, default: null, min: 1 },
  maxVendors: { type: Number, default: null, min: 1 },
  billingInterval: { type: String, enum: ["MONTHLY", "QUARTERLY", "YEARLY", "CUSTOM"], default: "MONTHLY" },
  price: { type: Number, default: 0, min: 0 },
  currency: { type: String, default: "INR", uppercase: true },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
}, { timestamps: true, versionKey: false });

// Fresh365 is deliberately additive. Purchased plan/version snapshots remain
// immutable even when Admin edits the current configuration.
const fresh365PlanVersionSchema = new Schema({
  service: { type: String, default: "FRESH365", immutable: true },
  tenantId: { type: String, required: true, index: true },
  code: { type: String, required: true, trim: true },
  package: { type: String, enum: ["DUO", "FAMILY", "PLUS", "GRAND"], required: true },
  tier: { type: String, enum: ["GOLD", "PLATINUM"], required: true },
  memberLimit: { type: Number, required: true, min: 1 },
  pricePaise: { type: Number, required: true, min: 0 },
  validityDays: { type: Number, default: 28, min: 1 },
  version: { type: Number, required: true, min: 1 },
  benefits: { type: Schema.Types.Mixed, default: {} },
  active: { type: Boolean, default: true, index: true },
  lifecycle: { type: String, enum: ["DRAFT", "PUBLISHED", "ARCHIVED"], default: "DRAFT", index: true },
  createdBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  publishedAt: { type: Date, default: null },
  previousVersionId: { type: Schema.Types.ObjectId, ref: "Fresh365PlanVersion", default: null },
  effectiveFrom: { type: Date, default: Date.now },
  effectiveTo: { type: Date, default: null },
}, { timestamps: true, versionKey: false });
fresh365PlanVersionSchema.index({ tenantId: 1, code: 1, version: 1 }, { unique: true });

const fresh365SubscriptionSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
  customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  planVersionId: { type: Schema.Types.ObjectId, ref: "Fresh365PlanVersion", required: true },
  planSnapshot: { type: Schema.Types.Mixed, required: true },
  status: { type: String, enum: ["PENDING_PAYMENT", "ACTIVE", "PAUSED", "EXPIRED", "CANCELLED", "REFUNDED"], default: "PENDING_PAYMENT", index: true },
  startsAt: { type: Date, default: null },
  endsAt: { type: Date, default: null },
  pausedAt: { type: Date, default: null },
  paymentIntentId: { type: Schema.Types.ObjectId, ref: "PaymentIntent", default: null },
  idempotencyKey: { type: String, default: null },
  quoteSnapshot: { type: Schema.Types.Mixed, default: null },
  deliveryAddress: { type: Schema.Types.Mixed, default: null },
  pauseReason: { type: String, default: null },
  refundPolicySnapshot: { type: Schema.Types.Mixed, default: null },
  activatedAt: { type: Date, default: null },
  cancelledAt: { type: Date, default: null },
}, { timestamps: true, versionKey: false });
fresh365SubscriptionSchema.index({ customerId: 1, status: 1 });
fresh365SubscriptionSchema.index({ customerId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } });

const fresh365MemberSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  subscriptionId: { type: Schema.Types.ObjectId, ref: "Fresh365Subscription", required: true, index: true },
  customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  name: { type: String, required: true, trim: true },
  phone: { type: String, default: null },
  email: { type: String, default: null },
  status: { type: String, enum: ["PENDING", "ACTIVE", "REMOVED"], default: "PENDING" },
}, { timestamps: true, versionKey: false });

const fresh365BenefitRuleSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
  planVersionId: { type: Schema.Types.ObjectId, ref: "Fresh365PlanVersion", default: null },
  period: { type: String, enum: ["DAILY", "WEEKLY"], required: true },
  productId: { type: Schema.Types.ObjectId, ref: "Product", default: null },
  foodItemId: { type: Schema.Types.ObjectId, ref: "FoodItem", default: null },
  name: { type: String, required: true },
  unit: { type: String, default: "g" },
  allowanceGrams: { type: Number, required: true, min: 1 },
  incrementGrams: { type: Number, default: 50, min: 1 },
  maxVarieties: { type: Number, default: 3, min: 1 },
  active: { type: Boolean, default: true, index: true },
}, { timestamps: true, versionKey: false });

const fresh365EntitlementPeriodSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  subscriptionId: { type: Schema.Types.ObjectId, ref: "Fresh365Subscription", required: true, index: true },
  periodKey: { type: String, required: true },
  period: { type: String, enum: ["DAILY", "WEEKLY"], required: true },
  allowances: { type: Schema.Types.Mixed, default: {} },
  consumed: { type: Schema.Types.Mixed, default: {} },
  reserved: { type: Schema.Types.Mixed, default: {} },
  selectionLockedAt: { type: Date, default: null },
}, { timestamps: true, versionKey: false });
fresh365EntitlementPeriodSchema.index({ subscriptionId: 1, period: 1, periodKey: 1 }, { unique: true });

const fresh365BenefitCampaignSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
  category: { type: String, enum: ["PROMOTION", "GIFT"], required: true },
  title: { type: String, required: true },
  productId: { type: Schema.Types.ObjectId, ref: "Product", default: null },
  foodItemId: { type: Schema.Types.ObjectId, ref: "FoodItem", default: null },
  quantityGrams: { type: Number, required: true, min: 1 },
  target: { type: Schema.Types.Mixed, default: { type: "ALL_ACTIVE_SUBSCRIBERS" } },
  trigger: { type: Schema.Types.Mixed, default: { type: "MANUAL" } },
  budgetQuantity: { type: Number, default: null, min: 1 },
  assignedQuantity: { type: Number, default: 0, min: 0 },
  startsAt: { type: Date, default: null },
  endsAt: { type: Date, default: null },
  active: { type: Boolean, default: true, index: true },
}, { timestamps: true, versionKey: false });

const fresh365BenefitAssignmentSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  campaignId: { type: Schema.Types.ObjectId, ref: "Fresh365BenefitCampaign", default: null },
  subscriptionId: { type: Schema.Types.ObjectId, ref: "Fresh365Subscription", required: true, index: true },
  customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  productId: { type: Schema.Types.ObjectId, ref: "Product", default: null },
  foodItemId: { type: Schema.Types.ObjectId, ref: "FoodItem", default: null },
  quantityGrams: { type: Number, required: true, min: 1 },
  deliveryDate: { type: Date, required: true },
  reason: { type: String, default: "" },
  status: { type: String, enum: ["ASSIGNED", "SCHEDULED", "FULFILLED", "CANCELLED"], default: "ASSIGNED", index: true },
}, { timestamps: true, versionKey: false });

const fresh365LedgerEntrySchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  subscriptionId: { type: Schema.Types.ObjectId, ref: "Fresh365Subscription", required: true, index: true },
  customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  type: { type: String, enum: ["ACTIVATION", "RENEWAL", "REFUND", "ENTITLEMENT_RESERVED", "ENTITLEMENT_CONSUMED", "BENEFIT_ASSIGNED", "BENEFIT_FULFILLED"], required: true },
  quantityGrams: { type: Number, default: 0 },
  amountPaise: { type: Number, default: 0 },
  referenceId: { type: String, default: null },
  metadata: { type: Schema.Types.Mixed, default: {} },
}, { timestamps: true, versionKey: false });

const fresh365SelectionSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", required: true, index: true },
  subscriptionId: { type: Schema.Types.ObjectId, ref: "Fresh365Subscription", required: true, index: true },
  customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  deliveryDate: { type: Date, required: true },
  slotKey: { type: String, default: null },
  cutoffAt: { type: Date, required: true },
  items: { type: [{ productId: { type: Schema.Types.ObjectId, ref: "Product" }, quantityGrams: { type: Number, min: 1 }, isFixed: { type: Boolean, default: false }, isComplimentary: { type: Boolean, default: false } }], default: [] },
  mainVegetableGrams: { type: Number, required: true, min: 0 },
  varietyCount: { type: Number, required: true, min: 0 },
  isDefault: { type: Boolean, default: false },
  status: { type: String, enum: ["DRAFT", "LOCKED", "GENERATED", "CANCELLED"], default: "DRAFT", index: true },
}, { timestamps: true, versionKey: false });
fresh365SelectionSchema.index({ subscriptionId: 1, deliveryDate: 1 }, { unique: true });

const fresh365DeliverySchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", required: true, index: true },
  subscriptionId: { type: Schema.Types.ObjectId, ref: "Fresh365Subscription", required: true, index: true },
  customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  deliveryDate: { type: Date, required: true },
  slotKey: { type: String, default: null, index: true },
  storeId: { type: Schema.Types.ObjectId, ref: "Fresh365Store", default: null, index: true },
  selectionId: { type: Schema.Types.ObjectId, ref: "Fresh365Selection", default: null, index: true },
  packageCode: { type: String, required: true, unique: true },
  qrTokenHash: { type: String, required: true },
  qrIssuedAt: { type: Date, default: null },
  qrPickupVerifiedAt: { type: Date, default: null },
  qrPickupVerifiedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  items: { type: Schema.Types.Mixed, default: [] },
  inventoryReservationIds: { type: [{ type: Schema.Types.ObjectId, ref: "Reservation" }], default: [] },
  stockReservationState: { type: String, enum: ["NONE", "RESERVING", "ALLOCATED", "RELEASED", "CONSUMED"], default: "NONE", index: true },
  partnerId: { type: Schema.Types.ObjectId, ref: "User", default: null },
  status: { type: String, enum: ["SCHEDULED", "CONFIRMED", "PACKING", "PACKED", "READY_FOR_PICKUP", "ASSIGNED", "PICKED_UP", "OUT_FOR_DELIVERY", "DELIVERED", "FAILED", "CANCELLED", "REDISPATCH"], default: "SCHEDULED", index: true },
  packedItems: { type: Schema.Types.Mixed, default: [] },
  customerOtpHash: { type: String, default: null },
  customerOtpExpiresAt: { type: Date, default: null },
  customerOtpAttempts: { type: Number, default: 0 },
  customerOtpVerifiedAt: { type: Date, default: null },
  failedReason: { type: String, default: null },
  redeliveryOf: { type: Schema.Types.ObjectId, ref: "Fresh365Delivery", default: null },
  proofOfDelivery: { type: Schema.Types.Mixed, default: null },
}, { timestamps: true, versionKey: false });
fresh365DeliverySchema.index({ subscriptionId: 1, deliveryDate: 1 }, { unique: true });

const fresh365DeliverySlotSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", required: true, index: true },
  key: { type: String, required: true },
  startTime: { type: String, required: true },
  endTime: { type: String, required: true },
  capacity: { type: Number, required: true, min: 1 },
  active: { type: Boolean, default: true },
}, { timestamps: true, versionKey: false });
fresh365DeliverySlotSchema.index({ branchId: 1, key: 1 }, { unique: true });

const fresh365FulfillmentSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", required: true, index: true },
  storeId: { type: Schema.Types.ObjectId, ref: "Fresh365Store", default: null, index: true },
  customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
  subscriptionId: { type: Schema.Types.ObjectId, ref: "Fresh365Subscription", required: true, index: true },
  deliveryId: { type: Schema.Types.ObjectId, ref: "Fresh365Delivery", required: true, unique: true },
  deliveryDate: { type: Date, required: true, index: true },
  items: { type: Schema.Types.Mixed, default: [] },
  reservationIds: { type: [{ type: Schema.Types.ObjectId, ref: "Reservation" }], default: [] },
  paymentClassification: { type: String, enum: ["PREPAID_SUBSCRIPTION"], default: "PREPAID_SUBSCRIPTION" },
  status: { type: String, enum: ["SCHEDULED", "CONFIRMED", "PACKING", "PACKED", "READY_FOR_PICKUP", "PICKED_UP", "OUT_FOR_DELIVERY", "DELIVERED", "FAILED", "CANCELLED"], default: "SCHEDULED", index: true },
  orderReference: { type: String, required: true, unique: true },
  completedAt: { type: Date, default: null },
}, { timestamps: true, versionKey: false });
fresh365FulfillmentSchema.index({ subscriptionId: 1, deliveryDate: 1 }, { unique: true });

const fresh365EventSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  eventKey: { type: String, required: true, unique: true },
  type: { type: String, required: true, index: true },
  status: { type: String, enum: ["PENDING", "PROCESSING", "COMPLETED", "FAILED"], default: "PENDING", index: true },
  attempts: { type: Number, default: 0 },
  availableAt: { type: Date, default: Date.now, index: true },
  payload: { type: Schema.Types.Mixed, default: {} },
  lastError: { type: String, default: null },
}, { timestamps: true, versionKey: false });

// Fresh365 catalog mapping is additive: it points at the existing Product
// records instead of copying product names, prices or images into a second
// catalog. This keeps inventory and media owned by the normal catalog flow.
const fresh365StoreSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  active: { type: Boolean, default: true, index: true },
  latitude: { type: Number, required: true, min: -90, max: 90 },
  longitude: { type: Number, required: true, min: -180, max: 180 },
  radiusKm: { type: Number, default: 3, min: 0.1, max: 100 },
  schedule: { type: Schema.Types.Mixed, default: {} },
  holidays: { type: [String], default: [] },
  capacityPerDay: { type: Number, default: null, min: 1 },
}, { timestamps: true, versionKey: false });
fresh365StoreSchema.index({ tenantId: 1, branchId: 1, active: 1 });

const fresh365ProductRuleSchema = new Schema({
  tenantId: { type: String, required: true, index: true },
  branchId: { type: Schema.Types.ObjectId, ref: "Branch", required: true, index: true },
  planVersionId: { type: Schema.Types.ObjectId, ref: "Fresh365PlanVersion", required: true, index: true },
  productId: { type: Schema.Types.ObjectId, ref: "Product", required: true, index: true },
  package: { type: String, enum: ["DUO", "FAMILY", "PLUS", "GRAND"], required: true },
  tier: { type: String, enum: ["GOLD", "PLATINUM"], required: true },
  dayOfWeek: { type: Number, min: 0, max: 6, default: null },
  quantityGrams: { type: Number, required: true, min: 1, max: 400 },
  complimentary: { type: Boolean, default: false },
  active: { type: Boolean, default: true, index: true },
  effectiveFrom: { type: Date, default: Date.now },
  effectiveTo: { type: Date, default: null },
}, { timestamps: true, versionKey: false });
fresh365ProductRuleSchema.index({ tenantId: 1, branchId: 1, planVersionId: 1, productId: 1, dayOfWeek: 1 }, { unique: true });

// Defense in depth for tenant data access. Route handlers keep their existing
// ownership checks; this query guard additionally scopes every query/aggregate
// against tenant-owned collections when the authenticated request has a tenant.
// It intentionally leaves the singleton platform settings collections alone.
export function publishedProduct(now=new Date()) {
  return {$and:[
    {listingState:{$in:[null,"APPROVED"]}},
    {$or:[{startsAt:null},{startsAt:{$lte:now}}]},
    {$or:[{endsAt:null},{endsAt:{$gt:now}}]}
  ]};
}
function installTenantQueryGuard(schema: mongoose.Schema) {
  schema.pre(/^(find|count|distinct|update|delete|replace)/, function (this: any, next) {
    const scope = currentTenantScope();
    if (!scope || !schema.path("tenantId")) return next();
    // Authentication endpoints are intentionally public: they must be able
    // to locate an existing account before a tenant context exists. Account
    // authorization still happens after the password/OTP is verified.
    if (schema === userSchema && scope.role === "PUBLIC") return next();
    const readOnlyOperation = ["find", "findOne", "countDocuments", "distinct"].includes(this.op);
    const initialFilter = this.getFilter();
    // Allow a principal to access their own profile by authenticated ID, and
    // allow tenant admins to read a customer profile only after route-level
    // scoped-order ownership checks. Other user lookups stay tenant scoped.
    if (schema === userSchema && scope.userId && initialFilter._id !== undefined && String(initialFilter._id) === scope.userId) return next();
    if (schema === userSchema && readOnlyOperation && initialFilter.role === "CUSTOMER" && scope.authorizedCustomerIds?.length) {
      const selector = initialFilter._id as any;
      const requestedIds = Array.isArray(selector?.$in) ? selector.$in : selector === undefined ? [] : [selector];
      if (requestedIds.length && requestedIds.every((id: unknown) => scope.authorizedCustomerIds!.includes(String(id)))) return next();
    }
    if ([orderSchema, serviceOrderSchema].includes(schema as any) && scope.role === "CUSTOMER" && String(this.getFilter().customerId ?? "") === scope.userId) return next();
    const inheritable = [couponSchema, productSchema, catalogCategorySchema, catalogServiceCategorySchema, bannerSchema, comboOfferSchema, pricingRuleSchema, vendorOfferSchema].includes(schema as any);
    const branchScoped = Boolean(schema.path("branchId") && (scope.role === "BRANCH_ADMIN" || scope.branchIds.length));
    const predicates: Record<string, unknown>[] = [];
    if (schema===productSchema && ["CUSTOMER","PUBLIC"].includes(scope.role) &&
        (readOnlyOperation || this.getUpdate()?.$inc?.stock<0)) predicates.push(publishedProduct());
    if (scope.legacyOnly) {
      predicates.push({ tenantId: null });
      if (branchScoped) predicates.push({ branchId: null });
    } else if (readOnlyOperation && inheritable && branchScoped) {
      predicates.push({ $or: [
        { tenantId: scope.tenantId, branchId: { $in: scope.branchIds } },
        { tenantId: scope.tenantId, branchId: null },
        { tenantId: null, branchId: null },
      ] });
    } else if (readOnlyOperation && inheritable) {
      predicates.push({ tenantId: { $in: [scope.tenantId, null] } });
    } else {
      predicates.push({ tenantId: scope.tenantId });
      if (branchScoped) predicates.push({ branchId: { $in: scope.branchIds } });
    }
    this.setQuery({ $and: [initialFilter, ...predicates] });
    const update = this.getUpdate() as Record<string, any> | null;
    if (update) {
      const isOperatorUpdate = Object.keys(update).some((key) => key.startsWith("$"));
      if (!isOperatorUpdate) {
        const replacement: Record<string, any> = { ...update, tenantId: scope.tenantId };
        if (schema.path("branchId") && scope.branchIds.length === 1) replacement.branchId ??= scope.branchIds[0];
        this.setUpdate({ $set: replacement });
      } else {
        const set = update.$set ?? (update.$set = {});
        set.tenantId = scope.tenantId;
        if (update.$unset) delete update.$unset.tenantId;
        if (schema.path("branchId") && scope.branchIds.length === 1 && !set.branchId) set.branchId = scope.branchIds[0];
        if (schema.path("branchId") && set.branchId && scope.branchIds.length && !scope.branchIds.includes(String(set.branchId))) return next(new Error("BRANCH_SCOPE_FORBIDDEN"));
        if (schema.path("branchId") && scope.branchIds.length && update.$unset?.branchId !== undefined) return next(new Error("BRANCH_SCOPE_FORBIDDEN"));
      }
    }
    next();
  });
  schema.pre("aggregate", function (this: any, next) {
    const scope = currentTenantScope();
    if (!scope || !schema.path("tenantId")) return next();
    const pipeline = this.pipeline();
    const inheritable = [couponSchema, productSchema, catalogCategorySchema, catalogServiceCategorySchema, bannerSchema, comboOfferSchema, pricingRuleSchema, vendorOfferSchema].includes(schema as any);
    const branchScoped = Boolean(schema.path("branchId") && (scope.role === "BRANCH_ADMIN" || scope.branchIds.length));
    const match = scope.legacyOnly
      ? { $match: { tenantId: null, ...(branchScoped ? { branchId: null } : {}) } }
      : { $match: inheritable && branchScoped
        ? { $or: [{ tenantId: scope.tenantId, branchId: { $in: scope.branchIds } }, { tenantId: scope.tenantId, branchId: null }, { tenantId: null, branchId: null }] }
        : { tenantId: inheritable ? { $in: [scope.tenantId, null] } : scope.tenantId, ...(branchScoped ? { branchId: { $in: scope.branchIds } } : {}) } };
    const geoNearIndex = pipeline.findIndex((stage: Record<string, unknown>) => "$geoNear" in stage);
    pipeline.splice(geoNearIndex === 0 ? 1 : 0, 0, match);
    if(schema===productSchema && ["CUSTOMER","PUBLIC"].includes(scope.role))pipeline.splice(geoNearIndex===0?2:1,0,{$match:publishedProduct()});
    next();
  });
  schema.pre("save", function (this: any, next) {
    const scope = currentTenantScope();
    if (!scope || !schema.path("tenantId")) return next();
    if (schema === userSchema && scope.role === "PUBLIC") return next();
    if (!this.isNew && this.get("tenantId") !== scope.tenantId) return next(new Error("INHERITED_RECORD_READ_ONLY"));
    if (this.get("tenantId") && this.get("tenantId") !== scope.tenantId) return next(new Error("TENANT_SCOPE_FORBIDDEN"));
    this.set("tenantId", scope.tenantId);
    if (schema !== userSchema && schema.path("branchId") && scope.branchIds.length === 1 && !this.get("branchId")) this.set("branchId", scope.branchIds[0]);
    if (schema.path("branchId") && (scope.role === "BRANCH_ADMIN" || scope.branchIds.length)) {
      const branchId = this.get("branchId");
      if (branchId && !scope.branchIds.includes(String(branchId))) return next(new Error("BRANCH_SCOPE_FORBIDDEN"));
      if (scope.role === "BRANCH_ADMIN" && !branchId) return next(new Error("BRANCH_SCOPE_FORBIDDEN"));
    }
    next();
  });
}

for (const schema of [userSchema, restaurantSchema, foodItemSchema, couponSchema, orderSchema, productSchema, catalogCategorySchema, catalogServiceCategorySchema, bannerSchema, comboOfferSchema, serviceOrderSchema, vendorOfferSchema, pricingRuleSchema, reservationSchema, auditLogSchema, orderRatingSchema, reviewSchema, supportTicketSchema, vendorSettlementSchema, partnerSettlementSchema, fresh365PlanVersionSchema, fresh365SubscriptionSchema, fresh365MemberSchema, fresh365BenefitRuleSchema, fresh365EntitlementPeriodSchema, fresh365BenefitCampaignSchema, fresh365BenefitAssignmentSchema, fresh365LedgerEntrySchema, fresh365SelectionSchema, fresh365DeliverySchema, fresh365DeliverySlotSchema, fresh365FulfillmentSchema, fresh365EventSchema, fresh365StoreSchema, fresh365ProductRuleSchema]) {
  installTenantQueryGuard(schema);
}

export const Product = model("Product", productSchema);
export const CatalogCategory = model("CatalogCategory", catalogCategorySchema);
export const CatalogServiceCategory = model("CatalogServiceCategory", catalogServiceCategorySchema);
export const CatalogChange = model("CatalogChange", catalogChangeSchema);
export const Banner = model("Banner", bannerSchema);
export const ComboOffer = model("ComboOffer", comboOfferSchema);
export const Reservation = model("Reservation", reservationSchema);
export const ServiceOrder = model("ServiceOrder", serviceOrderSchema);
export const PaymentIntent = model("PaymentIntent", paymentIntentSchema);
export const VendorOffer = model("VendorOffer", vendorOfferSchema);
export const PricingRule = model("PricingRule", pricingRuleSchema);
export const PricingSettings = model("PricingSettings", pricingSettingsSchema);

export const User = model("User", userSchema);
export const Session = model("Session", sessionSchema);
export const Otp = model("Otp", otpSchema);
export const Role = model("Role", roleSchema);
export const Restaurant = model("Restaurant", restaurantSchema);
export const FoodItem = model("FoodItem", foodItemSchema);
export const Coupon = model("Coupon", couponSchema);
export const Order = model("Order", orderSchema);
export const Setting = model("Setting", settingSchema);
export const PlatformConfiguration = model("PlatformConfiguration", platformConfigurationSchema);
export const ServiceConfig = model("ServiceConfig", serviceConfigSchema);
export const VendorSettlement = model("VendorSettlement", vendorSettlementSchema);
export const PartnerSettlement = model("PartnerSettlement", partnerSettlementSchema);
export const AuditLog = model("AuditLog", auditLogSchema);
export const Counter = model("Counter", counterSchema);
export const DeviceToken = model("DeviceToken", deviceTokenSchema);
export const Notification = model("Notification", notificationSchema);
export const PushCampaign = model("PushCampaign", pushCampaignSchema);
export const OrderRating = model("OrderRating", orderRatingSchema);
export const Review = model("Review", reviewSchema);
export const SupportTicket = model("SupportTicket", supportTicketSchema);
export const UserSearchHistory = model("UserSearchHistory", userSearchHistorySchema);
export const UserBehaviorEvent = model("UserBehaviorEvent", userBehaviorEventSchema);
export const RecSettings = model("RecSettings", recSettingsSchema);
export const Tenant = model("Tenant", tenantSchema);
export const Branch = model("Branch", branchSchema);
export const City = model("City", citySchema);
export const TenantConfigHistory = model("TenantConfigHistory", tenantConfigHistorySchema);
export const SubscriptionPlan = model("SubscriptionPlan", subscriptionPlanSchema);
export const Fresh365PlanVersion = model("Fresh365PlanVersion", fresh365PlanVersionSchema);
export const Fresh365Subscription = model("Fresh365Subscription", fresh365SubscriptionSchema);
export const Fresh365Member = model("Fresh365Member", fresh365MemberSchema);
export const Fresh365BenefitRule = model("Fresh365BenefitRule", fresh365BenefitRuleSchema);
export const Fresh365EntitlementPeriod = model("Fresh365EntitlementPeriod", fresh365EntitlementPeriodSchema);
export const Fresh365BenefitCampaign = model("Fresh365BenefitCampaign", fresh365BenefitCampaignSchema);
export const Fresh365BenefitAssignment = model("Fresh365BenefitAssignment", fresh365BenefitAssignmentSchema);
export const Fresh365LedgerEntry = model("Fresh365LedgerEntry", fresh365LedgerEntrySchema);
export const Fresh365Selection = model("Fresh365Selection", fresh365SelectionSchema);
export const Fresh365Delivery = model("Fresh365Delivery", fresh365DeliverySchema);
export const Fresh365DeliverySlot = model("Fresh365DeliverySlot", fresh365DeliverySlotSchema);
export const Fresh365Fulfillment = model("Fresh365Fulfillment", fresh365FulfillmentSchema);
export const Fresh365Event = model("Fresh365Event", fresh365EventSchema);
export const Fresh365Store = model("Fresh365Store", fresh365StoreSchema);
export const Fresh365ProductRule = model("Fresh365ProductRule", fresh365ProductRuleSchema);


export type UserDoc = InferSchemaType<typeof userSchema> & { _id: mongoose.Types.ObjectId };
export type RestaurantDoc = InferSchemaType<typeof restaurantSchema> & { _id: mongoose.Types.ObjectId };
export type FoodItemDoc = InferSchemaType<typeof foodItemSchema> & { _id: mongoose.Types.ObjectId };
export type UserSearchHistoryDoc = InferSchemaType<typeof userSearchHistorySchema> & { _id: mongoose.Types.ObjectId };
export type UserBehaviorEventDoc = InferSchemaType<typeof userBehaviorEventSchema> & { _id: mongoose.Types.ObjectId };
export type OrderDoc = InferSchemaType<typeof orderSchema> & { _id: mongoose.Types.ObjectId };

/** Atomic, gap-free order numbering — the Mongo equivalent of an AUTOINCREMENT. */
export async function nextSequence(name: string): Promise<number> {
  const doc = await Counter.findByIdAndUpdate(name, { $inc: { seq: 1 } }, { new: true, upsert: true }).lean();
  return doc!.seq;
}
