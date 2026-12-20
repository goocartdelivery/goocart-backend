# Database migration plan

No schema migration or live database record change was made in this pass. Zone data is additive within existing `Branch.config.serviceability.zones[]`; previously valid radius/pincode configurations remain supported. Polygon/priority/active are optional. Food orders add `tenantId` and `branchId` snapshots when they pass validated tenant checkout; existing order records remain readable.

Before production rollout:

1. Back up and verify restore for the target Mongo database.
2. Run ownership dry-run; have business owners map/classify all legacy/global records.
3. Validate branch zone JSON in a disposable database and review polygon rings.
4. Rehearse rollback/resume with synthetic data; no automated production backfill is implied.
5. Deploy Backend and Admin compatibly, then release Customer app branch-context headers.
6. Verify scoped reads and checkout with test tenants. Do not migrate or alter live records from this task.
