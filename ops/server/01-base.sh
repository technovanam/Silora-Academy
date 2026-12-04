#!/usr/bin/env bash
# Silora server – base setup (Ubuntu 24.04). Safe to run again.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

echo "== timezone, updates"
timedatectl set-timezone Asia/Kolkata
apt-get update -q
apt-get -y -q -o Dpkg::Options::=--force-confold upgrade
apt-get -y -q install ca-certificates curl gnupg ufw fail2ban unattended-upgrades jq git

echo "== automatic security updates"
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
systemctl enable --now unattended-upgrades

echo "== fail2ban (blocks repeated SSH login attempts)"
systemctl enable --now fail2ban

echo "== firewall"
ufw allow 22/tcp            # SSH
ufw allow 80/tcp            # HTTP (certificates, redirect)
ufw allow 443/tcp           # HTTPS website + API + LiveKit + TURN over TLS
ufw allow 443/udp           # HTTP/3
ufw allow 3478/udp          # TURN over UDP
ufw allow 7881/tcp          # LiveKit media over TCP
ufw allow 50000:60000/udp   # LiveKit media over UDP
ufw --force enable
ufw status verbose | head -20

echo "== Docker (official repository)"
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" >/etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get -y -q install docker-ce docker-ce-cli containerd.io docker-compose-plugin
fi
systemctl enable --now docker

echo "== Node.js 22 (NodeSource) + PM2"
if ! command -v node >/dev/null || ! node -v | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get -y -q install nodejs
fi
npm install -g pm2@latest >/dev/null
pm2 startup systemd -u root --hp /root >/dev/null

echo "== app user folders"
mkdir -p /srv/silora/{api,web,livekit,caddy}

echo "== versions"
docker --version; docker compose version; node -v; npm -v; pm2 -v
echo "BASE SETUP DONE"
