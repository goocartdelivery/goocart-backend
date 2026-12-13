# Database schema and migration notes

Updated 2026-12-13. MongoDB collections are declared in Mongoose models in `src/models.ts`.

## Core records

Existing collections include User, Session, Otp, Restaurant, FoodItem, Product, Coupon, Order, ServiceOrder, Reservation, PricingRule, PricingSettings, Setting, ServiceConfig, AuditLog, DeviceToken and Notification. Their existing business fields and compatibility contracts remain in place.

## Tenant records and ownership

- `Tenant`: unique lowercase tenantId, name/status, plan and planId, subscription status/dates, services, location, configuration and configVersion.
- `City`: tenant-owned city, status and config.
- `Branch`: tenant-owned branch, city reference, status, address/location and config.
- `SubscriptionPlan`: code, active state, services and plan limits.
- `TenantConfigHistory`: versioned immutable snapshots by tenant and scope; platform snapshots use tenantId `platform`.
- Tenant/branch/city identifiers were added to applicable user, restaurant/vendor, product/catalog, order, partner, coupon/config and operational models. Optional ownership fields preserve legacy documents. Order types store pricing/config version snapshots where their creation paths have been updated.

## Migration safety

No existing ownership is inferred from request data and no automatic backfill was run. Null ownership means legacy/unmapped, not global tenant ownership. Agree a source-of-truth mapping for vendors, customers, partners, products and historical orders; back up the database; dry-run and validate counts/references; backfill in batches; then enable franchise traffic only after isolation tests pass. Index creation and deployment impact must be checked against production data volume.
