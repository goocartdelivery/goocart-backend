# Admin screen inventory (second pass)

The canonical Admin tree includes the existing platform areas below. This pass changed only branch/zone management and banner ordering/preview; other screens were preserved, not exhaustively tested.

| Screen/module | Source | Pass result | Notes |
|---|---|---|---|
| Dashboard | `app/page.tsx` | Existing | Typecheck succeeded; visual/API smoke not run |
| Tenants/franchises/branches | `app/tenant-admin.tsx`, `features/branches/branch-management.tsx` | Changed | Added map-grid polygon editor, zone priority, coverage resolver action |
| Vendors/catalog/orders/finance | `app/page.tsx` | Existing | No end-to-end role sweep |
| Banners | `app/page.tsx` | Changed | Drag reorder saves sort order; preview dialog uses existing data |
| Coupons/offers | `app/coupons-studio.tsx` | Existing | Lint failures found |
| Promotional notifications | `app/promotional-notifications.tsx` | Existing | Lint effect warnings/errors found |

Full A01–A25 status: `MASTER_COMPLETION_TRACKER.md`. Feature availability remains constrained by Backend APIs and role authorization.
