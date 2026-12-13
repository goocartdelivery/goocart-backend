# Pricing engine status

Updated 2026-12-13.

Food pricing remains centralized in `src/lib/pricing.ts`; service pricing and service availability resolve configuration through `src/lib/pricingSettings.ts`. Effective configuration is merged Global → Tenant → City → Branch → Vendor. Tenant subscription/service availability and operating-hours configuration are considered in service checks. Restaurant commission overrides are used where supplied. Updated food/service order creation paths persist config version and pricing snapshots so later edits do not rewrite historical bills.

Still incomplete: effective-dated pricing rule schedules, all distance/peak/weekend/surge cases, complete taxes/cancellation policies by service, delivery partner earnings, and full offer interaction. Payment gateway verification, immutable transaction ledger, wallets, partial refund execution, settlements and franchise revenue share are not available. Verify each service's product requirements and test price invariance before launch.
