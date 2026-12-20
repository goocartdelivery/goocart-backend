# Customer app handoff

No mobile source or build changed.

- Resolve serviceability with POST /api/v1/serviceability/resolve. Keep the returned branch context on the cart, preview, payment and checkout, including retries. Pass x-goocart-branch on scoped requests. Treat a closed branch or unsupported plan as unavailable. Avoid silently falling back to the platform storefront.
- Fetch GET /api/v1/homepage with branchId and integer build. Render returned component IDs against the branch catalog. Treat empty and unavailable states separately. Never show a draft to a customer.
- Use POST /api/v1/orders/reward-preview with the selected restaurant and purchased lines. Show applied, next, remaining and available. Do not submit a client-authored free item. Refresh the quote after changes to quantities or variants.
- Reuse the original idempotency key on a retry of the same payment attempt. Display pending or review states distinctly from confirmed refunds. Contact support for uncertain captures. Do not show an unverified refund as successful.
- For a returned parcel, display the return code only to the authenticated owner at physical handover. Re-fetch the detail view when the parcel enters RETURNING. Check the exact Customer DTO before release.
- Read or change promotional opt-in using GET or PATCH /api/v1/notifications/preferences with boolean promotionsEnabled. Exercise disabled permission, foreground, background and expired links on a real test device.

Client compatibility, permissions and notification rendering are pending. Use separate test accounts for each branch.
