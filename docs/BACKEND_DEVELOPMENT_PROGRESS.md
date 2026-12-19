# Backend development progress

Updated 2026-12-14. This progress note records backend capabilities; the corresponding Admin and Vendor app settlement screens are maintained in their own repositories.

## Implemented in this repository

- Preserved the Express, TypeScript, Mongoose, MongoDB and Socket.IO stack and existing route mounts.
- Added tenant, city, branch and subscription plan data; franchise lifecycle, service entitlements, admin provisioning, and configuration history/rollback.
- Added request tenant context and Mongoose query, aggregate and write scoping for the covered models. Tenant identity comes from the authenticated user or a validated public branch selection. Branch admins are limited to assigned branches.
- Added tenant-aware admin/order paths, vendor association checks, catalog/service configuration resolution, tenant config API, pricing snapshots, session refresh rotation, and tenant-scoped delivery assignment lookup.
- Vendor order APIs return item value, discounts, commission and vendor payable without customer delivery/tax/platform totals. Vendor commission is based on item menu price before discounts, and historical checkout snapshots retain each order's values.
- Added vendor payout frequency configuration (per order/daily/weekly), vendor-only settlement summaries, and Super Admin payout recording with order-level balance tracking, transaction protection and audit records.
- Added additive product quantity options with unit-specific prices. Admin writes variant options, customer catalog and banner APIs expose them, and store checkout validates the selected option and calculates the order from its server-side price. Existing products continue to use their base price.
- Added Razorpay Standard payment intents for Food and Goocart Store checkout. The backend creates provider orders from server-calculated totals, reserves store inventory during checkout, verifies signatures and captured payment details, and only then creates and dispatches orders. Production still needs server-side Razorpay keys and deployment; see `RAZORPAY_SETUP.md`.
- Added test coverage source for tenant query isolation and selected tenant admin routes.
- Updated backend architecture, schema, API, permission, offer, pricing, tenant and synchronization documentation.

## Partial or not implemented

- Full inventory operations (SKU/barcode, stock movement ledger, expiry and low-stock notifications) are not complete across all workflows. Quantity variants and option-priced store checkout are implemented, but these inventory controls remain open.
- Coupons exist, but the unified rule engine in the prompt (stacking, BOGO/combo, segments, redemption counters and transactional eligibility) is not implemented.
- Payout recording is a manual Admin ledger; it does not transfer money or verify bank/UPI transactions. Wallet/ledger, webhook-based payment recovery, partial refund processing, partner settlement and franchise revenue sharing remain incomplete. Refund-pending records are operational markers only.
- Service configuration supports inheritance and availability checks, but dedicated service-area/geofence CRUD, every tax/cancellation/commission rule, and operational coverage need further work.
- Partner GPS, assignment and status APIs exist; incentives/penalties, full bike taxi and parcel lifecycle coverage and push delivery are incomplete.
- JWTs were not introduced: the existing opaque hashed session-token model was retained, with atomic refresh rotation and revocation.
- No automatic legacy-data tenant mapping/backfill was run. Existing null-tenant records require an owner-approved mapping and staged migration before franchise traffic.
- Production-scale cross-tenant testing, payment tests and complete route/background worker audit remain release blockers.
- Admin panel and customer/vendor/partner mobile projects are outside the writable backend workspace; their screen-by-screen audits and feature work remain outstanding and are not claimed here.

## Verification

- `npm run build` passes after the latest changes.
- `test/tenant-isolation.test.mjs` parses with Node, but the integration suite has not run. The configured MongoDB memory server binary was not available locally; an earlier download exhausted available disk space. See `BACKEND_TEST_REPORT.md`.

This is an implementation progress record, not a claim that the full five-prompt platform is complete or production-ready.

## 2026-12-19 master-upgrade work (partial)

- Added request IDs, JSON path-only access logs, query-free correlation, `/health/live`, `/health/ready`, generic unhandled-error responses, body-parser error envelopes, and graceful realtime/Mongo shutdown. Push campaign worker interval is now included in shutdown cleanup.
- Test harness now drops only its generated `goocart_test_*` database when a loopback external replica URI was explicitly configured.
- Added `POST /api/v1/serviceability/resolve` for configured branch GPS radius/pincode zones. Branch API now validates and persists optional coordinates and serviceability zones. Coverage is dynamic by plan/tenant service key; no default radius or service allowlist is assumed.
- Extended the read-only tenant ownership report with missing tenant/city/branch references and duplicate unique-index group counts. It does not emit record IDs or indexed values.
- Added a dry-run-first explicit ownership mapping migration runner, local synthetic-database apply/rollback restrictions, journal/resume support, and migration runbook.
- Verification on 2026-12-19: `npm run build`, `npm run typecheck`, syntax checks for both migration/audit scripts, and four focused tests passed. Full Mongo integration suite and migration rehearsal remain unrun.
- B01, B03, B04, B09 and B10 remain partial; B25 is blocked on complete regression evidence. See `BACKEND_IMPLEMENTATION_TRACKER.md`, `TEST_REPORT.md` and `KNOWN_ISSUES.md`.
