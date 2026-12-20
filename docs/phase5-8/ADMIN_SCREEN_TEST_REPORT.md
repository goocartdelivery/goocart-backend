# Admin screen test record

**NOT_STARTED for these backend changes.** This pass did not change or run an Admin build. No browser screenshots were captured. The backend tests use HTTP requests against an isolated Express server and do not verify any screen.

Required viewports remain 1440 × 900, 1366 × 768, 1024 × 768, 768 × 1024, 390 × 844 and 320 × 680. Use synthetic tenants, one unassigned user and a restricted branch administrator. Inspect loading, validation, no-data and conflict states, keyboard reachability, text clipping and horizontal scrolling. Reload after writes and confirm that a second session sees the saved state. Run Admin type checking, lint, production build, components, authenticated API integration and browser tests against that controlled environment.
