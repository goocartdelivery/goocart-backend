# Backend Upgrade Test Report

**Run date:** 2026-12-20 (Asia/Kolkata)
**Source baseline:** Backend `main` at `bc0020c` plus local uncommitted task changes
**Scope:** Local build and isolated in-memory MongoDB tests. No production DB, provider, payment or deployment was used.

## Results

| Check | Result | Evidence |
|---|---|---|
| `npm run build` | PASS | TypeScript emitted successfully after checkout and polygon serviceability changes. |
| `node --check scripts/migrations/run-tenant-owner-migration.mjs` | PASS | Migration runner parses. |
| `node --test --test-force-exit test/serviceability.test.mjs test/checkout-serviceability.test.mjs` | PASS, 4/4 | Polygon validation/interior/boundary/hole, inactive/priority behavior and Food checkout tenant/branch validation. |
| `npm run typecheck` | PASS | `tsc --noEmit -p tsconfig.json` completed with exit code 0. |
| `node --check scripts/report-tenant-ownership.mjs` | PASS | Ownership audit script parses. |
| Full `npm test` | PASS, 49/49 | In-memory MongoDB suite passed after correcting fixture setup: fresh GPS before online, execute the tenant-scope lazy query within AsyncLocalStorage, seed store pickup coordinates, use Vendor app OTP scope, and accept the valid capacity-busy rejection in role flow. |
| Migration apply/rollback | NOT RUN | Although the full suite has an isolated in-memory replica, the migration tool's apply/resume/rollback behavior was not exercised. |
| Sandbox/payment/provider workflows | NOT RUN | No real or sandbox charges, refunds, transfers, SMS or push sends were initiated. |

## Test limitations

Focused and integration tests verify the new Food checkout path with a disposable in-memory database. The full suite passes. Repeated Mongoose warnings report duplicate `customerId` schema indexes. The suite also logs development-only email/OTP fixtures; no external messages are sent. Release exit criteria B25 remain open because the suite does not cover every route, role, client and production condition.

The first full-suite run found seven setup/assertion failures. Follow-up changes show the tenant-scoped API returns only the expected franchise records when the test executes the lazy Mongo query inside the AsyncLocalStorage callback. This is source-level regression evidence, not proof that every raw query, aggregation, worker, export or route is tenant-safe; do not claim tenant isolation complete.
