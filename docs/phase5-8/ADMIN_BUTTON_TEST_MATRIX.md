# Admin button verification matrix

All browser actions below are unverified. The test IDs refer to backend evidence only.

| Area | Controls to test | Expected persisted result | Related checks |
|---|---|---|---|
| Franchise | Save, resume, submit, reject, resubmit, approve, activate | Correct revision and required documents | T01 |
| Staff | Assign role and revoke | Earlier session denied | T11 |
| Subscription | Renew, pause, resume, record receipt | Snapshot and remaining balance | T15, T19 |
| Products | Preview, confirm and publish | No mutation for invalid rows and no duplicate import | T14 |
| Inventory | Adjust, request, approve, dispatch, receive and reconcile | Matching balances and reference history | T03, T17 |
| Banner | Save tiers and budget, view usage | Limits survive reload and track cancellations | T04, T09 |
| Homepage | Preview, submit, publish and withdraw | Only published compatible content is public | T05 |
| Campaigns | Preview audience, save draft | Opt-out honored without sending messages | T10 |
| Finance | Collect, deposit, approve, refund, review failure | No duplicate posting and no provider execution in QA | T06–08, T16, T20 |
| Credits | Issue, debit and reverse | Repeated reversals rejected | T12 |

Verify double clicks, expired sessions and repeated requests from a second tab for each money or stock action.
