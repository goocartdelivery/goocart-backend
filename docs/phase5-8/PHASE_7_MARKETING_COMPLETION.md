# Phase 7 · Promotions and homepages

**PARTIAL · Backend only · 20 December 2026**

Drink campaigns can reserve a budget and stock while branch homepages move through review. The reward pool is optional for legacy campaigns. Additional promotion types still use separate paths.

Relative routes use `/api/v1/operations/:tenantId`. See [contracts](BACKEND_API_CONTRACTS.md) and [automated tests](END_TO_END_TEST_REPORT.md). Source paths are relative to the backend repository. For each entry, the new Admin screen integration and browser testing are pending. No button or mobile flow has been marked verified. See [Admin mapping](ADMIN_API_MAPPING.md), [button checks](ADMIN_BUTTON_TEST_MATRIX.md) and [external dependencies](EXTERNAL_DEPENDENCIES.md).

## P7.01 · Unified promotions

- **Existing** — Standalone coupon, combo and banner modules.
- **Backend work** — Shared automatic drink reward progress and budget checks on food orders.
- **Persistence** — Banner, Order.items.
- **Integration** — /api/v1/orders/reward-preview. See `src/routes/orders.ts`.
- **Automated coverage** — T04, T09.
- **Open work** — Unify all promotion types and define explicit stacking and priority rules.

## P7.02 · Dynamic rules

- **Existing** — Targeting and claim limits.
- **Backend work** — Daily units, claims per customer, total stock, budget and funder on tenant drink campaigns.
- **Persistence** — RewardPool.
- **Integration** — /rewards/:id/pool. See `src/lib/rewardPool.ts`.
- **Automated coverage** — T09.
- **Open work** — Extend funding splits, item targeting and rule combinations beyond drink pools.

## P7.03 · Free drinks

- **Existing** — Food gift lines.
- **Backend work** — Configurable thresholds, positive sizes including 2 L, quantity, next tier, availability and transactional allocation.
- **Persistence** — Banner.giftTiers, RewardRedemption.
- **Integration** — Reward preview and checkout. See `src/routes/orders.ts`.
- **Automated coverage** — T04, T09.
- **Open work** — End-to-end restaurant cart tests and mandatory item links for campaigns requiring specific stock.

## P7.04 · Offer builder APIs

- **Existing** — Coupon and banner editor APIs.
- **Backend work** — Preview for authenticated customer cart and pool configuration for platform staff.
- **Persistence** — Banner, RewardPool.
- **Integration** — Banner CRUD and reward preview. See `src/routes/admin.ts`.
- **Automated coverage** — T04 logic only.
- **Open work** — Dedicated admin simulator, visual editor, overlap and approval workflows.

## P7.05 · Promotion analytics

- **Existing** — Claims counters.
- **Backend work** — Filtered JSON summary, stock, costs and paged redemption history by branch, restaurant, customer ID and time.
- **Persistence** — RewardRedemption.
- **Integration** — /rewards/:id/report. See `src/lib/rewardPool.ts`.
- **Automated coverage** — T09.
- **Open work** — All promotion types, attributable revenue, eligibility denominators and files.

## P7.06 · Homepage content

- **Existing** — Catalog and banners.
- **Backend work** — Validated branch pages with information, products, restaurants and banners.
- **Persistence** — HomepageVersion.
- **Integration** — /api/v1/homepage. See `src/routes/homepage.ts`.
- **Automated coverage** — T05.
- **Open work** — Additional section kinds, multilingual content, layout tokens and personalized segments.

## P7.07 · Homepage publishing

- **Existing** — Configuration history.
- **Backend work** — Immutable section revisions, preview, submission, approval, timed publishing, withdrawal and source-version copies.
- **Persistence** — HomepageVersion, Branch.homepageRevision.
- **Integration** — /branches/:branchId/homepage. See `src/routes/homepage.ts`.
- **Automated coverage** — T05.
- **Open work** — Test time boundaries, client gates, concurrent publishing and invalidation on all clients.

## P7.08 · Visual builder APIs

- **Existing** — No dedicated visual editor.
- **Backend work** — Admin API for authoring and previewing ID-based sections.
- **Persistence** — HomepageVersion.
- **Integration** — /branches/:branchId/homepage/:id/preview. See `src/routes/homepage.ts`.
- **Automated coverage** — T05.
- **Open work** — Build authoring, drag and drop, device preview and undo history.

## P7.09 · Banners and deep links

- **Existing** — Uploads and deep links.
- **Backend work** — Existing banner references are checked when publishing and resolving pages.
- **Persistence** — Banner, HomepageVersion.
- **Integration** — Homepage components. See `src/routes/homepage.ts`.
- **Automated coverage** — T05 validates invalid product references only.
- **Open work** — Test media sizes, link routing, active audience, scheduling and fallbacks.

## P7.10 · Push notifications

- **Existing** — Push drafts and scheduling.
- **Backend work** — App and tenant audience, branch history or staff assignment, preference and optional cooldown.
- **Persistence** — PushCampaign, User.promotionsEnabled.
- **Integration** — /api/v1/notifications/preferences. See `src/lib/pushCampaigns.ts`.
- **Automated coverage** — T10.
- **Open work** — Provider receipts, actual device display, deep links and frequency races.

## P7.11 · Acceptance tests

- **Existing** — Pricing and device suites.
- **Backend work** — Added reward, targeting and homepage checks.
- **Persistence** — Disposable fixtures.
- **Integration** — Marketing APIs. See `src/routes/homepage.ts`.
- **Automated coverage** — T04, T05, T09, T10.
- **Open work** — Test every campaign lifecycle including completed order, funding and refund.
