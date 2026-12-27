# Backend Implementation Tracker

This is the persistent checkpoint record for the B01–B25 master task. Update after each checkpoint. PASS requires passing evidence; PARTIAL and BLOCKED are not complete.

| ID | Priority | Checkpoint | Status | Dependencies | Evidence / files | Tests / remaining work |
|---|---:|---|---|---|---|---|
| B01 | P0 | Foundation and test environment | PARTIAL | None | `src/lib/requestLog.ts`, `src/index.ts`, `test/harness.mjs`, focused tests. Build passes; request-ID and query-redaction tests pass 2/2. | Full test suite, environment validation, pagination standards, reliable worker shutdown, readiness integration tests, and complete isolated database suite remain. |
| B02 | P0 | Multi-tenant database architecture | PARTIAL | B01 | `src/models.ts`, tenant middleware and tenant query guards; `src/index.ts` now rejects an authenticated customer whose stored branch assignment belongs to another tenant; `test/serviceability-proof.test.mjs` covers stale cross-tenant fallback rejection and valid fallback. | Relationship coverage and cross-entity enforcement are incomplete; production indexes/data remain unverified. |
| B03 | P0 | Legacy data ownership | PARTIAL | B02 | `scripts/report-tenant-ownership.mjs` counts missing/unknown tenant refs, cross-tenant branch/city refs, and duplicate unique-index groups without outputting identifiers. `src/lib/catalogChanges.ts` and the admin catalog delete routes now persist branch-scoped tombstones; `src/routes/sync.ts` exposes them through `deletesSupported`. | No live database report or reviewed ownership mapping exists; intentional global/legacy rows require classification; remaining mutation paths need tombstone coverage. |
| B04 | P0 | Safe database migration | PARTIAL | B02, B03 | `scripts/migrations/run-tenant-owner-migration.mjs`, `scripts/migrations/README.md`; read-only default, explicit mapping, local disposable DB-only writes/rollback, journal and resume behavior. | No synthetic DB apply/rollback run yet; no approved production mapping or operational migration authorization. |
| B05 | P0 | Complete tenant isolation | PARTIAL | B02–B04 | Selected-model query guards and one isolation integration test exist. | Cover routes, raw operations, aggregates, transactions, workers, exports, file access and negative tests. |
| B06 | P0 | Dynamic roles and permissions | PARTIAL | B01, B05 | Static platform roles and vendor permission arrays exist. | Role/permission CRUD, delegated authority, history, invalidation and legacy compatibility. |
| B07 | P0 | Realtime/background tenant isolation | PARTIAL | B05, B06 | Socket rooms and several in-process workers exist. | Event matrix, worker scoping/retries/idempotency, active-session invalidation and isolation tests. |
| B08 | P0 | Franchise management | PARTIAL | B02, B06 | Tenant CRUD, admin assignment and basic lifecycle exist. | Documents, approvals, suspension/reactivation, service/commission/settlement settings and statistics. |
| B09 | P0 | Branch/service-zone management | PARTIAL | B02, B08 | Branch create/update validates GPS, active state, priority, radius, six-digit pincodes and GeoJSON polygons; rejects self-intersecting rings. Admin has a branch-zone editor with priority, radius/pincodes and polygon drawing. | Holiday/weekly opening-hours model and full visual/mobile verification remain. |
| B10 | P0 | Location/branch resolution | PARTIAL | B09, B11 | `POST /api/v1/serviceability/resolve` ranks eligible matches by priority then distance and branch ID. Polygon boundary, hole, inactive-zone, priority and validation tests pass. | External geocoding/provider integration and full client compatibility remain. |
| B11 | P0 | Dynamic configuration engine | PARTIAL | B02, B05 | Global→tenant→city→branch→vendor merge/history exists. | Complete validation/permissions/version/cache/compatibility coverage. |
| B12 | P1 | Subscription/plans | PARTIAL | B08 | Plan fields, status/expiry checks and some limits exist. | Plan workflow, all limits, billing records, renewal/grace/history. |
| B13 | P1 | Dynamic homepage/content | PARTIAL | B11 | Banners and client config projection exist. | Versioned sections, drafts, publish/schedule/targeting/rollback. |
| B14 | P0 | Vendor management | PARTIAL | B02, B06, B09 | Vendor CRUD, staff, branch and commission fields exist. | Onboarding documents/verification, service and lifecycle/availability completion. |
| B15 | P0 | Product/category/inventory | PARTIAL | B05, B09 | Food/store catalogs and reservation helpers exist. | SKU/batch/ledger/expiry/substitution/bulk/approval service behavior. |
| B16 | P0 | Central pricing | PARTIAL | B11, B15 | Pricing functions/settings and order snapshots exist. | Centralized precision-safe breakdown for every service and revalidation. |
| B17 | P0 | Offers/promotions | PARTIAL | B11, B15, B16 | Coupons, combos, vendor offers and campaign APIs exist. | Unified concurrent redemption/budget/free-product rules and funding snapshots. |
| B18 | P0 | Cart/checkout | PARTIAL | B10, B15–B17 | Food checkout now independently checks tenant status, plan/service enablement, branch ownership and address serviceability before checkout; snapshots tenantId/branchId on the order. Test: `test/checkout-serviceability.test.mjs`. | Other service checkout flows, cart/address merge and full negative multi-tenant matrix remain. |
| B19 | P0 | Order management | PARTIAL | B18, B20, B21 | Food/service lifecycle, cancellation and events exist. | Unified guarded state machine, replacements, returns, partial fulfilment/refund. |
| B20 | P0 | Delivery/partners | PARTIAL | B09, B10, B19 | Partner onboarding, GPS, assignment and tracking exist. Food delivery claims now require an active offer-list match; offered losers receive `409 ORDER_ALREADY_ASSIGNED`, unoffered partners receive `403`, and the assignment stays atomic. Evidence: `src/routes/orders.ts`, `test/delivery-race.test.mjs`, `test/pickup-otp.test.mjs`, `test/portal-delivery-eligibility.test.mjs`, `test/role-flow.test.mjs`. | Franchise/service eligibility, shift/COD/vehicle/expiry, proof/return/reassignment. The broader partner lifecycle and mobile integration remain unverified. |
| B21 | P0 | Razorpay/payments | PARTIAL | B18, B19 | Intent, verification, capture and selected refund paths exist. | Signed idempotent webhooks, reconciliation, partial/full refunds and test fixtures. |
| B22 | P0 | Finance/settlements | PARTIAL | B16, B17, B19, B21 | Commission snapshots and manual vendor/partner settlement records exist. | Immutable ledger, COD/wallet/adjustments/reconciliation; no live transfers. |
| B23 | P1 | Taxi/parcel | PARTIAL | B10, B16, B20–B22 | Service-order/fare/partner job foundations exist. | Separate complete ride/parcel lifecycle and finance. |
| B24 | P1 | Notifications/support/reports | PARTIAL | B05–B07, B19–B22 | Expo push, campaigns, tickets, ratings and analytics exist. | Scoped audiences/preferences/retries, support workflow and reconciled reports/exports. |
| B25 | P0 | Complete verification | PARTIAL | B01–B24 | `npm run test` passed on 2026-12-20: TypeScript build and full isolated suite 69/69; final dispatch/pickup regression subset 6/6. Production `GET /health/ready` returned ready/connected; no production records were changed. See `docs/BACKEND_TEST_REPORT.md`. | Full phase completion, Admin/mobile responsive and role-based E2E, production code parity, provider integrations, migration/rollback rehearsal and final release review remain. |

## V06 B02 continuation — 2026-12-27

- Preserved the five B01 modified files and added a customer branch-assignment security check in `src/index.ts`.
- A customer account with a stale or cross-tenant stored `branchId` now receives `BRANCH_SCOPE_INVALID` instead of silently entering that branch's catalog scope.
- Added regression coverage for both rejection and valid assigned-branch fallback in `test/serviceability-proof.test.mjs`.
- Verification: `npm.cmd run build` passed; focused serviceability/branch-security tests passed 2/2.
- No production data, Git remote, or deployment was changed.
- Socket.IO customer handshakes now reject a supplied branch from a different stored tenant (`BRANCH_SCOPE_INVALID`); serviceability remains the authority for public location changes.
- B02 remains PARTIAL because the complete relationship matrix, raw-operation review, export/retention/offboarding controls, and production index verification are still open.

## V06 B03 continuation — 2026-12-27

- Added durable catalog deletion tombstones in `CatalogChange` (`src/models.ts`, `src/lib/catalogChanges.ts`). The stored field is `collectionName` to avoid Mongoose reserved-path behavior.
- Restaurant, menu, category, product, banner, and combo-offer admin deletes record the tenant, branch, service, record ID, event, and timestamp before the response completes.
- Sync delta responses now return `deletesSupported: true` and scoped deletion IDs after the caller's cursor. Tenant-wide tombstones are visible to the selected branch; other tenants remain excluded.
- Verification: TypeScript typecheck passed; the full isolated suite passed 83/83 before the reserved-path rename, and `git diff --check` passed after the rename. No production database, Git remote, or deployment was changed.
- Added a regression test in `test/serviceability-proof.test.mjs` proving that a deletion tombstone preserves tenant, branch, normalized service, collection name, record ID, and event.
- B03 remains PARTIAL because soft deletes and other catalog mutation paths still need explicit tombstone coverage, plus an HTTP sync-delta deletion integration test and live ownership classification.

## V06 completion status — 2026-12-27

- The V06 B02/B03 changes in this workspace are implemented and type-safe, but the full B02–B10 program is not complete. The remaining checkpoints require provider credentials, deployment infrastructure, migration rehearsal, and additional application code; they are not marked PASS without evidence.
- A full-suite rerun was attempted twice. The test runner could not start because Windows returned `TS5033/EPERM` while rewriting files under `dist/`; this is an environment file-lock issue, not a reported TypeScript diagnostic. The last completed isolated suite before that lock passed 83/83 tests.

## Progress update rules

For each update include date, checkpoint, files touched, behavior changed, database/API impacts, commands/tests and exact outcome, remaining work, and whether external verification is pending. Never infer production completion from a local build.
