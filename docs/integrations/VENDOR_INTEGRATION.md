# Vendor Backend Integration Handover

Vendor repository was not modified in this Backend task. Existing vendor routes, menu and settlement contracts remain source-compatible. Branch service rules are configured by franchise Admin and resolved by the Backend; vendor UI must not invent or overwrite a branch's authoritative zone.

Continue using authenticated vendor routes for menu, order and settlement operations. Request IDs are returned as `x-request-id`. Full tenant isolation, financial settlement reconciliation, and cross-client regression verification are not complete; see `BACKEND_IMPLEMENTATION_TRACKER.md`.
