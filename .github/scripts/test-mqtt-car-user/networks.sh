#!/usr/bin/env bash
# Checks the networks of the MQTT broker in docker-compose.yml (#2102).
#
# From the rendered file:
#   a. the broker is on `automation` and `mqtt-ports` only;
#   b. no other service is on `mqtt-ports`;
#   c. `mqtt-ports` has a pinned subnet, and the pinned subnets are valid and
#      do not overlap.
# With throw-away containers, on networks made from the same file:
#   d. a client on the host can use every published port;
#   e. a container on `automation` can use the broker;
#   f. a container on `dmz` has no connection to the broker.
# The throw-away project has its own network names, no pinned subnets and free
# host ports, so it can run next to the real stack. The rest of the network
# settings, and the address the ports bind to, stay as in the file.
#
# All checks run, also after one failed. Needs docker (with compose), jq, node.
# Usage: networks.sh [COMPOSE_FILE]   (default: the repo's docker-compose.yml)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
SOURCE="${1:-$ROOT/docker-compose.yml}"
WORK="$(mktemp -d)"
IMAGE=mqtt-networks-test-broker
mkdir "$WORK/secrets"

PROJECT="mqtt-networks-test-$$"
dc() { docker compose -p "$PROJECT" -f "$WORK/test.json" "$@"; }
cleanup() {
  status=$?
  if [ -f "$WORK/test.json" ]; then
    if [ "$status" -ne 0 ]; then dc logs broker | tail -20 || true; fi
    dc down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT

FAILED=0
ok() { echo "ok: $*"; }
bad() { echo "FAIL: $*"; FAILED=1; }
is() { if [ "$1" = "$2" ]; then ok "$3"; else bad "$3: got '$1', want '$2'"; fi; }

# All profiles, so a service that is off by default counts too.
docker compose --project-directory "$ROOT" -f "$SOURCE" --env-file "$ROOT/example.env" --profile '*' \
  config --format json >"$WORK/rendered.json"

is "$(jq -r '.services.broker.networks | keys | join(" ")' "$WORK/rendered.json")" \
  "automation mqtt-ports" "a: the broker is on automation and mqtt-ports only"
is "$(jq -r '[.services | to_entries[] | select(.value.networks // {} | has("mqtt-ports")) | .key] | join(" ")' \
  "$WORK/rendered.json")" "broker" "b: only the broker is on mqtt-ports"
# Checked first: a subnet that is not there cannot overlap, so the next check
# passes without it.
if jq -e '.networks["mqtt-ports"].ipam.config // [] | any(.subnet // "" | . != "")' \
  "$WORK/rendered.json" >/dev/null; then
  ok "c: mqtt-ports has a pinned subnet"
else
  bad "c: mqtt-ports has no pinned subnet"
fi
# The host's own networks and routes are not part of this: check-subnets.sh
# looks at them before a deploy.
# Its warnings count too: a subnet that it cannot read is one.
# Assigned first, so the script stops when the tool fails.
conflicts=$(jq '{compose: ., networks: [], routes: ""}' "$WORK/rendered.json" |
  node "$ROOT/scripts/check-subnets/index.mjs" | jq -er '.conflicts + .warnings | join("; ")')
is "$conflicts" "" "c: the pinned subnets are valid and do not overlap"

docker build --quiet -t "$IMAGE" "$ROOT/docker/mosquitto" >/dev/null
passwd() { docker run --rm -v "$WORK/secrets:/out" --entrypoint mosquitto_passwd "$IMAGE" "$@"; }
passwd -c -b /out/passwd ioniq test-password
passwd -c -b /out/servers.passwd fleet-checker test-password

jq --arg image "$IMAGE" --arg conf "$ROOT/config/mosquitto" --arg secrets "$WORK/secrets" '
  def probe($net): {image: $image, entrypoint: ["sleep", "infinity"], init: true, networks: [$net]};
  .services.broker as $b
  | ($b.networks | keys) as $nets
  | {
      image: $image,
      volumes: [
        "\($conf)/broker.conf:/mosquitto/config/mosquitto.conf:ro",
        "\($conf)/car.acl:/mosquitto/config/car.acl:ro",
        "\($conf)/servers.acl:/mosquitto/config/servers.acl:ro",
        "\($secrets):/mosquitto/secrets:ro"
      ]
    } as $mosquitto
  | {
      services: {
        broker: ($mosquitto + {networks: $nets, ports: [$b.ports[] | del(.published)]}),
        # A second broker, on dmz: shows that the test from on-dmz works.
        "dmz-control": ($mosquitto + {networks: ["dmz"]}),
        "on-automation": probe("automation"),
        "on-dmz": probe("dmz")
      },
      networks: (.networks
        | with_entries(select(.key | IN($nets[], "automation", "dmz")) | .value |= del(.name, .ipam)))
    }' "$WORK/rendered.json" >"$WORK/test.json"
dc up -d

for _ in $(seq 15); do
  if dc exec -T broker mosquitto_sub -p 1883 -t '$SYS/#' -C 1 -W 2 >/dev/null 2>&1; then up=1; break; fi
  sleep 1
done
[ "${up:-}" = 1 ] || { echo "FAIL: the broker did not start"; exit 1; }

# d. A real login and publish: an open TCP port alone can be Docker's proxy.
published() {
  local port=$1 addr; shift
  addr=$(dc port broker "$port" 2>/dev/null) || true
  if [ -n "$addr" ] && [ "${addr##*:}" != 0 ] &&
    timeout 20 docker run --rm --network host --entrypoint mosquitto_pub "$IMAGE" \
      -h 127.0.0.1 -p "${addr##*:}" -q 1 "$@" >/dev/null 2>&1; then
    ok "d: the published port $port answers"
  else
    bad "d: the published port $port does not answer"
  fi
}
published 1883 -t test/x -m x
published 1884 -u ioniq -P test-password -t ioniq/status -m x
published 1885 -u fleet-checker -P test-password -t fleet/host-a/alert -m x

# e, f. The same connection test from both networks. From dmz it goes to the
# broker's name and each of its addresses, and first to a broker that is on
# dmz, so f cannot pass because the test itself is broken.
connects() { dc exec -T "$1" nc -z -w 3 "$2" "$3" >/dev/null 2>&1; }
BROKER_ID=$(dc ps -q broker)
ADDRESSES=$(docker inspect "$BROKER_ID" | jq -r '.[0].NetworkSettings.Networks[].IPAddress')
[ -n "$ADDRESSES" ] || { echo "FAIL: the broker has no address"; exit 1; }
for port in 1883 1884 1885; do
  if connects on-automation broker "$port"; then
    ok "e: a container on automation connects to broker:$port"
  else
    bad "e: a container on automation does not connect to broker:$port"
  fi
  # Tried again for a while: this broker may still be starting.
  control=
  for _ in $(seq 10); do
    if connects on-dmz dmz-control "$port"; then control=1; break; fi
    sleep 1
  done
  [ "$control" = 1 ] || { bad "f: the test from dmz does not work on port $port"; continue; }
  reached=
  for host in broker $ADDRESSES; do
    if connects on-dmz "$host" "$port"; then reached="$reached $host"; fi
  done
  is "$reached" "" "f: a container on dmz has no connection to the broker's port $port"
done
if dc exec -T on-automation mosquitto_pub -h broker -t test/y -q 1 -m y >/dev/null 2>&1; then
  ok "e: a container on automation can publish"
else
  bad "e: a container on automation cannot publish"
fi

[ "$FAILED" -eq 0 ] || exit 1
echo "PASS"
