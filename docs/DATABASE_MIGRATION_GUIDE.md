# Database Migration Guide

## Source review and dry-run

1. Build compiled model files: `npm run build`.
2. Review `scripts/migrations/README.md` and create a mapping outside Git using confirmed record IDs and owner-approved tenant/branch assignments.
3. Use a read-only database credential for ownership reports and protect the generated counts as operational data.
4. Run the migration runner without `--apply`; its default is a dry-run.
5. Resolve missing records, preassigned ownership conflicts and invalid branch references; do not guess.

## Test-only apply/rollback

Use synthetic records on a loopback replica set and database name beginning `goocart_test_`. Only after verifying the test database, set `MIGRATION_MODE=DISPOSABLE_TEST` and pass `--apply` or `--rollback`. The runner checks both loopback host and DB name before writes.

Production migration is not enabled by these commands. Production requires separate written approval, backup, mapping sign-off, change window, database operator, reconciliation and rollback authorization. Never use `MONGODB_URI` from a production environment with write mode.
