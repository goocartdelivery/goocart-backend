# GooCart Backend Project Audit

**Audit date:** 2026-12-19  
**Audited revision:** `main` at `99d1d38` (`Harden tenant customer access and add ownership report`)  
**Audit method:** Read-only source review. No application code was changed for this audit, no database was connected, and no migration, test suite, or production deployment was run during the review.

## 1. Executive summary

The Backend is an active Node.js/TypeScript, Express, MongoDB/Mongoose service with Socket.IO. It has mature single-platform commerce and operations features and substantial franchise/branch foundations: tenant, city, branch and subscription models; tenant context middleware; scoped query guards; franchise administration APIs; configuration inheritance/history; and tenant-aware vendor/order workflows.

The code is **not yet verified as an end-to-end multi-tenant platform**. Existing records still need an authoritative ownership map and a reviewed backfill. Tenant guards cover a defined group of Mongoose models, while other data and execution paths rely on route-specific checks or global behavior. Public requests can select a known branch ID, but there is no GPS/address/pincode-to-serviceable-branch resolver. The Admin routes and backend roles use static allowlists; the `Role` model does not establish a runtime-configurable permission system. Several financial, subscription and service workflows remain incomplete or manual.

The current source supports these verification claims:

- `npm run build` and `npm run typecheck` passed for revision `99d1d38` in the preceding Backend work session.
- The complete `npm test` suite was **not completed**. Its default MongoDB test server started downloading an approximately 781 MB binary; that run was stopped early to avoid unnecessary disk use. Syntax checks alone do not verify integration behavior.
- No MongoDB data, indexes, S3 objects, external provider response, deployed EC2 image, or mobile client compatibility was inspected during this audit.

### Headline readiness

| Domain | Audit status | Assessment |
|---|---|---|
| Build and type safety | **1. Implemented and verified** | Build and no-emit typecheck passed for the audited snapshot. This is not a runtime verification. |
| Core catalog/order operations | **2. Implemented but unverified** | Routes, models, transactional/reservation logic and regression tests exist; live flows were not exercised. |
| Franchise/branch model and APIs | **3. Partially implemented** | CRUD and tenant context exist; record ownership mapping, branch resolution and complete scope coverage remain. |
| Tenant isolation | **6. Requires upgrade** | Selected-model middleware and route checks exist, but a complete negative isolation proof across all APIs, workers, exports and raw queries is absent. |
| Role/permission management | **3. Partially implemented** | Static admin role and vendor permission checks exist; dynamic permission administration is not present in the inspected API. |
| Legacy data migration | **4. Missing** | A read-only ownership report exists; no business-approved map or franchise/branch backfill exists. |
| Dynamic configuration | **3. Partially implemented** | Deep inheritance and history exist; not all clients or business settings are proven to use the config source of truth. |
| Payments and finance | **3. Partially implemented** | Razorpay intents/verification and manual settlement records exist; webhook recovery, complete refunds and actual payout transfer/reconciliation are not established. |
| API contracts and full regression | **3. Partially implemented** | Hand-maintained API docs and integration tests exist; no generated OpenAPI contract and no current full suite result. |

## 2. Classification definitions

1. **Implemented and verified** — source is present and the relevant check/test completed successfully for the audited revision. It does not imply production deployment verification.
2. **Implemented but unverified** — source is present, but its runtime behavior or current integration was not exercised.
3. **Partially implemented** — meaningful code exists, but one or more material requirements or workflows are absent.
4. **Missing** — no implementation was found in the reviewed Backend source.
5. **Broken** — a concrete source-level defect or incompatible path is evident; production impact may still need reproduction.
6. **Requires upgrade** — the current design must change to satisfy the target multi-tenant, multi-franchise, multi-branch requirement.

## 3. Repository and stack

The Backend source root is `goocart-backend/`. The working tree at audit time contains the pushed revision plus local changes that were not part of this audit: deletions of `fooditems_backup.json` and `restaurants_backup.json`, an untracked audit-doc ZIP, and untracked audit documents. Those items were not inspected as application data or changed here. The audit document itself is a new documentation file.

| Layer | Current implementation | Key dependencies / source |
|---|---|---|
| Runtime and language | Node.js `>=22.12.0`, TypeScript, ES modules | `package.json`, `tsconfig.json` |
| HTTP API | Express 4, JSON APIs, Helmet and CORS | [src/index.ts](../src/index.ts#L1), [src/lib/http.ts](../src/lib/http.ts) |
| Persistence | MongoDB with Mongoose 8 schemas and middleware | [src/lib/db.ts](../src/lib/db.ts), [src/models.ts](../src/models.ts#L776) |
| Realtime | Socket.IO, authenticated identity and tenant/branch rooms | [src/lib/realtime.ts](../src/lib/realtime.ts#L1) |
| Media | S3 SDK helper and admin upload routes | [src/lib/s3.ts](../src/lib/s3.ts), [src/routes/admin.ts](../src/routes/admin.ts) |
| Authentication | Hashed opaque sessions, OTP, Firebase and MSG91 provider flows | [src/lib/auth.ts](../src/lib/auth.ts), [src/routes/auth.ts](../src/routes/auth.ts) |
| Notifications | Expo push, Mongo notification inbox and campaign worker | [src/lib/push.ts](../src/lib/push.ts), [src/lib/pushCampaigns.ts](../src/lib/pushCampaigns.ts) |
| Payments | Razorpay REST API calls, signature and provider-state verification | [src/lib/razorpay.ts](../src/lib/razorpay.ts) |
| Deployment | Docker image and GitHub Actions SSH rollout with candidate health checks | `Dockerfile`, `.github/workflows/deploy.yml` |

No technical reason to replace the existing stack was found. A stack change is not recommended by this audit.

## 4. Architecture and API inventory

`src/index.ts` installs security headers, CORS, request logging, Mongo connectivity, authentication and tenant-context middleware before mounting versioned routers. It retains legacy `/api/auth` and `/api/goocart` compatibility routes. `/health` reports API and Mongo connection state. Socket.IO and watchdog/worker startup occur in the server startup path.

| Prefix / path | Main responsibility | Main source | Auth/scope notes |
|---|---|---|---|
| `/health` | Health and Mongo connection state | `src/index.ts` | Public liveness endpoint; not a provider or full business-flow check. |
| `/api/v1/auth`, `/api/auth` | Signup/login, OTP, Firebase, MSG91, password, session refresh/logout | `src/routes/auth.ts` | Rate limits and server-side credentials; role/app scope derives from account. |
| `/api/v1/catalog` | Restaurants, food menu, service catalog, banners, coupons, pricing | `src/routes/catalog.ts` | Public reads can use validated branch selection; tenant fallback behavior needs client integration. |
| `/api/v1/orders` | Food order create/read/status/cancel and partner lifecycle | `src/routes/orders.ts` | Authenticated customer/vendor/partner/admin role checks; model scope adds further constraints to covered models. |
| `/api/v1/vendor` | Vendor profile, menu, dashboard, settlements | `src/routes/vendor.ts` | Vendor permission gates and authenticated vendor identity. |
| `/api/v1/admin` | Vendors, partners, orders, catalog, finance, configuration, campaigns and support | `src/routes/admin.ts` | Static platform role checks plus explicit franchise/branch route allowlist. |
| `/api/v1/partner` | Availability, GPS, job discovery/claim/status, earnings | `src/routes/partner.ts` | Authenticated delivery-partner identity; location freshness is validated. |
| `/api/v1/customer` | Addresses, ratings, support, services, fare previews, service orders | `src/routes/customer.ts` | Customer authentication on protected operations; public reads also exist. |
| `/api/v1/customer` (additional router) | Search/recommendation and behavior events | `src/routes/recommendations.ts` | Per-user recommendation state; cache key currently uses user and category. |
| `/api/v1/notifications` | Device registration/removal, inbox and read state | `src/routes/notifications.ts` | User-scoped token and inbox operations. |
| `/api/v1/tenants` | Plans, tenants, cities, branches, tenant admins, config and history | `src/routes/tenants.ts` | Super Admin and franchise/branch role checks with per-route restrictions. |
| `/api/v1/configuration` | Client-safe config projection and version/ETag | `src/routes/configuration.ts` | Context-dependent configuration; consumers must provide/resolve branch context. |
| `/api/v1/commerce/assets/:filename` | Legacy image proxy for allowlisted filename shapes | `src/index.ts`, `src/lib/s3.ts` | Filename/content-type checks; mapping to historic S3 assets cannot be inferred from code alone. |
| `/api/goocart` | Legacy Admin portal state/actions | `src/routes/portal.ts` | Compatibility surface expands the authorization and tenant-scope audit burden. |

There is no generated OpenAPI/Swagger contract in the reviewed tree. `docs/API_DOCUMENTATION.md` and related route documentation are hand-maintained and may not match the latest source.

## 5. Data model and migration audit

The Mongoose definitions in `src/models.ts` group into:

| Data group | Models / collections | Audit notes |
|---|---|---|
| Identity and access | User, Session, Otp, Role | Users have optional `tenantId`, `branchId`, `cityId`, assigned branch IDs, vendor association and role/vendor permissions. Sessions and OTPs are separate. |
| Food commerce | Restaurant, FoodItem, Order | Restaurant/menu ownership and order tenant/branch IDs exist; orders include pricing snapshots, delivery and settlement fields. |
| Multi-service commerce | Product, CatalogCategory, CatalogServiceCategory, Banner, ComboOffer, Coupon, VendorOffer, PricingRule | Supports grocery, vegetables, mart, medicine, meat and promotion/catalog flows. Null ownership can represent shared configuration or unassigned legacy rows. |
| Service orders | ServiceOrder, Reservation | Supports non-food jobs and stock reservation/state data; location, provider and tenant scope require route-by-route verification. |
| Finance | PaymentIntent, VendorSettlement, PartnerSettlement, Counter | Payment intent schema has user/customer scope; settlement collections have tenant/branch fields. Stored settlements represent recorded accounting activity, not proof of bank transfer. |
| Notifications and support | DeviceToken, Notification, PushCampaign, SupportTicket | Device and inbox data are user-scoped; campaigns are platform-wide in the inspected schema and audience selector. |
| Configuration and tenancy | Setting, PlatformConfiguration, ServiceConfig, PricingSettings, Tenant, Branch, City, TenantConfigHistory, SubscriptionPlan | Tenant/config/history CRUD exists; schema fields do not prove production indexes or complete inheritance. |
| Analytics | OrderRating, UserSearchHistory, UserBehaviorEvent, RecSettings, AuditLog | User history and recommendations use user-level keys; verify retention, branch context and export access before franchise use. |

### Ownership and isolation coverage

- Tenant records use a string `tenantId`; branches and cities reference that tenant and each other. Branches have a simple `location.latitude/longitude`, address and a free-form config object. There is no explicit pincode list, polygon, radius or service-zone schema on Branch.
- A Mongoose request-scope hook is installed for User, Restaurant, FoodItem, Coupon, Order, Product, CatalogCategory, CatalogServiceCategory, Banner, ComboOffer, ServiceOrder, VendorOffer, PricingRule, Reservation, AuditLog, OrderRating, SupportTicket, VendorSettlement and PartnerSettlement (`src/models.ts`, `installTenantQueryGuard`). It adds query, aggregate and write predicates based on AsyncLocalStorage tenant/branch context.
- The hooks do not cover every schema with identity or operational data. PaymentIntent, DeviceToken, Notification, PushCampaign, Settings and configuration models rely on their route behavior or intentionally global semantics. A Mongoose hook also does not automatically prove coverage of raw collection access, bulk writes, workers, exports, or provider callbacks.
- Inheritable catalog/config models allow null-tenant/shared records in selected read paths. This is useful for global defaults, but unassigned legacy data must be distinguished from intentionally shared data before onboarding tenants.
- A recent hardening change allows tenant Admin customer profile reads only for customer IDs obtained from tenant-scoped orders. Regression assertions were added to `test/tenant-isolation.test.mjs`, but the test was not executed in this audit.
- No authoritative mapping from existing vendors/products/customers/orders/settlements to a franchise and branch was available. No data was read or migrated.

### Migration state

`scripts/migrate-phone-scopes.mjs` has a dry-run mode and an explicit `--apply` mode for account phone scopes. It is not a tenant ownership migration. `scripts/report-tenant-ownership.mjs`, added in `99d1d38`, reports aggregate ownership-field counts and missing/cross-tenant branch references and performs no writes. Its `npm run audit:tenant-ownership` command requires a configured MongoDB URI and should be run against an approved read-only staging connection first.

**Finding:** the ownership report is a discovery aid, not a migration plan or backfill. B03/B04 remain incomplete until an owner-approved mapping, reconciliation, dry-run review, rollback plan and staged migration exist. Do not infer franchise ownership from current city names or public IDs.

## 6. Authentication, roles and permissions

- Sessions are opaque tokens stored/verified server-side; current source retains the established session design rather than JWTs. OTP routes cover email/provider flows and MSG91/Firebase integrations; real provider delivery depends on deployment configuration and provider allowlists.
- Platform administrator roles are a static list in `src/lib/auth.ts`. `canAdmin` uses that list; franchise and branch admins use explicit route allowlists in `src/routes/admin.ts` and `src/routes/tenants.ts`.
- Vendor manager/staff access is controlled with a static permission vocabulary (`VENDOR_PERMISSIONS`) and per-user permission arrays; vendor owner implicitly has all vendor permissions.
- A `Role` model exists and seed code writes role records, but no general Role CRUD or runtime policy evaluation was found in the route inventory. The current model is therefore not evidence of configurable RBAC.
- The tenant middleware validates tenant status and subscription for application roles, assigned branch scope for branch admins, and active branch selection for public/customer context. The exact treatment of platform administrators, suspended tenant administration and every endpoint must remain covered by tests.
- The latest tenant customer lookup change narrows one cross-tenant profile read exception to IDs derived from scoped orders; it does not replace a complete route authorization review.

**Classification:** authentication flows are implemented but provider/device behavior is unverified (2); platform/vendor permissions are partially implemented (3); configurable role/action policy and exhaustive permission verification require upgrade (6).

## 7. Tenant, franchise, branch and configuration capabilities

### Present in source

- Tenant lifecycle fields include status, service entitlements, subscription state/expiry, plan reference, config and config version.
- Tenant APIs create/list/update franchises, plans, cities, branches, scoped administrators, configuration, history and rollback.
- Branch-admin assignment checks and vendor branch association are represented in route logic. Plan activation/expiry and maximum vendor/branch fields have source-level enforcement paths.
- Configuration is deep-merged in precedence order: platform/global → tenant → city → branch → vendor (`src/lib/pricingSettings.ts`). A public configuration endpoint projects client-safe keys, redacts sensitive-looking keys and emits an ETag/cache policy.
- Tenant update events are emitted through Socket.IO; configuration history and audit logs are written on covered updates.

### Gaps

- There is no GPS/address/pincode resolver that returns the correct active branch or serviceability result. Current clients must already know a branch ID; accepting an ID is not equivalent to resolving a customer’s service location.
- Config precedence and version history exist in Backend source but do not prove Customer, Vendor, Partner and Admin all fetch, cache, invalidate and render every configurable business value.
- Branch configuration has no dedicated config version field. The tenant version is incremented for some city/branch/vendor changes, so consumers need to key caches by the exact branch and version semantics.
- Plan fields and some limits are present. Subscription billing, payment, renewal reminders, grace periods, invoice history and a complete expiry/suspension lifecycle are not evidenced as a finished flow.
- No production inventory or data migration confirmed that legacy null-scope records are assigned correctly.

**Classification:** tenant CRUD/inheritance is implemented but unverified (2); end-to-end franchise operation is partial (3); location resolver and complete client/config handoff are missing or require upgrade (4/6).

## 8. Business operations and financial logic

| Capability | Source-level finding | Classification |
|---|---|---|
| Food and multi-service catalog | Food restaurants/items and service products/categories/banners are modeled separately. S3 media upload helpers are present. | 2 |
| Food menu, variants and add-ons | Vendor menu endpoints and product CRUD exist; category-specific mobile rendering and all stored image references were not runtime-checked. | 2 / 3 |
| Stock and reservations | Reservation model, atomic inventory helpers and periodic expiry sweep exist. A complete stock movement ledger, expiry/lot management and low-stock workflow are not evidenced. | 3 |
| Pricing and delivery fees | Platform pricing settings and tenant/city/branch/vendor config overlays exist. Order snapshots and fee/commission fields are stored. Every service rule and tenant pricing calculation still needs matrix-based verification. | 3 |
| Offers and coupons | Coupon, vendor offer, banner deal and vegetable combo paths exist. A unified promotion engine with all stacking, BOGO, limits, segmentation and transactional redemption rules is not established. | 3 |
| Cart and checkout | Server-side catalog/pricing, idempotency, inventory reservation and payment intent paths exist. Cross-service API compatibility and concurrency tests need a completed run. | 2 / 3 |
| Order lifecycle | Food and service orders include states, events, cancellation and assignment paths. Replacement/substitution, complete refund workflow and all exceptional paths are not fully evidenced. | 3 |
| Delivery operations | Partner location, eligibility, offers/assignment, status and Socket.IO updates exist. A branch resolver, fully proven lifecycle and production GPS/push behavior are missing from evidence. | 2 / 3 |
| Bike Taxi and Parcel | Service-order, fare preview and partner job paths exist. Full taxi/parcel business lifecycle, pricing/settlement and tenant-level testing remain open. | 3 / 6 |
| Razorpay | Payment intents, idempotency, signature/provider-state checks, capture and selected refund calls exist in `src/lib/razorpay.ts`. A webhook-based event recovery and ledger reconciliation workflow were not found. Sandbox flow was not tested. | 3 |
| Vendor/partner payouts | Commission snapshots, net due calculations and vendor/partner settlement records exist. Admin records payment information manually; it does not verify or execute the transfer. Wallet/COD ledger and automatic reconciliation are incomplete. | 3 |
| Customer support/ratings/reports | Support ticket, rating, analytics and recommendation code exists. Production tenant scope, data retention and report completeness were not verified. | 2 / 3 |

Refund-pending fields or a “refund started” message must not be treated as proof that the gateway completed and reconciled the refund. Payment state should be confirmed through provider callbacks/reconciliation before funds are considered settled.

## 9. Realtime, background jobs, notifications and cache

- Socket.IO authenticates identities, joins user/vendor/partner/admin plus tenant/branch/config rooms, and checks order access for protected subscriptions. Order update helpers emit to global Admin and scoped tenant/branch rooms. A complete room/event matrix and adversarial cross-tenant test were not found.
- Acceptance, reservation and delivery auto-cancel watchdogs start from the server process. Push campaigns poll every 30 seconds and claim a campaign through an atomic status update. These are in-process workers; crash recovery for campaigns left in `SENDING` and all worker side effects should be tested before scaling horizontally.
- Standard notifications are persisted to `Notification` and sent through Expo. Device token registration/inbox routes exist. Push provider ticket acceptance is not an end-device delivery receipt.
- Promotional campaign records support audience selection, schedule/manual send, title/body, image URL/deep link and summary counters. Campaign schema/audience logic is global rather than tenant-specific. Offer activation does not automatically create a scoped campaign. Rich image display on actual Android/iOS builds was not verified.
- Recommendation cache is local-process memory and keyed by user/category. It is not a distributed cache; current key design avoids cross-user reuse, but cache lifecycle and tenant-aware config invalidation remain to be validated.
- No complete audit was found of every worker, export, notification recipient selection, cache key and raw DB query for tenant/branch context.

**Classification:** basic source implementation is present (2); full multi-tenant scoping, reliable delivery receipts and horizontal worker safety require upgrade (3/6).

## 10. Security and operational observations

- Environment configuration is used for database/provider keys; secret values were not read or included in this report.
- `scripts/provision-superadmin.ts` contains an environment-variable fallback for the provisioning password. No password/credential logging call was found in the inspected file. The fallback still needs to be removed so provisioning fails closed when a secure password is not supplied. This report intentionally omits the literal value.
- `scripts/seed.ts` provides a destructive reset path guarded by an explicit confirmation flag. It must not be part of production deployment automation.
- Asset proxy filename/content-type checks and API security middleware exist, but S3 policy, object ACLs, historical ID-to-key mapping and image delivery were not inspected in AWS.
- The health route demonstrates process/Mongo connectivity only. It does not verify MSG91, Firebase, Expo, Razorpay, S3 or critical business transactions.
- GitHub Actions deploys Docker to EC2 using a host-managed environment file and health-checks a candidate before replacement. This audit did not inspect the live server or verify which image is deployed.

## 11. Checkpoint status against Stage 1

| ID | Priority | Status | Evidence / remaining work |
|---|---:|---|---|
| B01 | P0 | **3 — Partially implemented** | Build/typecheck pass; complete integration tests remain unverified. Harness now supports a loopback replica-set URI to avoid the default large download. |
| B02 | P0 | **3 — Partially implemented** | Tenant/city/branch relationships and APIs exist; end-to-end ownership across all business records is incomplete. |
| B03 | P0 | **4 — Missing** | No authoritative legacy record-to-tenant/branch map. |
| B04 | P0 | **3 — Partially implemented** | Read-only ownership report exists; safe apply migration, dry-run reconciliation and rollback procedure are not complete. |
| B05 | P0 | **6 — Requires upgrade** | Selected model hooks/routes are scoped; all routes, model operations and bypasses are not proven. |
| B06 | P0 | **3 — Partially implemented** | Static role allowlists and vendor permissions; dynamic role/action management and complete tests are missing. |
| B07 | P0 | **3 — Partially implemented** | Some socket rooms and worker paths are scoped; comprehensive notification/cache/export/job isolation not verified. |
| B08 | P0 | **3 — Partially implemented** | Tenant status/config/admin lifecycle exists; franchise application/onboarding, billing and full lifecycle need completion. |
| B09 | P0 | **3 — Partially implemented** | Branch CRUD, city linkage and assignment exist; service-zone definitions are absent. |
| B10 | P0 | **4 — Missing** | Branch ID validation exists; no GPS/address/pincode serviceability resolver found. |
| B11 | P0 | **3 — Partially implemented** | Inherited configuration APIs exist; full service/fee/tax/availability coverage and client adoption are not proven. |
| B12 | P1 | **3 — Partially implemented** | Plans, limits and expiry checks exist; billing, renewal and full subscription lifecycle are incomplete. |
| B13 | P1 | **3 — Partially implemented** | Banners/config version/history exist; complete dynamic homepage composition and cache invalidation across clients are unverified. |
| B14 | P0 | **3 — Partially implemented** | Vendor onboarding/branch fields exist; migration of existing vendors and full tenant-safe assignment need verification. |
| B15 | P0 | **3 — Partially implemented** | Catalog/category/stock CRUD exists; inventory ledger and complete variant/stock lifecycle remain. |
| B16 | P0 | **3 — Partially implemented** | Configurable pricing and snapshots exist; validate every service calculation and tenant override. |
| B17 | P0 | **3 — Partially implemented** | Coupons/offers/combo/campaign support exists; unified promotion rules and tenant audience scoping are incomplete. |
| B18 | P0 | **2 — Implemented but unverified** | Checkout/idempotency/reservation code and tests exist; integration suite did not complete. |
| B19 | P0 | **3 — Partially implemented** | Order states/cancellation exist; replacement and complete refund reconciliation are not established. |
| B20 | P0 | **3 — Partially implemented** | Partner assignment/location/realtime code exists; branch resolution and production dispatch verification remain. |
| B21 | P0 | **3 — Partially implemented** | Razorpay intent/verification/capture and selected refund calls; webhook and reconciliation are absent. |
| B22 | P0 | **3 — Partially implemented** | Commission/settlement records exist; wallet/COD ledger and verified automated payouts are absent. |
| B23 | P1 | **3 — Partially implemented** | Taxi/parcel service order code exists; full service lifecycle and finance coverage remain. |
| B24 | P1 | **3 — Partially implemented** | Notifications/support/analytics APIs exist; tenant scoping and provider delivery behavior remain unverified. |
| B25 | P0 | **3 — Partially implemented** | Integration test source exists; full test result and generated API contract are missing. |

No checkpoint should be considered release-complete solely because its route or schema exists.

## 12. Recommended completion order

1. **Freeze source provenance and test baseline:** reconcile local changes and deleted backups; run build/typecheck and the integration suite on a disposable local replica set; record the exact revision and test output.
2. **Approve legacy ownership mapping:** list every business collection and define the accountable owner for every existing vendor, catalog row, customer/order/payment and settlement. Keep global shared configuration explicitly separate.
3. **Produce and review a migration plan:** dry-run counts and mismatches, mapping file, deterministic backfill rules, idempotency, backup, rollback and reconciliation. No production writes until the owner approves the exact mapping and plan.
4. **Prove tenant isolation:** inventory every router, Mongoose model, aggregation, raw collection call, transaction, worker, Socket.IO event, notification, cache, export and provider callback; add negative cross-tenant tests for reads, writes and side effects.
5. **Define branch serviceability:** agree whether serviceability uses radius, polygons, pincodes or combinations, plus tie-breaking, fallback and boundary behavior; implement and test one server-authoritative resolver.
6. **Complete authorization/config contract:** formalize role/action matrix and global→tenant→city→branch→vendor precedence, version/ETag semantics, cache invalidation and client API contract.
7. **Complete commerce and finance:** test all service price snapshots, inventory reservation/release, promotions and order transitions; add payment webhook/reconciliation, idempotent refunds and verified payout ledger/transfer process.
8. **Finalize app contracts and release gates:** generate or maintain a route-level API contract, run mobile/Admin compatibility tests, provider sandbox tests and staging smoke tests before tenant traffic.

## 13. Evidence not available

- Production MongoDB records, indexes, backups, replica-set configuration or query performance.
- AWS S3 object keys/bucket policy, EC2/Nginx state, live API container image or production commit.
- MSG91, Firebase, Expo push receipts, Razorpay sandbox/live responses or settlement-provider confirmation.
- Customer, Vendor, Partner or Admin current released binaries and device/browser behavior.
- Business-approved legacy ownership map and tenant/branch service-zone rules.
- A completed integration test run for the audited revision.

This audit describes the Backend source snapshot only. It is not a production security certification, migration approval, database-change authorization or claim that Stage 1 exit criteria are satisfied.
