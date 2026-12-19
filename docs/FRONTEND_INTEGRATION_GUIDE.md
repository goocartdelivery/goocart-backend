# Frontend Integration Guide

This Backend task does not modify Admin or mobile repositories. Existing client behavior remains unchanged except that the API has additive request IDs, health paths and a serviceability endpoint.

## Serviceability request

Call `POST /api/v1/serviceability/resolve` before presenting a branch-scoped catalog or checkout:

```json
{ "service": "GROCERY", "location": { "latitude": 17.11, "longitude": 81.29 }, "pincode": "534447" }
```

Use the returned `data.branch.branchId` only as a selection hint. Re-run serviceability when the address changes and before order submission. **The order endpoint does not yet enforce resolver output**, so do not represent this response as server-side checkout enforcement.

Branches need an explicit `config.serviceability.zones` configuration. Example:

```json
{ "serviceability": { "zones": [{ "service": "GROCERY", "radiusKm": 5, "pincodes": ["534447"] }] } }
```

Until that configuration exists, the API returns `available: false`. This is intentional; no default radius is fabricated.

## Tracing

Capture `x-request-id` from API responses when reporting errors. Safe request IDs can be supplied with `x-request-id`; the server replaces invalid values. Never place secrets or PII in this header.

## Still needed from client teams

- Store and refresh GPS/pincode values from the user's selected address.
- Handle unavailable and error states distinctly; do not show static fallback branches.
- Send selected service and location to resolver and include the validated branch selection in catalog/order requests.
- Backend must independently re-resolve and enforce the branch during checkout before this flow is authoritative.
