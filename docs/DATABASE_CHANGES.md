# Database Changes in the Upgrade Work

No database server was connected and no database records or indexes were changed.

## Source/schema changes

- No Mongoose collection schema changed in this work segment.
- Branch create/update now persists validated optional `location` coordinates and validates the existing `config.serviceability` payload. The `Branch` schema already had `location` and `config` paths.
- The ownership audit script now counts missing tenant/city/branch references and duplicate groups declared by schema unique indexes. It emits counts and index field names, not record values.
- A local-only migration runner and journal contract were added. It does not execute automatically. Explicit test-only apply would create `migration_runs` and `migration_run_items`; neither collection was created here.

## Production implications

No production migration, index build, ownership update or financial change was run. Any production backfill needs an approved mapping, backup, conflict report, maintenance plan, reconciliation evidence, and separate authorization. See `MIGRATION_PLAN.md` and `DATABASE_MIGRATION_GUIDE.md`.
