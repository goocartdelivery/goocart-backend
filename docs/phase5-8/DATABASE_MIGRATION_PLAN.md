# Data migration and rollback

## Compatibility

Storage stays in MongoDB through Mongoose. Existing unmarked products remain visible under the existing tenant and stock checks. New import state and SKU metadata are optional. Old payment and settlement records with no reliable franchise owner must be reviewed separately. The new ledger does not infer missing balances or retroactively settle an order.

## Preflight

1. Review the existing ownership plan and run the existing ownership report against a controlled copy. Match business owners and branches before enabling operations.
2. Use a MongoDB replica set. Compare deployed indexes to schemas in src/models.ts and src/routes. Check duplicate string SKUs per tenant, branch and vendor, including empty legacy strings. Do this before building the partial unique index. Also review term receipt references, campaign and financial uniqueness constraints.
3. Run `node scripts/migrations/phase58-retention.mjs --dry-run` with explicit MONGODB_URI and MONGODB_DB set in a protected process. The script loads no environment file, creates no indexes, prints counts only and does not change records by default.
4. Review retentionCandidates and duplicateSkuGroups. The script checks legacy payment intents with date-valued cleanupAt that have a payment ID or a verified, completed or refund status. Abandoned unpaid attempts keep their expiry policy. It cannot recover records already deleted.
5. The optional apply mode needs an independently reviewed database backup, GOOCART_CONFIRM_RETENTION_DB equal to the intended database name, GOOCART_EXPECTED_INTENTS equal to the reviewed count and the explicit --apply flag. Rehearse in isolated staging first. It refuses duplicate SKU groups or count drift and only unsets cleanupAt in one transaction. Review transaction size before using on a large dataset.
6. Verify a second dry run, expected account totals, retained captured payments, storefront isolation and unaffected pending holds. The test harness exercised apply only in disposable MongoDB.

## Release and rollback

Use a compatible application build before enabling the new routes. Retain the new collections and historical postings during application rollback. Do not reapply a deletion timer to paid payments automatically. Recover individual prior dates only from an approved backup after a retention review. No cleanup, migration or index operation was run against a production database in this pass.
