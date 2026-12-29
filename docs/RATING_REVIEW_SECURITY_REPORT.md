# Rating Review Security Report V02

- **Verified purchase:** review subjects are checked against delivered orders, delivered Bike Taxi/Parcel jobs, delivered Fresh365 boxes, or eligible Fresh365 subscriptions.
- **Duplicate protection:** unique MongoDB index plus duplicate-key handling.
- **Authorization:** only customers submit reviews; only owners edit/remove pending or rejected reviews; only assigned vendors respond; only Admin roles moderate.
- **Isolation:** tenant and branch scope is applied through the existing request context and model query guards.
- **Moderation:** only approved reviews contribute to product/FoodItem averages.
- **Abuse controls:** submission rate limit, one helpful vote per customer, one report per customer, bounded text/tags/photos.
- **Audit:** submit, edit, remove, report, moderation and vendor response operations are audit logged.
- **No fabrication:** no Admin endpoint accepts a customer star value or directly edits rating aggregates.
- **S3:** review upload uses the existing S3 helper and accepts only JPEG/PNG/WebP within the 3 MB route limit.

Runtime authorization and S3 tests are **NOT TESTED** in this environment because no isolated MongoDB/provider credentials were available.
