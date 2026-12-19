# Multi-Tenant Upgrade Roadmap

The roadmap preserves the existing Node/TypeScript, Express, MongoDB/Mongoose, Socket.IO, Expo/React Native, Next.js, S3, and AWS deployment stack. It is ordered to avoid exposing tenant data before ownership mapping and scope are complete. No implementation is started by this audit.

## Phase 0 — Define tenancy and release boundaries

**Outcome:** An agreed policy for global, tenant, branch, inherited, and user-owned data.

- Decide tenant/franchise/branch hierarchy, permitted cross-branch vendor operations, shared catalogs, customer home tenant selection, and partner service area.
- Define role and permission matrix for Super Admin, Franchise Admin, Branch Admin, vendor, customer, and partner.
- Define subscription lifecycle, billing/revenue share, tenant offboarding, data retention, and audit requirements.
- Inventory which production app/backend/Admin versions are deployed and capture a source tag/backup plan.
- Record all secrets and rotate/move any public-prefixed client build credentials.

**Exit checks:** Signed-off data ownership matrix, role matrix, deployment/source baseline, and rollback plan.

## Phase 1 — Database and data ownership readiness

**Outcome:** Every record class has a safe ownership and migration plan.

- Build the complete schema/query map, including direct DB operations, callbacks, jobs, reports, and realtime events.
- Identify tenant/branch fields and constraints for every tenant-owned collection; add explicit schema metadata for global/inherited/user-owned records.
- Design a dry-run, idempotent backfill with conflict report, backup, staged execution, verification, and rollback.
- Define compound indexes and uniqueness per ownership scope; inspect production collision risk before applying.
- Introduce a migration registry/version runner compatible with existing scripts.

**Exit checks:** Reviewed dry-run ownership report, tested migration/rollback in a production-like copy, and no unresolved cross-tenant references.

## Phase 2 — Backend isolation and API contracts

**Outcome:** All reads, writes, and realtime flows enforce tenant and branch policy.

- Extend and test tenant/branch enforcement for every schema/query path; explicitly handle unguarded global/security/payment/notification models.
- Validate ownership of referenced objects (vendor, branch, product, order, settlement, user) at each mutation.
- Scope worker, campaign, payment callback, report/export, and Socket.IO queries/rooms.
- Add tenant-aware rate limits, audit metadata, operational metrics, and support diagnostics.
- Publish OpenAPI from source and add client compatibility/contract checks.

**Exit checks:** Negative isolation suite covers APIs, aggregations, bulk writes, workers, callbacks, realtime, exports, and cross references; API contract builds without drift.

## Phase 3 — Admin franchise and branch operations

**Outcome:** Super Admin can provision and operate tenants safely; franchise and branch admins see only their scope.

- Complete franchise application, approval, agreement/status, subscription, billing/invoice, and offboarding flows.
- Complete city/branch CRUD, branch assignment, effective config preview, config publish/version/rollback, and validation.
- Add scoped dashboards, order/vendor/partner/catalog management, settlements, audit explorer, and export controls.
- Enforce permissions on backend endpoints independently of UI rendering.
- Add idempotent provisioning across tenant, branches, admin accounts, default configuration, and audit events.

**Exit checks:** Role matrix and Admin end-to-end scenarios pass for Super Admin, Franchise Admin, and Branch Admin across two isolated tenants.

## Phase 4 — Mobile app integration

**Outcome:** Each app selects the correct franchise/branch and receives only authorized data.

- Add tenant/branch resolution from login, deep link, address/geolocation, or explicit user selection as appropriate.
- Include validated scope in API requests and refresh it when branch/store context changes.
- Consume effective versioned service/catalog/pricing configuration; safely handle unsupported versions/offline state.
- Verify push registration, campaign tenant audience, deep links, images, and notification permission behavior.
- Ensure vendor branch inventory/order scope and partner service-area/job scope are clear in app UX.

**Exit checks:** Built Customer, Vendor, and Partner apps pass two-tenant/two-branch scenarios on supported Android/iOS versions.

## Phase 5 — Billing, launch controls, and production rollout

**Outcome:** Tenant operations and costs are measurable and launch is reversible.

- Implement agreed billing, invoice, revenue share, reconciliation, refunds/chargebacks, and ledger controls.
- Add tenant export, retention, deletion/anonymization, support escalation, and audit policies.
- Run staged migration and canary release; monitor tenant-scoped error, latency, queue, push, and payment metrics.
- Roll out by pilot franchise, validate reconciliations, then expand with documented rollback triggers.

**Exit checks:** Financial reconciliation signed off, no isolation incidents, migration verified, and rollback tested.

## Principles

- Keep current technology unless measured load, security, or reliability evidence justifies a change.
- Default-deny tenant/branch access; never accept a client-supplied tenant ID as authorization.
- Preserve legacy access only through an explicitly controlled migration mode with audit and expiry.
- Treat database migration, app compatibility, and operational rollback as product requirements, not post-launch cleanup.

