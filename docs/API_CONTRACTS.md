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

Request JSON accepts `service` and either `location: {latitude, longitude}` or top-level `latitude`/`longitude`; optional `pincode` must have six digits. A location or pincode is required. The resolver checks active branches, active franchise/plan eligibility, configured coverage, and returns the nearest matching branch plus up to nine alternatives.

Branch zone configuration is stored by the existing tenant branch API under `config.serviceability`:

```json
{
  "zones": [
    { "service": "GROCERY", "radiusKm": 5, "pincodes": ["534447"] }
  ]
}
```

Zones support explicit radius and/or pincode lists. Missing coverage fails closed. There is no geocoding provider integration and checkout is not yet revalidated. This API has not had Mongo-backed integration testing.

## Compatibility and remaining work

Versioned routes under `/api/v1/*`, legacy `/api/auth`, and `/api/goocart` remain mounted. Existing clients still need response-fixture regression tests. A generated OpenAPI contract is not complete; see `API_INVENTORY.md` and `KNOWN_ISSUES.md`.
