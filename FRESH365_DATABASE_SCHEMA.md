# Fresh365 Database Schema

Fresh365 records are defined in `src/models.ts`: plan versions, subscriptions, members, entitlement periods, selections, deliveries, slots, benefit assignments, ledger entries and idempotent events. Tenant, branch, customer and subscription/date uniqueness are enforced with fields and indexes. The domain is additive; no destructive migration is required.
