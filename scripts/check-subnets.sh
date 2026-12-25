#!/bin/bash
#
# Host subnet pre-flight (issue #1559)
#
# Do the subnets this repo pins collide with what THIS HOST already has? It
# reads the host's own .env (through `docker compose config`, which also fails
# on a required variable that is missing), lists every existing Docker network
# and every host route, and fails when a pinned subnet overlaps one of them.
# Nothing is changed, pulled or stopped.
#
# The CI guards read example.env, which no host has to match; this reads the
# host. Run it on the host before a network change; deploy.sh runs it after the
# code update and before the pull, the snapshot or any restart.
#
# The checks are scripts/check-subnets/lib.mjs, run with the host's Node (18+)
# or else in the node image, only when that image is already on the host.
#

set -euo pipefail

HELPER_SCRIPT="$(dirname "$0")/docker-helper.sh"
if [ ! -f "$HELPER_SCRIPT" ]; then
    echo "FATAL: Required helper library not found: $HELPER_SCRIPT" >&2
    exit 3
fi
# shellcheck source=scripts/docker-helper.sh
source "$HELPER_SCRIPT" || {
    echo "FATAL: Failed to load helper library: $HELPER_SCRIPT" >&2
    exit 3
}

# Exit status 1 means "conflict" and 2 "the compose config is broken"; any
# other failure is "the check could not run", 3, never set -e's 1. errtrace:
# the trap also covers a failure inside a function (log, warn, error)
set -o errtrace
trap 'warn "The subnet check stopped on an error (line $LINENO): it is skipped" || true; exit 3' ERR

TOOL_DIR="$SCRIPT_DIR/check-subnets"
NODE_IMAGE="${CHECK_SUBNETS_NODE_IMAGE:-ghcr.io/groupsky/homy/node:22.22.0-alpine3.23}"

usage() {
    cat <<EOF2
Usage: $(basename "$0") [-h|--help]

Fail when a subnet pinned in the compose files (from this host's .env) overlaps
an existing Docker network, a host route, or another pinned subnet.
A network that already has the pinned name is the one being recreated and is
not counted against itself. Routes through Docker's own bridges are covered by
the network list.

An overlap only with a route in a routing table other than main, an empty
pinned-subnet variable and a pinned subnet that is not IPv4 are warnings.

Exit status:
  0  no conflict (warnings may be printed)
  1  conflict: a pinned subnet overlaps a Docker network, a route in the
     main routing table, or another pinned subnet
  2  docker compose config failed (a required variable is missing, or the
     compose files are invalid)
  3  the check could not run (no jq, no Docker daemon, no Node 18+ and no
     node image on the host, the tool failed)
EOF2
}

case "${1:-}" in
    "") ;;
    -h|--help) usage; exit 0 ;;
    *) error "Unknown option: $1"; usage >&2; exit 3 ;;
esac

# Not require_jq: it exits 1, which would read as "conflict"
if ! command -v jq &> /dev/null; then
    warn "jq is not installed: the subnet check cannot run"
    exit 3
fi
cd "$PROJECT_DIR"

WORK_DIR=$(mktemp -d)
trap 'rm -rf "$WORK_DIR"' EXIT

# 1. The compose config with the host's .env: stops here on a missing required variable
if ! dc_base config --format json > "$WORK_DIR/compose.json"; then
    error "docker compose config failed: a required variable is missing from .env, or the compose files are invalid"
    exit 2
fi

# 2. Every existing Docker network
: > "$WORK_DIR/networks.json"
# A plain assignment, so a daemon that cannot be reached fails here (compose
# config alone does not need it) instead of passing with an empty list
if ! network_ids=$(docker network ls -q); then
    warn "Could not list the Docker networks (is the daemon running and reachable?): the subnet check cannot run"
    exit 3
fi
mapfile -t NETWORK_IDS <<< "$network_ids"
if [ -n "$network_ids" ]; then
    docker network inspect "${NETWORK_IDS[@]}" > "$WORK_DIR/networks.json"
fi

# 3. Every host route: the main table (a sure conflict) and every table
#    (an overlap only in another table, for example a VPN's policy table, is
#    a warning)
: > "$WORK_DIR/routes.txt"
: > "$WORK_DIR/all-routes.txt"
if command -v ip &> /dev/null; then
    if ! ip -4 route show > "$WORK_DIR/routes.txt" 2>/dev/null; then
        warn "'ip -4 route show' failed: host routes are not checked, only Docker networks"
        : > "$WORK_DIR/routes.txt"
    fi
    if ! ip -4 route show table all > "$WORK_DIR/all-routes.txt" 2>/dev/null; then
        warn "'ip -4 route show table all' failed: only the main routing table is checked"
        : > "$WORK_DIR/all-routes.txt"
    fi
else
    warn "'ip' not found: host routes are not checked, only Docker networks"
fi

# 4. A pinned subnet whose variable is empty gives `ipam.config: [{}]`: Docker
#    picks a subnet itself and the check has nothing to compare, so say so.
#    The variables are the ones named on a `subnet:` line of the compose files;
#    compose takes a value from the environment first, then from .env.
empty_subnet_vars() {
    local files f var
    files=$(compose_base_files)
    local IFS=':'
    for f in $files; do
        [ -f "$f" ] || continue
        sed -n -E 's/^[[:space:]]*-?[[:space:]]*subnet:[[:space:]]*["'"'"']?\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?["'"'"']?[[:space:]]*$/\1/p' "$f"
    done | sort -u | while read -r var; do
        if [ -n "${!var+set}" ]; then
            [ -n "${!var}" ] || echo "$var"
        elif [ -z "$(dotenv_value "$var")" ]; then
            echo "$var"
        fi
    done
}
while read -r var; do
    [ -n "$var" ] || continue
    warn "$var is empty: Docker picks that network's subnet itself, so it is not checked. Set $var in .env (see example.env)."
done <<< "$(empty_subnet_vars)"

host_node_usable() {
    local major
    command -v node &> /dev/null || return 1
    major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null) || return 1
    [ "$major" -ge 18 ]
}

# Never pull during a deploy: a registry that does not answer must not stop
# it. The node image is used only when it is already on this host.
if host_node_usable; then
    NODE_CMD=(node "$TOOL_DIR/index.mjs")
elif docker image inspect "$NODE_IMAGE" > /dev/null 2>&1; then
    # The tool and the shared lib/ sit under SCRIPT_DIR
    NODE_CMD=(docker run --rm -i --pull never --network none --user "$(id -u):$(id -g)"
        -v "$SCRIPT_DIR:$SCRIPT_DIR:ro" "$NODE_IMAGE" node "$TOOL_DIR/index.mjs")
else
    warn "No Node 18+ on this host and no $NODE_IMAGE image: the subnet check is skipped"
    exit 3
fi

# 5. One input for the tool; an empty network list is []. Only options that
#    jq 1.5 (routy's version) knows: no --rawfile, so the routes text is made
#    a JSON string first.
if ! jq -Rs . "$WORK_DIR/routes.txt" > "$WORK_DIR/routes.json" || \
   ! jq -Rs . "$WORK_DIR/all-routes.txt" > "$WORK_DIR/all-routes.json" || \
   ! jq -n --slurpfile c "$WORK_DIR/compose.json" --slurpfile n "$WORK_DIR/networks.json" \
        --slurpfile r "$WORK_DIR/routes.json" --slurpfile a "$WORK_DIR/all-routes.json" \
        '{compose: $c[0], networks: ($n[0] // []), routes: $r[0], allRoutes: $a[0]}' > "$WORK_DIR/input.json"; then
    warn "Could not read the compose config or the network list as JSON: the subnet check cannot run"
    exit 3
fi

# The tool prints {conflicts, warnings} as JSON and exits 0; anything else is
# a failure to run (3), so a crash can never read as a conflict
status=0
"${NODE_CMD[@]}" < "$WORK_DIR/input.json" > "$WORK_DIR/result.json" 2> "$WORK_DIR/tool.err" || status=$?
if [ "$status" -ne 0 ] || ! jq -e '(.conflicts | type == "array") and (.warnings | type == "array")' \
        "$WORK_DIR/result.json" > /dev/null 2>&1; then
    warn "The subnet check failed to run (exit $status): $(head -c 500 "$WORK_DIR/tool.err")"
    exit 3
fi

while IFS= read -r line; do
    [ -n "$line" ] && warn "$line"
done <<< "$(jq -r '.warnings[]' "$WORK_DIR/result.json")"

if [ "$(jq '.conflicts | length' "$WORK_DIR/result.json")" -eq 0 ]; then
    log "Subnet check passed: no pinned subnet overlaps a Docker network or a host route"
    exit 0
fi
error "A pinned subnet overlaps something already on this host (nothing was changed):"
while IFS= read -r line; do
    error "  - $line"
done <<< "$(jq -r '.conflicts[]' "$WORK_DIR/result.json")"
error "Change the subnet in this host's .env, or remove the old network, before deploying. See docs/DEPLOYMENT.md, 'Network topology changes'."
exit 1
