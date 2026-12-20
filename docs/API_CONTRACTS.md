# Backend API Contracts

This file records source-level API envelopes and the additions made in this upgrade work. It is not generated OpenAPI and does not claim endpoint-by-endpoint contract verification.

## Shared envelope

- Success: `{ "success": true, "data": ..., "message": null | "..." }`
- Error: `{ "success": false, "error": { "code": "...", "message": "..." } }`
- Tracing: responses include `x-request-id`; safe caller IDs are reused, otherwise the Backend creates one. JSON request logs omit query parameters.
- Unexpected unhandled errors return a generic `INTERNAL_ERROR`; internal detail is not returned to clients.

## Health

| Method | Path | Purpose |
|---|---|---|
| GET | `/health/live` | Process liveness; does not require MongoDB. |
| GET | `/health` | Legacy compatible status response. Database middleware can return 503 when Mongo is unavailable. |
| GET | `/health/ready` | Returns 200 only when Mongoose reports connected, otherwise 503. |

## Branch serviceability

`POST /api/v1/serviceability/resolve`

Request JSON accepts `service` and either `location: {latitude, longitude}` or top-level `latitude`/`longitude`; optional `pincode` must have six digits. A location or pincode is required. The resolver checks active branches, active franchise/plan eligibility, configured coverage, ranks matches by zone priority then distance and branch ID, and returns the selected branch plus up to nine alternatives. Polygon edges count as covered; holes do not. Inactive zones are ignored.

Branch zone configuration is stored by the existing tenant branch API under `config.serviceability`:

```json
{
  "zones": [
    { "service": "GROCERY", "active": true, "priority": 10, "radiusKm": 5, "pincodes": ["534447"] }
  ]
}
```

Zones support explicit radius, pincode lists and GeoJSON Polygon rings (with optional holes). Priority is an integer from 0 to 1000; radius is capped at 500 km, polygons at 25 rings and 1000 points per ring, and pincodes must be six digits. Invalid/self-intersecting polygons fail validation. Missing coverage fails closed. There is no geocoding provider integration.

Food checkout independently revalidates an active tenant's service, plan and branch coverage before pricing/payment initiation. It persists the validated `tenantId` and `branchId` on the order. The request must carry the selected branch context in `x-goocart-branch` so tenant middleware scopes the restaurant/catalog lookup; the backend still verifies that the branch belongs to the restaurant tenant and that the delivery address is covered. The optional requested branch is not trusted as authorization. Mongo-backed integration test `test/checkout-serviceability.test.mjs` verifies success, order ownership snapshot and rejection for uncovered/partial location input against an isolated in-memory MongoDB instance.

## Compatibility and remaining work

Versioned routes under `/api/v1/*`, legacy `/api/auth`, and `/api/goocart` remain mounted. Existing clients still need response-fixture regression tests. A generated OpenAPI contract is not complete; see `API_INVENTORY.md` and `KNOWN_ISSUES.md`. The Customer app must include `x-goocart-branch` on branch-scoped catalog and food-order requests and call resolver for address selection; no mobile app code is changed in this scope.
