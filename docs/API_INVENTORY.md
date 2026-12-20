# API Inventory

Routes are mounted in backend `src/index.ts`; handlers live in `src/routes/`. This is a source inventory, not a live endpoint probe. Endpoint-level request/response contracts remain documented in `docs/API_DOCUMENTATION.md` and may not be fully current. No OpenAPI/Swagger specification was located.

## Route families

| Mount | Source | Main capabilities | Tenant/permission notes |
|---|---|---|---|
| `/api/v1/auth` and `/api/auth` | `src/routes/auth.ts` | Login/register, OTP, password, Firebase/MSG91 auth, token/session refresh and revocation, current-user and logout flows | Public and authenticated endpoints; role/tenant assignment must be reviewed at account provisioning |
| `/api/v1/catalog` | `src/routes/catalog.ts` | Restaurant discovery/details, food/menu and catalog reads, search, coupons, banners, pricing/catalog metadata | Public/customer reads must select effective service/tenant data consistently |
| `/api/v1/orders` | `src/routes/orders.ts` | Food order create/list/detail/status transition/cancel and delivery assignment/release operations | Customer/vendor/partner role checks; tenant and branch reference validation required |
| `/api/v1/customer` | `src/routes/customer.ts` | Addresses, ratings, support, service configuration/fare, places, product/category browsing, combo offers, service orders, store location | Customer identity scope exists; mobile branch-context adoption is pending |
| `/api/v1/vendor` | `src/routes/vendor.ts` | Vendor profile/dashboard, menu management, order actions, settlement views | Vendor ownership and branch scoping rely on authenticated vendor link plus tenant guard |
| `/api/v1/partner` | `src/routes/partner.ts` | Partner profile/online status/location, active job release, earnings, delivery/service job claim and status | Availability and job capacity are enforced in backend; confirm tenant/service-area scope for all job queries |
| `/api/v1/admin` | `src/routes/admin.ts` | Customer/vendor/partner/telecaller administration; orders and live operations; assign/reassign; finance; pricing; automation; catalog/products/banners/offers; uploads; push campaigns | Role allowlists and audit logs; Admin UI visibility is not an authorization boundary |
| `/api/v1/tenants` | `src/routes/tenants.ts` | Tenant/branch lifecycle, provisioning, config resolution/edit/history/rollback | Super Admin, franchise, and branch role controls; validate all child references and transaction consistency |
| `/api/v1/configuration` | `src/routes/configuration.ts` | Client configuration/config sync | Ensure effective tenant/branch config and version compatibility are honored by all clients |
| `/api/v1/serviceability` | `src/routes/serviceability.ts` | Resolve eligible branches for a service and location/pincode | Rejects missing/invalid coverage; ranks by zone priority then distance; checkout independently revalidates Food orders |
| `/api/v1/notifications` | `src/routes/notifications.ts` | Device token registration/unregistration, notification list/read | Audience must be user-, app-, and tenant-scoped; push delivery is external |
| `/api/v1/customer` recommendations | `src/routes/recommendations.ts` | Customer behavior signals and recommendations | Analytics ownership, consent, and tenant-level configuration require explicit policy |
| `/api/goocart` | `src/routes/portal.ts` | Legacy admin portal snapshot/action API | Legacy compatibility path; keep authorization/scope parity with versioned admin APIs |
`/health` | `src/index.ts` | Process/database health response | Does not prove application-level flow health |

## Cross-cutting behavior

- `src/index.ts` configures security headers, CORS, JSON parsing, request logging, user attachment, tenant scope, route mounting, and error handling.
- Socket.IO is initialized in `src/index.ts`; tenant/config and order/job events need a complete room authorization inventory.
- `src/lib/pushCampaigns.ts` processes due campaign records in the long-running Node server. Serverless execution behavior may differ; do not assume the worker runs in a serverless-only deployment.
- Admin browser calls pass through Admin `app/api/[...path]/route.ts` to the configured Backend API origin.

## API contract gaps

- No OpenAPI generation or contract validation workflow was found.
- The handwritten API doc can drift from route source; use route handlers as the implementation authority.
- Tenant/branch context requirements are not uniformly described in endpoint contracts. Food checkout requires the selected branch context header for the scoped lookup and then validates ownership and serviceability server side.
- Error responses and role/tenant requirements should be documented per route, including legacy endpoints.
- Mobile apps use separate service wrappers; request types and branch context are not generated from a shared API schema.

