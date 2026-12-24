# Fresh365 Backend Implementation Tracker

Baseline from the latest local run: build passed; 81 regression tests executed, 69 passed and 12 failed. The 12 failures are existing fixture/configuration failures caused by restaurants/products without active tenant branches or customer service-area scope.

| Area | Status | Evidence / remaining work |
|---|---|---|
| Versioned plan models | PASS | `Fresh365PlanVersion`, lifecycle and immutable purchase snapshot |
| Gold/Platinum default configuration | PASS | `POST /api/v1/fresh365/admin/plans/seed-defaults`, `npm run seed:fresh365` |
| Franchise/branch serviceability | PARTIAL | Server-side `FRESH365` zone validation; actual Jangareddygudem hub coordinates must be configured by Admin |
| Quotes and idempotent subscription creation | PASS | Quote endpoint and subscription idempotency key |
| Razorpay activation | PARTIAL | Existing Razorpay verification reused; live credentials and captured-payment staging tests remain external dependencies |
| Pause/resume/cancel | PARTIAL | State transitions implemented; refund policy intentionally requires business approval |
| Family limits | PASS | Purchased plan member limit enforced server-side |
| Daily/weekly entitlement ledgers | PARTIAL | Period ledgers and unique period constraint implemented; product mapping/fulfilment workers remain |
| Customer selections | PARTIAL | Quantity, increment, variety, ownership, stock and cutoff validation implemented |
| Delivery slots | PARTIAL | Branch-scoped slot capacity model/API implemented; reservation and batch workers remain |
| Procurement, packing, QR and partner handover | BLOCKED | Models/workers/API still required |
| Financial reconciliation | PARTIAL | Existing finance primitives reusable; Fresh365 delivery-value recognition remains |
| Tenant isolation/audit | PASS | Tenant-scoped queries, ownership checks and Fresh365 audit events |
| Existing GooCart regression suite | FAIL | 69/81 currently pass; fixture repair required without weakening authorization |

## Next verified work

1. Repair regression fixtures with active tenant, branch, zone and inventory ownership.
2. Add dedicated Fresh365 integration tests for activation, entitlements, cutoff, delivery generation, refunds and isolation.
3. Implement durable worker processing and procurement/packing/partner APIs.
4. Run the full suite and a staging load test before any deployment decision.
