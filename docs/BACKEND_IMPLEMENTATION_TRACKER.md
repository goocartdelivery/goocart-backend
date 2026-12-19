# Backend Implementation Tracker

This is the persistent checkpoint record for the B01–B25 master task. Update after each checkpoint. PASS requires passing evidence; PARTIAL and BLOCKED are not complete.

| ID | Priority | Checkpoint | Status | Dependencies | Evidence / files | Tests / remaining work |
|---|---:|---|---|---|---|---|
| B01 | P0 | Foundation and test environment | PARTIAL | None | `src/lib/requestLog.ts`, `src/index.ts`, `test/harness.mjs`, focused tests. Build passes; request-ID and query-redaction tests pass 2/2. | Full test suite, environment validation, pagination standards, reliable worker shutdown, readiness integration tests, and complete isolated database suite remain. |
| B02 | P0 | Multi-tenant database architecture | PARTIAL | B01 | `src/models.ts`, tenant middleware and tenant query guards; audit references in `docs/DATABASE_AUDIT.md`. | Relationship coverage and cross-entity enforcement are incomplete; production indexes/data remain unverified. |
| B03 | P0 | Legacy data ownership | PARTIAL | B02 | `scripts/report-tenant-ownership.mjs` counts missing/unknown tenant refs, cross-tenant branch/city refs, and duplicate unique-index groups without outputting identifiers. | No live database report or reviewed ownership mapping exists; intentional global/legacy rows require classification. |
| B04 | P0 | Safe database migration | PARTIAL | B02, B03 | `scripts/migrations/run-tenant-owner-migration.mjs`, `scripts/migrations/README.md`; read-only default, explicit mapping, local disposable DB-only writes/rollback, journal and resume behavior. | No synthetic DB apply/rollback run yet; no approved production mapping or operational migration authorization. |
| B05 | P0 | Complete tenant isolation | PARTIAL | B02–B04 | Selected-model query guards and one isolation integration test exist. | Cover routes, raw operations, aggregates, transactions, workers, exports, file access and negative tests. |
| B06 | P0 | Dynamic roles and permissions | PARTIAL | B01, B05 | Static platform roles and vendor permission arrays exist. | Role/permission CRUD, delegated authority, history, invalidation and legacy compatibility. |
| B07 | P0 | Realtime/background tenant isolation | PARTIAL | B05, B06 | Socket rooms and several in-process workers exist. | Event matrix, worker scoping/retries/idempotency, active-session invalidation and isolation tests. |
| B08 | P0 | Franchise management | PARTIAL | B02, B06 | Tenant CRUD, admin assignment and basic lifecycle exist. | Documents, approvals, suspension/reactivation, service/commission/settlement settings and statistics. |
| B09 | P0 | Branch/service-zone management | PARTIAL | B02, B08 | Branch create/update now saves validated GPS coordinates and service radius/pincode rules in `config.serviceability`; `src/lib/serviceability.ts`. | Holidays, polygon zones, branch hours lifecycle and Admin client controls remain. |
| B10 | P0 | Location/branch resolution | PARTIAL | B09, B11 | `POST /api/v1/serviceability/resolve`; chooses nearest eligible branch using configured service/radius/pincode and active tenant/plan. Pure coverage tests pass 2/2. | Address geocoding/provider integration, resolver API integration tests and order-checkout revalidation remain. |
| B11 | P0 | Dynamic configuration engine | PARTIAL | B02, B05 | Global→tenant→city→branch→vendor merge/history exists. | Complete validation/permissions/version/cache/compatibility coverage. |
| B12 | P1 | Subscription/plans | PARTIAL | B08 | Plan fields, status/expiry checks and some limits exist. | Plan workflow, all limits, billing records, renewal/grace/history. |
| B13 | P1 | Dynamic homepage/content | PARTIAL | B11 | Banners and client config projection exist. | Versioned sections, drafts, publish/schedule/targeting/rollback. |
| B14 | P0 | Vendor management | PARTIAL | B02, B06, B09 | Vendor CRUD, staff, branch and commission fields exist. | Onboarding documents/verification, service and lifecycle/availability completion. |
| B15 | P0 | Product/category/inventory | PARTIAL | B05, B09 | Food/store catalogs and reservation helpers exist. | SKU/batch/ledger/expiry/substitution/bulk/approval service behavior. |
| B16 | P0 | Central pricing | PARTIAL | B11, B15 | Pricing functions/settings and order snapshots exist. | Centralized precision-safe breakdown for every service and revalidation. |
| B17 | P0 | Offers/promotions | PARTIAL | B11, B15, B16 | Coupons, combos, vendor offers and campaign APIs exist. | Unified concurrent redemption/budget/free-product rules and funding snapshots. |
| B18 | P0 | Cart/checkout | PARTIAL | B10, B15–B17 | Order checkout, idempotency and reservations exist. | Full cart state/location merge/revalidation and cross-service tests. |
| B19 | P0 | Order management | PARTIAL | B18, B20, B21 | Food/service lifecycle, cancellation and events exist. | Unified guarded state machine, replacements, returns, partial fulfilment/refund. |
| B20 | P0 | Delivery/partners | PARTIAL | B09, B10, B19 | Partner onboarding, GPS, assignment and tracking exist. | Franchise/service eligibility, shift/COD/vehicle/expiry, proof/return/reassignment. |
| B21 | P0 | Razorpay/payments | PARTIAL | B18, B19 | Intent, verification, capture and selected refund paths exist. | Signed idempotent webhooks, reconciliation, partial/full refunds and test fixtures. |
| B22 | P0 | Finance/settlements | PARTIAL | B16, B17, B19, B21 | Commission snapshots and manual vendor/partner settlement records exist. | Immutable ledger, COD/wallet/adjustments/reconciliation; no live transfers. |
| B23 | P1 | Taxi/parcel | PARTIAL | B10, B16, B20–B22 | Service-order/fare/partner job foundations exist. | Separate complete ride/parcel lifecycle and finance. |
| B24 | P1 | Notifications/support/reports | PARTIAL | B05–B07, B19–B22 | Expo push, campaigns, tickets, ratings and analytics exist. | Scoped audiences/preferences/retries, support workflow and reconciled reports/exports. |
| B25 | P0 | Complete verification | BLOCKED | B01–B24 | Current integration suite is not verified. | Synthetic multi-tenant end-to-end suite, API contract tests, final self-review/report. |

## Progress update rules

For each update include date, checkpoint, files touched, behavior changed, database/API impacts, commands/tests and exact outcome, remaining work, and whether external verification is pending. Never infer production completion from a local build.
