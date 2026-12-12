# ERROREX Complete Backup Worker (Cloudflare D1 + R2)

This package deploys an authenticated Cloudflare Worker bound to **Cloudflare D1** (complete relational backup of all users, groups, messages, statuses, friend graphs, and settings) and a **private Cloudflare R2 bucket** (complete snapshots + all chat images, videos, voice notes, documents, profile photos, group avatars, and stickers).

## Setup Steps

1. Install Wrangler CLI inside `/cloudflare`:
   ```bash
   cd cloudflare
   npm install
   npx wrangler login
   ```
2. Create the private R2 bucket & D1 database:
   ```bash
   npx wrangler r2 bucket create errorex-complete-backups
   npx wrangler d1 create errorex-backup-db
   ```
3. Paste the returned `database_id` into `cloudflare/wrangler.toml`.
4. Apply the D1 schema:
   ```bash
   npx wrangler d1 execute errorex-backup-db --remote --file=./d1_schema.sql
   ```
5. Generate and store a strong backup auth secret (`openssl rand -hex 32`):
   ```bash
   npx wrangler secret put CF_BACKUP_TOKEN
   ```
6. Deploy the Worker:
   ```bash
   npx wrangler deploy
   ```
7. Copy the deployed Worker URL (`https://errorex-backup-worker.<subdomain>.workers.dev`) and the same `CF_BACKUP_TOKEN` (and/or direct R2 API keys) into your VPS `.env` file, then restart the ERROREX server.
