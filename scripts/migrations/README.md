# Tenant owner migration framework

`run-tenant-owner-migration.mjs` is a versioned explicit mapping runner. Its default mode is read-only. It never infers ownership from a city, phone number, public identifier, or other business field.

## Mapping format

Keep the reviewed mapping outside this repository:

```json
{
  "version": "2026-01-review-1",
  "records": [
    { "model": "Restaurant", "id": "<record-id>", "tenantId": "<approved-tenant-id>", "branchId": "<approved-branch-id>" }
  ]
}
```

Default mode reports counts without writing:

```sh
node scripts/migrations/run-tenant-owner-migration.mjs --mapping ./reviewed-mapping.json
```

Write mode and rollback are deliberately restricted to a loopback MongoDB database named `goocart_test_*`, and require `MIGRATION_MODE=DISPOSABLE_TEST` plus an explicit `--apply` or `--rollback`. The runner validates the full mapping before writes, uses conditional idempotent updates, and stores progress in `migration_runs`; rerunning an interrupted mapping recognizes already assigned records.

This is not authorization for a production migration. Production mapping, backup, review, rollout sequencing, and post-migration reconciliation require a separately approved operational runbook. Rollback here is only for synthetic test data.
