# Remaining external dependencies

- Customer, Vendor and Partner mobile repositories are outside this implementation scope; no app changes were made. Customer must supply selected branch context and resolver calls for authoritative branch checkout.
- Backend/Admin live deployment and production data were intentionally not accessed.
- Google/other geocoding provider is not integrated; Admin supplies GPS/pincode/polygon manually.
- Payment, refund, payout, SMS, email, push and map provider credentials/accounts are not used or verified.
- Banner draft scheduling/targeting/version restoration requires Backend API support and Customer app consumption.
- Multi-tenant test currently reveals cross-tenant vendor visibility; must be fixed before franchise activation.
- No manual browser automation was available in the authorized run; visual/accessibility/role tests remain open.
