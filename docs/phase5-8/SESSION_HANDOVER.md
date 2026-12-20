# Handover · backend working tree

**20 December 2026** · Base commit bc0020c · No commit, push, migration against a real database or deployment.

The implementation extends the current Express, TypeScript and MongoDB backend. The Admin and mobile clients remain unchanged. Work was performed alongside pre-existing local changes. Preserve those changes and the two unrelated local backup-file deletions separately during any future review. New untracked source files must be included in a future source review.

## Verification

Production TypeScript compilation and no-emit type checking succeeded. All 69 Node tests passed on the final run, with 0 failed, skipped, cancelled or pending. The 20 new tests are in test/business-workflows.test.mjs. Git whitespace checks for tracked code changes passed with line-ending warnings. See [journeys](END_TO_END_TEST_REPORT.md) for what remains unverified.

## First implementation actions

1. **Access control and ownership.** Trace every existing privileged handler in src/routes/admin.ts, tenants.ts and portal.ts against the new grants in src/lib/operations.ts. Add a deny-by-default test for each operation with a role that has just lost access. Verify mobile sessions and sockets. Introduce explicit store and vendor assignment on catalog imports before offering them to vendor staff.
2. **Data and fulfilment.** Review SKU ownership and payment retention on a controlled copy. Implement variant and batch inventory along with substitutions, measured quantities and partial cancellations. Carry calculation and adjustment references through every service booking.
3. **Marketing.** Connect a scoped promotion simulator to one consistent priority and funding policy. Test a real synthetic restaurant order with a linked reward item through completion, cancellation and refund. Complete the remaining homepage components and notification delivery checks.
4. **Finance.** Agree on commission bases, cash offsets and refunds after settlement. Cover transfers, credits, refund failures, payout timeouts and gateway events across complete synthetic journeys. Commission rules and test adapters must not authorize a transfer. Obtain separate provider sandbox evidence before any activation.
5. **Applications.** Use [Admin API mapping](ADMIN_API_MAPPING.md) for authenticated integrations. Test with synthetic data and capture the six target browser sizes. Validate Customer, Vendor and Partner clients independently.

The master tracker records 45 modules. Every phase is partial. No external provider, browser, installed mobile app or AWS release has been certified.
