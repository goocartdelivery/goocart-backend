# Backend Environment Setup

Use Node.js `>=22.12.0` as declared in `package.json`. Install dependencies with `npm ci`, create a private local environment file from `.env.example`, and fill values only from the approved secret source. Never commit `.env` or print its contents.

## Variable groups

Names only (values intentionally omitted):

- Core: `MONGODB_URI`, `MONGODB_DB`, `PORT`, `JWT_SECRET`, `ALLOWED_ORIGINS`.
- Admin role allowlists: `ADMIN_USER_EMAILS`, `VENDOR_USER_EMAILS`, `PARTNER_USER_EMAILS`.
- Email/SMS: `GMAIL_USER`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN`, `MSG91_AUTH_KEY`, `MSG91_WIDGET_ID`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`.
- Maps: `GOOGLE_PLACES_API_KEY`.
- Payments: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`.
- Firebase/push: `FIREBASE_SERVICE_ACCOUNT_KEY`.
- S3: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `AWS_BUCKET`.

Not every provider is required for every environment; consult each integration module and configure the provider in a sandbox first. Tests intentionally remove email credentials and must use synthetic data. `TEST_MONGODB_URI`, if used, must be a local replica-set URI; the harness chooses a unique `goocart_test_*` database and drops only that exact generated database on teardown.
