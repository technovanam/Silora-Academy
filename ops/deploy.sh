#!/usr/bin/env bash
# ============================================================================
# Deploy Silora Academy to our own server (siloraacademy.com)
# ============================================================================
#   bash ops/deploy.sh            backend + website
#   bash ops/deploy.sh api        backend only
#   bash ops/deploy.sh web        website only
#
# Needs: SSH key access to root@$SERVER, Node on this computer, and the local
# frontend/.env.local (Firebase web settings). Secrets never leave the server:
# the backend's .env, service-account.json and LiveKit keys stay in /srv/silora.
set -euo pipefail
SERVER=${SERVER:-root@157.66.191.72}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
WHAT=${1:-all}
stamp=$(date +%m%d-%H%M)

if [ "$WHAT" = all ] || [ "$WHAT" = api ]; then
  echo "== backend"
  (cd "$ROOT/backend" && tar czf - --exclude=node_modules --exclude=.env --exclude='service-account*.json' --exclude=uploads \
    portal scripts server.js mailer.js package.json package-lock.json) |
    ssh "$SERVER" "set -e; cd /srv/silora/api; cp -a portal /srv/silora/portal.bak-$stamp; tar xzf -;
      npm ci --omit=dev --no-audit --no-fund | tail -1; pm2 reload silora-api --update-env >/dev/null; sleep 5;
      curl -fsS 127.0.0.1:5000/api/portal/health; echo;
      ls -dt /srv/silora/portal.bak-* | tail -n +6 | xargs -r rm -rf"
fi

if [ "$WHAT" = all ] || [ "$WHAT" = web ]; then
  echo "== website"
  (cd "$ROOT/frontend" && rm -rf dist && npm run build)
  (cd "$ROOT/frontend/dist" && tar czf - .) |
    ssh "$SERVER" "set -e; rm -rf /srv/silora/web.new /srv/silora/web.old; mkdir /srv/silora/web.new; tar xzf - -C /srv/silora/web.new;
      cp -a /srv/silora/web /srv/silora/web.old; rsync -a --delete /srv/silora/web.new/ /srv/silora/web/; rm -rf /srv/silora/web.new"
  curl -fsS -o /dev/null -w "site: %{http_code}\n" https://siloraacademy.com/
fi
echo "DEPLOYED"
