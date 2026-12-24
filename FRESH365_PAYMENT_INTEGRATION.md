# Fresh365 Payment Integration

Fresh365 reuses the existing Razorpay intent service with `scope=SERVICE` and an idempotency key tied to the subscription. Orders require configured credentials; activation verifies signature, amount, currency, provider order/payment and captured state. Live credentials and webhook staging approval remain external dependencies. No payment secret is returned or logged.
