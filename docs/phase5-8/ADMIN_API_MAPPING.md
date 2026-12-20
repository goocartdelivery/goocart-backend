# Admin integration map

Backend contract only. The existing Admin source and proxy were left unchanged. Extend the authenticated proxy to allow the specific methods and operations paths from [the contracts](BACKEND_API_CONTRACTS.md) and preserve response status and request IDs. Keep KYC bytes out of logs, local storage and browser caches. Review request limits for base64 uploads.

| Area | Existing data source | Additional operations and interaction |
|---|---|---|
| Franchise application | /api/v1/tenants | /application and /documents. Save the current revision, request review, show rejection reasons and resume. |
| Permissions | Existing session and tenant staff | /roles and /staff/:id/role. Display stored grants and require sign-in after affected sessions are revoked. |
| Subscription plans | /api/v1/tenants/plans | /subscriptions, status and receipts. Show grace and invoice separately. |
| Branches | Tenant branches | Branch schedule and closures. Use branch-local time. |
| Products | /api/v1/admin/products | Branch import preview, confirmation, SKU settings and visibility. Show row errors before enabling confirmation. |
| Inventory | Existing product listing | Branch stock and tenant transfers. Show physical, reserved and available separately. |
| Marketing | /api/v1/admin/banners and /api/v1/admin/campaigns | Add pool and report, target app, branch and cooldown. Avoid sending on draft save. |
| Homepage | Catalog IDs | Branch homepage versions, preview, approval, publish and withdraw. |
| Finance | /api/v1/admin/finance, /settlements and /partner-settlements under that prefix | Add order posting, COD and refund approvals, exception review, agreements, statements and credits. Distinguish a manually recorded receipt from a confirmed transfer. |

Requests must use a verified franchise slug and correct branch. A session with access to a legacy endpoint does not prove a new permission. Re-fetch after an accepted write. Never treat a network timeout as evidence of a completed payment.
