# Partner location and handoff codes

## Going online with GPS

The Partner app should request a fresh device fix before showing the partner as online:

1. Request foreground location permission and confirm the device's location setting is enabled.
2. Send the location to `POST /api/v1/partner/location` with the partner's bearer token:

   ```json
   { "latitude": 17.11702, "longitude": 81.29542, "accuracy": 12, "capturedAt": 1797142800000 }
   ```

   `capturedAt` is the device fix time in Unix milliseconds. It is optional for older app builds; new builds should send it. Fixes older than 60 seconds, more than 10 seconds in the future, or accuracy worse than 250 meters are rejected.
3. Only after location succeeds, call `POST /api/v1/partner/online` with `{ "value": true }`. The backend requires a saved fix no older than 90 seconds.
4. Check `GET /api/v1/partner/status`; `gpsReady` indicates whether the last fix is still eligible. Send periodic fixes while online, more often during an active delivery, and stop when offline.

The Partner app must keep location permissions and GPS errors visible to the user. If GPS is denied, disabled, or stale, keep the online switch off and show a retry action. Android active-delivery tracking should use a location foreground service so it continues with the screen locked.

## Pickup and drop verification

Food orders already require `code` on the partner status transition to `PICKED_UP` (vendor's pickup code) and `DELIVERED` (customer's delivery PIN).

Bike Taxi and Parcel use `POST /api/v1/partner/service-jobs/:id/status` with `{ "to": "...", "code": "####" }`:

- Parcel: `PICKED_UP` requires the sender's pickup code; `DELIVERED` requires the customer's drop code.
- Bike Taxi: `IN_PROGRESS` requires the passenger's start code; `COMPLETED` requires the passenger's end code.

Partner job responses include `requiredCodeStep` (`PICKUP`, `DELIVERY`, `START_RIDE`, or `END_RIDE`) but never return code values. Customer service-order responses contain the codes so the customer can show the right one at each handoff. Wrong codes leave the job status unchanged.
