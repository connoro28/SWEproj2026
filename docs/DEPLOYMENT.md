# Shared deployment

This repository includes a provider-neutral Docker Compose deployment for one shared server. It runs one Express application, PostgreSQL, and Caddy as an HTTPS reverse proxy. PostgreSQL data and private photo files use separate persistent Docker volumes. The app and database are not published directly to the internet; only ports 80 and 443 are exposed by Caddy.

The photo volume is persistent storage on the same server. It supports one app instance, which is sufficient for a class/team deployment. It is not replicated object storage. If the app needs multiple replicas or storage that survives loss of the server, add an object-storage adapter and an off-server backup destination before scaling.

## Requirements

- A Linux server with Docker Engine and the Docker Compose plugin.
- A DNS name whose A/AAAA records point to that server.
- Inbound TCP ports 80 and 443 available for Caddy to obtain and renew HTTPS certificates.
- Enough server disk for the database, private photos, and backups.

No hosting provider is required by the configuration. The team must provision the server, DNS name, firewall rules, and off-server backups.

## First deployment

From the repository root on the server:

1. Create the deployment environment file and set its domain and database secret:

   ```sh
   cp deploy/production.env.example deploy/production.env
   openssl rand -hex 32
   ```

   Put the generated hexadecimal value in `POSTGRES_PASSWORD`, and set `APP_DOMAIN` to the DNS name only, without `https://`. `deploy/production.env` is ignored by Git; keep it private.

2. Build the application image and start PostgreSQL:

   ```sh
   docker compose --env-file deploy/production.env -f compose.production.yaml build app
   docker compose --env-file deploy/production.env -f compose.production.yaml up -d --wait db
   ```

3. Apply database migrations once, before starting the web app:

   ```sh
   docker compose --env-file deploy/production.env -f compose.production.yaml run --rm app npm run db:migrate
   ```

   The app does not run migrations automatically at startup.

4. Start the app and HTTPS proxy:

   ```sh
   docker compose --env-file deploy/production.env -f compose.production.yaml up -d --wait
   docker compose --env-file deploy/production.env -f compose.production.yaml ps
   ```

   Once DNS has propagated and Caddy has obtained a certificate, open `https://<APP_DOMAIN>/`. The API health check is at `/api/health`.

5. Create an account in the app, then promote the account that should administer reports:

   ```sh
   docker compose --env-file deploy/production.env -f compose.production.yaml exec app npm run admin -- your-account@example.com
   ```

## Updating the deployment

After updating the source on the server, build the new app image, apply pending migrations, then recreate the services:

```sh
docker compose --env-file deploy/production.env -f compose.production.yaml build app
docker compose --env-file deploy/production.env -f compose.production.yaml run --rm app npm run db:migrate
docker compose --env-file deploy/production.env -f compose.production.yaml up -d --wait
```

Check service output with:

```sh
docker compose --env-file deploy/production.env -f compose.production.yaml logs --tail=100 app caddy
```

## Storage and operations

- `postgres_data` stores PostgreSQL files; `private_photos` stores uploaded WebP images. Recreating containers preserves both named volumes.
- `caddy_data` and `caddy_config` preserve HTTPS certificates and proxy state.
- Do not run `docker compose down --volumes` on a live deployment: it deletes the database, photos, and Caddy state.
- Named volumes are not backups. Back up the PostgreSQL database and photo volume to storage outside the server and periodically verify that a restore works.
- Keep at least one off-server copy of the production environment secret, stored securely. Do not add it to Git or paste it into project documentation.
- The database port and app port are not published on the server host. Keep the server firewall limited to the required web ports and remote administration access.

The portable deployment files are `Dockerfile`, `.dockerignore`, `compose.production.yaml`, `deploy/Caddyfile`, and `deploy/production.env.example`. This setup packages and configures the app; it does not provision a cloud account, server, DNS record, or backup destination for the team.
