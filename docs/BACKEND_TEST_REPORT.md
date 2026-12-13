# Backend test report

Updated 2026-12-13.

## Checks completed

- `npm run build` — passed after the final TypeScript change.
- `node --check test/tenant-isolation.test.mjs` — passed syntax validation only; this does not execute assertions.
- `node --test test/firebase-admin-init.test.mjs` — passed (3 tests). These token/configuration unit tests do not require MongoDB.

## Checks blocked

- The Firebase API integration tests were also attempted. They could not initialize MongoMemoryReplSet because its default binary cache directory under the user profile was not writable (`EPERM`). Earlier attempts to obtain the MongoDB binary (about 658–781 MB) ran out of disk space (`ENOSPC`); the partial cache was removed. Integration tests, including the new tenant isolation test, have not executed.
- No payment provider credentials or test gateway are configured, so payment verification, refunds, wallets and settlement flows cannot be exercised here.

## Coverage added / needed

New test source covers tenant scoped model reads and selected franchise admin access. Before release, execute it in an environment with MongoDB available and add tests for all query/write/aggregate paths, branch assignment, tenant status/plan enforcement, config inheritance and rollback conflicts, coupon limits, order pricing snapshots, inventory concurrency, payment verification, refunds, assignment races, notifications, and every existing client API. Do not onboard franchise production data until cross-tenant tests pass and legacy records are mapped.
