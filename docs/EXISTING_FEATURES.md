# Existing Features Inventory

**Scope:** Code and docs present in inspected GooCart snapshots as of 2026-12-19. “Verified” means supported by an existing successful check/test report, not by a live production transaction.

Classification key is defined in [PROJECT_AUDIT.md](PROJECT_AUDIT.md).

| Feature | Classification | Source evidence | Dependencies / notes |
|---|---|---|---|
| HTTP API, health endpoint, error handling, request logging | 1 — Implemented and verified | Backend `src/index.ts`; `docs/BACKEND_TEST_REPORT.md` | Node, Express, MongoDB; report evidence only |
| Customer/vendor/partner/admin authentication | 2 — Implemented but unverified | `src/routes/auth.ts`, `src/middleware/auth.ts`, `src/models.ts`, `docs/AUTHENTICATION_AND_PERMISSIONS.md` | Mongo sessions, bcrypt/PBKDF2 compatibility, OTP provider, Firebase/MSG91 integrations |
| Role-based route authorization | 2 — Implemented but unverified | `src/middleware/`, `src/routes/admin.ts`, `src/routes/vendor.ts`, `src/routes/partner.ts`, `docs/AUTHENTICATION_AND_PERMISSIONS.md` | Fixed role allowlists; no live authorization test in this audit |
| Tenant request scope | 2 — Implemented but unverified | `src/index.ts`, `src/lib/tenantContext.ts`, `src/models.ts` | AsyncLocalStorage; scope derived from authenticated actor and branch assignment |
| Tenant, branch, city, subscription plan, config history data models | 2 — Implemented but unverified | `src/models.ts`; `docs/MULTI_TENANT_ARCHITECTURE.md`, `docs/DATABASE_SCHEMA.md` | MongoDB/Mongoose; legacy business data still may have null ownership |
| Franchise/branch APIs and config inheritance | 2 — Implemented but unverified | `src/routes/tenants.ts`, `src/routes/configuration.ts`, `src/lib/` configuration modules, `docs/CONFIGURATION_SYNC_DOCUMENTATION.md` | Super Admin / franchise / branch role scope; Socket.IO notifications |
| Tenant isolation test cases | 2 — Implemented but unverified | `test/tenant-isolation.test.mjs`, `test/role-flow.test.mjs` | Existing tests are evidence of intended coverage; audit did not run them |
| Food restaurants, menu, offers, orders | 2 — Implemented but unverified | `src/routes/catalog.ts`, `src/routes/orders.ts`, `src/routes/vendor.ts`, `src/models.ts` | MongoDB, push/socket notifications, vendor/customer apps |
| Grocery/vegetable/meat/medicine/mart product catalog | 2 — Implemented but unverified | `src/routes/customer.ts`, `src/routes/admin.ts`, `src/models.ts` | Catalog category/product schemas, Admin and Customer app |
| Bike Taxi and Parcel jobs | 2 — Implemented but unverified | `src/routes/customer.ts`, `src/routes/partner.ts`, `src/routes/admin.ts`, service-order models | Fare settings, partner availability/location, Socket.IO; no live eligibility test |
| Delivery partner capacity / concurrent job eligibility | 2 — Implemented but unverified | `src/routes/partner.ts`, `src/routes/admin.ts`, `test/delivery-race.test.mjs`, `test/portal-delivery-eligibility.test.mjs` | Admin-configurable food-order capacity and single active ride/parcel controls are represented in source; live partner app parity unverified |
| Vendor and partner settlement ledgers | 2 — Implemented but unverified | `src/models.ts`, `src/routes/vendor.ts`, `src/routes/partner.ts`, `src/routes/admin.ts`, `docs/DATABASE_SCHEMA.md` | Commission and delivery-share accounting; actual bank transfer remains external/manual |
| Pricing, coupons, vendor offers, combo offers, banners | 2 — Implemented but unverified | `src/routes/admin.ts`, `src/routes/catalog.ts`, `src/routes/customer.ts`, `src/lib/`, pricing/offer docs | Admin controls, catalog targeting; business outcomes were not exercised |
| S3 media upload support | 2 — Implemented but unverified | Admin routes and `src/lib/` upload utilities; Admin `app/page.tsx` | AWS SDK/S3 credentials and bucket policy; production object access not checked |
| Push device registration and notification history | 2 — Implemented but unverified | `src/routes/notifications.ts`, `src/models.ts`, client `src/services/PushService.ts` | Expo push service; permissions and device delivery vary by OS/app build |
| Promotional campaign creation, scheduling, send and statistics | 2 — Implemented but unverified | Backend `src/routes/admin.ts`, `src/models.ts`, `src/lib/pushCampaigns.ts`, `src/index.ts`; Admin `app/coupons-studio.tsx` / campaign UI | Worker runs in Node host; “sent” reflects provider acceptance, not guaranteed device delivery |
| Customer deep-link response to promotional campaigns | 2 — Implemented but unverified | Customer `src/services/PushService.ts` | Local snapshot handles `PROMOTIONAL_CAMPAIGN`; published app version not verified |
| Vendor/Partner campaign image/deep-link handling | 4 — Missing in inspected snapshot | Vendor/Partner `src/services/PushService.ts` searches did not find campaign handling | Validate whether these apps are intended campaign audiences before adding support |
| Admin operational screens | 2 — Implemented but unverified | Admin `app/page.tsx`, `app/tenant-admin.tsx`, `app/coupons-studio.tsx`, `app/api/[...path]/route.ts`; Admin docs | Next.js static site; server API remains authority for permissions |
| Customer multi-service UI | 2 — Implemented but unverified | Customer `app/`, `src/services/`, `src/store/` | Expo/React Native and Backend; multi-tenant branch selection not located |
| Vendor operational UI and settlement screens | 2 — Implemented but unverified | Vendor `app/`, `src/services/`, `app/(tabs)/settlements.tsx` | Expo/React Native; tenant/branch propagation not located |
| Partner location, jobs, trips and payouts UI | 2 — Implemented but unverified | Partner `app/`, `src/services/`, `app.json` | Expo background location/notifications; repository history/remote unavailable |
| Docker/EC2 deployment | 2 — Implemented but unverified | `Dockerfile`, `.github/workflows/deploy.yml`, `docs/BACKEND_ARCHITECTURE.md` | AWS infrastructure and production runtime not inspected |

## Existing tenant model at a glance

- `Tenant` holds franchise identifier, plan, subscription status, services, location, and configuration/version.
- `Branch` and `City` are scoped by `tenantId`.
- `TenantConfigHistory` stores versioned configuration snapshots.
- Legacy records in several schemas have optional `tenantId` and `branchId`, defaulting to null.
- `src/index.ts` derives request scope from the authenticated user; tenant-scoped roles with no tenant are placed in legacy-only scope.
- `src/models.ts` installs a Mongoose tenant query guard on a selected schema list. See [DATABASE_AUDIT.md](DATABASE_AUDIT.md) for the uncovered-model implications.

