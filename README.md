# Goocart Server

Express + MongoDB API for the Goocart platform (admin, customer, vendor, and delivery partner clients).

## Prerequisites

- Node.js `>=20`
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

## Production

- Deploy via GitHub Actions (`.github/workflows/deploy.yml`) to the EC2 Docker container on port `3001`.
- The workflow checks out this repository to `/home/ubuntu/goocart-backend-deploy` and reads production settings from `/home/ubuntu/goocart-backend/docker.env`.
- The workflow starts and health-checks a candidate container on port `3002` before replacing the live container. It restores the previous container if the replacement fails its health check.

Set `ALLOWED_ORIGINS` to your admin web origin(s) in production when browsers call the API directly. The admin app normally proxies through Next.js, so CORS is optional for admin.

## Related repos

- `goocart-admin` — Next.js operations console
- `goocart-customer` — Customer Expo app
- `goocart-vendor` — Vendor Expo app
- `goocart-partner` — Delivery partner Expo app
