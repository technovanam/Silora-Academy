#!/usr/bin/env bash
# Silora server – LiveKit (meetings) + built-in TURN relay + Caddy (HTTPS for the
# website, the API, LiveKit and TURN-over-TLS, all on port 443).
# Usage: DOMAIN_APP=… DOMAIN_LIVE=… DOMAIN_TURN=… bash 02-livekit.sh
set -euo pipefail
: "${DOMAIN_APP:?}" "${DOMAIN_LIVE:?}" "${DOMAIN_TURN:?}"
# Each may list several names (space separated); the first TURN name is the one LiveKit hands out
list() { local out=""; for n in $1; do out="$out${out:+, }\"$n\""; done; echo "[$out]"; }
APPS=$(list "$DOMAIN_APP"); LIVES=$(list "$DOMAIN_LIVE"); TURNS=$(list "$DOMAIN_TURN"); TURN1=${DOMAIN_TURN%% *}
D=/srv/silora/livekit
mkdir -p "$D" /srv/silora/caddy/data /srv/silora/web
cd "$D"

# API key + secret: made once on the server, never leave it except to the backend's env
if [ ! -f keys.env ]; then
  echo "LIVEKIT_API_KEY=API$(openssl rand -hex 6)" > keys.env
  echo "LIVEKIT_API_SECRET=$(openssl rand -base64 36 | tr -d '/+=' | cut -c1-43)" >> keys.env
  chmod 600 keys.env
fi
. ./keys.env
WEBHOOK_URL="http://127.0.0.1:5000/api/portal/live/webhook"

cat > livekit.yaml <<EOF
port: 7880
bind_addresses: [""]
rtc:
  tcp_port: 7881
  port_range_start: 50000
  port_range_end: 60000
  use_external_ip: true
  enable_loopback_candidate: false
turn:
  enabled: true
  domain: ${TURN1}
  tls_port: 5349          # Caddy takes TLS on 443 and passes it here
  udp_port: 3478
  external_tls: true
keys:
  ${LIVEKIT_API_KEY}: ${LIVEKIT_API_SECRET}
webhook:
  api_key: ${LIVEKIT_API_KEY}
  urls:
    - ${WEBHOOK_URL}
room:
  empty_timeout: 300
  departure_timeout: 20
logging:
  level: info
EOF
chmod 600 livekit.yaml

cat > caddy.yaml <<EOF
logging:
  logs:
    default:
      level: INFO
storage:
  module: file_system
  root: /data
apps:
  tls:
    certificates:
      automate: $(list "$DOMAIN_APP $DOMAIN_LIVE $DOMAIN_TURN")
  layer4:
    servers:
      main:
        listen: [":443"]
        routes:
          - match: [{ tls: { sni: ${TURNS} } }]
            handle:
              - handler: tls
              - handler: proxy
                upstreams: [{ dial: ["127.0.0.1:5349"] }]
          - match: [{ tls: { sni: ${LIVES} } }]
            handle:
              - handler: tls
                connection_policies: [{ alpn: ["http/1.1"] }]
              - handler: proxy
                upstreams: [{ dial: ["127.0.0.1:7880"] }]
          - match: [{ tls: { sni: ${APPS} } }]
            handle:
              - handler: tls
                connection_policies: [{ alpn: ["http/1.1"] }]
              - handler: proxy
                upstreams: [{ dial: ["127.0.0.1:8080"] }]
  http:
    servers:
      redirect:
        listen: [":80"]
        automatic_https: { disable: true }
        routes:
          - handle:
              - handler: static_response
                status_code: 308
                headers: { Location: ["https://{http.request.host}{http.request.uri}"] }
      app:
        listen: ["127.0.0.1:8080"]
        automatic_https: { disable: true }
        routes:
          # API → the Node backend (PM2, port 5000); long timeouts for recording uploads
          - match: [{ path: ["/api/*"] }]
            handle:
              - handler: reverse_proxy
                upstreams: [{ dial: "127.0.0.1:5000" }]
                headers:
                  request:
                    set:
                      X-Forwarded-Proto: ["https"]
          # Built files: hashed assets are cached for a year, the rest always re-checked
          - match: [{ path: ["/assets/*"] }]
            handle:
              - handler: headers
                response: { set: { Cache-Control: ["public, max-age=31536000, immutable"] } }
              - handler: file_server
                root: /srv/web
          - handle:
              - handler: headers
                response:
                  set:
                    Cache-Control: ["no-cache"]
                    X-Content-Type-Options: ["nosniff"]
                    X-Frame-Options: ["SAMEORIGIN"]
                    Referrer-Policy: ["strict-origin-when-cross-origin"]
                    Service-Worker-Allowed: ["/"]
              - handler: rewrite
                uri: "{http.matchers.file.relative}"
              - handler: file_server
                root: /srv/web
            match:
              - file:
                  root: /srv/web
                  try_files: ["{http.request.uri.path}", "{http.request.uri.path}.html", "/app.html"]
EOF

cat > docker-compose.yml <<'EOF'
services:
  caddy:
    image: livekit/caddyl4
    command: run --config /etc/caddy.yaml --adapter yaml
    restart: unless-stopped
    network_mode: host
    volumes:
      - ./caddy.yaml:/etc/caddy.yaml:ro
      - /srv/silora/caddy/data:/data
      - /srv/silora/web:/srv/web:ro
  livekit:
    image: livekit/livekit-server:latest
    command: --config /etc/livekit.yaml
    restart: unless-stopped
    network_mode: host
    volumes:
      - ./livekit.yaml:/etc/livekit.yaml:ro
EOF

# A placeholder page until the portal is copied here
[ -f /srv/silora/web/app.html ] || echo '<!doctype html><title>Silora</title><p>Silora portal – being set up.</p>' > /srv/silora/web/app.html

docker compose pull -q
docker compose up -d --force-recreate
sleep 8
docker compose ps --format '{{.Name}}  {{.Status}}'
echo "LIVEKIT SETUP DONE"
