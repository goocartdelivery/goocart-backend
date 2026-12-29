# Rating Review Database Migration V02

## Collection

The `Review` model creates the `reviews` collection. Existing `OrderRating`, Product, FoodItem, customer, order and delivery records are not rewritten.

## Indexes

- Unique: `customerId + orderId + subjectType + subjectId`
- Tenant/branch moderation feed
- Product approved-review feed
- Vendor approved-review feed

## Migration command

After compiling the backend, run:

```bash
node scripts/migrate-reviews.mjs
```

The script creates the collection if needed and calls `syncIndexes()`. It is idempotent and does not create reviews, alter rating values, or touch customer records.

## Rollback

Rollback is code-based. Removing the Review model/routes stops new review operations; the `reviews` collection can be retained for audit or removed only after an explicit database backup and approval.
