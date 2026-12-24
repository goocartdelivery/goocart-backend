# Fresh365 Automation Jobs

Entitlement periods are generated transactionally at activation. Durable workers for menu publication, cutoff/default generation, daily box generation, procurement, packing, delivery batches, expiry, renewal reminders and payment/refund reconciliation remain required. They should claim idempotent `Fresh365Event` records with distributed locking, bounded retries and UTC persistence with Asia/Kolkata business dates.
