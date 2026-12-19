# Goocart Server

Express + MongoDB API for the Goocart platform (admin, customer, vendor, and delivery partner clients).

## Prerequisites

- Node.js `>=22.12.0`
- MongoDB (Atlas or local)
- Copy `.env.example` → `.env` and fill in credentials

## Setup

```bash
npm ci
cp .env.example .env
# edit .env
npm run dev
```

API listens on `PORT` (default `3001`). Health check: `GET /health`.

## Scripts

| Command | Purpose |
|---------|---------|
| `npm run dev` | Watch mode (`tsx`) |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run compiled server |
| `npm test` | Build + unit tests |
| `npm run seed` | Seed catalog data |

### Integration test database

`npm test` uses an in-memory MongoDB replica set by default. The first run may download a large MongoDB binary. To use an already installed **local** replica set, set `TEST_MONGODB_URI` to a loopback URL before running the suite. The harness rejects non-loopback hosts and creates a uniquely named `goocart_test_*` database for that process. It does not drop databases automatically; use a disposable local test instance and remove old test databases there when appropriate.

## Production

- Deploy via GitHub Actions (`.github/workflows/deploy.yml`) to EC2. The workflow health-checks a candidate Docker container before replacing the live one and restores the previous container if the replacement fails.
- EC2 checkout: `/home/ubuntu/goocart-backend-deploy`; production env file: `/home/ubuntu/goocart-backend-deploy/.env`.
- GitHub Actions requires the `EC2_SSH_KEY` secret. `EC2_HOST` and `EC2_USER` are optional; defaults are `15.252.219.214` and `ubuntu`.
- The backend container binds to `127.0.0.1:3001`; Nginx should terminate HTTPS for `api.goocartindia.com` and proxy to that local port.

Set `ALLOWED_ORIGINS` to your admin web origin(s) in production when browsers call the API directly. The admin app normally proxies through Next.js, so CORS is optional for admin.

## Related repos

- `goocart-admin` — Next.js operations console
- `goocart-customer` — Customer Expo app
- `goocart-vendor` — Vendor Expo app
- `goocart-partner` — Delivery partner Expo app
