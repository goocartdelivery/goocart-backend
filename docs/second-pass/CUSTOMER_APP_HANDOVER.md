# Customer app handover

1. Resolve the customer's chosen service and address via `POST /api/v1/serviceability/resolve`.
2. Store the selected `branchId` alongside address/service context.
3. Send `x-goocart-branch: <selected branchId>` on branch-scoped catalog and food-order calls.
4. Re-resolve after address/service changes and display unavailable coverage without falling back to static data.
5. Treat checkout errors as authoritative; Backend validates again and snapshots tenant/branch IDs.
6. Confirm catalog and checkout responses remain backward-compatible for legacy restaurants.

Customer source was not edited or tested in this pass.
