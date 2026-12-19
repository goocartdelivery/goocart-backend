# GooCart Project Audit

**Audit date:** 2026-12-19 (Asia/Kolkata)  
**Scope:** Read-only source and documentation review for a dynamic multi-tenant, multi-franchise, multi-branch platform. No application code, database records, tests, or deployment settings were changed or run for this audit.

## Executive summary

GooCart is a Node.js/TypeScript, Express, MongoDB/Mongoose platform with Socket.IO, Expo push notifications, S3 media storage, a Next.js Admin, and Expo/React Native customer, vendor, and partner clients. The backend supports food, catalog/store services, rides, parcels, settlements, offers, and promotional pushes.

The backend contains a meaningful but incomplete tenant foundation: tenant, branch, city, plan, and configuration-history models; franchise and branch roles; tenant-aware request context; configuration inheritance; admin APIs; and tenant isolation tests. This is **partially implemented**, not a verified full multi-tenant deployment. Legacy business records can remain unassigned (`tenantId: null`); no comprehensive data migration/backfill was found; the Mongoose tenant guard is installed on a defined subset of schemas; and client apps do not visibly select or propagate tenant/branch context through their normal service APIs. Existing tests and docs provide evidence but do not establish production isolation or operational readiness.

The surrounding Admin, Customer, Vendor, and Partner source trees were available for inspection, but their Git provenance differs: Backend is the current Git checkout; Admin is available in a separate Git clone and a local source snapshot; Customer and Vendor source snapshots have no `.git` metadata; Partner has local source and Git metadata but no commit history or remote. Therefore, client findings describe the inspected snapshots and cannot confirm their production deployments or parity with the published apps.

## Classification key

1. **Implemented and verified** — source and a successful existing automated check/report support the behavior. Verification is limited to that evidence; it does not imply production verification.
2. **Implemented but unverified** — code or documentation exists, but no successful current end-to-end evidence was available.
3. **Partially implemented** — foundational or limited behavior exists, with material missing coverage or integration.
4. **Missing** — no implementation was located in the available source.
5. **Broken** — available evidence shows a failing behavior or implementation defect.
6. **Requires upgrade** — existing behavior needs a change to meet the requested full-platform target.

## Audit coverage and evidence

| Area | Coverage | Evidence / boundary |
|---|---|---|
| Backend source and schema | Available | `src/index.ts`, `src/models.ts`, `src/routes/`, `src/lib/`, `src/middleware/`, `test/`, `docs/` |
| Backend Git state | Available | HEAD `ac982fd` (`Add scheduled promotional push campaigns`); pre-existing working-tree deletions `fooditems_backup.json` and `restaurants_backup.json` were left untouched |
| Admin source | Available snapshot and separate Git clone | `C:\Users\USER\goocart\goocart-admin\goocart-admin` (no Git metadata) and `C:\Users\USER\AppData\Local\Temp\goocart-admin-push-20261219` (Git clone, HEAD `fe89c4e`); production build/deploy parity not verified |
| Customer app | Available snapshot | `C:\Users\USER\goocart\goocart-customer\goocart-customer`; no Git metadata; production build/parity not verified |
| Vendor app | Available snapshot | `C:\Users\USER\goocart\goocart-vendor\goocart-vendor`; no Git metadata; production build/parity not verified |
| Partner app | Available local source | `C:\Users\USER\goocart\goocart-partner\goocart-partner`; Git metadata exists but no commit history or remote was available; production parity not verified |
| Production database/cloud services | Not inspected | No live database query, AWS console, push-provider dashboard, or production mobile build was accessed |
| Tests | Existing evidence reviewed only | `docs/BACKEND_TEST_REPORT.md`; this audit did not execute tests or builds |

## Findings by platform capability

| Capability | Classification | Summary |
|---|---|---|
| Core backend service and API | 1 — Implemented and verified | Express application and route families are present. Existing test report records a successful build at report time; current production behavior was not exercised. |
| Food ordering, vendor operations, catalog/store services | 2 — Implemented but unverified | Models, routes, Admin screens, and mobile integrations exist; current production synchronization and full edge-case coverage were not verified in this audit. |
| Bike Taxi and Parcel services | 2 — Implemented but unverified | Service-order, pricing, partner job, and Admin flows exist. Production eligibility, payout, and assignment were not tested. |
| Authentication and role permissions | 2 — Implemented but unverified | Session/token, OTP, and role-based middleware exist. No live penetration/security review was performed. |
| Franchise/tenant lifecycle | 3 — Partially implemented | Tenant/branch/plan/config models and API/UI exist. Migration of legacy data and production rollout are absent/unverified. |
| Branch data isolation | 3 — Partially implemented | Async tenant scope and Mongoose query guards cover selected models; uncovered models and non-Mongoose access paths require review. |
| Tenant-aware configuration | 2 — Implemented but unverified | Global/franchise/city/branch/vendor resolution and history are documented and coded; live sync/rollback behavior was not exercised. |
| Mobile tenant/branch context | 4 — Missing in inspected clients | No tenant or branch request headers/IDs were found in the principal client service/store paths searched. Client apps largely behave as a single-market client. |
| Billing, subscriptions, franchise settlement | 3 — Partially implemented | Plan and subscription state exist; automated billing, invoices, renewals, franchise revenue share, and full financial controls are not evidenced as complete. |
| Promotional push campaigns | 2 — Implemented but unverified | Backend persistence, admin endpoints, scheduler, and Admin UI exist. Mobile behavior exists in Customer snapshot but delivery/image rendering and production receipt analytics remain unverified; vendor/partner campaign support not found. |
| API specification | 6 — Requires upgrade | API documentation is maintained as Markdown; no generated OpenAPI/Swagger contract was located. |
| Full end-to-end tenant safety | 6 — Requires upgrade | Must be proved across API, direct queries, background workers, Socket.IO, Admin, and each app before claiming multi-tenant readiness. |

## Dependencies and technology

- Backend: Node.js 22+, TypeScript, Express 4, Mongoose 8/MongoDB, Socket.IO, Expo server SDK, AWS S3; Docker and EC2/GitHub Actions deployment are present. See `package.json`, `Dockerfile`, `.github/workflows/deploy.yml`, `src/index.ts`.
- Admin: Next.js/React/TypeScript static build, API proxy to Backend. See Admin `package.json`, `scripts/build-static.sh`, `app/api/[...path]/route.ts`.
- Mobile: Expo SDK 54, React Native 0.81, Expo Router, TypeScript. See each app’s `package.json` and `app.json`.
- No stack replacement is justified by this audit. The roadmap keeps these technologies and prioritizes tenant-scope completeness, data migration, and client integration.

## Security and privacy notes

Credential values were not copied into this audit. The inspected Vendor and Partner EAS build profiles contain a `EXPO_PUBLIC_`-prefixed authentication variable; values must be treated as exposed to client builds and reviewed/rotated by the owner. Keep any actual secret out of client bundles and audit documents. This is a source configuration observation, not a confirmed credential compromise.

## Related audit documents

- [Existing features](EXISTING_FEATURES.md)
- [Missing features and gaps](MISSING_FEATURES.md)
- [Database audit](DATABASE_AUDIT.md)
- [API inventory](API_INVENTORY.md)
- [Upgrade roadmap](UPGRADE_ROADMAP.md)
- [Implementation tracker](IMPLEMENTATION_TRACKER.md)

