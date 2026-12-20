# Frontend Integration Guide

This Backend task does not modify mobile repositories. Admin branch management exposes service zones using the existing branch APIs. Existing client behavior remains unchanged except that the API has additive request IDs, health paths and serviceability fields.

## Serviceability request

Call `POST /api/v1/serviceability/resolve` before presenting a branch-scoped catalog or checkout:

```json
{ "service": "GROCERY", "location": { "latitude": 17.11, "longitude": 81.29 }, "pincode": "534447" }
```

Use the returned `data.branch.branchId` as the selected branch context. Re-run serviceability when the address changes and before order submission. Include that branch context as `x-goocart-branch` on branch-scoped catalog and food-order API requests. The food-order endpoint independently checks active tenant/plan state, that the branch belongs to the vendor tenant, and that the address is covered; it stores the validated tenant/branch IDs with the order.

Branches need an explicit `config.serviceability.zones` configuration. Example:

```json
{ "serviceability": { "zones": [{ "service": "GROCERY", "active": true, "priority": 10, "radiusKm": 5, "pincodes": ["534447"] }] } }
```

Until that configuration exists, the API returns `available: false`. This is intentional; no default radius is fabricated.

## Food delivery acceptance

For `POST /api/v1/orders/:id/transition` with `to: "DELIVERY_PARTNER_ASSIGNED"`, the Partner app should submit the signed-in partner's request only after the order appears in that partner's available jobs. The backend checks that the partner is approved, online, has a fresh location, has capacity, and was included in the active offer. A partner outside the offer list receives `403 FORBIDDEN`; a partner who was offered but loses the race receives `409 ORDER_ALREADY_ASSIGNED`. On `409`, refresh jobs and capacity; do not retry blindly. The assignment write remains atomic, so only one partner can win.

## Tracing

Capture `x-request-id` from API responses when reporting errors. Safe request IDs can be supplied with `x-request-id`; the server replaces invalid values. Never place secrets or PII in this header.

## Still needed from client teams

- Store and refresh GPS/pincode values from the user's selected address.
- Handle unavailable and error states distinctly; do not show static fallback branches.
- Send selected service and location to resolver and include the selected branch ID in `x-goocart-branch` for catalog/order requests.
- Continue to show a clear unavailable state when the resolver or checkout denies coverage. Do not fall back to static branches.
