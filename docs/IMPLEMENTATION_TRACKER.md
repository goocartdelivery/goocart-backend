# Multi-Tenant Upgrade Tracker

This is a planning tracker created by the read-only audit. No implementation work is included. Status values: **Existing** (code found), **Audit gap** (needs proof/review), **Not started** (no implementation located), **Blocked** (requires owner decision or external repository/service).

| ID | Work item | Audit classification | Status | Depends on | Evidence / completion criteria |
|---|---|---|---|---|---|
| MT-01 | Approve tenant/branch ownership matrix | 6 — Requires upgrade | Not started | Business decisions | Signed ownership policy for every data domain |
| MT-02 | Confirm production repo/build versions for all services | 3 — Partially implemented | Blocked | Access to deployment records/repos | Backend/Admin/Customer/Vendor/Partner commit and build IDs recorded |
| MT-03 | Complete schema, query, worker, callback, and realtime inventory | 6 — Requires upgrade | Audit gap | MT-01 | Every read/write/query path mapped to ownership and scope |
| MT-04 | Review tenant guard coverage and uncovered models | 6 — Requires upgrade | Existing + audit gap | MT-03 | Each guarded/unguarded model has approved policy; all bypasses addressed |
| MT-05 | Produce null/conflicting ownership dry-run report | 4 — Missing | Not started | Production read access, MT-01 | Counts and proposed mapping reviewed; no records changed during dry run |
| MT-06 | Build idempotent backfill and rollback tooling | 4 — Missing | Not started | MT-05, backups | Repeatable staging migration, verification and rollback rehearsal |
| MT-07 | Add tenant-safe indexes and uniqueness rules | 6 — Requires upgrade | Not started | MT-05 | Collision report clean; production index plan approved |
| MT-08 | Enforce tenant ownership on every API and referenced entity | 6 — Requires upgrade | Existing + audit gap | MT-03/04 | Cross-tenant negative tests pass on all endpoints and roles |
| MT-09 | Enforce tenant-aware jobs, notifications, campaigns, payments, exports | 6 — Requires upgrade | Audit gap | MT-03/04 | Worker/callback/audience/export tests prove isolation |
| MT-10 | Enforce Socket.IO tenant/branch room scope | 6 — Requires upgrade | Audit gap | MT-03 | Cross-tenant event subscription tests pass |
| MT-11 | Complete franchise and branch Admin lifecycle | 3 — Partially implemented | Existing + gap | MT-01, MT-08 | Provision/edit/suspend/close flows and role-specific E2E pass |
| MT-12 | Complete subscription billing/invoice/revenue-share ledger | 4 — Missing | Not started | Business finance rules | Reconciled statements, retries, refunds, audit, and payment tests |
| MT-13 | Add tenant/branch selection and API context to Customer app | 4 — Missing | Not started | Client source provenance, MT-08/API contract | Two-tenant customer flows use correct catalog, pricing and orders |
| MT-14 | Add tenant/branch context to Vendor app | 4 — Missing | Not started | Client source provenance, MT-08/API contract | Vendor can access only assigned tenant/branch inventory/orders |
| MT-15 | Add tenant/service-area context to Partner app | 4 — Missing | Blocked | Partner remote/provenance and API contract | Partner sees only eligible jobs for assigned scope |
| MT-16 | Publish OpenAPI and generated/validated client contracts | 4 — Missing | Not started | Route inventory | CI detects incompatible API/client changes |
| MT-17 | Complete config version rollout and client fallback rules | 6 — Requires upgrade | Existing + gap | MT-13–15 | Supported app versions and config compatibility verified |
| MT-18 | Add tenant-scoped observability, export, retention, offboarding | 4 — Missing | Not started | Privacy/operations policy | Verified audit/export/retention/deletion procedures |
| MT-19 | Remove client-bundled auth secret and rotate exposed value | 6 — Requires upgrade | Audit gap | Credential owner and provider access | No secret in client build; rotation verified without publishing value |
| MT-20 | Production canary, reconciliation, rollback | 6 — Requires upgrade | Not started | MT-05–19 | Pilot success and rollback exercise signed off |

## Repository and evidence constraints

- Backend: available Git checkout at `ac982fd`; working tree had pre-existing deletions for two backup JSON files, left unchanged.
- Admin: local source snapshot lacks Git metadata; a separate Git clone was available at `fe89c4e`. Production deployment parity is unknown.
- Customer and Vendor: source snapshots available, but no Git metadata; production parity is unknown.
- Partner: source snapshot and `.git` directory available, but no commit history or remote; published source parity is unknown.
- No production database, cloud configuration, provider dashboard, or installed mobile build was inspected.
- No tests/builds were run for this read-only audit. Existing report `docs/BACKEND_TEST_REPORT.md` is historical evidence and should be refreshed before implementation/release.

