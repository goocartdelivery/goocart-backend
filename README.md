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

- Deploy via GitHub Actions (`.github/workflows/deploy.yml`) to EC2 at `/var/www/gocart-api`
- PM2 process name: `gocart-api` (see `ecosystem.config.cjs`)
- Point the host git remote at this repository (not the old monorepo)

Set `ALLOWED_ORIGINS` to your admin web origin(s) in production when browsers call the API directly. The admin app normally proxies through Next.js, so CORS is optional for admin.

## Related repos

- `goocart-admin` — Next.js operations console
- `goocart-customer` — Customer Expo app
- `goocart-vendor` — Vendor Expo app
- `goocart-partner` — Delivery partner Expo app
