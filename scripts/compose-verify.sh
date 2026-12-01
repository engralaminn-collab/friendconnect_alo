#!/bin/bash
# Real Docker Compose topology verification for FriendConnect.
#
# CI's `docker-verify.sh` proves the standalone image; this proves the
# production-shaped compose topology end to end on a Docker-capable host:
#   mysql 8.4 (healthcheck-gated) + redis 7 + app (Next.js) + socket (Socket.IO)
#
# It verifies: MySQL readiness before the app starts, schema applied by
# `prisma migrate deploy`, app startup and anonymous liveness, authenticated
# health detail (METRICS_TOKEN), socket health + Socket.IO HTTP probe, a real
# registration and login through the HTTP API, persistence of that user across
# an `app` container restart, and a full `compose down -v` teardown. The turn
# and caddy services are intentionally NOT started here: coturn has its own
# runtime job (coturn-livekit-runtime) and Caddy is a static reverse proxy.
#
# The throwaway `.env` used here never leaves the host it runs on and is
# removed/restored on exit. No production values are used, and no production
# host or database is contacted.
#
# Usage:  bash scripts/compose-verify.sh
# Requires: docker with the compose v2 plugin, node/npm + `npm ci` already run
#           (the migration step executes from the repository).
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT" || exit 1

export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-fcverify}"
COMPOSE=(docker compose)
ENV_FILE="$REPO_ROOT/.env"
BACKUP_FILE="$REPO_ROOT/.env.fc-verify-backup"
HAD_ENV=0

failures=0
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; failures=$((failures + 1)); }

cleanup() {
  echo "--- teardown: docker compose down -v ---"
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1
  rm -f "$REPO_ROOT/.env.fc-verify-runtime"
  if [ "$HAD_ENV" = "1" ]; then
    mv "$BACKUP_FILE" "$ENV_FILE"
    echo "--- restored pre-existing .env ---"
  else
    rm -f "$ENV_FILE"
    echo "--- removed throwaway .env ---"
  fi
}
trap cleanup EXIT

echo "=== 0. Docker daemon & compose v2 ==="
if ! docker info >/dev/null 2>&1; then
  echo "FAIL: no Docker daemon available."
  exit 1
fi
if ! "${COMPOSE[@]}" version >/dev/null 2>&1; then
  echo "FAIL: docker compose v2 plugin not available."
  exit 1
fi
pass "docker daemon reachable, compose v2 available"

echo
echo "=== 1. Prepare a throwaway environment ==="
if [ -f "$ENV_FILE" ]; then
  HAD_ENV=1
  cp "$ENV_FILE" "$BACKUP_FILE"
  echo "  existing .env found and backed up to .env.fc-verify-backup"
fi
cat > "$ENV_FILE" <<'EOF'
# Throwaway values for the compose verification run only. Not secrets.
MYSQL_PASSWORD=fc-verify-mysql-pass-0123456789
MYSQL_ROOT_PASSWORD=fc-verify-root-pass-0123456789
DATABASE_URL=mysql://friendconnect:fc-verify-mysql-pass-0123456789@mysql:3306/friendconnect
NEXTAUTH_SECRET=fc-verify-nextauth-secret-0123456789abcdef0123456789abcdef
NEXTAUTH_URL=http://127.0.0.1:3000
APP_ORIGIN=http://127.0.0.1:3000
METRICS_TOKEN=fc-verify-metrics-token-0123456789abcdef
TURN_USERNAME=friendconnect
TURN_PASSWORD=fc-verify-turn-pass-0123456789
TURN_SERVERS=turn:127.0.0.1:3478
TURN_REALM=friendconnect
# coturn is not started by this verification, but `docker compose` interpolates
# every service at build/up time, so the placeholder must be present.
TURN_EXTERNAL_IP=127.0.0.1
TRUST_PROXY=true
EOF
pass "throwaway .env written (backup preserved if one existed)"

echo
echo "=== 2. Build the application image from the repository Dockerfile ==="
if "${COMPOSE[@]}" build app socket >/tmp/compose-build.log 2>&1; then
  pass "docker compose build app socket succeeded"
else
  fail "docker compose build failed; see /tmp/compose-build.log tail"
  tail -40 /tmp/compose-build.log
  exit 1
fi

echo
echo "=== 3. Start mysql + redis and wait for readiness ==="
"${COMPOSE[@]}" up -d mysql redis >/dev/null 2>&1
mysql_id="$("${COMPOSE[@]}" ps -q mysql)"
ready=0
for _ in $(seq 1 90); do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$mysql_id" 2>/dev/null || echo missing)"
  if [ "$status" = "healthy" ]; then ready=1; break; fi
  sleep 2
done
if [ "$ready" = "1" ]; then
  pass "mysql 8.4 reports healthy before the application starts"
else
  fail "mysql did not become healthy (status: ${status:-unknown})"
  "${COMPOSE[@]}" logs mysql | tail -40
  exit 1
fi
redis_id="$("${COMPOSE[@]}" ps -q redis)"
ready=0
for _ in $(seq 1 30); do
  status="$(docker inspect -f '{{.State.Health.Status}}' "$redis_id" 2>/dev/null || echo missing)"
  if [ "$status" = "healthy" ]; then ready=1; break; fi
  sleep 2
done
if [ "$ready" = "1" ]; then
  pass "redis 7 reports healthy"
else
  fail "redis did not become healthy (status: ${status:-unknown})"
fi

echo
echo "=== 4. Apply the real migration history to the empty MySQL database ==="
# NB: per-command env, NOT `export`. Compose gives the shell environment
# precedence over the .env file in ${DATABASE_URL:?} interpolation, so exporting
# the loopback URL here would silently leak 127.0.0.1:3306 into the app container,
# which then cannot reach MySQL (real failure observed in CI run 46586176174:
# "Can't reach database server at `127.0.0.1:3306`").
if env DATABASE_URL="mysql://friendconnect:fc-verify-mysql-pass-0123456789@127.0.0.1:3306/friendconnect" NEXTAUTH_SECRET="fc-verify-nextauth-secret-0123456789abcdef0123456789abcdef" \
  npx prisma migrate deploy --schema prisma/schema.mysql.prisma >/tmp/compose-migrate.log 2>&1; then
  pass "prisma migrate deploy applied the migration history to MySQL"
else
  fail "prisma migrate deploy failed; see tail"
  tail -30 /tmp/compose-migrate.log
  exit 1
fi

echo
echo "=== 5. Start app + socket and wait for health ==="
"${COMPOSE[@]}" up -d app socket >/dev/null 2>&1

app_ready=0
for _ in $(seq 1 90); do
  if curl -fsS "http://127.0.0.1:3000/api/health" >/dev/null 2>&1; then app_ready=1; break; fi
  sleep 2
done
if [ "$app_ready" = "1" ]; then
  pass "application answers /api/health on 127.0.0.1:3000"
else
  fail "application did not become healthy"
  "${COMPOSE[@]}" logs app | tail -60
  exit 1
fi

socket_ready=0
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:3003/health" >/dev/null 2>&1; then socket_ready=1; break; fi
  sleep 2
done
if [ "$socket_ready" = "1" ]; then
  pass "socket server answers /health on 127.0.0.1:3003"
else
  fail "socket server did not become healthy"
  "${COMPOSE[@]}" logs socket | tail -60
fi

echo
echo "=== 6. Anonymous vs authenticated health detail ==="
ANON="$(curl -sS "http://127.0.0.1:3000/api/health" 2>/dev/null || echo '{}')"
echo "  anonymous /api/health -> $ANON"
if printf '%s' "$ANON" | grep -q '"database"'; then
  fail "anonymous health response leaks the internal checks map"
else
  pass "anonymous health response carries liveness only"
fi
DETAILED="$(curl -sS -H "Authorization: Bearer fc-verify-metrics-token-0123456789abcdef" "http://127.0.0.1:3000/api/health" 2>/dev/null || echo '{}')"
echo "  bearer /api/health  -> $DETAILED"
if printf '%s' "$DETAILED" | grep -q '"database":"ok"'; then
  pass "bearer health reports database ok"
else
  fail "bearer health does not report database ok"
fi
if printf '%s' "$DETAILED" | grep -q '"realtime":"ok"'; then
  pass "bearer health reports realtime ok (app reaches socket over the compose network)"
else
  fail "bearer health does not report realtime ok"
fi

echo
echo "=== 7. Socket.IO HTTP probe ==="
code="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:3003/socket.io/?EIO=4&transport=polling" || true)"
echo "  GET /socket.io polling -> HTTP $code"
if [ "$code" != "000" ] && [ -n "$code" ]; then
  pass "socket.io HTTP endpoint responds (HTTP $code — authenticated upgrade required)"
else
  fail "socket.io HTTP endpoint did not respond"
fi

echo
echo "=== 8. Real registration + login through the compose stack ==="
STAMP="$(date +%s)"
REG_CODE="$(curl -sS -o /tmp/compose-register.json -w '%{http_code}' -X POST "http://127.0.0.1:3000/api/auth/register" \
  -H 'content-type: application/json' \
  -d "{\"name\":\"Compose Verify\",\"username\":\"composeverify${STAMP}\",\"email\":\"composeverify${STAMP}@verify.invalid\",\"password\":\"ValidPassw0rd!\"}" || true)"
if [ "$REG_CODE" = "201" ]; then
  pass "registration writes to MySQL (HTTP 201)"
else
  fail "registration failed (HTTP ${REG_CODE:-none})"
  head -5 /tmp/compose-register.json
fi
LOGIN_CODE="$(curl -sS -c /tmp/compose-cookies.txt -o /tmp/compose-login.json -w '%{http_code}' -X POST "http://127.0.0.1:3000/api/auth/login" \
  -H 'content-type: application/json' \
  -d "{\"login\":\"composeverify${STAMP}\",\"password\":\"ValidPassw0rd!\"}" || true)"
if [ "$LOGIN_CODE" = "200" ] || [ "$LOGIN_CODE" = "302" ]; then
  pass "login succeeds for the freshly registered user (HTTP $LOGIN_CODE)"
else
  fail "login failed after registration (HTTP ${LOGIN_CODE:-none})"
  head -5 /tmp/compose-login.json
fi

echo
echo "=== 9. Restart the app container; data must persist in MySQL ==="
"${COMPOSE[@]}" restart app >/dev/null 2>&1
back=0
for _ in $(seq 1 90); do
  if curl -fsS "http://127.0.0.1:3000/api/health" >/dev/null 2>&1; then back=1; break; fi
  sleep 2
done
if [ "$back" = "1" ]; then
  pass "application is healthy again after restart"
else
  fail "application did not come back after restart"
fi
LOGIN2_CODE="$(curl -sS -c /tmp/compose-cookies2.txt -o /tmp/compose-login2.json -w '%{http_code}' -X POST "http://127.0.0.1:3000/api/auth/login" \
  -H 'content-type: application/json' \
  -d "{\"login\":\"composeverify${STAMP}\",\"password\":\"ValidPassw0rd!\"}" || true)"
if [ "$LOGIN2_CODE" = "200" ] || [ "$LOGIN2_CODE" = "302" ]; then
  pass "user persists in MySQL across an app restart (login HTTP $LOGIN2_CODE)"
else
  fail "user does NOT persist across restart (HTTP ${LOGIN2_CODE:-none}) — MySQL persistence is broken"
fi

echo
echo "=== 10. Service status snapshot ==="
"${COMPOSE[@]}" ps

echo
if [ "$failures" -ne 0 ]; then
  echo "COMPOSE VERIFICATION FAILED: $failures check(s) failed."
  exit 1
fi
echo "COMPOSE VERIFICATION PASSED: mysql healthy -> migrate deploy -> app/socket healthy -> anonymous/auth health -> registration -> login -> restart persistence."
