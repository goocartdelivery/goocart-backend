# Admin Backend Integration Handover

Admin repository was not modified in this task. The Backend keeps existing `/api/v1/admin`, `/api/v1/tenants`, `/api/v1/configuration`, and `/api/goocart` surfaces.

## New/updated behavior

- Branch create/update APIs accept `location: {latitude, longitude}` and validated `config.serviceability.zones` with service, radius, pincode list, and optional priority.
- `POST /api/v1/serviceability/resolve` is a customer-facing resolver; it returns available branch selection and distance using explicit configured rules.
- Requests return `x-request-id`; use it to correlate support logs.

## Admin work still required

Add UI fields for branch coordinates and per-service radius/pincode zones; display validation and unavailable states; preserve existing config values when editing. Add API contract tests and avoid static business defaults. Checkout must still enforce the selected branch on the Backend side; do not treat Admin UI selection as a security boundary.
