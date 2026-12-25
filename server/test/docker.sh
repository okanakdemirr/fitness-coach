#!/usr/bin/env bash
# Follows the README from an empty folder: start, first user, sign-in, update. Needs only Docker, git and curl.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
dir=$(mktemp -d)
export COMPOSE_PROJECT_NAME=coach-setup-test HOST_PORT="${HOST_PORT:-18095}"
url="http://127.0.0.1:$HOST_PORT"
finish() {
  code=$?
  [ $code = 0 ] || docker compose logs || true
  docker compose down --rmi local || true
  cd / && rm -rf "$dir"
  exit $code
}
cd "$repo"
# Tracked and new files as they are now, without local data, settings or node_modules
git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - | tar -xf - -C "$dir"
cd "$dir"
trap finish EXIT

mkdir data
sed 's|^PUBLIC_URL=.*|PUBLIC_URL=https://coach.example|; s|^TIMEZONE=.*|TIMEZONE=Europe/Berlin|' settings.conf.example > settings.conf
healthy() { for _ in $(seq 30); do curl -fsS "$url/health" 2>/dev/null && return; sleep 1; done; return 1; }
login() { curl -fsS "$url/api/login" -H 'content-type: application/json' -H 'origin: https://okanakdemirr.github.io' -d "{\"username\":\"ana\",\"password\":\"$password\"}" -D "$dir/headers"; }
push_key() { curl -fsS "$url/api/push/key" -H "authorization: Bearer $token"; }

docker compose up -d --build
healthy
password=$(docker compose exec -T coach coach add-user ana | sed -n 's/^password: //p')
token=$(login | sed 's/.*"token":"\([^"]*\)".*/\1/')
grep -qi '^access-control-allow-origin: https://okanakdemirr.github.io' "$dir/headers"
key=$(push_key)
[[ "$key" == *'"key":"B'* ]]
curl -fsS "$url/.well-known/oauth-authorization-server" | grep -q '"issuer":"https://coach.example/"'
docker compose exec -T coach coach reset-link | grep -q '^https://coach.example/reset?token='
[ "$(docker compose exec -T coach node -p "new (require('node:sqlite').DatabaseSync)(process.env.DB_FILE).prepare('SELECT timezone FROM users').get().timezone")" = Europe/Berlin ]

# The server does not run as root, and an address behind the proxy has its own sign-in limit
uid=$(docker compose exec -T coach sh -c 'for p in /proc/[0-9]*; do tr "\0" " " < $p/cmdline | grep -q "^node /app/src/index.js" && stat -c %u $p; done; true')
[ "$uid" -gt 0 ]
for i in $(seq 11); do code=$(curl -s -o /dev/null -w '%{http_code}' "$url/api/login" -H 'x-forwarded-for: 203.0.113.1' -H 'content-type: application/json' -d "{\"username\":\"nobody$i\",\"password\":\"x\"}"); done
[ "$code" = 429 ]
login > /dev/null

# An update replaces the container; the account, the sign-in and the notification key stay
docker compose down
docker compose up -d --build
healthy
[ "$(push_key)" = "$key" ]
ls data data/backups
ls data/backups | grep -q '^fitcoach-.*\.db$'
echo "Docker setup works"
