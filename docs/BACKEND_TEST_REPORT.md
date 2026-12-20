# Backend test report

Updated 2026-12-20.

## Checks completed

- `npm run test` — passed. TypeScript build passed; all 69 tests passed (0 failed) in the final run.
- The isolated integration suite covered Admin menu and product CRUD, franchise onboarding and tenant scoping, branch schedules and transfers, homepage review and restore, finance and payout safeguards, inventory movement, customer checkout, delivery acceptance, pickup OTP, notifications and role flows.
- `node --test test/delivery-race.test.mjs test/pickup-otp.test.mjs test/portal-delivery-eligibility.test.mjs test/role-flow.test.mjs` — passed, 6/6 after the final delivery permission change.
- Read-only `GET /health/ready` on the production API returned `status: ready` and `mongo: connected`. No production business records were read or changed during this check.

## Known warnings and limits

- Mongoose prints a duplicate `{ customerId: 1 }` schema-index warning during test startup. Tests pass, but the redundant declaration should be located and reviewed before production index changes.
- This verifies local source against disposable MongoDB test instances. It does not verify that the production API is running this working-tree code or that the Admin and mobile app builds are compatible with it.
- Payment-provider, email, SMS and push integrations ran without live provider credentials. Tests validate internal behavior and safe unconfigured-provider handling; they do not prove delivery or external settlement.
- Franchise and branch ownership data, live indexes, and production migrations were not inspected or changed.

## Delivery acceptance change

`src/routes/orders.ts` now keeps an offered partner in the order's access scope after another partner wins, so the atomic claim path can return `409 ORDER_ALREADY_ASSIGNED`. During an active offer, only partners listed in `deliveryOfferedPartnerIds` can attempt a claim. Partners who were not offered the order receive `403 FORBIDDEN`; the assigned partner retains access to their own order. Before dispatch starts, early partner transition attempts still reach the state-machine check and return the appropriate invalid-transition response.

The race test now waits for all participants to appear in the persisted offer list and verifies an uninvited partner cannot claim the order.

## Remaining verification

- Run the frontend suite against a production-matched API build using non-production data and credentials.
- Add broad Playwright coverage for Admin permissions and responsive layouts, plus compatibility checks for Customer, Vendor and Partner app versions.
- Review the duplicate schema index warning and complete production migration, data-ownership, payment-provider and rollback rehearsals before release.
