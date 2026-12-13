# Configuration synchronization

Updated 2026-12-13.

Configuration merges Global → Tenant → City → Branch → Vendor with explicit lower-level overrides. Super Admin can update versioned platform settings. Tenant administration supports inherited config reads, scoped updates, optimistic version checks, history and rollback. Changes write audit history and emit Socket.IO events to global or tenant rooms. The public `GET /api/v1/configuration` endpoint returns an allowlisted/redacted client config, tenant/branch context, version, ETag and cache guidance.

Existing setting endpoints remain for compatibility. Config cache invalidation is represented by version/ETag and events; Redis-backed distributed cache, guaranteed mobile push delivery, offline storage/sync and client refresh behavior are not implemented here. Apps should refresh when receiving config events or when ETag/version changes. Customer/vendor/partner app integration needs their repositories.
