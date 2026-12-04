# Silora Academy – hosting on our own server

Everything runs on one VPS (HostMe, Ubuntu 24.04, `157.66.191.72`).
Firebase is used **only** for sign-in (Auth) and push notifications (FCM).

| Part | Where |
|---|---|
| Website + portal (built React app) | Caddy serves `/srv/silora/web` on https://siloraacademy.com |
| Portal API (Node, PM2 `silora-api`, port 5000) | `/srv/silora/api` – settings in `/srv/silora/api/.env` (not in git) |
| Database | PostgreSQL 16, database `silora` (`backend/portal/pgstore.js`) |
| Files (recordings, videos, backups) | `/srv/silora/storage` (`backend/portal/diskstore.js`) |
| Live classes | LiveKit in Docker (`/srv/silora/livekit`), https://live.siloraacademy.com, TURN relay on 443 via turn.siloraacademy.com |
| Scheduled jobs | inside the API (`ENABLE_JOBS=true`) |
| Database backup | nightly `pg_dump` at 02:30 to `/srv/silora/backups` (14 kept) |
| Recording repair | FFmpeg, right after each class (adds length + index so videos can be skipped through) |

## Deploy

```bash
bash ops/deploy.sh        # backend + website
bash ops/deploy.sh api    # backend only
bash ops/deploy.sh web    # website only
```

## Server setup (already done – for a new server)

1. `server/01-base.sh` – updates, firewall, fail2ban, Docker, Node 22, PM2
2. `server/02-livekit.sh` – LiveKit + TURN + Caddy (HTTPS for site, API, LiveKit, TURN)
   `DOMAIN_APP="siloraacademy.com www.siloraacademy.com" DOMAIN_LIVE=live.siloraacademy.com DOMAIN_TURN=turn.siloraacademy.com bash 02-livekit.sh`
3. PostgreSQL + FFmpeg: `apt install postgresql ffmpeg`, create the `silora` role/database
4. `server/03-switch-db.sh` – one-time copy from Firestore/Firebase Storage (`backend/scripts/move-to-server.mjs`) and switch the API to PostgreSQL + disk

DNS (Hostinger): `A @`, `CNAME www → siloraacademy.com`, `A live`, `A turn` → the server IP. Email records (MX, SPF, DKIM, DMARC) stay on Hostinger.
