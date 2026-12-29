# Rating Review Deployment Checklist V02

Before deployment:

- [ ] Run `npm run typecheck`.
- [ ] Run `npm run build` under an identity that can write `dist`.
- [ ] Configure an isolated MongoDB test database.
- [ ] Run `node scripts/migrate-reviews.mjs` against the intended database.
- [ ] Confirm `reviews` indexes with `getIndexes()`.
- [ ] Run the review integration suite and the complete regression suite.
- [ ] Confirm `AWS_BUCKET`, `AWS_REGION`, and S3 credentials for review photos.
- [ ] Verify customer, vendor, franchise-admin and super-admin tokens separately.
- [ ] Verify review reminder notifications in a non-production device/test channel.
- [ ] Back up MongoDB before migration.
- [ ] Review the final report for zero unresolved FAIL results.

Do not deploy while runtime items remain `NOT TESTED` or `BLOCKED`.
