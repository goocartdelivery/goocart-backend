# Fresh365 API Documentation

Routes are under `/api/v1/fresh365` and require Bearer authentication. Tenant and branch scope are derived and verified server-side.

Implemented routes include `GET /plans`, `POST /admin/plans`, `POST /admin/plans/seed-defaults`, `POST /admin/plans/:id/publish`, `POST /eligibility`, `POST /subscriptions/quote`, `POST /subscriptions`, `POST /subscriptions/:id/payment-order`, `POST /subscriptions/:id/payment-confirm`, `GET /subscriptions/me`, `GET /subscriptions/:id/calendar`, `POST /subscriptions/:id/pause`, `POST /subscriptions/:id/resume`, `POST /subscriptions/:id/cancel`, `POST /subscriptions/:id/selections` and `POST /admin/slots`.

Errors use `{ success:false, error:{ code, message } }`. Payment activation requires server-side Razorpay verification.
