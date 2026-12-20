# External dependencies and boundaries

| Dependency | Required before enabling | Evidence in this report |
|---|---|---|
| MongoDB | Replica set transactions, index and retention review, monitored workers and tested backup recovery | Local disposable replica set only |
| Payment gateway | Separate sandbox configuration for each verification mode, signed callbacks, delayed delivery and reference matching | Controlled HTTP stubs and signed local events |
| Payout service | Approved provider account, scoped beneficiary references, idempotency contract, lookup after timeout, reversal and reconciliation | Test adapter only, no external calls |
| Identity documents | Agreed private storage, retention, deletion and access policy, file scanning and download restrictions | Versioned private MongoDB records for franchise documents |
| Push, SMS and email | Approved campaigns and provider test environment with consent, throttling and delivery receipts | Local selection and opt-out checks |
| Maps and routing | Test address accuracy, route distance, active branch coverage and device access | Existing branch coverage and schedule tests |
| Finance operations | Approved terms, currency policy, tax treatment, COD shortage policy and settlement adjustments | Explicit synthetic terms only |

External credentials are not included. Keep gateway, webhook and provider secrets on the server. Do not enable QA flags in deployed environments.
