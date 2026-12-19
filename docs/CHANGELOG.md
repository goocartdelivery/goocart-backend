# Backend Upgrade Changelog

## 2026-12-19 — B01/B03/B04/B09/B10 implementation in progress

- Added request correlation IDs, structured path-only HTTP logs, process liveness/readiness routes, generic unhandled-error responses, and graceful Socket.IO/Mongo shutdown handling.
- Updated test harness to drop only the uniquely generated local external test database.
- Added branch serviceability validation and `POST /api/v1/serviceability/resolve` for configured GPS radius/pincode rules.
- Extended tenant branch create/update to persist validated coordinates and validate service-zone configuration.
- Enhanced read-only ownership report with missing tenant/city references and duplicate unique-index group counts; values are not emitted.
- Added explicit mapping dry-run migration runner, local disposable DB-only apply/rollback safeguards, journal, and resume support.
- Added upgrade/API/migration/readiness/integration documentation.

Verification: TypeScript build passed; two request logging tests and two serviceability tests passed. Full integration suite and migration apply/rollback were not run. Changes are local and have not been committed or pushed.
