#!/usr/bin/env bash
# One-shot setup for api.skyra.id → skyra-sync HTTP server (port 3001).
# Idempotent: safe to re-run if any step fails.

set -e

echo "==> [1/4] installing nginx + certbot..."
sudo apt-get update -y >/dev/null
sudo apt-get install -y nginx certbot python3-certbot-nginx >/dev/null

echo "==> [2/4] writing nginx config for api.skyra.id..."
sudo tee /etc/nginx/sites-available/api.skyra.id > /dev/null <<'NGINX'
server {
  listen 80;
  server_name api.skyra.id;

  location / {
    proxy_pass http://127.0.0.1:3001;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 60s;
  }
}
NGINX

sudo ln -sf /etc/nginx/sites-available/api.skyra.id /etc/nginx/sites-enabled/api.skyra.id
sudo nginx -t
sudo systemctl reload nginx

echo "==> [3/4] opening firewall ports 80 + 443..."
sudo ufw allow 80/tcp 2>/dev/null || true
sudo ufw allow 443/tcp 2>/dev/null || true

echo "==> [4/4] requesting SSL cert from Let's Encrypt..."
sudo certbot --nginx \
  -d api.skyra.id \
  --non-interactive --agree-tos \
  -m seinaaru@gmail.com \
  --redirect

echo
echo "✅ Done. Test from your laptop:"
echo "   curl https://api.skyra.id/health"
echo
echo "Expected response: {\"ok\":true,\"service\":\"skyra-sync-http\"}"
echo "(service responds only after you run: pm2 restart skyra-sync)"
