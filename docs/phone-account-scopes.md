# Phone number scopes

Customer, Vendor, Delivery Partner, and internal staff records remain in the existing `users` collection. Phone uniqueness is now enforced per app scope:

- `CUSTOMER`: customer app
- `VENDOR`: vendor owners, managers, and staff
- `PARTNER`: delivery partners
- `PLATFORM`: admin and internal staff accounts

This permits the same phone number once in each app scope without creating separate physical MongoDB databases. Login requests that identify users by phone should include `app: "customer"`, `app: "vendor"`, or `app: "partner"`. Legacy phone login without `app` continues to work while the number belongs to only one account; if it belongs to more than one, the API asks the client to specify the app.

## Production rollout

Back up the database first. Build the updated image, then run the migration from that image before replacing the running API container. Deploying the new API before migrating the existing index can cause app-scoped lookups to miss legacy accounts. From the backend checkout on the EC2 host:

```sh
sudo docker build -t goocart-backend:latest .
sudo docker run --rm --env-file .env goocart-backend:latest npm run migrate:phone-scopes
sudo docker run --rm --env-file .env goocart-backend:latest npm run migrate:phone-scopes -- --apply
```

The first command reports counts and duplicate-scope conflicts without changing data. Review its output. The second backfills `phoneScope`, creates the compound unique index, and removes the old global unique `phone` index. It stops without changing data if duplicates already exist within one app scope. Deploy/restart the backend after the migration succeeds.

The migration never deletes or merges account records. It only updates the scope field and phone index.
