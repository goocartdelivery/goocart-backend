# Backend Decisions and Open Questions

Decisions are constrained to source-compatible technical choices. Business values remain configurable or pending when no authoritative policy was supplied.

| ID | Decision / question | Current handling | State |
|---|---|---|---|
| D01 | Preserve existing backend stack and route compatibility. | Keep Node/TypeScript, Express, MongoDB/Mongoose, Socket.IO and Expo/Firebase/provider adapters. Additive APIs preferred. | Decided |
| D02 | Which legacy vendor/order/payment/settlement belongs to which franchise and branch? | Do not infer from locality, phone, or public IDs. Require a reviewable owner-provided mapping. | External mapping pending |
| D03 | How are service zones defined and overlapping branches prioritized? | Support explicit radius/polygon/pincode inputs and deterministic priority only after compatible config schema; do not invent production zone values. | Business decision pending |
| D04 | Which exact roles may approve, refund, settle, export, publish and configure? | Preserve legacy roles; implement configurable permissions without granting beyond delegated authority. Seed only safe compatibility defaults. | Owner policy pending |
| D05 | How should franchise revenue share, offer funding and commissions allocate? | Preserve order-time snapshots; make rules data-driven; do not invent financial splits. | Business decision pending |
| D06 | Does subscription expiry stop new orders immediately or allow a grace period? | Current status/expiry checks exist; grace-period behavior remains configurable and inactive until defined. | Business decision pending |
| D07 | Which payment/payout provider credentials are available? | Implement provider interfaces and sandbox tests; never issue live charges/refunds/transfers. | External setup pending |
| D08 | Existing endpoint compatibility. | Keep `/api/v1/*` and `/api/goocart`; avoid breaking response shapes; add versioned routes if necessary. | Decided |
| D09 | Tenant testing database. | Only a disposable local loopback replica set and uniquely named `goocart_test_*` database may be used; cleanup must match the exact generated name. | Decided |
