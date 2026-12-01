#!/bin/sh
# Starts the web app again with the current .env, without building anything, and waits until
# it is healthy. Run it after ./set-secret.sh or any other change to .env.
#
#   ./restart.sh                 check .env, restart, roll back if the app does not come up
#   ./restart.sh --no-rollback   the same, but leave a failed .env in place
#
# It never leaves the site down because of a bad .env:
#
# 1. Before anything is stopped, it checks the .env the app will use: docker compose must be
#    able to read it, and the app's own settings check (ops/env-check.mjs in the image) runs
#    in a throwaway container from the same image, with Traefik told to ignore it. If a
#    setting is wrong it prints which one, by name only, and stops. The running container is
#    not touched, so the site stays up.
# 2. If the check passes, it recreates the web container and waits until it is healthy.
# 3. If the new container does not become healthy, it saves the failed .env as
#    .env.rejected-<time>, puts back the newest .env.bak-<time> (the copy set-secret.sh made
#    just before the change), recreates the container with it and waits again. Backups are
#    never deleted.
#
# Values are never printed. RESTART_TRIES and RESTART_PAUSE (seconds) change how long it
# waits for the health check: 30 tries, 5 seconds apart, by default.
set -eu
cd "$(dirname "$0")"

rollback=1
case ${1:-} in
  '') ;;
  --no-rollback) rollback=0 ;;
  *)
    echo "Usage: $0 [--no-rollback]" >&2
    exit 2
    ;;
esac
tries=${RESTART_TRIES:-30}
pause=${RESTART_PAUSE:-5}

# .env may be a link to a file kept outside the release folder; the backups that
# set-secret.sh makes sit next to the real file.
env_file=.env
if [ -L "$env_file" ]; then
  env_file=$(readlink -f "$env_file")
fi
if [ ! -f "$env_file" ]; then
  echo "$env_file does not exist. Copy .env.example to .env first." >&2
  exit 1
fi

stamp() {
  date -u +%Y%m%dT%H%M%SZ
}

# Exit status of the settings check when the image is older than the check.
no_check=78

# Checks the current .env without stopping the running container. Returns non-zero, after
# saying why, when the app would not start with it.
check_env() {
  # Compose errors can quote a line of .env, so they are not shown here.
  if ! docker compose config -q > /dev/null 2>&1; then
    echo "docker compose cannot read .env (or compose.yml). Look for a line with broken quotes." >&2
    echo "To see the details, run: docker compose config -q (it may show part of a value)." >&2
    return 1
  fi
  # The same image, environment and networks as the web service, but no port, no database
  # start, and traefik.enable=false so no request is ever routed to it.
  set +e
  docker compose run --rm --no-deps -T --label traefik.enable=false --entrypoint sh web \
    -c "if [ -f ops/env-check.mjs ]; then exec node ops/env-check.mjs; else exit $no_check; fi"
  code=$?
  set -e
  case $code in
    0) return 0 ;;
    3) return 1 ;;
    "$no_check")
      echo "This image has no settings check (it is older than 0.2.1); relying on the health check." >&2
      return 0
      ;;
    *)
      echo "The settings check could not run (exit status $code); see the messages above." >&2
      return 1
      ;;
  esac
}

recreate() {
  docker compose up -d --force-recreate --no-deps web
}

# Waits until the web container is healthy. Gives up early when it stops, restarts or is
# reported unhealthy.
wait_healthy() {
  id=$(docker compose ps -q web 2> /dev/null || true)
  if [ -z "$id" ]; then
    echo "web is not running" >&2
    return 1
  fi
  i=0
  while [ "$i" -lt "$tries" ]; do
    state=$(docker inspect -f '{{.State.Status}} {{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2> /dev/null || echo 'missing 0 none')
    # shellcheck disable=SC2086 # split the three words on purpose
    set -- $state
    if [ "${3:-}" = healthy ]; then
      echo "web is healthy"
      return 0
    fi
    if [ "${3:-}" = unhealthy ] || [ "${1:-}" = exited ] || [ "${1:-}" = dead ] || [ "${2:-0}" -gt 0 ]; then
      echo "web is ${3:-${1:-}} (container ${1:-unknown}, restarted ${2:-0} times)" >&2
      return 1
    fi
    i=$((i + 1))
    sleep "$pause"
  done
  echo "web is ${3:-starting} after waiting $((tries * pause)) seconds" >&2
  return 1
}

if ! check_env; then
  echo "Not restarting: fix the settings above (./set-secret.sh NAME) and run ./restart.sh again." >&2
  echo "The site is still running with the settings it had." >&2
  exit 1
fi

if recreate && wait_healthy; then
  exit 0
fi

echo "web did not become healthy with the new .env." >&2
if [ "$rollback" -eq 0 ]; then
  echo "Not rolling back (--no-rollback). See: docker compose logs web" >&2
  exit 1
fi

# The newest backup. Glob results come sorted, and the names sort by time.
backup=''
for candidate in "$env_file".bak-*; do
  [ -f "$candidate" ] && backup=$candidate
done
if [ -z "$backup" ]; then
  echo "There is no .env.bak-* next to $env_file to roll back to." >&2
  echo "Fix .env and run ./restart.sh again. See: docker compose logs web" >&2
  exit 1
fi
if cmp -s "$backup" "$env_file"; then
  echo "The newest backup ($backup) is the same as .env, so .env is not the cause." >&2
  echo "Nothing was rolled back. See: docker compose logs web" >&2
  exit 1
fi

rejected="$env_file.rejected-$(stamp)"
if [ -e "$rejected" ]; then
  n=2
  while [ -e "$rejected-$n" ]; do n=$((n + 1)); done
  rejected="$rejected-$n"
fi
umask 077
cp -p "$env_file" "$rejected"
tmp=$(mktemp "$env_file.tmp.XXXXXX")
cp "$backup" "$tmp"
chmod 600 "$tmp"
mv "$tmp" "$env_file"
echo "Rolling back to $backup ..." >&2

if recreate && wait_healthy; then
  echo "ROLLED BACK: the change did not work, so .env is back to $backup and the site is up." >&2
  echo "The .env that failed is saved as $rejected. See why: docker compose logs web" >&2
  exit 1
fi
echo "web is still not healthy after rolling back to $backup." >&2
echo "The .env that failed is saved as $rejected. See: docker compose logs web" >&2
exit 1
