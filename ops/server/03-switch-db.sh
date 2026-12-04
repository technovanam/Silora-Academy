#!/usr/bin/env bash
# Silora – switch the portal's database to PostgreSQL and files to this server's disk.
# The API is stopped for a few minutes while the data is copied. If anything fails,
# the API is started again exactly as before (Firestore + Firebase Storage).
set -euo pipefail
cd /srv/silora/api
ENV=.env
DB_URL=$(cat /root/.pg-silora)
cp -a "$ENV" "/root/api-env.before-switch"

restore() {
  echo "!! Switch failed – starting the API again on Firestore as before"
  cp -a /root/api-env.before-switch "$ENV"
  pm2 restart silora-api --update-env >/dev/null
  exit 1
}
trap restore ERR

echo "== stopping the API (website pages keep working)"
pm2 stop silora-api >/dev/null

echo "== copying the database and files"
DATABASE_URL="$DB_URL" STORAGE_DIR=/srv/silora/storage node scripts/move-to-server.mjs --wipe 2>&1 | grep -vE "^\S+ collection "

echo "== new settings"
setenv() { if grep -q "^$1=" "$ENV"; then sed -i "s|^$1=.*|$1=$2|" "$ENV"; else echo "$1=$2" >> "$ENV"; fi; }
setenv DATABASE_URL "$DB_URL"
setenv STORAGE_DIR /srv/silora/storage
setenv ENABLE_JOBS true
setenv STORAGE_TOTAL_GB 130
setenv RECORDING_STORAGE_CAP_GB 100
setenv RECORDING_RETENTION_DAYS 30
setenv DB_FILES_CAP_GB 10
chmod 600 "$ENV"

echo "== starting the API on PostgreSQL"
pm2 restart silora-api --update-env >/dev/null
sleep 5
curl -fsS 127.0.0.1:5000/api/portal/health
echo
pm2 save >/dev/null
trap - ERR

# Nightly database copy on the server (02:30), last 14 kept
mkdir -p /srv/silora/backups && chmod 700 /srv/silora/backups
cat > /etc/cron.d/silora-db-backup <<'EOF'
30 2 * * * postgres pg_dump -Fc silora > /srv/silora/backups/silora-$(date +\%F).dump 2>/dev/null; find /srv/silora/backups -name 'silora-*.dump' -mtime +14 -delete
EOF
chown postgres /srv/silora/backups
echo "SWITCH DONE"
