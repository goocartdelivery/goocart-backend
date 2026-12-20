# Automation and recovery

The long-running Express server starts the new loop after database connection in src/index.ts. The serverless test harness skips startup. Tests invoke selected handlers directly. No cron registration, messaging or money movement was scheduled outside this local code.

| Handler | Work | Safety and remaining checks |
|---|---|---|
| processTerms | Renewal, grace and expiry reminders, past-due subscription status and expired documents. | Unique reminders per reference, kind and due date. Compare original term before updating. GOOCART_REMINDER_DAYS controls the horizon. Reminders are stored only. |
| reconcileRewards | Resolve held campaign units for delivered or cancelled Food orders. | Conditional claim in transaction. Release budget only once. Add monitoring for orphaned orders. |
| expireCredits | Expire positive balances due for expiry and write offset entries. | Per-credit transaction with recheck. Review batch throughput and retry behavior. |
| reconcilePayments | Flag recorded captures without checkout, delayed refunds and review states. | Deduplicated references. Does not contact a provider. |
| reconcileAccounts | Compare up to 100 order balances with holds, online verification and COD and refund journal rows per iteration. | Read in a transaction. Queue discrepancies without amending money. Cursor is in memory and resets on restart. |
| processTestPayouts | Explicit synthetic submission and lookup in tests only. | No production worker or real transfer. An uncertain result is never a reason to send a new payment. |

The first five handlers are invoked every minute while the database is ready. Existing acceptance, inventory, delivery and campaign workers remain. Branch reopening uses the request clock and needs no scheduled write. Multi-instance load, overlap, retries and alert routing remain deployment checks.
