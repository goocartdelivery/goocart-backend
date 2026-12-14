# Pricing engine status

Updated 2026-12-14.

Food pricing remains centralized in `src/lib/pricing.ts`; service pricing and service availability resolve configuration through `src/lib/pricingSettings.ts`. Effective configuration is merged Global → Tenant → City → Branch → Vendor. Tenant subscription/service availability and operating-hours configuration are considered in service checks. Restaurant commission overrides are used where supplied. Food commission is calculated from menu item value before discounts; discounts reduce vendor payable, and delivery charges, platform charges and tax are excluded from the commission base. New food order snapshots preserve the commission and vendor payable used at checkout.

Vendor settlement records support per-order, daily and weekly payout periods. Admin records a manual transfer with method/reference/notes; each payment is transactionally allocated to delivered orders and reduces their unpaid balances. This records payouts but does not send bank/UPI transfers or verify them with a payment provider. Historical orders without pricing snapshots are marked as estimates when prepared for settlement.

Still incomplete: effective-dated pricing rule schedules, all distance/peak/weekend/surge cases, complete taxes/cancellation policies by service, delivery partner earnings, and full offer interaction. Payment gateway verification, wallets, partial refund execution and franchise revenue share are not available.
