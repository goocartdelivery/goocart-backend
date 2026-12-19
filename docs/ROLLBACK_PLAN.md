# Backend Rollback Plan

No rollback was performed. Use this plan only with the deployment owner and the existing deployment mechanism.

1. Stop further rollout steps and capture request IDs, health output and relevant redacted logs.
2. If the candidate fails readiness or critical smoke checks, route traffic back to the last known healthy image using the existing deployment procedure.
3. Verify `/health/ready`, Mongo connectivity, login, catalog, order read/write safety, and tenant boundaries before reopening traffic.
4. Do not roll back database ownership or financial data by restoring an old application image alone. App and schema/data compatibility must be reviewed together.
5. Production database rollback or restore requires a separately approved backup/restore plan and must not use the local-only synthetic migration rollback CLI.
6. Preserve evidence and update the incident/upgrade tracker with outcome and follow-up.
