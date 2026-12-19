# Database Audit

**Database technology:** MongoDB through Mongoose. This is a source-schema review only; the live database was not queried, so actual collection counts, indexes, data quality, and legacy ownership values remain unverified.

## Data model inventory

The model exports are defined in `src/models.ts`. The principal groups are:

| Domain | Models / collections | Tenant considerations |
|---|---|---|
| Identity and access | `User`, `Session`, `Otp`, `Role` | User may carry tenant/branch assignments; sessions/OTP are user/security scoped; role definitions are global/fixed unless extended |
| Franchise hierarchy | `Tenant`, `Branch`, `City`, `SubscriptionPlan`, `TenantConfigHistory` | Tenant has unique `tenantId`; branches/cities/config history carry tenant identifiers; plans appear shared/global |
| Food/catalog | `Restaurant`, `FoodItem`, `Product`, `CatalogCategory`, `CatalogServiceCategory`, `Coupon`, `Banner`, `ComboOffer`, `VendorOffer` | Multiple business schemas support optional tenant and sometimes branch ownership; null is used for legacy/unmapped records |
| Orders and services | `Order`, `ServiceOrder`, `Reservation`, `Counter`, `PaymentIntent` | Tenant/branch scope must include nested references and payment callbacks; counters/payment intents require deliberate global-vs-tenant keying |
| Finance and support | `VendorSettlement`, `PartnerSettlement`, `SupportTicket`, `OrderRating`, `AuditLog` | Tenant ownership exists on selected models; settlement uniqueness and audit retention must be tenant-safe |
| Notifications and analytics | `DeviceToken`, `Notification`, `PushCampaign`, `UserSearchHistory`, `UserBehaviorEvent`, `RecSettings` | User/tenant audience scope and background sends require explicit filters; not all schemas are in the query guard |
| Platform configuration | `Setting`, `PlatformConfiguration`, `ServiceConfig` | Potentially global defaults; franchise-specific config is separately held in tenant/config models |

Model names above are taken from backend `src/models.ts`; collection names are Mongoose-derived unless explicitly configured. This inventory does not assert that each collection currently exists in production.

## Tenant and branch fields

- Several legacy business schemas define `tenantId` as optional/default `null`; schemas that support branch placement also define `branchId` as optional/default `null`. See `src/models.ts` around the business schemas and the tenant guard.
- `Tenant` requires a normalized unique `tenantId`; `Branch`, `City`, and `TenantConfigHistory` are associated with a tenant. See `src/models.ts` tenant schema section.
- `src/lib/tenantContext.ts` stores authenticated `tenantId`, role, assigned branch IDs, user ID, and legacy-only mode in AsyncLocalStorage.
- `src/index.ts` loads the authenticated user, retrieves tenant/branch assignments, and creates tenant scope. A tenant-scoped role without tenant assignment receives legacy-only scope.
- `src/models.ts` installs query/save guards on `User`, `Restaurant`, `FoodItem`, `Coupon`, `Order`, `Product`, `CatalogCategory`, `CatalogServiceCategory`, `Banner`, `ComboOffer`, `ServiceOrder`, `VendorOffer`, `PricingRule`, `Reservation`, `AuditLog`, `OrderRating`, `SupportTicket`, `VendorSettlement`, and `PartnerSettlement`.

## Risks and gaps

1. **Legacy null ownership:** Null tenant IDs are accepted for legacy compatibility. No general migration/backfill script was found, so isolation and visibility depend on explicit legacy-scope rules and route behavior until records are mapped.
2. **Guard coverage is intentionally bounded:** Models outside the installed guard include, at minimum, hierarchy/configuration, session/security, counters, payment intents, device tokens, notifications, campaigns, and analytics. Some are appropriately global or user-keyed, but every query and write must be reviewed for cross-tenant behavior.
3. **Query paths need full coverage:** Mongoose middleware does not automatically secure arbitrary direct collection access, unguarded schemas, external worker queries, or filters that do not traverse guarded models. `src/lib/pushCampaigns.ts` is an example of a background job whose campaign audience filters need explicit tenant review.
4. **Branch semantics need consistency:** The guard handles branch IDs and shared/null branch records, but routes must validate resource-to-branch relationships and inherited/shared records. Branch scoping must be reviewed on bulk writes, aggregation pipelines, populate, and cross-entity references.
5. **Indexes and uniqueness:** Unique keys must include tenant/branch where values are tenant-local (for example product/category identifiers, external references, phone/email scope, counters, settlement period). The live index definitions and data conflicts were not checked.
6. **Reference integrity:** Mongoose ObjectId references can point across tenant boundaries unless the handler validates both the source and referenced entity under the same tenant.
7. **Migration and rollback:** Only a phone scope migration was located (`scripts/migrate-phone-scopes.mjs`); no general migration registry, dry-run ownership mapper, or tenant backfill/rollback was found.
8. **Retention and offboarding:** No comprehensive tenant export, retention, deletion, or anonymization lifecycle was identified.

## Recommended database validation before rollout

- Generate a schema-to-route/query map covering `find`, `aggregate`, `populate`, `bulkWrite`, `updateMany`, deletes, direct collection access, workers, and Socket.IO handlers.
- Decide explicitly which data is global, tenant-owned, branch-owned, inherited, or user-owned; encode this in schema and policy docs.
- Produce a dry-run report of null and conflicting tenant/branch references; require explicit approval before applying any data migration.
- Define tenant-aware compound indexes and uniqueness policy; check the production database for collisions before index changes.
- Add migration versioning, backups, idempotency, audit logging, verification queries, and rollback procedure before any production backfill.
- Test that every role cannot read/write another tenant or unassigned branch, including nested references, reports, exports, scheduled jobs, notification audiences, and realtime events.

