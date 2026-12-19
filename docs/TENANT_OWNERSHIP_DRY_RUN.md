# Tenant ownership dry-run report

This report supports Backend checkpoint B04 without assigning ownership. It reads model collections that define tenantId, counts missing/null/assigned tenant and branch fields, and counts branch references that are missing or point to a different tenant.

## Run

Use a staging database or a read-only MongoDB account. Ensure MONGODB_URI points to that target and optionally set MONGODB_DB. Do not paste connection strings into chat or commit them.

Run: npm run audit:tenant-ownership

The script first builds the current Backend, then connects using secondaryPreferred and emits aggregate counts only. It does not print record IDs, customer data, tenant IDs, or connection values, and it does not write to MongoDB.

Null or missing ownership may represent shared configuration, valid platform data, or legacy data that still needs mapping. The report deliberately does not decide which. A business-approved ownership map and reconciliation plan are still required before implementing or running a backfill. This report is not a migration.

## Limits

- No database access was performed while adding this script.
- Collection counts do not prove tenant isolation. Route/query tests are still required.
- Models without a tenantId schema path are outside this report and need separate ownership review.
