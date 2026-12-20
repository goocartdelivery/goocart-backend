# Phase 6 · Commerce and fulfilment

**PARTIAL · Backend only · 20 December 2026**

Branch product imports and manual stock actions now have an audit trail. Stock follows a reservation to sale or release, and transfers reconcile received, missing and damaged units. Variant stock, delivery evidence, substitutions and measured weight still need further work.

Relative routes use `/api/v1/operations/:tenantId`. See [contracts](BACKEND_API_CONTRACTS.md) and [automated tests](END_TO_END_TEST_REPORT.md). Source paths are relative to the backend repository. For each entry, the new Admin screen integration and browser testing are pending. No button or mobile flow has been marked verified. See [Admin mapping](ADMIN_API_MAPPING.md), [button checks](ADMIN_BUTTON_TEST_MATRIX.md) and [external dependencies](EXTERNAL_DEPENDENCIES.md).

## P6.01 · Catalog architecture

- **Existing** — Products, images and variants.
- **Backend work** — SKU, barcode, brand, low-stock threshold and approval window. Existing unmarked products remain eligible.
- **Persistence** — Product.
- **Integration** — /branches/:branchId/products/:id/visibility. See `src/routes/catalogImport.ts`.
- **Automated coverage** — T14.
- **Open work** — Variant and batch IDs, translations, extended options and price versioning.

## P6.02 · Service-specific products

- **Existing** — Food options and packs.
- **Backend work** — Importer recognizes supported store services. Medicine needs an explicit prescription flag.
- **Persistence** — Product.prescriptionRequired.
- **Integration** — /branches/:branchId/import. See `src/routes/catalogImport.ts`.
- **Automated coverage** — T14 covers Grocery.
- **Open work** — Verify measured-weight adjustments, replacement consent, substitutions and each service policy.

## P6.03 · Product Admin APIs

- **Existing** — Product CRUD.
- **Backend work** — Template fields, JSON preview, validation and transactional confirmation. Imported records start pending.
- **Persistence** — CatalogImport, Product.
- **Integration** — /branches/:branchId/import. See `src/routes/catalogImport.ts`.
- **Automated coverage** — T14.
- **Open work** — File parsing, export, explicit vendor selection and removable rejected drafts.

## P6.04 · Inventory engine

- **Existing** — Product-level holds.
- **Backend work** — Order and sale are committed together. Holds, expiry, release, sale and manual changes have movement records.
- **Persistence** — Reservation, StockMovement.
- **Integration** — Existing store checkout. See `src/lib/inventory.ts`.
- **Automated coverage** — T17, inventory-reservation.
- **Open work** — Integrate variant and batch counts, inventory audits, expiry and all cancellation paths.

## P6.05 · Inventory dashboard APIs

- **Existing** — Stock counts.
- **Backend work** — Branch list of available, held and physical units, low-stock flags and recent movements.
- **Persistence** — Product, Reservation, StockMovement.
- **Integration** — /branches/:branchId/stock. See `src/routes/stock.ts`.
- **Automated coverage** — T17.
- **Open work** — Add pagination past the first 200 products and full valuation and discrepancy reports.

## P6.06 · Branch transfers

- **Existing** — Product stock counters.
- **Backend work** — Same-tenant matching SKU and vendor checks, approval, dispatch, partial receipt, loss recording and reconciliation.
- **Persistence** — StockTransfer, StockMovement.
- **Integration** — /transfers. See `src/routes/stock.ts`.
- **Automated coverage** — T03.
- **Open work** — Validate damaged stock handling after receipt and cancellation recovery in Admin.

## P6.07 · Cart and checkout

- **Existing** — Store, food and ride checkout.
- **Backend work** — Selected-branch and opening checks plus transactional store confirmation and reward validation.
- **Persistence** — ServiceOrder, PaymentIntent, Reservation.
- **Integration** — Existing checkout and /api/v1/orders/reward-preview. See `src/routes/customer.ts`.
- **Automated coverage** — T04, T17, checkout-serviceability.
- **Open work** — Exercise quotes and inventory across every legacy checkout. Integrate credits and changes to actual quantities.

## P6.08 · Central pricing

- **Existing** — Fare and delivery pricing.
- **Backend work** — Checkout and drink preview share Food line pricing. Franchise calculator handles stored commercial terms separately.
- **Persistence** — Existing bills and agreement snapshots.
- **Integration** — /api/v1/orders/reward-preview. See `src/routes/orders.ts`.
- **Automated coverage** — T04, T12.
- **Open work** — Unify all service quotes, variable charges and rounding. Preserve price revisions for all order types.

## P6.09 · Order lifecycle

- **Existing** — Acceptance, assignment and delivery codes.
- **Backend work** — Parcel failure, retry and return with history and a distinct code.
- **Persistence** — ServiceOrder.details.
- **Integration** — Partner service job status. See `src/routes/partner.ts`.
- **Automated coverage** — T13.
- **Open work** — Complete customer-approved replacements, partial cancellations, adjustments, evidence and refunds.

## P6.10 · Live dispatch APIs

- **Existing** — Live order lists, tracking and reassignment.
- **Backend work** — Partner capacity includes open parcel returns. Portal suppresses return codes for non-customers.
- **Persistence** — ServiceOrder.
- **Integration** — /api/goocart. See `src/routes/portal.ts`.
- **Automated coverage** — T13.
- **Open work** — Delay queues, reconnect and reassignment testing and dashboard screens.

## P6.11 · Partner assignment

- **Existing** — Scoring and atomic claims.
- **Backend work** — Preserve parcel workload through return.
- **Persistence** — Existing workload records.
- **Integration** — Partner service jobs. See `src/lib/partnerCapacity.ts`.
- **Automated coverage** — delivery-race, T13 covers return only.
- **Open work** — Shifts, cash constraints, vehicle and service coverage with race tests.

## P6.12 · Bike Taxi and Parcel

- **Existing** — Booking, pricing, assignment and codes.
- **Backend work** — Selected branch coverage and new parcel return flow.
- **Persistence** — ServiceOrder.details.
- **Integration** — Partner service job status. See `src/routes/partner.ts`.
- **Automated coverage** — T13.
- **Open work** — Complete ride waiting and incident handling, proof uploads and return-fee policy.

## P6.13 · Acceptance tests

- **Existing** — Checkout and dispatch suites.
- **Backend work** — Added store publication, stock movement and race checks and parcel returns.
- **Persistence** — Disposable fixtures.
- **Integration** — Store and service APIs. See `src/routes/stock.ts`.
- **Automated coverage** — T03, T13, T14, T17.
- **Open work** — Exercise every product family, multi-item cancellations, ride and dispatch journeys.
