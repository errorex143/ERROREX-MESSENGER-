# ERROREX — Self-Hosted Private Calculator & Encrypted Messenger

ERROREX is a self-hosted web application pairing a working luxury calculator facade with a full real-time private messenger unlocked via an 8-digit secret PIN.

## Architecture

- **Frontend**: React 19, Vite, Tailwind CSS v4, TypeScript
- **Backend API**: Node.js + Express (`server.ts` / `src/server/routes.ts`)
- **Database**: Self-hosted PostgreSQL (`migrations/001_init.sql`)
- **Realtime**: Authenticated WebSocket server (`ws` on `/ws` in `src/server/realtime.ts`)
- **Media Storage**: Disk storage outside web root (`UPLOAD_DIR`, default `./data/uploads`), served only via authorized `/api/media/:id` endpoints with HTTP `Range` support
- **Security**: `scrypt` password & PIN hashing with timing-safe comparison, HTTP-only signed session cookies (`errorex_sid`), brute-force rate limiting, server-side role checks, and zero third-party BaaS dependencies

---

## Prerequisites on Your VPS

- **Node.js** 20+ (`node -v`)
- **PostgreSQL** 14+ (`psql --version`)
- **PM2** (optional, recommended for daemonizing): `npm install -g pm2`
- **Nginx / Caddy** (recommended for HTTPS TLS termination + WebSocket proxy)

---

## Step-by-Step Deployment

### 1. Install Dependencies & Configure Environment
```bash
npm install
cp .env.example .env
```
Edit `.env` and set:
- `DATABASE_URL` pointing to your local or managed PostgreSQL database
- `SESSION_SECRET` (`openssl rand -hex 32`)
- `APP_URL` (your public domain, e.g. `https://messenger.yourdomain.com`)
- `COOKIE_SECURE="true"` when serving over HTTPS

### 2. Create Database & Run SQL Migration
```bash
# Example PostgreSQL setup
sudo -u postgres psql -c "CREATE USER errorex_user WITH PASSWORD 'your_strong_password';"
sudo -u postgres psql -c "CREATE DATABASE errorex_db OWNER errorex_user;"

# Apply schema migration
npm run migrate
```

### 3. Create Initial Administrator Account
You have two options:
- **Option A (Web UI)**: Start the server, open the Calculator, tap `=` / Lock icon to open Auth, and complete **Initial Setup • Claim Server Admin** (available only while zero admin accounts exist).
- **Option B (CLI)**:
```bash
ADMIN_EMAIL="admin@yourdomain.com" ADMIN_PASSWORD="StrongPassword123" npm run setup-admin
```

### 4. Build & Run
```bash
npm run build
npm run start
```
Or with PM2:
```bash
npm run build
pm2 start ecosystem.config.cjs
pm2 save
```

### 5. Connect Complete Backup to Cloudflare (R2 + Optional Worker D1/R2)
Every database table (users, chats, messages, groups, friends, 24h statuses, settings) and every uploaded media file can be backed up, mirrored live, and restored via Cloudflare:
1. Create a private R2 bucket (and optionally deploy `/cloudflare` with D1 + R2 using `npx wrangler deploy`).
2. Add your Cloudflare credentials to `.env`:
   - Direct R2: `CF_ACCOUNT_ID`, `CF_R2_BUCKET`, `CF_R2_ACCESS_KEY_ID`, `CF_R2_SECRET_ACCESS_KEY`
   - Optional Cloudflare Worker (D1 + R2): `CF_WORKER_URL`, `CF_BACKUP_TOKEN`
3. Restart the server and open **Admin Console → Cloudflare Backup** to test connectivity, run one-click complete backups, enable scheduled backups, or restore from any Cloudflare snapshot.

### 6. Nginx Reverse Proxy Example (HTTP + WebSocket)
```nginx
server {
    listen 80;
    server_name messenger.yourdomain.com;

    client_max_body_size 30M;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```
