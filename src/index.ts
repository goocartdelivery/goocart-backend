import { termExpired } from "./lib/subscription.js";
import dotenv from "dotenv";
import http from "node:http";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { connectDb, dbName, disconnectDb, isDbReady } from "./lib/db.js";
import { attachUser } from "./lib/auth.js";
import { runWithTenantScope } from "./lib/tenantContext.js";
import { authRouter } from "./routes/auth.js";
import { catalogRouter } from "./routes/catalog.js";
import { ordersRouter } from "./routes/orders.js";
import { portalRouter } from "./routes/portal.js";
import { vendorRouter } from "./routes/vendor.js";
import { adminRouter } from "./routes/admin.js";
import { partnerRouter } from "./routes/partner.js";
import { customerRouter } from "./routes/customer.js";
import { recommendationsRouter } from "./routes/recommendations.js";
import { notificationsRouter } from "./routes/notifications.js";
import { tenantsRouter } from "./routes/tenants.js";
import { configurationRouter } from "./routes/configuration.js";
import { Branch, Order, ServiceOrder, SubscriptionPlan, Tenant } from "./models.js";
import { fail, ok } from "./lib/http.js";
import { initRealtime } from "./lib/realtime.js";
import { startAcceptanceWatchdog } from "./lib/acceptanceWatchdog.js";
import { startDeliveryAutoCancel } from "./lib/deliveryAutoCancel.js";
import { startReservationWatchdog } from "./lib/inventory.js";
import { startFresh365Worker } from "./lib/fresh365Jobs.js";
import { startPushCampaignWorker } from "./lib/pushCampaigns.js";
import { corsOrigin } from "./lib/cors.js";
import { requestId, requestLog } from "./lib/requestLog.js";
import { getLegacyCommerceAsset } from "./lib/s3.js";
import { operations } from "./lib/operations.js";
import "./routes/stock.js";
import "./routes/catalogImport.js";
import "./routes/statements.js";
import { reconcileAccounts } from "./routes/financeOperations.js";
import { expireCredits } from "./routes/credits.js";
import { razorpayWebhook, reconcilePayments } from "./routes/gateway.js";
import { homepage } from "./routes/homepage.js";
import { reconcileRewards } from "./lib/rewardPool.js";
import { processTerms } from "./routes/franchise.js";
import { serviceabilityRouter } from "./routes/serviceability.js";
import { verifyServiceabilityProof } from "./lib/serviceabilityProof.js";
import { isBranchOpen } from "./lib/branchSchedule.js";
import { fresh365Router } from "./routes/fresh365.js";
import { syncRouter } from "./routes/sync.js";
import { reviewsRouter, adminReviewsRouter } from "./routes/reviews.js";

dotenv.config();
// Local secrets can be split from the Atlas connection file. Both files are
// ignored by Git; production continues to use host-managed environment vars.
// The disposable local QA stack deliberately supplies provider credentials as
// empty values. Do not let a developer's ignored email file override them.
if (process.env.GOOCART_QA !== "1") dotenv.config({ path: ".env.email", override: true });

const app = express();
const PORT = Number(process.env.PORT) || 3001;
app.set("trust proxy", 1);

// Standard security headers (HSTS, no-sniff, frame-deny, etc.) for a
// JSON-only API. CSP is irrelevant here since no HTML is served.
app.use(helmet({ contentSecurityPolicy: false }));

// Browsers are restricted to the configured origins; native apps send no
// Origin header and are unaffected. In production, ALLOWED_ORIGINS must be
// explicit for browser clients because credentials are enabled.
app.use(
  cors({
    credentials: true,
    origin: corsOrigin,
    exposedHeaders: ["x-request-id"],
  }),
);
// 6mb accommodates a single base64-encoded photo (shop/menu-item/partner
// images are compressed client-side before upload); everything else on this
// API is small JSON.
app.use(requestId);
// Access log: METHOD /path → status (duration). Socket.IO polls are skipped.
app.use(requestLog);
// Parse after request IDs/logging so malformed payloads remain traceable.
const gatewayPath="/api/v1/payments/razorpay/webhook";
app.post(gatewayPath,express.raw({type:"application/json",limit:"256kb",inflate:false}));
app.use(express.json({ limit: "6mb" }));

// Liveness is process-only and must remain available if MongoDB is down.
app.get("/health/live", (_req, res) => res.status(200).json(ok({ status: "alive" })));

// Serverless platforms start a fresh process per cold start, so the database
// connection is established on demand rather than once at boot. connectDb()
// caches its promise, so a warm invocation reuses the existing pool.
app.use(async (_req, res, next) => {
  try {
    await connectDb();
    next();
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "database.unavailable", name: error instanceof Error ? error.name : "UnknownError" }));
    res.status(503).json(
      fail("DATABASE_UNAVAILABLE", "Could not reach the database. Check MONGODB_URI and that this host's IP is allowed in Atlas -> Network Access."),
    );
  }
});

app.post(gatewayPath,razorpayWebhook);
app.use(attachUser);
// Tenant context is derived only from the authenticated account. The models
// use this context to add tenant predicates to reads, writes and aggregations.
app.use(async (req: any, res, next) => {
  const user = req.user;
  const tenantRoles = ["FRANCHISE_ADMIN", "BRANCH_ADMIN", "VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF", "DELIVERY_PARTNER"];
  if (user && tenantRoles.includes(user.role) && !user.tenantId) {
    if (["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(user.role)) return res.status(403).json(fail("TENANT_SCOPE_MISSING", "This administrator is not assigned to a franchise."));
    return runWithTenantScope({ tenantId: null, role: user.role, branchIds: [], userId: String(user._id), legacyOnly: true }, next);
  }
  // Customer accounts may retain a legacy tenantId from before location-based
  // branch selection. For customers, the verified x-goocart-branch context
  // below is authoritative; Admin/vendor/partner accounts remain strict.
  if (user?.tenantId && user.role !== "CUSTOMER") {
    try {
      const tenant: any = await Tenant.findOne({ tenantId: user.tenantId }).lean();
      if (!tenant) return res.status(403).json(fail("TENANT_INVALID", "This account is not assigned to a valid franchise."));
      const tenantAppRole = ["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF", "DELIVERY_PARTNER"].includes(user.role);
      if (tenantAppRole && (tenant.status !== "ACTIVE" || !["ACTIVE", "TRIAL"].includes(tenant.subscriptionStatus ?? "TRIAL") || termExpired(tenant))) {
        return res.status(403).json(fail("TENANT_INACTIVE", "This franchise is not currently active."));
      }
      if (tenantAppRole && tenant.planId) {
        const plan: any = await SubscriptionPlan.findById(tenant.planId, { active: 1 }).lean();
        if (!plan?.active) return res.status(403).json(fail("PLAN_INACTIVE", "This franchise subscription plan is inactive."));
      }
    } catch {
      return res.status(503).json(fail("TENANT_LOOKUP_FAILED", "Unable to verify franchise access."));
    }
    const assigned = (user.assignedBranchIds ?? []).map((id: unknown) => String(id));
    if (user.role === "BRANCH_ADMIN" && assigned.length === 0) return res.status(403).json(fail("BRANCH_SCOPE_MISSING", "No branches are assigned to this account."));
    // Franchise admins are tenant-wide by default, but the Admin console can
    // select a working branch. Honour that server-side selection so every
    // subsequent model query and mutation (including live orders) is scoped to
    // the selected branch. Never trust a branch from the client until it has
    // been verified against the authenticated tenant and branch assignments.
    const selectedAdminBranch = [
      req.get("x-goocart-branch"),
      req.query?.branchId,
    ].map((value) => String(value ?? "").trim()).find(Boolean) ?? "";
    let selectedBranchIds: string[] | null = null;
    if (["FRANCHISE_ADMIN", "BRANCH_ADMIN"].includes(user.role) && selectedAdminBranch) {
      if (user.role === "BRANCH_ADMIN" && !assigned.includes(selectedAdminBranch)) {
        return res.status(403).json(fail("BRANCH_SCOPE_FORBIDDEN", "This branch is not assigned to your account."));
      }
      const selected = await Branch.findOne({ _id: selectedAdminBranch, tenantId: user.tenantId, status: "ACTIVE" }, { _id: 1 }).lean().catch(() => null);
      if (!selected) return res.status(403).json(fail("BRANCH_SCOPE_FORBIDDEN", "This branch is not part of your franchise."));
      selectedBranchIds = [String(selected._id)];
    }
    // A single-branch franchise has an unambiguous working scope. Resolve it
    // server-side as a compatibility fallback for older Admin bundles or
    // reverse proxies that do not forward x-goocart-branch yet. Do not make
    // this fallback for multi-branch franchises, where explicit selection is
    // required to prevent cross-branch order access.
    if (user.role === "FRANCHISE_ADMIN" && !selectedBranchIds) {
      const onlyBranches: any[] = await Branch.find({ tenantId: user.tenantId, status: "ACTIVE" }, { _id: 1 }).limit(2).lean();
      if (onlyBranches.length === 1) selectedBranchIds = [String(onlyBranches[0]._id)];
    }
    const roleBranches = user.role === "BRANCH_ADMIN"
      ? (selectedBranchIds ?? assigned)
      : user.role === "CUSTOMER"
        ? [...new Set([...assigned, ...(user.branchId ? [String(user.branchId)] : [])])]
      : ["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF", "DELIVERY_PARTNER"].includes(user.role)
        ? [...new Set([...assigned, ...(user.branchId ? [String(user.branchId)] : [])])]
        : [];
    return runWithTenantScope({ tenantId: user.tenantId, role: user.role, branchIds: roleBranches, userId: String(user._id), ...(user.vendorId ? { vendorId: String(user.vendorId) } : {}) }, next);
  }
  // Customers and anonymous catalog requests may opt into a public branch.
  // Resolve that branch server-side; never accept a tenant ID as authority.
  let requestedBranch = (!user || user?.role === "CUSTOMER")
    ? String(req.get("x-goocart-branch") ?? req.query?.branchId ?? req.body?.branchId ?? "").trim()
    : "";
  const clientSelectedBranch = Boolean(requestedBranch);
  if (clientSelectedBranch && [req.query?.branchId, req.body?.branchId]
    .some((value) => value !== undefined && String(value).trim() !== requestedBranch)) {
    return res.status(403).json(fail("BRANCH_CONTEXT_MISMATCH", "The selected branch does not match this request."));
  }
  const ownedOrderId = req.params?.id ?? req.body?.orderId ?? req.query?.orderId;
  if (!requestedBranch && user?.role === "CUSTOMER" && ownedOrderId) {
    const [foodOrder, serviceOrder]: any[] = await Promise.all([
      Order.findOne({ _id: ownedOrderId, customerId: user._id }, { branchId: 1 }).lean().catch(() => null),
      ServiceOrder.findOne({ _id: ownedOrderId, customerId: user._id }, { branchId: 1 }).lean().catch(() => null),
    ]);
    const ownedOrder = foodOrder ?? serviceOrder;
    if (ownedOrder?.branchId) requestedBranch = String(ownedOrder.branchId);
  }
  // Authenticated customers that already have an assigned branch (for
  // example, after onboarding or a verified location selection) should not
  // silently fall back to the legacy unscoped catalog when the client omits
  // the branch header. The branch is still revalidated below for active
  // tenant/plan state, and checkout independently revalidates serviceability.
  // This preserves tenant isolation while keeping older clients compatible
  // with the branch-aware API contract.
  if (!requestedBranch && user?.role === "CUSTOMER" && user.tenantId && user.branchId) {
    const assignedBranch = await Branch.findOne({ _id: user.branchId, tenantId: user.tenantId }).lean().catch(() => null);
    if (!assignedBranch) {
      return res.status(403).json(fail("BRANCH_SCOPE_INVALID", "This account is not assigned to a valid branch."));
    }
    requestedBranch = String(assignedBranch._id);
  }
  if (requestedBranch) {
    if (clientSelectedBranch) {
      const proof = verifyServiceabilityProof(String(req.get("x-goocart-serviceability") ?? ""));
      const requestedService = String(req.get("x-goocart-service") ?? "").trim().toUpperCase();
      if (!proof || proof.branchId !== requestedBranch || proof.service !== requestedService) {
        return res.status(403).json(fail("SERVICEABILITY_PROOF_REQUIRED", "Check service coverage for this location again."));
      }
    }
    try {
      const branch: any = await Branch.findById(requestedBranch).lean();
      const tenant: any = branch ? await Tenant.findOne({ tenantId: branch.tenantId }).lean() : null;
      const plan: any = tenant?.planId ? await SubscriptionPlan.findById(tenant.planId, { active: 1, services: 1 }).lean() : null;
      if (!branch || branch.status !== "ACTIVE" || tenant?.status !== "ACTIVE" || (tenant.subscriptionStatus && !["ACTIVE", "TRIAL"].includes(tenant.subscriptionStatus)) || termExpired(tenant) || (tenant.planId && !plan?.active)) return res.status(404).json(fail("BRANCH_UNAVAILABLE", "The selected branch is unavailable."));
      if (clientSelectedBranch) {
        const proof = verifyServiceabilityProof(String(req.get("x-goocart-serviceability") ?? ""));
        if (!proof || proof.tenantId !== branch.tenantId || !tenant.services?.some((value: unknown) => String(value).trim().toUpperCase() === proof.service) ||
          (tenant.planId && !plan?.services?.some((value: unknown) => String(value).trim().toUpperCase() === proof.service))) {
          return res.status(403).json(fail("SERVICEABILITY_CONTEXT_INVALID", "The selected branch does not serve this service."));
        }
        if (!isBranchOpen(branch.schedule, proof.service)) {
          return res.status(409).json(fail("BRANCH_CLOSED", "This branch is closed for the selected service. Check coverage again."));
        }
      }
      return runWithTenantScope({ tenantId: branch.tenantId, role: user?.role ?? "PUBLIC", branchIds: [String(branch._id)], ...(user ? { userId: String(user._id) } : {}) }, next);
    } catch {
      return res.status(400).json(fail("INVALID_BRANCH", "The selected branch is invalid."));
    }
  }
  if (!user || user.role === "CUSTOMER" || ["VENDOR_OWNER", "VENDOR_MANAGER", "VENDOR_STAFF", "DELIVERY_PARTNER"].includes(user.role)) {
    return runWithTenantScope({ tenantId: null, role: user?.role ?? "PUBLIC", branchIds: [], ...(user ? { userId: String(user._id) } : {}), legacyOnly: true }, next);
  }
  next();
});

// Liveness probe that also reports whether Mongo is actually reachable, so a
// deploy that starts but can't reach Atlas is visible rather than silent.
app.get("/health", async (_req, res) => {
  const mongoose = await import("mongoose");
  const states = ["disconnected", "connected", "connecting", "disconnecting"];
  res.json(ok({ status: "up", database: dbName(), mongo: states[mongoose.default.connection.readyState] ?? "unknown" }));
});

app.get("/health/ready", (_req, res) => {
  const ready = isDbReady();
  res.status(ready ? 200 : 503).json(ready
    ? ok({ status: "ready", database: dbName(), mongo: "connected" })
    : fail("DATABASE_UNAVAILABLE", "The service is not ready to accept database requests."));
});

// Older catalog records store image URLs under this API path. Serve only
// simple image filenames from the existing commerce asset prefixes in S3.
app.get("/api/v1/commerce/assets/:filename", async (req, res) => {
  const filename = String(req.params.filename ?? "");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,200}$/.test(filename) || !/\.(?:avif|gif|jpe?g|png|webp)$/i.test(filename)) {
    return res.status(404).json(fail("ASSET_NOT_FOUND", "Image not found."));
  }
  try {
    const asset = await getLegacyCommerceAsset(filename);
    if (!asset || !/^image\/(?:avif|gif|jpeg|png|webp)$/i.test(asset.contentType)) {
      return res.status(404).json(fail("ASSET_NOT_FOUND", "Image not found."));
    }
    res.setHeader("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type(asset.contentType).send(asset.buffer);
  } catch (error) {
    console.error("Legacy catalog image lookup failed:", error instanceof Error ? error.message : error);
    res.status(503).json(fail("ASSET_UNAVAILABLE", "Image storage is temporarily unavailable."));
  }
});

app.use("/api/v1/auth", authRouter);
app.use("/api/v1/serviceability", serviceabilityRouter);
// The web portal predates the versioned mobile API and keeps this shorter
// path. Both mounts share the same users and sessions in Atlas.
app.use("/api/auth", authRouter);
app.use("/api/v1/catalog", catalogRouter);
app.use("/api/v1/orders", ordersRouter);

// Restaurant/menu management for the Vendor app, ownership assignment for the
// Admin web app, and online-status for the Delivery Partner app. Each is
// gated to its role by requireRole() inside the router itself.
app.use("/api/v1/vendor", vendorRouter);
app.use("/api/v1/admin/reviews", adminReviewsRouter);
app.use("/api/v1/admin", adminRouter);
app.use("/api/v1/partner", partnerRouter);
app.use("/api/v1/customer", customerRouter);
app.use("/api/v1/customer/reviews", reviewsRouter);
// Personalization lives under the same customer namespace so a single auth
// context serves both the store/food APIs and the recommendation engine.
app.use("/api/v1/customer", recommendationsRouter);
app.use("/api/v1/notifications", notificationsRouter);
app.use("/api/v1/homepage", homepage);
app.use("/api/v1/operations", operations);
app.use("/api/v1/tenants", tenantsRouter);
app.use("/api/v1/configuration", configurationRouter);
app.use("/api/v1/fresh365", fresh365Router);
app.use("/api/v1/sync", syncRouter);

// Vendor / delivery-partner / admin web portal. Kept on the legacy
// /api/goocart path so the existing UI needs no change.
app.use("/api/goocart", portalRouter);

app.use((_req, res) => res.status(404).json(fail("NOT_FOUND", "No such endpoint")));

// Final safety net: an unhandled throw returns the standard envelope rather
// than an HTML stack trace the mobile client cannot parse.
app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const requestId = (req as express.Request & { requestId?: string }).requestId;
  console.error(JSON.stringify({ level: "error", event: "http.unhandled_error", requestId, name: err instanceof Error ? err.name : "UnknownError" }));
  const httpError = err as { status?: number; type?: string };
  if (httpError?.status === 400 && httpError.type === "entity.parse.failed") return res.status(400).json(fail("INVALID_JSON", "Request body must contain valid JSON."));
  if (httpError?.status === 413) return res.status(413).json(fail("PAYLOAD_TOO_LARGE", "Request body exceeds the 6 MB limit."));
  res.status(500).json(fail("INTERNAL_ERROR", "Something went wrong."));
});

// Exported for serverless hosts (Vercel), which import the app and handle
// listening themselves. Calling app.listen() there would hang the function.
// NOTE: Socket.IO needs a persistent process to hold connections open, which
// a serverless function cannot do — realtime only exists on the host that
// actually calls httpServer.listen() below (Render, per render.yaml). A
// Vercel deployment of this app would serve REST fine but with no realtime.
export default app;

// Only bind a port when started directly, e.g. `npm run dev` or `npm start`.
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

if (!isServerless) {
  const httpServer = http.createServer(app);
  const realtime = initRealtime(httpServer);
  const workerTimers: NodeJS.Timeout[] = [];

  const startWorkers = () => {
    workerTimers.push(setInterval(() => {
      if (isDbReady()) void reconcileAccounts().catch(()=>console.error("Account reconciliation failed"));
      if (isDbReady()) void expireCredits().catch(() => console.error("Credit expiry failed"));
      if (isDbReady()) void reconcilePayments().catch(() => console.error("Payment reconciliation failed"));
      if (isDbReady()) void reconcileRewards().catch(() => console.error("Reward reconciliation failed"));
      if (isDbReady()) void processTerms().catch(() => console.error("Subscription review failed"));
    }, 60_000));
    workerTimers.push(startAcceptanceWatchdog(), startReservationWatchdog(), startDeliveryAutoCancel(), startPushCampaignWorker(), startFresh365Worker());
  };

  connectDb()
    .then(() => {
      // "connected" listener in db.ts already logs success.
      startWorkers();
    })
    .catch((e) => {
      // Log loudly but keep serving: watchdogs / requests will retry connectDb().
      // /health reports the real state instead of the process vanishing.
      console.error(JSON.stringify({ level: "error", event: "database.startup_unavailable", name: e instanceof Error ? e.name : "UnknownError" }));
      console.error("Check MONGODB_URI in goocart-backend/.env, DNS, and Atlas → Network Access (allow this IP or 0.0.0.0/0 for dev).");
      // Still start watchdogs — they no-op until Atlas is reachable again.
      startWorkers();
    });

  // No host argument => Node binds the default dual-stack address (:: on
  // IPv6-capable platforms, which accepts IPv4 too). Binding "0.0.0.0"
  // explicitly would leave IPv6 localhost (::1) unreachable — and browsers
  // on Windows often resolve `localhost` to ::1 first, producing spurious
  // network failures behind the same-origin fetch.
  httpServer.listen(PORT, () => {
    console.log(`Goocart API listening on port ${PORT} (IPv4 + IPv6)`);
    console.log(`Health check: http://localhost:${PORT}/health`);
    console.log(`Realtime (Socket.IO) is live on the same port.`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ level: "info", event: "process.shutdown", signal }));
    for (const timer of workerTimers) clearInterval(timer);
    const forceExit = setTimeout(() => process.exit(1), 10_000).unref();
    realtime.close(async () => {
      try {
        await disconnectDb();
        clearTimeout(forceExit);
        process.exit(0);
      } catch {
        process.exit(1);
      }
    });
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}
