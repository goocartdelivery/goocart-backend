# Fresh365 Deployment Guide

Deploy only to staging first. Configure an active tenant, actual branch hub coordinates, `FRESH365` zone, capacity, slots and Razorpay test credentials. Run build, typecheck, isolated tests, signed webhook tests, concurrency tests and soak tests. Keep the feature disabled until approval. No production deployment, destructive migration or live-payment activation is authorized by this change.
