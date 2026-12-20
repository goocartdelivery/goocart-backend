# Second implementation pass — completion tracker

**Date:** 2026-12-20 (Asia/Kolkata)
**Repositories:** Backend `main` at `bc0020c`; Admin `main` at `fe89c4e`
**Policy:** Local source only. No push, deployment, live records, provider messages, or payment activity.

Statuses: PASS = implemented and verified; PARTIAL = some behavior or verification remains; FAILED = verified defect; BLOCKED = external prerequisite; NOT STARTED = no second-pass work.

## Backend

| ID | Checkpoint | Status | Evidence this pass | Remaining |
|---|---|---|---|---|
| B01 | Foundation/test environment | PARTIAL | Build and full suite pass 49/49 | Duplicate index warning, worker/readiness matrix |
| B02 | Multi-tenant database | PARTIAL | Franchise API isolation test passes after correcting lazy-query test scope | Extend negative tests across routes/models/raw paths |
| B03 | Legacy ownership | PARTIAL | Existing read-only report and dry-run migration | Business-reviewed ownership mapping and data report |
| B04 | Safe migration | PARTIAL | Existing resumable, journaled local-only tooling | Exercise synthetic apply/rollback/resume |
| B05 | Tenant isolation | PARTIAL | Current franchise/vendor/customer API isolation assertions pass | Audit aggregation/raw paths/workers and prove complete isolation |
| B06 | Roles/permissions | PARTIAL | Existing auth controls; full role matrix absent | CRUD/delegation, route matrix and revocation |
| B07 | Realtime/workers | PARTIAL | Existing socket/workers | Event authorization, tenant scoping and retries |
| B08 | Franchise lifecycle | PARTIAL | Existing tenant APIs/UI | Approval, documents, billing and offboarding |
| B09 | Branch/service zones | PARTIAL | Validated radius/pincode/polygon, active, priority; Admin branch editor | Hours/holidays, topology overlap rules, complete UI QA |
| B10 | Branch resolution | PARTIAL | Resolver priority+distance; geometry tests | Geocoding and mobile client rollout |
| B11 | Dynamic configuration | PARTIAL | Existing inheritance/history APIs | Schema validation and client conformance |
| B12 | Plans/subscriptions | PARTIAL | Existing models and eligibility gates | Renewal/billing/grace workflows |
| B13 | Dynamic homepage | PARTIAL | Existing banner APIs and Admin reorder/preview | Backend versions/schedule/targeting/restore and Customer app rendering |
| B14 | Vendor lifecycle | PARTIAL | Existing CRUD/onboarding and settlement | KYC verification, all scopes, status lifecycle |
| B15 | Catalog/inventory | PARTIAL | Existing catalog; new checkout uses branch-scoped lookup | Inventory race tests, ledger/batches/expiry |
| B16 | Pricing | PARTIAL | Existing central prices/order snapshots | Validate full service-wide rounding/refunds and configs |
| B17 | Offers/campaigns | PARTIAL | Existing coupons/banner offers/campaign APIs | Concurrency/budget/stacking and app proof |
| B18 | Cart/checkout | PARTIAL | Food checkout now rechecks service/plan/tenant/branch/coverage and saves ownership snapshot; focused test 4/4 | Other service flows and full negative/legacy matrix |
| B19 | Order lifecycle | PARTIAL | Existing food and service order flows | Uniform transition graph, return/refund/replacements |
| B20 | Delivery/partners | PARTIAL | Existing APIs | GPS fixture failures, full assignment/tenant/capacity matrix |
| B21 | Payments | PARTIAL | Existing intents/verification | Signed webhook/reconciliation/refund E2E |
| B22 | Finance/settlements | PARTIAL | Existing manual payout records | Immutable ledger, COD and reconciliation |
| B23 | Taxi/parcel | PARTIAL | Existing fare/job foundations | End-to-end lifecycle and settlement |
| B24 | Notifications/support/reports | PARTIAL | Existing campaign and support endpoints | Delivery receipts, tenant scope and mobile behavior |
| B25 | Full verification | PARTIAL | Build + focused 4/4 + full isolated integration suite 49/49 | Complete wider API/role/browser/client coverage and manual review |

## Admin

| ID | Checkpoint | Status | Evidence this pass | Remaining |
|---|---|---|---|---|
| A01 | Lint/build/navigation | PARTIAL | Latest Admin checkout passes full lint, typecheck, production build and rendered-shell test 1/1; URL-backed navigation and browser history remain unverified in a running app | Browser-check direct links, refresh/back, responsive sidebar and role visibility |
| A02 | Auth/session | PARTIAL | Existing auth/session APIs | Expiry/refresh/revocation tests |
| A03 | Role sidebar/permissions | PARTIAL | Existing conditional navigation | Route guards and role test matrix |
| A04 | Super Admin dashboard | PARTIAL | Existing dashboard | Aggregates verified against API |
| A05 | Franchise onboarding | PARTIAL | Existing flows | Full approvals/docs/subscription E2E |
| A06 | Franchise Admin dashboard | PARTIAL | Existing tenant view | Permission and data isolation E2E |
| A07 | Branch management | PARTIAL | New branch editor with status, coordinates, enabled services, radius, pincodes, polygon and resolver check | Browser/device and role tests |
| A08 | Zones/polygons/pincodes | PARTIAL | Drawing and editing in branch editor | Complex shape/accessibility/serviceability UX tests |
| A09 | Plans/renewals | PARTIAL | Existing plan controls | Renewal billing flow |
| A10 | Dynamic services | PARTIAL | Existing service toggles | Capability-wide module tests |
| A11 | Staff/permissions | PARTIAL | Existing team controls | Complete permission matrix |
| A12 | Vendor/documents | PARTIAL | Existing vendor editing; branch pass did not cover documents | Onboarding/KYC flows |
| A13 | Categories/products/inventory | PARTIAL | Existing catalog and product-derived categories | Multi-service regression + deletion behavior |
| A14 | Customers | PARTIAL | Existing customer records | Search/detail/actions and role tests |
| A15 | Live orders | PARTIAL | Existing live operations | Full assign/reassign/OTP role tests |
| A16 | Dispatch | PARTIAL | Existing partner management; no dispatch UI change this pass | Capacity and reassignment E2E |
| A17 | Taxi/parcel | PARTIAL | Existing screens | Full lifecycle tests |
| A18 | Offers/coupons | PARTIAL | Existing Coupons Studio retained | Lint and create/edit/pause/delete flow tests |
| A19 | Pricing | PARTIAL | Existing pricing controls | Input validation and backend roundtrip |
| A20 | Payments/refunds | PARTIAL | Existing finance controls | Provider sandbox only, not run |
| A21 | Commissions/settlements | PARTIAL | Existing payout controls | Reconciliation and ledger proof |
| A22 | Homepage/banner builder | PARTIAL | New reorder persistence and preview; existing offer/product editor retained | Draft/publish/schedule/restore require Backend/mobile changes |
| A23 | Notifications/support | PARTIAL | Existing campaigns/support retained | Delivery results and responsive flow tests |
| A24 | Reports/settings/audit | PARTIAL | Existing areas retained | Complete scope and export verification |
| A25 | All-screen/button/permission testing | BLOCKED | Admin lint/typecheck/build pass; local browser startup reached an API connection error because no safe local API was available. No screen/button/role/viewport tests were completed. | Start isolated Admin+API test environment with synthetic data and complete the full browser matrix |

See the sibling reports in this folder and `../BACKEND_IMPLEMENTATION_TRACKER.md`.
