# Vendor app handoff

The existing Vendor app was left unchanged. Its own endpoint authentication and menu permissions continue to apply.

1. Keep vendor and branch identity on all catalog requests. Never use a global Admin credential in the app. Confirm the owner mapping before using store imports for vendor inventory. Currently imports use the authenticated operator as the owner.
2. A Food reward is a zero-price order line with isFreeGift. Keep the description, quantity, selected variant and product reference where supplied. A campaign funder does not by itself establish a new vendor payable.
3. Existing vendor earnings use the item-related basis with commission under the existing commercial agreement. Customer fees and cash collected are separate. The franchise commission calculator is not a replacement for vendor terms.
4. Refresh unpaid balances after an Admin records an externally paid allocation. A new journal record alone does not authorize a second transfer. Reconcile cancellations, taxes and refunds before payout.
5. Test existing day, week and order views with two franchises, a partial settlement and a mixed promotion. Use only isolated test data.

Vendor KYC extension, dedicated stock views, client changes and end-to-end provider approval remain pending.
