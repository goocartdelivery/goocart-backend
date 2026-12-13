# Backend architecture and audit

Updated 2026-12-13. This report covers the backend repository available in this workspace.

## Existing system audited

The service is a modular TypeScript/Node.js application using Express 4, Mongoose 8, MongoDB and Socket.IO. `src/index.ts` mounts versioned APIs, legacy compatibility routes and background jobs. Core code lives in `src/routes`, `src/lib` and `src/models.ts`. Existing route families cover authentication, customer/catalog, vendor, partner, orders, admin, portal and notifications. The four app/admin repositories referenced in the wider prompt are not included here, so their UI/API integrations were not audited screen-by-screen.

Authentication uses opaque random session tokens whose hashes are stored in MongoDB, bcrypt passwords (with PBKDF2 compatibility), OTP controls and revocation. This change keeps that working contract rather than switching existing clients to JWT. The refresh endpoint rotates and revokes the old session token.

Existing commerce includes restaurant/menu and catalog products, coupons, food orders, service orders, partner location/status and assignment workflows, audit logging, and Socket.IO. Existing orders calculate core amounts on the backend. Finance does not include a complete provider-verified payment, wallet, immutable ledger, refund execution or settlement system.

## Architectural changes

- Added tenant, branch, city and subscription-plan models with lifecycle, service entitlement and configuration version data.
- Added an AsyncLocalStorage request scope. Authenticated tenant identity and branch assignments determine scope; a public branch selector is resolved against the database and tenant status. Frontend tenant IDs are not used as authorization.
- Added Mongoose query/write/aggregate scoping for models carrying tenant or branch fields. Legacy-only requests are limited to unmapped records; public/customer catalog can use a validated branch scope. Inherited shared catalog records are readable with tenant-owned writes blocked.
- Added global → tenant → city → branch → vendor configuration merging, config version history and rollback; a client-safe configuration endpoint; tenant-aware order pricing snapshots; tenant-scoped live events and delivery candidate lookup.
- Existing endpoints were retained. Admin tenant-role access is explicitly allowlisted and model scope constrains covered records.

## Important limitations and rollout

Schema filters cannot isolate collections that lack tenant/branch ownership fields or workflows that bypass the covered models. Legacy data is not backfilled automatically. Audit all routes, workers, socket subscriptions, exports and raw collection operations before franchise launch. Assign tenant ownership from an authoritative mapping, backfill in a reviewed migration, and run cross-tenant integration tests first. See the progress and test reports for unimplemented offer, finance, inventory and client features.
