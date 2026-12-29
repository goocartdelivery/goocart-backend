# Rating Review API Contract V02

## Customer endpoints

### Submit review

`POST /api/v1/customer/reviews` (customer session)

```json
{
  "subjectType": "PRODUCT|SERVICE_ORDER|FRESH365_DELIVERY|FRESH365_SUBSCRIPTION",
  "subjectId": "ObjectId",
  "orderId": "ObjectId",
  "stars": 1,
  "description": "Fresh and well packed",
  "tags": ["FRESH", "VALUE"],
  "photos": ["https://bucket/review-photo.jpg"]
}
```

The API returns `201` with `{ success: true, data: { review } }`. A review is `PENDING` until moderation.

### Photo upload

`POST /api/v1/customer/reviews/photo` as multipart form field `photo`. JPEG, PNG and WebP are accepted; maximum size is 3 MB. Returns an `imageUrl` for the review payload.

### Read and manage reviews

- `GET /api/v1/customer/reviews/mine?page=1&limit=20&status=PENDING`
- `GET /api/v1/customer/reviews/product/:id?page=1&limit=20&sort=recent|helpful|rating`
- `GET /api/v1/customer/reviews/vendor/:id?page=1&limit=20`
- `PATCH /api/v1/customer/reviews/:id` for a pending/rejected owner review
- `DELETE /api/v1/customer/reviews/:id` for a pending/rejected owner review
- `POST /api/v1/customer/reviews/:id/helpful`
- `POST /api/v1/customer/reviews/:id/report` with `{ "reason": "..." }`
- `POST /api/v1/customer/reviews/:id/vendor-response` with `{ "text": "..." }`

### Admin endpoints

- `GET /api/v1/admin/reviews?page=1&limit=25&status=PENDING&subjectType=PRODUCT`
- `PATCH /api/v1/admin/reviews/:id/moderation` with `{ "status": "APPROVED|REJECTED|HIDDEN|PENDING", "reason": "..." }`
- `GET /api/v1/admin/reviews/analytics/summary`

All admin reads and writes are tenant-scoped for franchise/branch admins. Super Admin may supply a tenant scope.
