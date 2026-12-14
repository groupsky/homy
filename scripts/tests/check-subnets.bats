#!/usr/bin/env bats
#
# check-subnets.sh (#1559): the host's compose config, Docker networks and
# routes go to check-subnets/index.mjs. docker and ip are faked.

load test_helper
load mock_stack

bats_require_minimum_version 1.5.0

setup() {
    setup_test_env
    setup_mock_stack
    cp "${BATS_TEST_DIRNAME}/../docker-helper.sh" "${BATS_TEST_DIRNAME}/../check-subnets.sh" "$PROJECT_DIR/scripts/"
    cp -r "${BATS_TEST_DIRNAME}/../check-subnets" "${BATS_TEST_DIRNAME}/../lib" "$PROJECT_DIR/scripts/"
    chmod +x "$PROJECT_DIR/scripts/"*.sh

    # ip: the main table in $MOCK_DIR/routes.txt; `table all` adds all-routes.txt
    cat > "$MOCK_BIN/ip" <<'MOCK'
#!/bin/bash
cat "$MOCK_DIR/routes.txt"
case "$*" in *"table all"*) cat "$MOCK_DIR/all-routes.txt" ;; esac
MOCK
    chmod +x "$MOCK_BIN/ip"
    : > "$MOCK_DIR/routes.txt"
    : > "$MOCK_DIR/all-routes.txt"

    echo '{"name": "homy", "networks": {
        "dmz": {"name": "homy_dmz", "ipam": {"config": [{"subnet": "10.28.28.0/24"}]}},
        "ingress": {"name": "homy_ingress", "ipam": {"config": [{"subnet": "10.28.29.0/24"}]}}}}' > "$MOCK_DIR/config.json"
}

teardown() {
    teardown_test_env
}

check() { "$PROJECT_DIR/scripts/check-subnets.sh"; }

@test "check-subnets.sh: passes when the host matches the pinned subnets" {
    echo '[{"Id": "a", "Name": "homy_dmz", "IPAM": {"Config": [{"Subnet": "10.28.28.0/24"}]}},
          {"Id": "b", "Name": "bridge", "IPAM": {"Config": [{"Subnet": "172.17.0.0/16"}]}}]' > "$MOCK_DIR/networks.json"
    QUIET=0 run check
    assert_success
    assert_output --partial "Subnet check passed"
}

@test "check-subnets.sh: fails when the host's dmz network swallows the ingress subnet (the #1558 case)" {
    echo '[{"Id": "a", "Name": "homy_dmz", "IPAM": {"Config": [{"Subnet": "10.28.0.0/16"}]}}]' > "$MOCK_DIR/networks.json"
    run check
    assert_failure 1
    assert_output --partial "network homy_ingress (10.28.29.0/24) overlaps the existing Docker network homy_dmz (10.28.0.0/16)"
}

@test "check-subnets.sh: fails on a host route" {
    printf 'default via 192.0.2.1 dev eth0\n10.28.29.0/24 dev tun0 scope link\n' > "$MOCK_DIR/routes.txt"
    run check
    assert_failure 1
    assert_output --partial "host route 10.28.29.0/24 (dev tun0)"
}

@test "check-subnets.sh: a failing docker compose config is exit 2" {
    touch "$MOCK_DIR/fail-config"
    run check
    assert_failure 2
    assert_output --partial "a required variable is missing from .env"
}

@test "check-subnets.sh: changes nothing and stops nothing" {
    echo '[{"Id": "a", "Name": "homy_dmz", "IPAM": {"Config": [{"Subnet": "10.28.0.0/16"}]}}]' > "$MOCK_DIR/networks.json"
    run check
    run cat "$MOCK_DIR/calls.log"
    refute_output --regexp "compose (up|stop|down|pull)|network (rm|create)"
}

@test "check-subnets.sh: a Docker daemon that cannot list networks is a failure to run, exit 3, not a pass" {
    touch "$MOCK_DIR/fail-network-ls"
    run check
    assert_failure 3
    assert_output --partial "Could not list the Docker networks"
}

# A fake node older than 18, so the host's Node is not used
old_node() {
    printf '#!/bin/bash\necho 16\n' > "$MOCK_BIN/node"
    chmod +x "$MOCK_BIN/node"
}

@test "check-subnets.sh: no Node 18+ and no node image on the host skips the check, exit 3, and pulls nothing" {
    old_node
    echo '[{"Id": "a", "Name": "homy_dmz", "IPAM": {"Config": [{"Subnet": "10.28.0.0/16"}]}}]' > "$MOCK_DIR/networks.json"
    run check
    assert_failure 3
    assert_output --partial "No Node 18+ on this host and no ghcr.io/groupsky/homy/node"
    assert_output --partial "the subnet check is skipped"
    run cat "$MOCK_DIR/calls.log"
    refute_output --regexp "docker (pull|run)"
}

@test "check-subnets.sh: no Node 18+ but the node image on the host runs the tool in it, without a pull" {
    old_node
    export CHECK_SUBNETS_NODE_IMAGE=example/node:local
    echo '[{"RepoTags": ["example/node:local"]}]' > "$MOCK_DIR/images.json"
    # The mocked `docker run` prints what the tool in the image would
    echo '{"conflicts": ["network homy_ingress overlaps something"], "warnings": []}' > "$MOCK_DIR/provision.out"
    run check
    assert_failure 1
    assert_output --partial "network homy_ingress overlaps something"
    run cat "$MOCK_DIR/calls.log"
    assert_output --partial "docker run --rm -i --pull never --network none"
    assert_output --partial "example/node:local node"
    refute_output --partial "docker pull"
}

@test "check-subnets.sh: a tool that crashes is a failure to run, exit 3, never a conflict" {
    printf '#!/bin/bash\n[ "$1" = -p ] && { echo 22; exit 0; }\necho boom >&2; exit 1\n' > "$MOCK_BIN/node"
    chmod +x "$MOCK_BIN/node"
    run check
    assert_failure 3
    assert_output --partial "The subnet check failed to run (exit 1): boom"
}

@test "check-subnets.sh: an empty pinned-subnet variable is a warning that names it" {
    printf 'networks:\n  dmz:\n    ipam:\n      config:\n        - subnet: "$INGRESS_SUBNET"\n  ingress:\n    ipam:\n      config:\n        - subnet: ${PROXY_BACKEND_SUBNET:?set it}\n' \
        >> "$PROJECT_DIR/docker-compose.yml"
    printf 'INGRESS_SUBNET=\nPROXY_BACKEND_SUBNET=10.28.29.0/24\n' > "$PROJECT_DIR/.env"
    echo '{"name": "homy", "networks": {"dmz": {"name": "homy_dmz", "ipam": {"config": [{}]}}}}' > "$MOCK_DIR/config.json"
    QUIET=0 run check
    assert_success
    assert_output --partial "WARNING: INGRESS_SUBNET is empty"
    refute_output --partial "PROXY_BACKEND_SUBNET is empty"
    assert_equal "$(grep -c 'is empty' <<<"$output")" "1"
}

@test "check-subnets.sh: an overlap only with a route in another table is a warning, not a stop" {
    printf 'default via 192.0.2.1 dev eth0\n' > "$MOCK_DIR/routes.txt"
    printf '10.28.29.0/24 dev tun0 table 52\nlocal 10.28.28.1 dev tun0 table local\nbroadcast 10.28.28.255 dev tun0 table local\n' > "$MOCK_DIR/all-routes.txt"
    QUIET=0 run check
    assert_success
    assert_output --partial "WARNING: network homy_ingress (10.28.29.0/24) overlaps the route 10.28.29.0/24 (dev tun0) in a routing table other than main"
    assert_equal "$(grep -c 'WARNING' <<<"$output")" "1"
}

@test "check-subnets.sh: an ip that fails is a warning; the Docker networks are still checked" {
    printf '#!/bin/bash\necho "Cannot open netlink socket" >&2\nexit 2\n' > "$MOCK_BIN/ip"
    echo '[{"Id": "a", "Name": "homy_dmz", "IPAM": {"Config": [{"Subnet": "10.28.0.0/16"}]}}]' > "$MOCK_DIR/networks.json"
    run check
    assert_failure 1
    assert_output --partial "'ip -4 route show' failed"
    assert_output --partial "overlaps the existing Docker network homy_dmz"
}
