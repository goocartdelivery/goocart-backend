# Homepage authoring contract

Use the base /api/v1/operations/:tenantId/branches/:branchId/homepage. An editor needs homepage.edit. A reviewer needs Super Admin privileges.

1. GET recent revisions. For a new branch, POST baseVersion 0 and components. For continued edits use the latest version as baseVersion. A stale write returns a conflict.
2. Create 1–40 ordered sections. Each has kind and title. INFO uses body. BANNERS, PRODUCTS and RESTAURANTS use unique ordered IDs. Each list accepts up to 40 entries. Use minBuild to exclude unsupported clients.
3. GET /:id/preview. A draft is private. Invalid or unavailable references need correction before submission.
4. POST /:id/submit, then POST /:id/review with state APPROVED or REJECTED. Publish an approved revision with state PUBLISHED and optional startsAt and endsAt.
5. GET /api/v1/homepage?branchId=BRANCH_ID&build=BUILD_NUMBER. A client receives schemaVersion, version and ordered components. A valid branch without a compatible publication returns a null version and empty array. Render against current catalog IDs and ignore unknown component types.
6. Withdraw a publication with state WITHDRAWN. The latest remaining compatible publication is selected. To republish previous content, create a new draft with sourceVersion and the current baseVersion, then repeat review.

Catalog and restaurant references resolve in the selected tenant and eligible branch. Banner references are tenant-level. Availability is rechecked at read time. The API excludes invalid references and empty data sections. Visual editing, localization, analytics and client cache refresh are pending.
