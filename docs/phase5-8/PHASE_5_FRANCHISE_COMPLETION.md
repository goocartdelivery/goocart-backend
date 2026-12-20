# Phase 5 · Franchise operations

**PARTIAL · Backend only · 20 December 2026**

A Super Admin can open a managed application against an existing pending tenant, collect franchise documents, require review and activate an eligible business. Subscription records retain the plan used at renewal. The older staff and administration routes still need a unified permission review.

Relative routes use `/api/v1/operations/:tenantId`. See [contracts](BACKEND_API_CONTRACTS.md) and [automated tests](END_TO_END_TEST_REPORT.md). Source paths are relative to the backend repository. For each entry, the new Admin screen integration and browser testing are pending. No button or mobile flow has been marked verified. See [Admin mapping](ADMIN_API_MAPPING.md), [button checks](ADMIN_BUTTON_TEST_MATRIX.md) and [external dependencies](EXTERNAL_DEPENDENCIES.md).

## P5.01 · Franchise onboarding

- **Existing** — Tenant records and plan assignment.
- **Backend work** — Revision-checked draft, agreement acceptance, transitions and required document and admin checks on activation.
- **Persistence** — FranchiseApplication, Tenant.managedOnboarding.
- **Integration** — /application. See `src/routes/franchise.ts`.
- **Automated coverage** — T01.
- **Open work** — Add duplicate business identity policy and signed agreements. Cover archival and reactivation.

## P5.02 · Franchise Admin APIs

- **Existing** — Franchise list and detail.
- **Backend work** — Read and resume a draft and inspect review history.
- **Persistence** — FranchiseApplication.history.
- **Integration** — /application. See `src/routes/franchise.ts`.
- **Automated coverage** — T01.
- **Open work** — Connect a Super Admin wizard, plan and document review, filters and timeline.

## P5.03 · Branch administration

- **Existing** — Zones, addresses and branch coverage.
- **Backend work** — Local service windows, overnight times, date closures and temporary pauses are checked at lookup and selected checkout paths.
- **Persistence** — Branch.schedule.
- **Integration** — /branches/:branchId/schedule. See `src/lib/branchSchedule.ts`.
- **Automated coverage** — T02.
- **Open work** — Capacity, closure reasons, bulk schedules, scoped legacy bookings and complete service coverage.

## P5.04 · Staff and permissions

- **Existing** — Built-in roles and sessions.
- **Backend work** — Operations grants, role editing, assignment and revocation of affected sessions.
- **Persistence** — Role, User.operationsRole, Session.
- **Integration** — /roles, /staff/:id/role. See `src/routes/franchise.ts`.
- **Automated coverage** — T11.
- **Open work** — Apply action-level controls across older routes. Add scoped staff lifecycle and delegated authority.

## P5.05 · Documents and KYC

- **Existing** — Partner identity fields.
- **Backend work** — Private franchise document versions, submission and review, audited download, expiry reminders.
- **Persistence** — FranchiseDocument, BusinessReminder.
- **Integration** — /documents. See `src/routes/franchise.ts`.
- **Automated coverage** — T01.
- **Open work** — Vendor, partner and staff workflows, scanning, file retention and access policy.

## P5.06 · Subscription plans

- **Existing** — Plans and limits.
- **Backend work** — Renewal with term snapshot, explicitly configured grace, optional internal invoice and manual receipts, suspension and cancellation.
- **Persistence** — SubscriptionTerm, Tenant.subscriptionHistory.
- **Integration** — /subscriptions. See `src/routes/franchise.ts`.
- **Automated coverage** — T15, T19.
- **Open work** — Verify invoicing requirements and payment source. Extend quotas, trial resumption and scheduled changes.

## P5.07 · Subscription automation

- **Existing** — Request-time eligibility.
- **Backend work** — Renewal, grace and expiry reminders and past-due transition. Temporary schedule closures elapse at read time.
- **Persistence** — BusinessReminder.
- **Integration** — /subscriptions. See `src/routes/franchise.ts`.
- **Automated coverage** — T01, T15, T19.
- **Open work** — External delivery, retry monitoring, worker leadership and injected failure tests.

## P5.08 · Acceptance tests

- **Existing** — Tenant isolation tests.
- **Backend work** — Added local lifecycle, denial, renewal and staff revocation checks.
- **Persistence** — Disposable fixtures.
- **Integration** — Operations. See `src/routes/franchise.ts`.
- **Automated coverage** — T01, T02, T11, T15, T19.
- **Open work** — Test the entire new and existing role matrix, worker restarts and plan limits.
