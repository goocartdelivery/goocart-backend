# Admin button/action test matrix

| Action | Expected behavior | Verification |
|---|---|---|
| Create branch | Creates branch with validated zone configuration | NOT RUN in browser; Backend API tests exist for checkout, not full Admin create form |
| Save branch | Sends only configured zone values; shows API error/success | NOT RUN in browser |
| Add/remove polygon point | Updates draft geometry | NOT RUN in browser |
| Check serviceability | Calls resolver and shows selected branch/result | NOT RUN in browser |
| Drag banner | Reorders and persists banner sort order using existing API | NOT RUN in browser |
| Preview banner | Opens client-side preview dialog | NOT RUN in browser |
| Other Admin controls | Create/edit/delete/approve/reassign/payout/campaign actions | NOT RUN as a complete matrix |
| Role-aware navigation | Shows permitted navigation and filters invalid URL page values | Source/typecheck/lint verified; browser behavior NOT RUN |
| Mobile navigation | Opens/closes responsive drawer and follows active route | Browser behavior NOT RUN |
| Browser history | URL page state follows navigation, refresh and back/forward | Source/typecheck/lint verified; browser behavior NOT RUN |

No production action was triggered. A full action matrix remains open under A25.
