# Customer Backend Integration Handover

Customer repository was not modified in this Backend task.

Call `POST /api/v1/serviceability/resolve` after the customer selects or changes a delivery address. Send service plus coordinates and/or pincode. Use `data.available` to show coverage and `data.branch.branchId` to select the service branch. If no zone is configured or the address is outside coverage, the API returns `available: false`; do not substitute a hardcoded location.

Send the returned request ID with support diagnostics. Backend checkout enforcement is still incomplete, so this is not yet proof that a subsequent order is constrained to the same branch. Confirm the backend closes that gap before release.
