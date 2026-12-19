# GooCart Backend Master Upgrade

**Revision baseline:** `99d1d38` on `main`  
**Started:** 2026-12-19  
**Scope:** B01–B25 Backend implementation only. Admin and mobile repositories, production databases, production infrastructure, and deployments are out of scope for changes.

## Execution limits

- Preserve existing business behavior and the Node.js/TypeScript/Express/MongoDB/Mongoose/Socket.IO stack.
- Preserve the current local backup deletions and untracked files. Do not restore, remove, stage or commit them as part of this work.
- Do not connect tests to production or run migrations against production. Do not initiate real payments, refunds or transfers.
- Do not deploy or push automatically. Keep provider values out of source, tests and documentation.
- Do not invent authoritative ownership, service-zone, pricing or financial-allocation rules. Implement data-driven capability where safe and record unresolved decisions.
- Only mark a checkpoint PASS when implementation and required verification have evidence. PARTIAL/BLOCKED do not count as complete.

## Execution order

1. B01 foundation, environment and isolated test infrastructure.
2. B02–B05 ownership model, migration tooling and tenant isolation.
3. B06–B13 permissions, realtime, franchise/branch, location and configuration.
4. B14–B20 vendors, catalog, pricing, offers, checkout, orders and dispatch.
5. B21–B24 payments, ledger, taxi/parcel, notifications, support and reports.
6. B25 test matrix, compatibility review and final handover.

The authoritative per-checkpoint state is [BACKEND_IMPLEMENTATION_TRACKER.md](BACKEND_IMPLEMENTATION_TRACKER.md). Decisions are in [BACKEND_DECISIONS.md](BACKEND_DECISIONS.md); test evidence is in [TEST_REPORT.md](TEST_REPORT.md); the latest resume point is in [SESSION_HANDOVER.md](SESSION_HANDOVER.md).

## Current implementation state (2026-12-19)

- Current pushed source revision: `99d1d38`.
- Existing tree has user changes (two deleted backup JSON files and several untracked audit documents/ZIP). They are preserved and excluded from this implementation.
- B01/B03/B04/B09/B10 have partial implementation in this task segment; the tracker records exact evidence and remaining work. Build and typecheck pass; four focused tests pass; audit/migration scripts pass syntax checks. Full Mongo-backed integration tests did not complete because no local replica set was available and the in-memory binary download was large.
- The current task changed Backend application source and test tooling. No full B checkpoint is marked PASS; source work is not equivalent to completing the upgrade.
- No production database, provider or EC2 access is used for this task.

## Completion definition

All B01–B25 statuses and evidence must be recorded. Full completion requires 25 PASS statuses; implementation source alone is insufficient. External provider, business mapping and production activation remain pending until independently verified.
