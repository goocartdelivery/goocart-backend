# Offer engine status

Updated 2026-12-13.

The backend has coupon and vendor/menu offer records. Order creation validates applicable coupon details and calculates discount totals on the server; frontend totals are not authoritative. Admin coupon CRUD and customer coupon/banner reads exist. Tenant fields and query scope were added where applicable.

The full requested rule engine is not implemented. Missing or incomplete capabilities include explicit stacking policy, first/second-order eligibility, customer segments, product/category/vendor/service/franchise/branch targeting across all flows, BOGO and combo calculations, cashback/loyalty/referral, payment-method rules, transactional per-customer/global redemption counters, concurrency-safe redemption, and complete audit/rollback. These features require tests before claims of production support. Existing coupons must not be assumed isolated until their tenant ownership is mapped.
