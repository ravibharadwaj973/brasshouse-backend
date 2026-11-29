#!/usr/bin/env bash
set -euo pipefail

host=${1:-}
label='[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?'
if [[ $# -ne 1 || ${#host} -gt 253 || ! $host =~ ^($label\.)+[a-zA-Z]$label$ ]]; then
  printf 'Usage: bash scripts/setup-nginx.sh api.yourdomain.com\n' >&2
  exit 2
fi

if ! curl --fail --silent --show-error --max-time 15 --output /dev/null http://127.0.0.1:4000/api/products; then
  printf 'Start Brasshouse with PM2 and check the catalog on port 4000 first.\n' >&2
  exit 1
fi
if ! getent ahostsv4 "$host" >/dev/null; then
  printf 'The API hostname does not have a resolvable A record. Check DNS first.\n' >&2
  exit 1
fi

if ! command -v nginx >/dev/null || ! command -v certbot >/dev/null; then
  sudo apt-get update
  sudo apt-get install -y nginx certbot python3-certbot-nginx
fi

site=/etc/nginx/sites-available/brasshouse-backend
enabled=/etc/nginx/sites-enabled/brasshouse-backend
if sudo test -e "$enabled" || sudo test -L "$enabled"; then
  if [[ $(sudo readlink "$enabled") != "$site" ]]; then
    printf 'Existing Nginx site at %s points elsewhere. Review it first.\n' "$enabled" >&2
    exit 1
  fi
fi

if sudo test -e "$site"; then
  if ! sudo awk -v host="$host" '$1 == "server_name" { for (i = 2; i <= NF; i++) { sub(/;$/, "", $i); if ($i == host) found = 1 } } END { exit !found }' "$site"; then
    printf 'Existing Nginx site uses a different hostname. Review %s first.\n' "$site" >&2
    exit 1
  fi
else
  sudo tee "$site" >/dev/null <<EOF
limit_req_zone \$binary_remote_addr zone=brasshouse_login:10m rate=10r/m;

server {
    listen 80;
    server_name $host;

    client_max_body_size 42m;
    proxy_read_timeout 300s;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Brasshouse-Client-IP \$remote_addr;

    location = /api/admin/session {
        limit_req zone=brasshouse_login burst=5 nodelay;
        limit_req_status 429;
        proxy_pass http://127.0.0.1:4000;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:4000;
    }

    location / {
        return 404;
    }
}
EOF
fi

linked=false
if ! sudo test -L "$enabled"; then
  sudo ln -s "$site" "$enabled"
  linked=true
fi
if ! sudo nginx -t; then
  if "$linked"; then sudo unlink "$enabled"; fi
  exit 1
fi
sudo systemctl enable --now nginx
sudo systemctl reload nginx

if ! curl --fail --silent --max-time 10 --output /dev/null "https://$host/api/products"; then
  if ! curl --fail --silent --show-error --max-time 15 --output /dev/null "http://$host/api/products"; then
    printf 'Public HTTP check failed. Check DNS and the EC2 inbound rule for port 80.\n' >&2
    exit 1
  fi
  sudo certbot --nginx --redirect -d "$host"
fi

curl --fail --silent --show-error --max-time 15 --output /dev/null "https://$host/api/products"
printf 'Brasshouse HTTPS API is responding at https://%s/api/products\n' "$host"
