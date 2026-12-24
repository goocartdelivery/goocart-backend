# Fresh365 Backend Architecture

Fresh365 is an additive domain inside the existing Express/Mongoose backend. Authentication, tenant scope, serviceability, Razorpay intents, audit logs, product inventory and delivery authorization remain shared GooCart primitives.

Core records are versioned plans, customer subscriptions with immutable snapshots, household members, daily/weekly entitlement periods, selections, delivery boxes, delivery slots, benefit assignments, ledger entries and idempotent domain events.

All stored timestamps are UTC. Branch business schedules and cutoffs are interpreted in `Asia/Kolkata`. No delivery hub coordinates are created by code; a branch must be configured by an authorized administrator.
