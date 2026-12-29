# GooCart Dynamic Rating and Review System V01

## Architecture

Existing `OrderRating` behavior is preserved for restaurant and delivery-partner stars at `POST /api/v1/customer/ratings`.

New verified reviews use the `reviews` collection. A review is tied to a customer, delivered order/box/subscription, subject, tenant, and branch. Product aggregates are stored on the existing Product/FoodItem documents and are recalculated only from `APPROVED` reviews.

## Customer API

- `POST /api/v1/customer/reviews` — submit a verified review. Body: `subjectType`, `subjectId`, `orderId` (for products), `stars`, `description`, `tags`, `photos`.
- `GET /api/v1/customer/reviews/mine?page=1&limit=20&status=PENDING` — customer history.
- `GET /api/v1/customer/reviews/product/:id?page=1&limit=20&sort=recent|helpful|rating` — approved product reviews.
- `GET /api/v1/customer/reviews/vendor/:id?page=1&limit=20` — approved vendor reviews.
- `PATCH /api/v1/customer/reviews/:id` — edit a pending/rejected review; editing returns it to moderation.
- `POST /api/v1/customer/reviews/:id/helpful` — one helpful vote per customer.
- `POST /api/v1/customer/reviews/:id/report` — one inappropriate-content report per customer.
- `POST /api/v1/customer/reviews/:id/vendor-response` — response from the assigned vendor.

Supported subjects are `PRODUCT`, `SERVICE_ORDER`, `FRESH365_DELIVERY`, and `FRESH365_SUBSCRIPTION`. Product reviews require a delivered Food or store order containing the product. Service reviews require a delivered Bike Taxi or Parcel order. Fresh365 reviews require a delivered box or eligible subscription.

## Admin API

- `GET /api/v1/admin/reviews` — tenant-scoped moderation queue with pagination and filters.
- `PATCH /api/v1/admin/reviews/:id/moderation` — set `PENDING`, `APPROVED`, `REJECTED`, or `HIDDEN` with an optional reason.
- `GET /api/v1/admin/reviews/analytics/summary` — approved review counts and averages by subject/service.

All moderation actions are written to `AuditLog`. Admins cannot submit customer reviews or fabricate aggregate values.

## Security and integrity

- Delivery/purchase verification is server-side.
- A unique index prevents duplicate reviews for the same customer, order, subject type, and subject.
- Ratings must be integer values from 1 through 5.
- Tenant and branch scope is applied to reads and moderation.
- Review submissions are rate limited to 20 per hour per request identity.
- Helpful votes and reports are idempotently limited to one per customer.
- Photos/tags/descriptions have bounded sizes.
- Existing rating fields are not backfilled; unrated products remain `rating: 0`, `ratingCount: 0`.

## Verification status (V02)

- TypeScript no-emit check: **PASS**.
- Isolated production compilation to a separate writable output directory: **PASS**.
- Normal `dist` build: **BLOCKED** by Windows `EPERM`; the repository is owned by `USER` while this runner uses a different sandbox identity. No TypeScript source error was reported.
- Review runtime API suite: **NOT TESTED**; the existing test harness imports `dist`, and `dist` is not writable in this environment.
- Production MongoDB and S3: **NOT TESTED**; no production records or provider calls were made.

## Migration

No fake reviews are generated and no existing rating values are altered. Existing product/food-item rating fields are preserved until real approved reviews are submitted.
