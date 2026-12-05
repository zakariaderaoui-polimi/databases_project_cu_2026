#!/usr/bin/env bash
# npm run experiment:dump-history
#
# Who can restore a `mariadb-dump --dump-history` file, depending on secure_timestamp?
# The dump re-inserts history rows with `SET system_versioning_insert_history = 1`, which is subject to
# secure_timestamp exactly like `SET timestamp`. This starts one throw-away MariaDB 13.0.2 container per
# mode (not the project's database), restores the committed demo snapshot into each, as an ordinary user
# with ALL on the database and as root, and reports the outcome.
#
# Needs Docker only. Takes about half a minute; removes its containers on exit. Passwords are random per run.
# Exits non-zero if any outcome differs from the one documented in docs/mariadb-13-findings.md (D4, D5),
# so CI re-checks these findings on every push.
set -euo pipefail

IMAGE="${MARIADB_IMAGE:-mariadb:13.0.2}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SNAPSHOT="$ROOT_DIR/data/snapshot/demo.sql.gz"
MODES=(NO SUPER REPLICATION YES)
PREFIX="wtm-dump-history-$$"
random_pw() { head -c 18 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
ROOT_PW="$(random_pw)"
APP_PW="$(random_pw)"

cleanup() { for m in "${MODES[@]}"; do docker rm -f "$PREFIX-$m" >/dev/null 2>&1 || true; done; }
trap cleanup EXIT

[ -f "$SNAPSHOT" ] || { echo "missing $SNAPSHOT" >&2; exit 1; }

for m in "${MODES[@]}"; do
  MARIADB_ROOT_PASSWORD="$ROOT_PW" MARIADB_PASSWORD="$APP_PW" docker run -d --name "$PREFIX-$m" \
    -e MARIADB_ROOT_PASSWORD -e MARIADB_PASSWORD -e MARIADB_DATABASE=snap -e MARIADB_USER=app \
    "$IMAGE" --secure-timestamp="$m" >/dev/null
done
for m in "${MODES[@]}"; do
  until docker exec "$PREFIX-$m" healthcheck.sh --connect --innodb_initialized >/dev/null 2>&1; do sleep 1; done
done

# restore <container> <user> <password>: prints "ok, N row versions in page_mirror" or the server's error.
restore() {
  local c="$1" user="$2" pw="$3" out
  docker exec -e MYSQL_PWD="$ROOT_PW" "$c" mariadb -uroot -e 'DROP DATABASE IF EXISTS snap; CREATE DATABASE snap'
  if out=$(gunzip -c "$SNAPSHOT" | docker exec -i -e MYSQL_PWD="$pw" "$c" mariadb -u"$user" snap 2>&1); then
    echo "ok, $(docker exec -e MYSQL_PWD="$ROOT_PW" "$c" mariadb -uroot -N snap -e \
      'SELECT COUNT(*) FROM page_mirror FOR SYSTEM_TIME ALL') row versions in page_mirror"
  else
    local left
    left=$(docker exec -e MYSQL_PWD="$ROOT_PW" "$c" mariadb -uroot -N -e \
      "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'snap'")
    echo "FAILED: $(grep -o 'ERROR [0-9]*.*' <<<"$out" | head -1 | cut -c1-110) [$left table(s) left behind]"
  fi
}

# Documented outcome per mode/user: ok, or the server error code (D4) with tables left behind (D5).
declare -A EXPECTED=(
  [NO/app]=ok [NO/root]=ok
  [SUPER/app]=1227 [SUPER/root]=ok [SUPER/app+BR]=ok
  [REPLICATION/app]=1227 [REPLICATION/root]=ok [REPLICATION/app+BR]=ok
  [YES/app]=1290 [YES/root]=1290
)
UNEXPECTED=0
report() {
  local mode="$1" user="$2" result="$3" got
  if [[ "$result" == ok* ]]; then got=ok; else got=$(grep -o 'ERROR [0-9]*' <<<"$result" | head -1 | cut -d' ' -f2); fi
  local mark=""
  if [ "$got" != "${EXPECTED[$mode/$user]}" ]; then mark="   <-- UNEXPECTED (documented: ${EXPECTED[$mode/$user]})"; UNEXPECTED=1; fi
  if [ "$got" != ok ] && [[ "$result" != *"table(s) left behind"* ]]; then mark="$mark   <-- no partial state reported"; UNEXPECTED=1; fi
  printf '%-12s | %-6s | %s%s\n' "$mode" "$user" "$result" "$mark"
}

printf '\n%-12s | %-6s | %s\n' 'secure_ts' 'user' 'restore of the --dump-history snapshot'
printf '%s\n' '-------------+--------+--------------------------------------------------------------'
for m in "${MODES[@]}"; do
  c="$PREFIX-$m"
  report "$m" app "$(restore "$c" app "$APP_PW")"
  report "$m" root "$(restore "$c" root "$ROOT_PW")"
  if [ "$m" = REPLICATION ] || [ "$m" = SUPER ]; then
    docker exec -e MYSQL_PWD="$ROOT_PW" "$c" mariadb -uroot -e "GRANT BINLOG REPLAY ON *.* TO 'app'@'%'"
    report "$m" app+BR "$(restore "$c" app "$APP_PW")"
  fi
done
echo
echo "app+BR = the same ordinary user after GRANT BINLOG REPLAY ON *.*"
if [ "$UNEXPECTED" -ne 0 ]; then echo "Outcome differs from docs/mariadb-13-findings.md (D4/D5)." >&2; exit 1; fi
echo "All outcomes match docs/mariadb-13-findings.md (D4, D5)."
