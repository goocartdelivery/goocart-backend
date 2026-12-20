# Phase 8 · Payments and settlement

**PARTIAL · Backend only · 20 December 2026**

The backend can check order balances against journal postings and hold funds for review. The new franchise payment adapter is confined to local QA. Approval alone records no receipt from a financial provider.

Relative routes use `/api/v1/operations/:tenantId`. See [contracts](BACKEND_API_CONTRACTS.md) and [automated tests](END_TO_END_TEST_REPORT.md). Source paths are relative to the backend repository. For each entry, the new Admin screen integration and browser testing are pending. No button or mobile flow has been marked verified. See [Admin mapping](ADMIN_API_MAPPING.md), [button checks](ADMIN_BUTTON_TEST_MATRIX.md) and [external dependencies](EXTERNAL_DEPENDENCIES.md).

## P8.01 · Financial ledger

- **Existing** — Order and settlement totals.
- **Backend work** — Explicit posting for matched online or delivered COD orders with paired accounts, currency and references.
- **Persistence** — FinanceJournal, OrderBalance.
- **Integration** — /finance/orders/:id/record. See `src/routes/financeOperations.ts`.
- **Automated coverage** — T06, T07, T12.
- **Open work** — Automatic posting across all order types, tax and funding breakdown, historical opening balances and reversal tooling.

## P8.02 · Commission rules

- **Existing** — Existing vendor and partner rates.
- **Backend work** — Dated franchise terms select a branch or tenant agreement. Calculator supports tiers, bounds and fixed components.
- **Persistence** — FranchiseCommissionAgreement.
- **Integration** — /finance/agreements, /finance/commission-preview. See `src/routes/statements.ts`.
- **Automated coverage** — T12.
- **Open work** — Full vendor and partner rules, overlaps and version testing for every real service bill shape.

## P8.03 · Razorpay payments

- **Existing** — Payment creation and verification.
- **Backend work** — Raw signed events, event deduplication, capture observations, payment retention and refund review.
- **Persistence** — GatewayEvent, PaymentIntent.
- **Integration** — /api/v1/payments/razorpay/webhook. See `src/routes/gateway.ts`.
- **Automated coverage** — T07, T08, T18.
- **Open work** — Verify gateway sandbox, capture-before-client and delayed event handling on real provider payloads.

## P8.04 · Refunds

- **Existing** — Full-refund paths.
- **Backend work** — Reserve refundable balance, approve partial requests and match external references before posting. Verified expired payment uses actual saved ID.
- **Persistence** — FinanceRequest, OrderBalance, PaymentIntent.
- **Integration** — /finance/requests/:id/link. See `src/routes/financeOperations.ts`.
- **Automated coverage** — T07, T08.
- **Open work** — Provider initiation for approved partial refunds, failed-event disposition, allocation and automatic settlement corrections.

## P8.05 · Cash on delivery

- **Existing** — COD method.
- **Backend work** — Expected cash, collection, reserved deposit, reviewer decision, balance checks and discrepancy queue.
- **Persistence** — OrderBalance, FinanceRequest.
- **Integration** — /finance/orders/:id/requests. See `src/routes/financeOperations.ts`.
- **Automated coverage** — T06, T20.
- **Open work** — Partner shift close, shortages, excess cash, proof of deposit and limits.

## P8.06 · Vendor settlements

- **Existing** — Manual vendor allocations and summaries.
- **Backend work** — Append paired payments in the tenant settlement transaction.
- **Persistence** — VendorSettlement, FinanceJournal.
- **Integration** — /api/v1/admin/finance/settlements. See `src/routes/admin.ts`.
- **Automated coverage** — No new dedicated vendor test.
- **Open work** — Test net earnings, refunds, withholding and scheduled settlement approvals.

## P8.07 · Partner settlements

- **Existing** — Partner earnings and payouts.
- **Backend work** — Append tenant payment allocations to the journal, track cash separately.
- **Persistence** — PartnerSettlement, FinanceJournal.
- **Integration** — /api/v1/admin/finance/partner-settlements. See `src/routes/admin.ts`.
- **Automated coverage** — T06 covers cash only.
- **Open work** — Test reconciliation with offsets, deductions, incentives and service jobs.

## P8.08 · Franchise settlements

- **Existing** — No isolated statement workflow.
- **Backend work** — Lock eligible orders, snapshot terms, approve, reject, record externally paid statement and flag later refunds.
- **Persistence** — FranchiseStatement.
- **Integration** — /finance/statements. See `src/routes/statements.ts`.
- **Automated coverage** — T12, T16.
- **Open work** — Partial refund recalculation, carry-forward and statement export.

## P8.09 · Wallet and rewards

- **Existing** — Payment option labels.
- **Backend work** — Non-transferable promotional credit issue, debit, reversal and expiry.
- **Persistence** — PromotionalCredit, FinanceJournal.
- **Integration** — /finance/credits. See `src/routes/credits.ts`.
- **Automated coverage** — T12.
- **Open work** — Integrate redemption at checkout, automatic cashback, expiry tests, hold and refund handling.

## P8.10 · Automated payouts

- **Existing** — Manual recording.
- **Backend work** — Approval, beneficiary reference, attempt keys, controlled retry, simulated confirmation and posting on franchise statements.
- **Persistence** — FranchiseStatement.payouts.
- **Integration** — /finance/statements/:id/payout. See `src/routes/statements.ts`.
- **Automated coverage** — T16.
- **Open work** — Complete provider onboarding and durable adapter, vendor and partner integration. Live execution disabled.

## P8.11 · Finance dashboard APIs

- **Existing** — Finance summaries.
- **Backend work** — Read balances, requests, entries, exceptions, agreements and statements.
- **Persistence** — Journal and operational tables.
- **Integration** — /finance. See `src/routes/financeOperations.ts`.
- **Automated coverage** — T06, T07, T20.
- **Open work** — Admin review surfaces, filters, pagination, exports and performance checks.

## P8.12 · Reconciliation jobs

- **Existing** — No central review queue.
- **Backend work** — Review payment and refund timeouts, compare recorded cash and holds with journal, resolve exceptions with a reason.
- **Persistence** — ReconciliationException.
- **Integration** — /finance/exceptions/:id/resolve. See `src/routes/financeOperations.ts`.
- **Automated coverage** — T20.
- **Open work** — Full historical matching, unassigned event review, provider settlements, credit and reward liability verification.

## P8.13 · Financial acceptance tests

- **Existing** — Order and pricing tests.
- **Backend work** — Added synthetic refund, COD, share, credit, migration, payout and exception tests.
- **Persistence** — Disposable fixtures.
- **Integration** — Finance APIs. See `src/routes/gateway.ts`.
- **Automated coverage** — T06–08, T12, T16, T18, T20.
- **Open work** — Real provider sandbox, independent operational acceptance and cross-service settlement coverage.
