# Backend Upgrade Test Report

**Run date:** 2026-12-19 (Asia/Kolkata)  
**Source baseline:** `main` at `99d1d38` plus uncommitted task changes  
**Scope:** Local build and focused database-free tests only. No production DB, provider, payment or deployment was used.

## Results

| Check | Result | Evidence |
|---|---|---|
| `npm run build` | PASS | TypeScript emitted successfully after B01 and serviceability changes. |
| `node --check scripts/migrations/run-tenant-owner-migration.mjs` | PASS | Migration runner parses. |
| `node --test test/request-log.test.mjs test/serviceability.test.mjs` | PASS, 4/4 | Request ID safety, query-string omission, coordinate/zone validation and radius/pincode behavior. |
| `npm run typecheck` | PASS | `tsc --noEmit -p tsconfig.json` completed with exit code 0. |
| `node --check scripts/report-tenant-ownership.mjs` | PASS | Ownership audit script parses. |
| Full `npm test` | BLOCKED / NOT RUN | Integration tests require a Mongo replica set. There is no verified local MongoDB service; prior memory-server download was large and constrained by disk. No integration results are claimed. |
| Migration apply/rollback | NOT RUN | Writes are restricted to loopback `goocart_test_*` and require explicit test mode. No disposable replica is available. |
| Sandbox/payment/provider workflows | NOT RUN | No real or sandbox charges, refunds, transfers, SMS or push sends were initiated. |

## Test limitations

Focused unit tests verify only pure behavior. They do not prove Mongo query scoping, API auth, tenant boundary coverage, resolver behavior against stored records, index creation, migration restart/rollback, or frontend compatibility. The release exit criteria B25 remain open.
