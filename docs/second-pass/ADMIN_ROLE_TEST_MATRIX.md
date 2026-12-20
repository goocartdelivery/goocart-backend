# Admin role test matrix

| Role | Branch list/edit | Zone polygon | Banner reorder/preview | Expected authorization test |
|---|---|---|---|---|
| Super Admin | Intended full platform | Intended | Intended | NOT RUN |
| Franchise Admin | Own tenant only | Own tenant only | Existing API scope only | NOT RUN |
| Branch Admin | Assigned branch only | Assigned branch only | Existing API scope only | NOT RUN |
| Read-only/support | No mutation | No mutation | No mutation | NOT RUN |

Client-side sidebar hiding is not authorization. Existing Backend authorization must enforce tenant/branch scope. The tenant-isolation test failure is an active launch blocker.
