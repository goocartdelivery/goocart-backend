# Multi-tenant architecture

Updated 2026-12-13.

Target hierarchy: Goocart Platform → Tenant/Franchise → City → Branch → Vendor, with customers, partners and orders assigned through an authorized tenant/location context. New tenant IDs are unique. Configuration precedence is Global → Tenant → City → Branch → Vendor; only explicitly set lower-level values override inherited paths.

## Enforcement

Authenticated tenant admins derive tenant scope from their user record; branch admins also derive permitted branches from assignedBranchIds. Vendor/partner accounts derive scope from their trusted assignment. Public/customer location selection accepts a branch selector only, resolves it to a real active branch and tenant, and checks service/subscription state. A supplied tenantId never grants access. Mongoose middleware applies tenant/branch filters to covered model queries, writes and aggregates. Shared platform catalog fallback is read-only. Customer order access remains bound to ownership checks in route logic.

Tenant lifecycle, plan limits/service entitlements, city/branch/vendor configuration, version history/rollback, config API and tenant-scoped realtime events are present.

## Limits and production gate

This is not a completed production multi-tenant rollout. Collections without ownership fields, direct/raw Mongo operations, unreviewed background tasks and external integrations may not be covered. Legacy records remain unmapped. Offer redemption accounting, inventory consistency, complete financial flows and all client-specific permissions are incomplete. Run route-by-route and worker-by-worker review, authoritative backfill, and integration tests for every tenant boundary before using franchise production data.
