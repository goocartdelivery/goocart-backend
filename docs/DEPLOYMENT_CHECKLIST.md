# Backend Deployment Checklist

This is an operator checklist only. No deployment was run for this task.

## Before a planned release

- Confirm the exact reviewed commit, clean expected diff, Node 22 runtime, and successful build/typecheck/full required tests.
- Confirm that no migration or seed/reset job will run as a side effect of the service rollout.
- Verify environment variable names and provider configuration through the AWS secret manager/host environment. Never paste secret values into logs or chat.
- Confirm Mongo backup/restore point, compatible schema/index changes, and a reviewed rollback path.
- Confirm health-check routes: `/health/live`, `/health/ready`, and legacy `/health`.
- Ensure logs redact query values and contain `x-request-id` for support correlation.
- Check that API and Admin/mobile clients remain compatible with deployed response contracts.

## During and after deployment

- Follow the existing GitHub Actions or EC2 operator process; do not run a database ownership migration as part of image rollout.
- Confirm candidate and production readiness using the deployed service's health endpoints.
- Review error rates, request IDs, Mongo readiness, worker status, Socket.IO, and tenant-scoped smoke flows.
- Keep the previous image available until smoke checks pass. If checks fail, use `ROLLBACK_PLAN.md`.
- Record commit, operator, time, health results and any outstanding blockers.
