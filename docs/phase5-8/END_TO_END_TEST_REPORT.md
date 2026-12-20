# Automated evidence and end-to-end coverage

**20 December 2026 · Local backend only**

**PASS** for the backend build and full local suite on 20 December 2026. **69 passed, 0 failed, 0 skipped, 0 cancelled, 0 todo**. The final `npm run test` run completed in about 75 seconds.

The tests used the real compiled Express routes, an ephemeral HTTP port and disposable local MongoDB replica sets. Some tests also exercise calculation helpers or workers directly. The payment tests use local signed events and controlled provider responses. No external SMS, push alert, charge, refund, transfer or production migration was carried out. These tests are separate from browser and provider acceptance.

## Focused tests

See test/business-workflows.test.mjs. The numbered cases share an isolated fixture in file order. A passing scenario verifies the named behavior only.

| ID | Scenario | Result |
|---|---|---|
| T01 | franchise draft, document resubmission, review and activation respect ownership | PASS |
| T02 | branch schedules handle overnight hours, holidays and scope | PASS |
| T03 | transfers isolate franchises and prevent repeated stock receipts | PASS |
| T04 | reward thresholds support a configurable 2 L tier and recalculate on cart changes | PASS |
| T05 | homepage requires approval, rejects invalid references and restores earlier content | PASS |
| T06 | COD deposits cannot exceed collected cash or be approved twice | PASS |
| T07 | partial refunds reserve balances and duplicate signed events cannot post twice | PASS |
| T08 | an expired captured payment uses its verified ID once and waits for completion | PASS |
| T09 | reward pool rejects concurrent overcommit and releases cancellation only once | PASS |
| T10 | marketing audience requires branch history and respects opt-out | PASS |
| T11 | assigning a restricted operations role revokes the existing session | PASS |
| T12 | commission tiers, franchise statements and internal promotional credit reversals | PASS |
| T13 | failed parcel returns require a new code and never expose it to the partner | PASS |
| T14 | store catalog import validates all rows and requires approval before customer visibility | PASS |
| T15 | subscription expiry, reminders and renewal preserve existing obligations | PASS |
| T16 | payout adapter requires approval and an explicit retry after failure, and posts once | PASS |
| T17 | stock movement history balances rejections, releases, holds and sales | PASS |
| T18 | payment retention migration defaults to dry run, guards counts and preserves abandoned TTL | PASS |
| T19 | term grace period, payment records and suspension use stored commercial terms | PASS |
| T20 | financial reconciliation queues a cash discrepancy only once and never edits the balance | PASS |

## Dispatch claim safety

The final focused regression command `node --test test/delivery-race.test.mjs test/pickup-otp.test.mjs test/portal-delivery-eligibility.test.mjs test/role-flow.test.mjs` passed **6/6**. It verifies one winner in concurrent delivery acceptance, `409 ORDER_ALREADY_ASSIGNED` for offered partners who lose, `403 FORBIDDEN` for a partner who was not offered the order, the pre-offer state transition response, pickup PIN behavior and the legacy portal eligibility check. This is backend evidence only; Partner app behavior and production code parity remain unverified.

## Cross-module journeys

| Journey | Evidence | Status and remaining steps |
|---|---|---|
| 1 · Franchise launch | T01, T02, T11, T15, T19 | PARTIAL. Some staff, plan and branch data are seeded. Complete a fresh UI-driven launch. |
| 2 · Vendor to publication | T14, T17 | PARTIAL. Store import and visibility are covered. Complete vendor identity approval and category setup in a single journey. |
| 3 · Free drink campaign | T04, T09 | PARTIAL. Thresholds, budget races and cancellation tested separately. Complete restaurant checkout, delivery and funding. |
| 4 · Online order through settlement | T07, T08, T12, T16 | PARTIAL. Separate synthetic payment and accounting records. Link one completed payment through delivery and settlement. |
| 5 · COD and deposit | T06, T12, T20 | PARTIAL. Exercised from a seeded completed order. Run a fresh dispatch and delivery, then close partner cash. |
| 6 · Partial refund | T07 | PARTIAL. Two matching partial refunds and duplicate protection tested. Provider sandbox and settlement recalculation pending. |
| 7 · Homepage | T05 | PARTIAL. Tested approval and rollback on text content and rejection of an invalid reference. Publish live combinations of eligible resources in QA. |
| 8 · Subscription | T15, T19 | PARTIAL. Renewal, suspension, grace and preservation checked. Repeat against every consumer and worker. |
| 9 · Stock transfer | T03 | PASS for the tested backend path. Cross-tenant denial, requested, approved, dispatched, race, partial receipt, damage and stock reconciliation with existing listings. Admin browser test pending. |
| 10 · Ride and parcel | T13 | PARTIAL. Parcel return code and transitions covered. Test normal delivery, complete ride, incident and earnings flows. |

## Repeating the checks

Use a clean QA environment, a local MongoDB memory-server binary and no production credentials. Run `npm run test` for the current compile and full isolated suite. Review every failure, skip and cancellation. No Admin browser check was included.
