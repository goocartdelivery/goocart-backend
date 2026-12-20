# Campaign and reward guide

Use the existing Food banner management endpoint with dealType FOOD_GIFT_TIERS. Configure restaurant IDs and increasing minimumOrder amounts in rupees. Each tier takes bottleSizeMl, quantity and optional restaurant-specific gifts that link foodItemId and variantKey. Legacy generic drink banners keep their descriptive lines. Prefer real item references when stock matters.

With an authenticated customer cart, POST /api/v1/orders/reward-preview with restaurantId and items in the normal Food format. The backend prices menu items, selects the highest eligible tier for the first matching open campaign and calculates the gap to the next threshold. Use remaining only if next is present. A preview never guarantees stock. Order creation recalculates eligibility. Customer-submitted quantities must not create additional rewards.

## Optional pool

Super Admin can POST /api/v1/operations/:tenantId/rewards/:id/pool for a tenant drink banner. Send revision 0 on creation and the current revision for updates. Provide stock, unitCostPaise, budgetPaise, dailyUnits, perCustomer and funder. Supported funders are PLATFORM, VENDOR and FRANCHISE. Daily units reset by UTC date for the count. A zero daily or customer limit means no corresponding cap. Zero stock or budget prevents new funded allocations.

The pool reserves units and cost in the order transaction. A delivered order earns them. The worker releases a cancelled allocation once. GET the same route for limits and recent redemptions. GET /rewards/:id/report under the tenant prefix for recorded costs and units by branch, restaurant, funder and status. Filter with from inclusive, until exclusive, customerId, restaurantId and branchId. Follow nextBefore as before to export the next JSON page. Totals reflect the filtered history and remaining pool values reflect current commitments.

The pool is separate from menu inventory and the finance journal. No pool means no campaign budget enforcement. Revenue lift, promotion stacking, split funding and a fully unified promotion engine have not been verified.
