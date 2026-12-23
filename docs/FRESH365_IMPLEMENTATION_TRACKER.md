# Fresh365 Implementation Tracker

Status values: `Missing`, `Partial`, `Ready to implement`, `Implemented`, `Verified`.

| Phase | Deliverable | Status | Dependencies |
|---|---|---|---|
| F1 | Fresh365 plan/version models | Missing | Approved package/tier policy |
| F1 | Tenant/branch-scoped Fresh365 configuration | Ready to implement | Existing tenant context |
| F1 | Subscription and member models | Missing | Plan version design |
| F2 | Razorpay activation/renewal linkage | Partial | Existing gateway and webhook |
| F2 | Expiry, pause, skip, cancel/refund state machine | Missing | Product policy approval |
| F3 | Daily/weekly entitlement rules | Missing | Product-unit mapping |
| F3 | Atomic entitlement ledger | Missing | Mongo transaction/index design |
| F3 | Selection cutoff/default boxes | Missing | Branch timezone and slot policy |
| F4 | Promotional benefits and gifts | Missing | Targeting and budget rules |
| F4 | Benefit fulfillment and accounting | Missing | Box/order integration |
| F5 | Admin CRUD and reports | Missing | API contracts |
| F5 | Customer subscription and selection APIs | Missing | F1–F4 models |
| F6 | Background workers and push notifications | Partial | Existing worker/push primitives |
| F7 | Financial, isolation and retry tests | Missing | All preceding phases |
| F8 | Mobile/Admin integration verification | Unverified | Customer/Admin repositories |

No Fresh365 application code was changed during the audit phase.
