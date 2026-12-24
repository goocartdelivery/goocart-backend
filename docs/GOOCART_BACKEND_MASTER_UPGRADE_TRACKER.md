+# GooCart Backend Master Upgrade Tracker (V04)

This tracker records verified repository state. A checkpoint is not marked COMPLETE unless implementation and relevant automated verification exist. The current pass preserves existing local changes and does not deploy or modify production data.

| Checkpoint | Status | Evidence |
|---:|---|---|
| 001 | PARTIAL | See implementation and verification notes below |
| 002 | PARTIAL | See implementation and verification notes below |
| 003 | PARTIAL | See implementation and verification notes below |
| 004 | PARTIAL | See implementation and verification notes below |
| 005 | PARTIAL | See implementation and verification notes below |
| 006 | PARTIAL | See implementation and verification notes below |
| 007 | PARTIAL | See implementation and verification notes below |
| 008 | PARTIAL | See implementation and verification notes below |
| 009 | PARTIAL | See implementation and verification notes below |
| 010 | PARTIAL | See implementation and verification notes below |
| 011 | PARTIAL | See implementation and verification notes below |
| 012 | PARTIAL | See implementation and verification notes below |
| 013 | PARTIAL | See implementation and verification notes below |
| 014 | PARTIAL | See implementation and verification notes below |
| 015 | PARTIAL | See implementation and verification notes below |
| 016 | PARTIAL | See implementation and verification notes below |
| 017 | PARTIAL | See implementation and verification notes below |
| 018 | PARTIAL | See implementation and verification notes below |
| 019 | PARTIAL | See implementation and verification notes below |
| 020 | PARTIAL | See implementation and verification notes below |
| 021 | PARTIAL | See implementation and verification notes below |
| 022 | PARTIAL | See implementation and verification notes below |
| 023 | PARTIAL | See implementation and verification notes below |
| 024 | PARTIAL | See implementation and verification notes below |
| 025 | PARTIAL | See implementation and verification notes below |
| 026 | PARTIAL | See implementation and verification notes below |
| 027 | PARTIAL | See implementation and verification notes below |
| 028 | PARTIAL | See implementation and verification notes below |
| 029 | PARTIAL | See implementation and verification notes below |
| 030 | PARTIAL | See implementation and verification notes below |
| 031 | PENDING | See implementation and verification notes below |
| 032 | PENDING | See implementation and verification notes below |
| 033 | PENDING | See implementation and verification notes below |
| 034 | PENDING | See implementation and verification notes below |
| 035 | PENDING | See implementation and verification notes below |
| 036 | PENDING | See implementation and verification notes below |
| 037 | PENDING | See implementation and verification notes below |
| 038 | PENDING | See implementation and verification notes below |
| 039 | PENDING | See implementation and verification notes below |
| 040 | PENDING | See implementation and verification notes below |
| 041 | PARTIAL | See implementation and verification notes below |
| 042 | PARTIAL | See implementation and verification notes below |
| 043 | PARTIAL | See implementation and verification notes below |
| 044 | PARTIAL | See implementation and verification notes below |
| 045 | PARTIAL | See implementation and verification notes below |
| 046 | PARTIAL | See implementation and verification notes below |
| 047 | PARTIAL | See implementation and verification notes below |
| 048 | PARTIAL | See implementation and verification notes below |
| 049 | PARTIAL | See implementation and verification notes below |
| 050 | PARTIAL | See implementation and verification notes below |
| 051 | PENDING | See implementation and verification notes below |
| 052 | PENDING | See implementation and verification notes below |
| 053 | PENDING | See implementation and verification notes below |
| 054 | PENDING | See implementation and verification notes below |
| 055 | PENDING | See implementation and verification notes below |
| 056 | PENDING | See implementation and verification notes below |
| 057 | PENDING | See implementation and verification notes below |
| 058 | PENDING | See implementation and verification notes below |
| 059 | PENDING | See implementation and verification notes below |
| 060 | PENDING | See implementation and verification notes below |
| 061 | PARTIAL | See implementation and verification notes below |
| 062 | PARTIAL | See implementation and verification notes below |
| 063 | PARTIAL | See implementation and verification notes below |
| 064 | PENDING | See implementation and verification notes below |
| 065 | PARTIAL | See implementation and verification notes below |
| 066 | PARTIAL | See implementation and verification notes below |
| 067 | PARTIAL | See implementation and verification notes below |
| 068 | PENDING | See implementation and verification notes below |
| 069 | PENDING | See implementation and verification notes below |
| 070 | PENDING | See implementation and verification notes below |
| 071 | PARTIAL | See implementation and verification notes below |
| 072 | PARTIAL | See implementation and verification notes below |
| 073 | PARTIAL | See implementation and verification notes below |
| 074 | PARTIAL | See implementation and verification notes below |
| 075 | PARTIAL | See implementation and verification notes below |
| 076 | PENDING | See implementation and verification notes below |
| 077 | PENDING | See implementation and verification notes below |
| 078 | PENDING | See implementation and verification notes below |
| 079 | PENDING | See implementation and verification notes below |
| 080 | PENDING | See implementation and verification notes below |
| 081 | PARTIAL | See implementation and verification notes below |
| 082 | PARTIAL | See implementation and verification notes below |
| 083 | PARTIAL | See implementation and verification notes below |
| 084 | PARTIAL | See implementation and verification notes below |
| 085 | PARTIAL | See implementation and verification notes below |
| 086 | PARTIAL | See implementation and verification notes below |
| 087 | PARTIAL | See implementation and verification notes below |
| 088 | PENDING | See implementation and verification notes below |
| 089 | PENDING | See implementation and verification notes below |
| 090 | PENDING | See implementation and verification notes below |
| 091 | PARTIAL | See implementation and verification notes below |
| 092 | PARTIAL | See implementation and verification notes below |
| 093 | PARTIAL | See implementation and verification notes below |
| 094 | PARTIAL | See implementation and verification notes below |
| 095 | PARTIAL | See implementation and verification notes below |
| 096 | PENDING | See implementation and verification notes below |
| 097 | PENDING | See implementation and verification notes below |
| 098 | PENDING | See implementation and verification notes below |
| 099 | PENDING | See implementation and verification notes below |
| 100 | PENDING | See implementation and verification notes below |

## Verified in this pass

- TypeScript: `npx.cmd tsc -p tsconfig.json --noEmit` passed.
- Formatting safety: `git diff --check` passed.
- Fresh365 models and routes were reviewed against the source.
- Existing notification inbox, device registration and campaign modules were reused.
- Production payment, push-provider, database-concurrency and end-to-end tests were not run in this workspace.

## Implemented local changes

- Fresh365 store and product-rule models remain tenant/branch scoped.
- Delivery lifecycle authorization, OTP verification and delivery notifications are present.
- Durable Fresh365 event worker creates default selections and deliveries idempotently.
- Notification unread count, read-all and archive APIs are present.
- Shared inventory primitives already exist; Fresh365 atomic allocation/order linkage still requires a transaction-safe integration pass.

## V04 blocker-resolution evidence

- Inventory transaction refactor: `src/lib/inventory.ts` now exposes `reserveLinesInSession` and `releaseReservationsInSession`; existing wrappers still open their own transaction for backward compatibility.
- Fresh365 stock endpoints: `POST /api/v1/fresh365/deliveries/:id/reserve-stock` and `POST /api/v1/fresh365/deliveries/:id/release-stock` claim the delivery and run product stock, reservation rows, movement history and delivery state changes in one Mongoose transaction.
- Stock safety: product scope is checked against tenant and branch, stock uses conditional `$gte` decrements, allocation is idempotent through `stockReservationState`, and release accepts only allocated reservations.
- Verification: `npx.cmd tsc -p tsconfig.json --noEmit` passed; `git diff --check` passed.
- Build/test blocker: `npm.cmd test` reached the TypeScript build but failed because the existing `dist` files are locked/protected (`TS5033 EPERM`). The source typecheck remains successful; the test suite has not been claimed as passed.

## Blockers and remaining work

- No sandbox payment/refund provider credentials or test devices are available.
- Full production build/test suite requires the repository dependencies and database test environment.
- Prepaid GooCart order linkage, atomic Fresh365 inventory allocation, entitlement reconciliation, QR pickup verification, profitability reports and campaign analytics remain PARTIAL/PENDING.
- No Git push, AWS deployment, live notification, payment or refund was performed.

