# Known Backend Upgrade Issues

Status as of 2026-12-19. This list is deliberately conservative; no production database, Admin client, or mobile app was available for verification.

## Confirmed during source review or implementation

- The full Mongo-backed test suite has not run in this task; current evidence is a successful TypeScript build and four database-free tests.
- The complete tenant boundary is not proven across every route, raw collection call, aggregation, worker, notification, export, and realtime path.
- Existing tenant and branch ownership fields are optional on legacy records. No authoritative ownership mapping or production backfill is present.
- Branch serviceability now supports explicit radius and pincode rules, but polygon zones, geocoding, operating-hour/holiday evaluation, API integration tests, and checkout revalidation remain open.
- Dynamic roles/permissions, franchise/branch lifecycle, plans/billing, content publishing, vendor lifecycle, inventory ledger, unified offers, checkout/order state machine, Razorpay webhook reconciliation, immutable finance ledger, taxi/parcel, and complete notifications/reports are not fully implemented or verified.
- Environment validation and common pagination/filter/sort contracts are not yet centralized.
- Worker retry/idempotency and graceful process stop are incomplete. Current background timers are cleared during shutdown; the push worker interval is unref'ed and not explicitly stopped.
- Request ID and serviceability unit tests do not test the HTTP middleware/database integration.

## External verification required

- Actual deployed indexes, data integrity and franchise ownership counts.
- MSG91, Razorpay, Expo, Firebase, S3 and mapping-provider credentials/configuration and sandbox results.
- Admin/Vendor/Partner/Customer compatibility; those client repositories are not changed in this Backend task.
- AWS deployment, production health, log correlation, rollback, and load behavior.
