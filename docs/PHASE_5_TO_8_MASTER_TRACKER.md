# GooCart backend · Phases 5–8

**20 December 2026 · Local working tree based on bc0020c · Release decision — hold**

This is a backend implementation and test report for the Goocart Express and MongoDB repository. It includes local changes that are outside the base commit. No production data, deployments, pushes, real notifications or financial provider calls were used.

**45 modules assessed.** Every module has outstanding acceptance criteria. PARTIAL means a backend capability exists and the remaining work is listed. Automated scenario results are separate from module sign-off. The Admin interface and mobile clients were outside this backend pass. New client integrations are NOT_STARTED in this pass. Existing screens, buttons and browser behavior are unverified.

[Backend contracts](phase5-8/BACKEND_API_CONTRACTS.md) · [Test results](phase5-8/END_TO_END_TEST_REPORT.md) · [Release gates](phase5-8/PRODUCTION_READINESS.md) · [Handover](phase5-8/SESSION_HANDOVER.md)

## [Phase 5 · Franchise operations](phase5-8/PHASE_5_FRANCHISE_COMPLETION.md)

A Super Admin can open a managed application against an existing pending tenant, collect franchise documents, require review and activate an eligible business. Subscription records retain the plan used at renewal. The older staff and administration routes still need a unified permission review.

| ID | Module | Backend | API or integration | Database | Test evidence | Remaining work |
|---|---|---|---|---|---|---|
| P5.01 | Franchise onboarding | PARTIAL | /application | FranchiseApplication, Tenant.managedOnboarding | T01 | Add duplicate business identity policy and signed agreements. Cover archival and reactivation. |
| P5.02 | Franchise Admin APIs | PARTIAL | /application | FranchiseApplication.history | T01 | Connect a Super Admin wizard, plan and document review, filters and timeline. |
| P5.03 | Branch administration | PARTIAL | /branches/:branchId/schedule | Branch.schedule | T02 | Capacity, closure reasons, bulk schedules, scoped legacy bookings and complete service coverage. |
| P5.04 | Staff and permissions | PARTIAL | /roles, /staff/:id/role | Role, User.operationsRole, Session | T11 | Apply action-level controls across older routes. Add scoped staff lifecycle and delegated authority. |
| P5.05 | Documents and KYC | PARTIAL | /documents | FranchiseDocument, BusinessReminder | T01 | Vendor, partner and staff workflows, scanning, file retention and access policy. |
| P5.06 | Subscription plans | PARTIAL | /subscriptions | SubscriptionTerm, Tenant.subscriptionHistory | T15, T19 | Verify invoicing requirements and payment source. Extend quotas, trial resumption and scheduled changes. |
| P5.07 | Subscription automation | PARTIAL | /subscriptions | BusinessReminder | T01, T15, T19 | External delivery, retry monitoring, worker leadership and injected failure tests. |
| P5.08 | Acceptance tests | PARTIAL | Operations | Disposable fixtures | T01, T02, T11, T15, T19 | Test the entire new and existing role matrix, worker restarts and plan limits. |

## [Phase 6 · Commerce and fulfilment](phase5-8/PHASE_6_COMMERCE_COMPLETION.md)

Branch product imports and manual stock actions now have an audit trail. Stock follows a reservation to sale or release, and transfers reconcile received, missing and damaged units. Variant stock, delivery evidence, substitutions and measured weight still need further work.

| ID | Module | Backend | API or integration | Database | Test evidence | Remaining work |
|---|---|---|---|---|---|---|
| P6.01 | Catalog architecture | PARTIAL | /branches/:branchId/products/:id/visibility | Product | T14 | Variant and batch IDs, translations, extended options and price versioning. |
| P6.02 | Service-specific products | PARTIAL | /branches/:branchId/import | Product.prescriptionRequired | T14 covers Grocery | Verify measured-weight adjustments, replacement consent, substitutions and each service policy. |
| P6.03 | Product Admin APIs | PARTIAL | /branches/:branchId/import | CatalogImport, Product | T14 | File parsing, export, explicit vendor selection and removable rejected drafts. |
| P6.04 | Inventory engine | PARTIAL | Existing store checkout | Reservation, StockMovement | T17, inventory-reservation | Integrate variant and batch counts, inventory audits, expiry and all cancellation paths. |
| P6.05 | Inventory dashboard APIs | PARTIAL | /branches/:branchId/stock | Product, Reservation, StockMovement | T17 | Add pagination past the first 200 products and full valuation and discrepancy reports. |
| P6.06 | Branch transfers | PARTIAL | /transfers | StockTransfer, StockMovement | T03 | Validate damaged stock handling after receipt and cancellation recovery in Admin. |
| P6.07 | Cart and checkout | PARTIAL | Existing checkout and /api/v1/orders/reward-preview | ServiceOrder, PaymentIntent, Reservation | T04, T17, checkout-serviceability | Exercise quotes and inventory across every legacy checkout. Integrate credits and changes to actual quantities. |
| P6.08 | Central pricing | PARTIAL | /api/v1/orders/reward-preview | Existing bills and agreement snapshots | T04, T12 | Unify all service quotes, variable charges and rounding. Preserve price revisions for all order types. |
| P6.09 | Order lifecycle | PARTIAL | Partner service job status | ServiceOrder.details | T13 | Complete customer-approved replacements, partial cancellations, adjustments, evidence and refunds. |
| P6.10 | Live dispatch APIs | PARTIAL | /api/goocart | ServiceOrder | T13 | Delay queues, reconnect and reassignment testing and dashboard screens. |
| P6.11 | Partner assignment | PARTIAL | Partner service jobs | Existing workload records | delivery-race: only offered partner can claim; one winner; offered losers receive 409 and unoffered partners 403; T13 covers return only | Shifts, cash constraints, vehicle and service coverage, plus Admin and Partner app acceptance. |
| P6.12 | Bike Taxi and Parcel | PARTIAL | Partner service job status | ServiceOrder.details | T13 | Complete ride waiting and incident handling, proof uploads and return-fee policy. |
| P6.13 | Acceptance tests | PARTIAL | Store and service APIs | Disposable fixtures | T03, T13, T14, T17 | Exercise every product family, multi-item cancellations, ride and dispatch journeys. |

## [Phase 7 · Promotions and homepages](phase5-8/PHASE_7_MARKETING_COMPLETION.md)

Drink campaigns can reserve a budget and stock while branch homepages move through review. The reward pool is optional for legacy campaigns. Additional promotion types still use separate paths.

| ID | Module | Backend | API or integration | Database | Test evidence | Remaining work |
|---|---|---|---|---|---|---|
| P7.01 | Unified promotions | PARTIAL | /api/v1/orders/reward-preview | Banner, Order.items | T04, T09 | Unify all promotion types and define explicit stacking and priority rules. |
| P7.02 | Dynamic rules | PARTIAL | /rewards/:id/pool | RewardPool | T09 | Extend funding splits, item targeting and rule combinations beyond drink pools. |
| P7.03 | Free drinks | PARTIAL | Reward preview and checkout | Banner.giftTiers, RewardRedemption | T04, T09 | End-to-end restaurant cart tests and mandatory item links for campaigns requiring specific stock. |
| P7.04 | Offer builder APIs | PARTIAL | Banner CRUD and reward preview | Banner, RewardPool | T04 logic only | Dedicated admin simulator, visual editor, overlap and approval workflows. |
| P7.05 | Promotion analytics | PARTIAL | /rewards/:id/report | RewardRedemption | T09 | All promotion types, attributable revenue, eligibility denominators and files. |
| P7.06 | Homepage content | PARTIAL | /api/v1/homepage | HomepageVersion | T05 | Additional section kinds, multilingual content, layout tokens and personalized segments. |
| P7.07 | Homepage publishing | PARTIAL | /branches/:branchId/homepage | HomepageVersion, Branch.homepageRevision | T05 | Test time boundaries, client gates, concurrent publishing and invalidation on all clients. |
| P7.08 | Visual builder APIs | PARTIAL | /branches/:branchId/homepage/:id/preview | HomepageVersion | T05 | Build authoring, drag and drop, device preview and undo history. |
| P7.09 | Banners and deep links | PARTIAL | Homepage components | Banner, HomepageVersion | T05 validates invalid product references only | Test media sizes, link routing, active audience, scheduling and fallbacks. |
| P7.10 | Push notifications | PARTIAL | /api/v1/notifications/preferences | PushCampaign, User.promotionsEnabled | T10 | Provider receipts, actual device display, deep links and frequency races. |
| P7.11 | Acceptance tests | PARTIAL | Marketing APIs | Disposable fixtures | T04, T05, T09, T10 | Test every campaign lifecycle including completed order, funding and refund. |

## [Phase 8 · Payments and settlement](phase5-8/PHASE_8_FINANCE_COMPLETION.md)

The backend can check order balances against journal postings and hold funds for review. The new franchise payment adapter is confined to local QA. Approval alone records no receipt from a financial provider.

| ID | Module | Backend | API or integration | Database | Test evidence | Remaining work |
|---|---|---|---|---|---|---|
| P8.01 | Financial ledger | PARTIAL | /finance/orders/:id/record | FinanceJournal, OrderBalance | T06, T07, T12 | Automatic posting across all order types, tax and funding breakdown, historical opening balances and reversal tooling. |
| P8.02 | Commission rules | PARTIAL | /finance/agreements, /finance/commission-preview | FranchiseCommissionAgreement | T12 | Full vendor and partner rules, overlaps and version testing for every real service bill shape. |
| P8.03 | Razorpay payments | PARTIAL | /api/v1/payments/razorpay/webhook | GatewayEvent, PaymentIntent | T07, T08, T18 | Verify gateway sandbox, capture-before-client and delayed event handling on real provider payloads. |
| P8.04 | Refunds | PARTIAL | /finance/requests/:id/link | FinanceRequest, OrderBalance, PaymentIntent | T07, T08 | Provider initiation for approved partial refunds, failed-event disposition, allocation and automatic settlement corrections. |
| P8.05 | Cash on delivery | PARTIAL | /finance/orders/:id/requests | OrderBalance, FinanceRequest | T06, T20 | Partner shift close, shortages, excess cash, proof of deposit and limits. |
| P8.06 | Vendor settlements | PARTIAL | /api/v1/admin/finance/settlements | VendorSettlement, FinanceJournal | No new dedicated vendor test | Test net earnings, refunds, withholding and scheduled settlement approvals. |
| P8.07 | Partner settlements | PARTIAL | /api/v1/admin/finance/partner-settlements | PartnerSettlement, FinanceJournal | T06 covers cash only | Test reconciliation with offsets, deductions, incentives and service jobs. |
| P8.08 | Franchise settlements | PARTIAL | /finance/statements | FranchiseStatement | T12, T16 | Partial refund recalculation, carry-forward and statement export. |
| P8.09 | Wallet and rewards | PARTIAL | /finance/credits | PromotionalCredit, FinanceJournal | T12 | Integrate redemption at checkout, automatic cashback, expiry tests, hold and refund handling. |
| P8.10 | Automated payouts | PARTIAL | /finance/statements/:id/payout | FranchiseStatement.payouts | T16 | Complete provider onboarding and durable adapter, vendor and partner integration. Live execution disabled. |
| P8.11 | Finance dashboard APIs | PARTIAL | /finance | Journal and operational tables | T06, T07, T20 | Admin review surfaces, filters, pagination, exports and performance checks. |
| P8.12 | Reconciliation jobs | PARTIAL | /finance/exceptions/:id/resolve | ReconciliationException | T20 | Full historical matching, unassigned event review, provider settlements, credit and reward liability verification. |
| P8.13 | Financial acceptance tests | PARTIAL | Finance APIs | Disposable fixtures | T06–08, T12, T16, T18, T20 | Real provider sandbox, independent operational acceptance and cross-service settlement coverage. |
