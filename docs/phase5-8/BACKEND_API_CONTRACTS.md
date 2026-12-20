# Backend API contract · local changes

## Request conventions

Requests use the existing Goocart authenticated session. Admin paths below are relative to `/api/v1/operations/:tenantId`. Match the selected branch in branch URLs. Super Admin can select a tenant. Franchise and branch accounts remain bounded by stored assignments. Server-side checks take precedence over any submitted owner IDs.

A successful operations request returns HTTP 200 and a JSON envelope with `success`, `data` and `message`. Errors return `success: false` and `error.code` and `error.message`. Expect 400 invalid data, 401 missing session, 403 insufficient scope, 404 record unavailable and 409 stale state or duplicate. Reload after conflicts. Preserve references on retries and verify the existing operation before creating a new one. Use ISO timestamps with a zone and 24-hex MongoDB IDs for resource IDs. The tenant ID is a slug. Use integer paise for new finance and import amount fields. Catalog prices, legacy checkout amounts and reward thresholds remain in rupees.

## Franchise and branch

| Method and path | Inputs and results |
|---|---|
| GET, POST /application | Read the current application or post revision and state. Start with revision 0 and DRAFT against an existing pending tenant. Editable fields include owner, contact, registeredAddress, businessType and registration. Only Super Admin sets requiredDocuments. Send agree on submission. |
| GET, POST /documents | Metadata list or new version for a requested kind with base64 and optional expiresAt. PDF, JPEG or PNG up to 4 MiB. No bytes in lists. |
| GET /documents/:id/download | Authorized audited read returning mime and base64. |
| POST /documents/:id/review | Send state APPROVED, REJECTED or RESUBMISSION_REQUIRED with notes. |
| GET, POST /roles | Read grant names and roles. Submit label, permissions and active, including id to update. |
| POST /staff/:id/role | Send roleId. Affected sessions are revoked. |
| GET, POST /subscriptions | Read terms, reminders and status. Renew with planId, reference, endsAt, optional graceEndsAt. Optional invoice requires onboardingPaise, taxPaise and dueAt. Snapshot includes plan price. |
| POST /subscriptions/:id/receipts | Record a previously received invoice payment with amountPaise and unique reference. |
| POST /subscriptions/status | Request ACTIVE, SUSPENDED or CANCELLED with reason. Changes require a supported transition. |
| GET, POST /branches/:branchId/schedule | Retrieve or replace timezone, windows, holidays, closed, closedUntil. Each window takes day 0–6 starting Sunday, start and end in 24-hour HH:mm and optional service. |

Normal review proceeds DRAFT → SUBMITTED → PENDING_VERIFICATION → APPROVED → ACTIVE. A reviewer may reject, request documents, suspend or close from the supported state. Include reason for negative decisions. Require the latest approved documents, an eligible plan and an active franchise administrator. The existing tenant status patch cannot activate a managed application.

## Store and inventory

All branch routes below use prefix `/branches/:branchId`.

| Method and path | Inputs and results |
|---|---|
| GET /import | Fields, currency and maximum 200 rows. |
| POST /import/preview | Submit rows with sku, service, name, pricePaise, unit, stock and category. Optional brand, barcode, mrpPaise and imageUrl. Specify prescriptionRequired for Medicine. Errors identify row numbers. Only clean previews yield an importId. |
| POST /import/:id/confirm | Same operator within 30 minutes. Creates PENDING products and opening movements. Returns ids and count. Current vendorId is the authenticated importing user. Review ownership before vendor imports. |
| POST /products/:id/visibility | APPROVED, REJECTED or HIDDEN in state and optional startsAt and endsAt. |
| POST /products/:id/listing | Update sku, barcode, brand, lowStock. |
| GET /stock | Optional productId. Returns items with available, physical, reserved and low plus recent movements. A sale has zero available-stock delta because reservation already reduced availability. |
| POST /stock | productId, signed integer quantity, kind, reference and reason. Positive opening, purchase or returned quantities. Negative damaged or expired quantities. Adjustments can have either sign. |
| GET, POST /homepage | See [homepage guide](HOMEPAGE_BUILDER_GUIDE.md). |

Transfers are tenant-level. GET or POST `/transfers`. Creation needs productId, destinationProductId, quantity and reference. POST `/transfers/:id/{requested,approved,dispatched,receive,reconciled,cancelled}` with one action in the path and a new reference per action. Receive accepts received, damaged, missing and a discrepancy reason. The two listings must match on tenant, vendor, SKU, unit and service. Only available units are transferred.

## Finance

All paths in this table use prefix `/finance`.

| Method and path | Contract |
|---|---|
| GET / | Optional orderId. Reads latest balances, requests, journal entries and open tenant exceptions. Limited results, not a complete period report. |
| POST /orders/:id/record | Load the order and check settlement eligibility server-side. Creates the opening entry once. |
| POST /orders/:id/requests | kind COLLECT, DEPOSIT or REFUND, amountPaise, reference and reason. |
| POST /requests/:id/review | Boolean approve. Refund approval reserves the balance until independent confirmation. |
| POST /requests/:id/link | providerReference for an externally initiated, previously approved refund. |
| POST /exceptions/:id/resolve | resolution text. No automatic monetary adjustment. |
| POST /commission-preview | basis, tiers, optional minimum and maximum and basePaise. |
| GET, POST /agreements | Retrieve or add service-level terms with optional branchId, startsAt and endsAt. See [calculation guide](FINANCIAL_CALCULATION_GUIDE.md). |
| GET, POST /statements | Read or request up to 100 distinct orderIds with reference and beneficiaryRef. |
| POST /statements/:id/review | state APPROVED, REJECTED with reason or RECORDED with paymentReference for an external payment. |
| POST /statements/:id/payout | QA only. reference, and retryOf and reason after confirmed failure. No configured external adapter. |
| GET /credits/:id | Customer ID. Returns credits and availablePaise. |
| POST /credits | orderId, amountPaise, reason, reference, kind PROMOTION, REFERRAL or CASHBACK and optional expiresAt. |
| POST /credits/:id/adjust | DEBIT or REVERSE in action, amountPaise, reason, reference and reversalOf for a reversal. |

## Additional paths and compatibility

- POST `/api/v1/payments/razorpay/webhook` reads the raw request before JSON parsing, with a separate webhook secret, signature and event ID. Handles payment.captured, payment.failed, refund.processed and refund.failed. The validation and refund handling should be checked in the provider sandbox using [Razorpay webhook validation](https://razorpay.com/docs/webhooks/validate-test/) and [refund events](https://razorpay.com/docs/webhooks/refunds/).
- The existing Admin settlement endpoints, banner editor and campaigns are extended. See [Admin mapping](ADMIN_API_MAPPING.md) and [reward endpoints](OFFER_ENGINE_GUIDE.md).
- The versioned Customer, Vendor, Partner and legacy portal routes remain mounted. Compatibility across all client builds has not been verified. Read the three client integration notes before rollout.
