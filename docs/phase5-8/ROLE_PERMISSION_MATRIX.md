# Permission matrix

The new router resolves the session with existing middleware and checks server-side tenant and branch ownership inside the operation. The URL alone grants no authority.

| Role | Scope | Operations |
|---|---|---|
| Super Admin | Selected existing tenant and branch | All operations, including application decisions, document reviews, plan changes, staff grants, publication and financial writes. |
| Franchise Admin without an operations role | Own tenant | Non-super operations subject to business-state checks. No review or privileged financial writes. |
| Franchise Admin with an operations role | Own tenant | Only the grants on an active same-tenant role. |
| Branch Admin | Verified assigned branch | Explicit branch paths only, requiring an active role with the corresponding grants. |
| Customers, vendors, delivery partners and anonymous users | Existing client APIs | No operations access. Public homepage needs an available branch. |

Grant keys are franchise.read, franchise.edit, documents.read, documents.submit, stock.read, stock.adjust, stock.transfer, stock.approve, homepage.read, homepage.edit, schedule.edit, schedule.read and finance.read. Role assignment and edits revoke affected sessions. A revoked role cannot regain access through an unrecognized grant. Tenant-level transfers are unavailable to branch-only roles.

POST actions and document downloads append audit metadata in the transaction. The audit records fields and identifiers. Application and statement histories retain decisions. These controls apply to the operations router. Review pre-existing tenant, platform and delegated staff routes separately before granting broader access. Custom roles do not yet replace all built-in permission checks.
