# Admin order operations

The Admin portal now uses one guarded transition path for operational intervention.

## Store orders

Grocery, Vegetables, Mart, Medicine, and Meat orders start at `PLACED` and follow:

`PLACED → VENDOR_ACCEPTED → PREPARING → READY_FOR_PICKUP → DELIVERY_PARTNER_ASSIGNED → GOING_TO_VENDOR → ARRIVED_AT_VENDOR → PICKED_UP → ON_THE_WAY → ARRIVED → DELIVERED`

Admin can accept/reject, start preparation, mark ready, advance dispatch stages, cancel, and complete the order. Rider assignment still uses the guarded Admin assignment endpoint so partner approval, online status, capacity, branch scope, and race protection are preserved.

## Food orders

Food orders use the same status controls. The Admin detail view exposes the pickup OTP to authorized Admin users so it can be shared with the partner at handoff. The customer delivery PIN remains available for the final handover.

## Bike Taxi and Parcel

Admin assignment supports both services and store delivery partners. After assignment, Admin can advance:

- Bike Taxi: `PARTNER_ASSIGNED → ARRIVING → IN_PROGRESS → COMPLETED`
- Parcel: `PARTNER_ASSIGNED → PICKED_UP → IN_TRANSIT → DELIVERED`

Parcel failure/return states remain available: `DELIVERY_FAILED → RETURNING → RETURNED`.

All Admin transitions are authenticated through the existing portal session and are written to the audit log. Partner-facing transitions continue to enforce pickup and delivery verification codes.
