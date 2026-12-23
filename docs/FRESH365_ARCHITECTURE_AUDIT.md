# Fresh365 Backend Architecture Audit

Audit date: 2026-12-22  
Repository: `goocart-backend`  
Scope: read-only audit requested by the Fresh365 specification. No application code or database records were changed for this audit.

## Executive summary

GooCart is an existing TypeScript/Node.js 22 Express API backed by MongoDB through Mongoose. It already has reusable authentication, tenant/branch scope, catalog, inventory, orders, payments, delivery partners, notifications, offers, settlements, audit logging and Admin APIs. Fresh365 should be implemented as a new domain module on top of these primitives rather than as a second backend.

Fresh365-specific subscription lifecycle, household membership, entitlement ledgers, delivery-slot allocation, recurring box generation, complimentary-benefit accounting and subscription-aware refunds are not present as a complete system. Existing `SubscriptionPlan` is franchise/platform subscription metadata, not a customer Fresh365 membership. Existing `Coupon`, `Banner`, `ComboOffer`, `VendorOffer` and `PushCampaign` cannot safely represent subscription entitlements without new versioned records.

## Existing technology and integration points

| Area | Current implementation | Classification | Evidence |
|---|---|---|---|
| Runtime | Node.js 22, TypeScript, ESM | Implemented and verified | `package.json`, `tsconfig.json`, `src/index.ts` |
| HTTP | Express with Helmet, CORS, JSON limits, request IDs and structured request logs | Implemented and verified | `src/index.ts`, `src/lib/requestLog.ts` |
| Database | MongoDB with Mongoose models, indexes and tenant/branch fields | Implemented and verified | `src/lib/db.ts`, `src/models.ts` |
| Authentication | Sessions, OTP, Firebase and role checks | Implemented but unverified for Fresh365 | `src/lib/auth.ts`, `src/routes/auth.ts` |
| Tenant isolation | Tenant context and branch scope for customer/admin/vendor/partner requests | Partially implemented | `src/lib/tenantContext.ts`, `src/lib/customerLocationScope.ts`, `src/routes/tenants.ts` |
| Franchise/branch | Tenant, Branch, City, configuration history and serviceability | Implemented but unverified end-to-end | `src/models.ts`, `src/routes/tenants.ts`, `src/routes/serviceability.ts` |
| Product/catalog | Restaurant, FoodItem, Product, categories, banners and combo offers | Implemented and verified for existing commerce flows | `src/models.ts`, `src/routes/catalog.ts`, `src/routes/admin.ts` |
| Inventory | Reservations, stock movement and checkout revalidation | Partially implemented | `src/lib/inventory.ts`, `src/lib/stockMovement.ts`, `src/routes/customer.ts` |
| Orders | Food and service orders with state transitions, idempotency and delivery assignment | Implemented and verified for existing flows | `src/models.ts`, `src/routes/orders.ts`, `src/routes/customer.ts` |
| Payments | Razorpay intents/webhooks/reconciliation, COD and settlement calculations | Partially implemented for Fresh365 | `src/routes/gateway.ts`, `src/lib/razorpay.ts`, `src/routes/financeOperations.ts` |
| Delivery | Partner eligibility, location, offers, assignment, tracking and settlement | Implemented for existing delivery flows | `src/lib/delivery.ts`, `src/routes/partner.ts`, `src/routes/portal.ts` |
| Notifications | Device tokens, notifications, push campaigns and Firebase/Expo integration | Implemented but unverified for subscription triggers | `src/models.ts`, `src/lib/push.ts`, `src/lib/pushCampaigns.ts` |
| Scheduling | Watchdogs and background workers, but no Fresh365 entitlement scheduler | Partially implemented | `src/lib/*Watchdog.ts`, `src/lib/pushCampaigns.ts`, `src/index.ts` |
| Admin configuration | Dynamic platform, tenant, catalog, offer, pricing and campaign controls | Implemented but unverified | `src/routes/admin.ts`, `src/routes/configuration.ts`, `src/routes/tenants.ts` |
| Testing | Node test suite with serviceability, inventory, payments, roles, notifications and tenant tests | Implemented but unverified for Fresh365 | `test/*.test.mjs`, `package.json` |

## Fresh365 requirement classification

### Subscription management

| Requirement | Status | Required work |
|---|---|---|
| Configurable Gold/Platinum plans | Requires upgrade | Add Fresh365 plan/version records; do not reuse franchise `SubscriptionPlan` directly |
| Duo/Family/Plus/Grand package sizes | Missing | Add configurable package definitions and member limits |
| Configurable price and validity | Missing | Add immutable purchased plan snapshots, 28-day default and policy version |
| Start date and delivery slots | Missing | Add subscription start policy and slot definitions/allocation |
| Family member registration | Missing | Add household/member records with status and eligibility |
| Payment-verified activation | Requires upgrade | Link Razorpay payment intent to subscription activation transactionally |
| Renewal and expiry | Missing | Add idempotent renewal job, expiry state machine and grace policy |
| Pause, skip, cancellation and refund | Missing | Add policy-driven state transitions and refund ledger |
| Version preservation | Missing | Store plan version and entitlement snapshot on every purchase |
| Subscription history | Partially implemented | Existing audit/history primitives exist; Fresh365 event history is required |

### Entitlements and delivery boxes

| Requirement | Status | Required work |
|---|---|---|
| Daily vegetable allowances | Missing | Add versioned entitlement definitions and consumption ledger |
| Weekly allowances | Missing | Add weekly period/rollover ledger |
| Platinum eggs/chicken benefits | Missing | Add plan benefit rules with product/service references |
| Configurable varieties and increments | Missing | Add Admin-managed selection rules in grams |
| Max varieties and cutoff | Missing | Add slot/cutoff policy and timezone-aware scheduler |
| Default box generation | Missing | Add idempotent box generation worker |
| Remaining quantity calculation | Missing | Add atomic reservation/consumption ledger |
| Duplicate weekly prevention | Missing | Add unique period/benefit constraints |

### Offers and complimentary benefits

| Requirement | Status | Required work |
|---|---|---|
| Included benefits vs promotions vs gifts | Missing | Separate benefit category and accounting models |
| Individual and group targeting | Partially implemented | Existing user/role/campaign targeting is reusable, but Fresh365 eligibility queries are absent |
| Manual assignment | Missing | Add Admin CRUD with authorization and audit trail |
| Automatic purchase/renewal triggers | Missing | Add event-driven trigger worker |
| One-time and recurring schedules | Missing | Add recurrence and delivery schedule model |
| Quantity, budget and validity controls | Missing | Add allocation, budget reservation and exhaustion rules |
| Product/variant/unit configuration | Requires upgrade | Reuse Product/FoodItem references with immutable benefit snapshots |
| Gift delivery tracking | Missing | Add benefit fulfillment records linked to orders/boxes |

## Proposed data model additions

These should be additive Mongoose models with tenant and branch scope where applicable:

- `Fresh365Plan` and `Fresh365PlanVersion`: package, tier, member limit, price, validity, effective dates, status.
- `Fresh365BenefitRule`: daily/weekly allowance, product/variant reference, base unit grams, max selection, cutoff and plan eligibility.
- `Fresh365Subscription`: customer, plan version snapshot, status, dates, payment reference, pause/cancel/refund state.
- `Fresh365Member`: subscription household member, verification and eligibility status.
- `Fresh365EntitlementPeriod`: daily/weekly period, allowance snapshot, remaining/reserved/consumed quantities.
- `Fresh365Selection`: customer selection, quantities, cutoff, default-box flag and validation result.
- `Fresh365DeliverySlot`: branch/tenant slot, capacity, cutoff, date and serviceability.
- `Fresh365Box`: generated delivery box, items, quantities, fulfillment/order link and status.
- `Fresh365BenefitCampaign`: promotional or gift campaign, target rule, budget, validity and trigger.
- `Fresh365BenefitAssignment`: individual/group assignment, immutable product/quantity snapshot, schedule and state.
- `Fresh365LedgerEntry`: entitlement, benefit, payment/refund and fulfillment accounting event.
- `Fresh365Event`: idempotent domain event/outbox record for activation, renewal, cutoff, generation and notification.

All monetary values should be integer paise; all product quantities should be integer grams or another explicitly configured base unit.

## API additions

Recommended route groups:

- Customer: `/api/v1/fresh365/plans`, `/subscriptions`, `/members`, `/entitlements`, `/selections`, `/slots`, `/boxes`, `/benefits`.
- Admin: `/api/v1/admin/fresh365/plans`, `/benefit-rules`, `/slots`, `/campaigns`, `/assignments`, `/ledger`, `/reports`.
- Internal workers: activation, renewal, expiry, cutoff, box generation, benefit scheduling and reconciliation handlers.

Every route must derive tenant/branch scope from authenticated context or a verified serviceability proof. Client-provided tenant IDs must never grant access.

## Security and financial risks

1. Never mutate a purchased plan when Admin edits a plan; use immutable versions.
2. Activation, renewal, refunds and entitlement consumption need idempotency keys and transaction/compensation handling.
3. Benefit quantities must be reserved atomically to prevent overspending campaign budgets or stock.
4. Customer-facing responses must not expose internal plan costs, bank data or other tenants.
5. Admin gift assignment must produce audit records and permission checks.
6. Workers must be safe to retry and must record an outbox/event state.
7. Time calculations must use the branch timezone and explicit cutoff timestamps.

## Dependencies and unavailable verification

- MongoDB production data, Razorpay sandbox credentials, Firebase/Expo credentials, S3 objects and mobile/Admin repositories were not used for this read-only audit.
- End-to-end Fresh365 payment, push, mobile rendering and delivery fulfillment cannot be verified until the new APIs and client integrations exist.
- Existing test coverage does not prove Fresh365 invariants.

## Recommended delivery phases

1. Schema and configuration foundation; migration dry-run and indexes.
2. Plan versions, subscription lifecycle and payment activation.
3. Entitlement rules, member management, selection cutoff and box generation.
4. Benefit campaigns, gifts, budgets, fulfillment and ledger.
5. Admin APIs/screens and Customer APIs/screens.
6. Workers, notifications, reconciliation and reporting.
7. Contract, financial, tenant-isolation and failure-retry tests.

## Audit conclusion

Fresh365 is not currently a complete backend feature. The existing GooCart platform supplies strong reusable foundations, but the Fresh365 subscription, entitlement, benefit, scheduling and accounting domains must be added as isolated, versioned modules. Implementation should begin only after approving the proposed model/API boundaries and the product policies for cutoff, pause, refund, rollover and delivery capacity.
