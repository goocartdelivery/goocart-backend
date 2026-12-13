# Authentication and permissions

Updated 2026-12-13.

## Authentication

Existing clients use opaque random session tokens (not JWT). Only SHA-256 hashes are stored in MongoDB; tokens are delivered through the HttpOnly cookie or Bearer header, expire, and can be revoked. `POST /api/v1/auth/refresh` atomically rotates the current session so the old token cannot be reused. Logout revokes a session; administrative revocation is supported. Passwords use bcrypt with PBKDF2 compatibility migration. OTP records are hashed and enforce expiration, request throttling and attempt limits.

## Roles and scope

Existing customer, vendor, partner, telecaller and operational admin roles remain. New `SUPER_ADMIN`, `FRANCHISE_ADMIN` and `BRANCH_ADMIN` access is checked server-side. Tenant admins do not inherit unrestricted platform admin rights; legacy admin paths are allowlisted, tenant data is further constrained by request/model scope, and branch admins are limited to assigned branches. Vendor/partner tenant scope comes from account assignment. Customer order reads are ownership checked.

Privileged roles must be provisioned by trusted administration, never public signup. Assignments and legacy records need careful migration. JWT access tokens, configurable per-action role matrices, complete device history and complete route/worker coverage are not implemented. Do not treat frontend menu visibility as authorization.
