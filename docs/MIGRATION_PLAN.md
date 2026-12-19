# Database Migration Plan

## Principles

Preserve existing records. Never infer ownership from city, phone, email, public ID, or approximate coordinates. Every legacy row must be explicitly classified as platform-global, tenant-owned, branch-owned, intentionally shared, or unresolved. Unresolved ownership stays unchanged and blocks tenant traffic where ownership is required.

## Stages

1. Inventory schema paths and deployed indexes without writes.
2. Run `npm run audit:tenant-ownership` against a separately authorized read-only connection; review orphan, duplicate and cross-tenant counts. The enhanced report does not print record identifiers.
3. Prepare a versioned mapping outside the repository and have an owner review every assignment.
4. Exercise migration and rollback on synthetic data in a disposable loopback replica set. The CLI defaults to dry-run; writes require explicit flags and `MIGRATION_MODE=DISPOSABLE_TEST`.
5. Reconcile before/after counts, ownership references and API reads. Resolve conflicts before production planning.
6. Production execution, backup, approval, change window, operator, monitoring and rollback require separate authorization. This implementation does not authorize production writes.

## Current status

`scripts/migrations/run-tenant-owner-migration.mjs` provides dry-run, explicit mapping, preflight checks, conditional idempotent updates, journaling, resume recognition, and test-only rollback. It has not been integration-tested because no disposable replica set is available. The pre-existing `scripts/migrate-phone-scopes.mjs` is separate and requires independent review.
