# Partner app handoff

No Partner APK was built. Continue using the existing authenticated service-job paths.

## Parcel return

POST /api/v1/partner/service-jobs/:id/status with to and the required fields. An assigned courier can report DELIVERY_FAILED from IN_TRANSIT with a reason. A retry can move to IN_TRANSIT. A return can move to RETURNING and then RETURNED with the return code supplied by the owner. The return step is separate from pickup and delivery. The partner response suppresses all verification codes. Handle invalid codes and stale transitions by refreshing status. Do not store codes in logs or push payloads.

## Earnings and notifications

Keep a return in workload until completion. Do not display a payout amount for a failed or returned delivery unless the backend returns an approved amount. Pending COD deposits and earnings are different balances. Never mark a deposit paid by changing local state. The controlled payout adapter does not send partner payments.

Use the existing device registration and promotional preferences. Verify job status changes, GPS and background alerts independently on representative devices. Ride-specific incident handling and return-fee rules remain open.
