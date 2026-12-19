# Missing Features and Upgrade Gaps

This document records gaps against a production-ready dynamic multi-tenant, multi-franchise, multi-branch platform. “Missing” means no implementation was located in the available source, not proof that no external service exists.

| Gap | Classification | Evidence / source references | Impact / dependency |
|---|---|---|---|
| Complete ownership mapping/backfill for legacy data | 4 — Missing | Only `scripts/migrate-phone-scopes.mjs` was found as a data migration; no general tenant/branch backfill | Existing restaurants, products, menus, orders, users, settlements may be unassigned; requires mapping policy and backup/rollback |
| Tenant/branch context in Customer app | 4 — Missing | Customer `src/services/` and stores contain no detected `tenantId`, `branchId`, tenant header, or configuration endpoint use | Customer can consume a shared/global catalog rather than the intended franchise/branch catalog |
| Tenant/branch context in Vendor app | 4 — Missing | Vendor `src/services/` and stores contain no detected tenant/branch propagation | Vendor ownership and branch inventory selection are not visibly tenant-aware |
| Tenant/branch context in Partner app | 4 — Missing | Partner `src/services/` and stores contain no detected tenant/branch propagation | Job visibility and service-area rules may not be franchise/branch scoped |
| Tenant-aware realtime rooms/events on every flow | 6 — Requires upgrade | Tenant update events exist in tenant routes; comprehensive room authorization and isolation evidence across all Socket.IO channels was not found | Cross-tenant order/job/notification leakage risk; requires channel inventory and isolation tests |
| Tenant scope on all models and direct DB access | 6 — Requires upgrade | Guard is installed on only the schema list in `src/models.ts`; some models/routes/workers may bypass it | Must audit every query, aggregate, bulk write, raw collection call, worker, and export |
| Tenant and branch validation on all API reads/writes | 6 — Requires upgrade | Tenant route has explicit authorization; general route behavior depends on guard and handler filters | Need consistent policy, scoped indexes, ownership validation, and negative tests |
| Automated billing, invoices, renewals, payment collection | 4 — Missing | Plan/subscription records exist; no complete billing lifecycle was located in backend/Admin docs | Needed for franchise monetization; integrate payment provider and reconciliation while preserving current stack |
| Franchise revenue-share accounting | 4 — Missing | No complete franchisor/franchisee revenue-share ledger or statements were located | Requires agreed fee/tax/refund/chargeback rules, ledger, reporting, and audit trail |
| Admin franchise application, agreement and approval lifecycle | 3 — Partially implemented | Admin tenant/onboarding UI exists; Admin `docs/ADMIN_FEATURE_GAP_ANALYSIS.md` calls out deeper application/agreement lifecycle | Operational and legal state currently incomplete |
| Branch-level resolved config preview/edit/audit | 3 — Partially implemented | Backend config resolution/history/rollback exists; Admin UI gap notes per-branch preview limitations | Admin cannot reliably review effective inherited configuration before rollout |
| City lifecycle / city assignment management | 3 — Partially implemented | `City` model and config resolution exist; Admin gap docs indicate limited city management | Service areas and policy inheritance need controlled lifecycle |
| Config schema and version rollout controls | 6 — Requires upgrade | Versioned config exists, but compatibility/validation/client rollout evidence is limited | Risk of older apps consuming unsupported configuration fields |
| Generated API contract (OpenAPI) and client contract checks | 4 — Missing | No OpenAPI/Swagger spec or generation workflow found | API changes can drift across Admin and mobile apps |
| Production integration/end-to-end tenant tests | 6 — Requires upgrade | Existing automated tests exist, but this audit did not run them; existing report notes environment constraints | Need repeatable isolated Mongo test setup and client/API end-to-end validation |
| Operational observability by tenant/branch | 3 — Partially implemented | Request logging/audit records exist; comprehensive tenant-scoped metrics, alerting, and support diagnostics not verified | Needed for incident triage and franchise service levels |
| Data retention, tenant export and deletion workflow | 4 — Missing | No tenant export, retention, or tenant offboarding workflow identified | Required for reliable onboarding/offboarding and legal/privacy requests |
| Tenant provisioning idempotency and rollback | 3 — Partially implemented | Tenant/branch creation APIs exist; full transactional multi-record provisioning/rollback not established | Partial provisioning may leave inconsistent users/config/branch state |
| Database migration framework and schema versioning | 4 — Missing | Scripts are present but no general migration registry/version runner found | Production schema/data evolution lacks a consistent audit/rollback workflow |
| Admin permission matrix for custom franchise roles | 3 — Partially implemented | Fixed roles/permission helpers exist; custom permissions and role templates were not found | Franchise-specific delegation remains coarse |
| Secret hygiene for mobile builds | 6 — Requires upgrade | Vendor/Partner EAS profiles contain a public-prefixed authentication variable | Remove secrets from client bundles and rotate through owner-managed provider controls |
| Complete push receipt analytics and delivery confirmation | 3 — Partially implemented | Campaign sender stores provider send outcomes; no confirmed device delivery receipt pipeline located | Admin stats must distinguish attempted/accepted/delivered/opened |
| Campaign target scope by tenant/branch | 3 — Partially implemented | Campaign audience filters exist; end-to-end franchise/branch audience constraints need verification | Prevents campaigns crossing tenant boundaries |

## Known unavailable or unverifiable areas

- Production MongoDB contents and indexes were not queried.
- AWS S3, CloudFront/Nginx, EC2 environment variables, push provider accounts, and payment provider dashboards were not inspected.
- Admin local checkout has no Git metadata; separate Admin clone is a snapshot and does not prove which build is deployed.
- Customer and Vendor local source snapshots have no Git metadata. Partner has local Git metadata but no commit history or remote. Their production source versions cannot be confirmed.
- No app builds were installed or run on devices during the audit.
- No production API or live user flow was exercised; existing repo test reports may predate current HEAD.
- Any behavior not represented in checked-in source or docs remains outside the audit’s evidence.

