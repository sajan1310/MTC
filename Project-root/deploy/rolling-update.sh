#!/usr/bin/env bash
#
# A new version for the copies of docker-compose.scale.yml, one at a time,
# while people go on working:
#
#   deploy/rolling-update.sh             # build what is checked out
#   APP_IMAGE=registry/mtc:1.4 deploy/rolling-update.sh --pull
#
# Each new copy has to pass its health check before an old one is stopped. If
# one does not, or on Ctrl-C, all of them go back to the previous version. Not
# the database, when the new version brings a migration. Old copies then
# run beside it for a minute, so a migration that takes something away belongs
# in the release after the one that stops using it (docs/SCALING.md).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

compose() { docker compose -f docker-compose.yml -f docker-compose.scale.yml "$@"; }
image="${APP_IMAGE:-mtc-app}"

mapfile -t old < <(compose ps --quiet app)
[[ ${#old[@]} -gt 0 ]] || { echo "Nothing is running. Start with: docker compose ... up -d" >&2; exit 1; }
running="$(docker inspect --format '{{.Image}}' "${old[0]}")"
# By a name of its own: Docker drops an image nothing names any more, also one
# that copies are still running from.
docker tag "$running" mtc-app-previous

pulled=""
if [[ "${1:-}" == --pull ]]; then pulled=1; compose pull app; else compose build app; fi

go_back() {
    trap '' INT TERM HUP
    echo "FAILED: $1. Going back to the previous version." >&2
    # So that a later `up` does not start the version that failed.
    [[ -n "$pulled" ]] || docker tag mtc-app-previous "$image"
    for copy in $(compose ps --all --quiet app); do
        [[ "$(docker inspect --format '{{.Image}}' "$copy")" != "$running" ]] || continue
        docker logs --tail 20 "$copy" >&2 || true
        docker rm --force "$copy" >/dev/null
    done
    docker exec "$draining" rm -f /tmp/mtc-draining 2>/dev/null || true
    APP_IMAGE=mtc-app-previous compose up --detach --no-deps --no-build \
        --no-recreate --wait --scale app=${#old[@]} app
    exit 1
}
draining=""
trap 'go_back interrupted' INT TERM HUP

for copy in "${old[@]}"; do
    name="$(docker inspect --format '{{.Name}}' "$copy")"
    echo "==> Replacing ${name#/}"
    compose up --detach --no-deps --no-build --no-recreate --wait \
        --scale app=$((${#old[@]} + 1)) app \
        || go_back "the new version did not become healthy; its last words follow"
    # Out of the load balancer first, then a stop that lets it finish.
    draining="$copy"
    docker exec "$copy" touch /tmp/mtc-draining
    sleep 5
    docker stop --timeout 45 "$copy" >/dev/null
    docker rm "$copy" >/dev/null
done
echo "==> All copies run the new version"
compose ps app
