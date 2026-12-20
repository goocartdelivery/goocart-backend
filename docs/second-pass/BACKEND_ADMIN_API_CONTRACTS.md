# Backend–Admin API contracts

## Branches and zones

- Branch CRUD remains under `/api/v1/tenants/:tenantId/branches` (see `src/routes/tenants.ts`).
- `config.serviceability.zones[]` fields: `service` (normalized key), `active` (optional boolean; default enabled), `priority` (integer 0–1000, default 0), `radiusKm` (optional, >0 and <=500), `pincodes` (optional six-digit list), `polygon` (optional GeoJSON Polygon with closed rings).
- A zone requires at least one coverage selector (radius, pincode, or polygon). Invalid shapes are rejected.
- `POST /api/v1/serviceability/resolve` accepts `service`, location coordinates and/or pincode; response returns the best eligible branch and matching alternatives ordered by priority then distance.
- Food `POST /api/v1/orders` requires branch context for tenant-scoped catalog lookup. The server independently validates tenant/plan/branch ownership and delivery coverage; the customer-provided branch is not an authorization assertion.

## Homepage/banner

- Banner CRUD and order use the existing Admin APIs. Sort order is saved per banner.
- Preview is client-side and does not publish a new backend version.
- Draft/published versions, scheduling, target predicates, branch-specific overrides and previous-version restoration are not available in the current API. Do not imply those features are persistent.

Contracts are derived from source; there is no generated OpenAPI schema yet.
