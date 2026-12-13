# API documentation

Updated 2026-12-13. Responses use the existing JSON envelope where implemented. Authentication accepts the HttpOnly `goocart_session` cookie or `Authorization: Bearer <opaque-session-token>`. Existing routes remain mounted for compatibility.

## Existing client surfaces

- Auth: `/api/v1/auth` and legacy `/api/auth`; login/signup/OTP/password/session operations, `/refresh`, `/me`, logout.
- Customer/catalog: `/api/v1/catalog`, `/api/v1/orders`, `/api/v1/customer`, `/api/v1/notifications`.
- Vendor: `/api/v1/vendor`.
- Delivery partner: `/api/v1/partner`.
- Admin: `/api/v1/admin`.
- Legacy portal: `/api/goocart`.
- Public app config: `GET /api/v1/configuration?branchId=<branch>`; returns only allowlisted client configuration, version, ETag and cache headers. Branch is resolved server-side.

## Tenant administration

Mounted at `/api/v1/tenants`; requires Super Admin or tenant admin authentication.

| Method | Path | Purpose |
|---|---|---|
| GET/POST | `/plans` | List/create subscription plans (Super Admin creates) |
| PATCH | `/plans/:planId` | Update plan (Super Admin) |
| GET/PATCH | `/global-config` | Read/update versioned platform configuration |
| GET | `/global-config/history` | Global configuration history |
| POST | `/global-config/rollback` | Restore a global config snapshot |
| GET/POST | `/` | List/create franchises; creation is Super Admin only |
| GET/PATCH | `/:tenantId` | Read/update franchise metadata and lifecycle |
| GET/PATCH | `/:tenantId/config` | Resolve or update inherited configuration |
| POST | `/:tenantId/branches` | Create a branch |
| POST | `/:tenantId/cities` | Create a city |
| PATCH | `/:tenantId/cities/:cityId/config` | Update city configuration |
| PATCH | `/:tenantId/branches/:branchId` | Update branch status/config |
| PATCH | `/:tenantId/vendors/:vendorId/config` | Update vendor config |
| GET | `/:tenantId/config/history` | Read scoped config history |
| POST | `/:tenantId/config/rollback` | Roll back franchise/city/branch/vendor config |

Tenant roles are checked against the authenticated assignment; branch admins are restricted to assigned branches. Request payloads are not authorization. See source route validation for required fields and limits.

## API documentation gap

No OpenAPI/Swagger schema is generated yet. Client-specific endpoint mapping and contract tests require the separate app repositories; the route inventory above is not a substitute for a complete OpenAPI specification.
