#!/usr/bin/env bats
#
# deploy.sh end to end against a fake docker, zfs and git (#1607):
#   - the snapshot comes first, and a failed snapshot stops the deploy before
#     the code, the images or any container is touched (unless --skip-snapshot);
#   - nothing is stopped: no backup.sh, no down, no stop;
#   - `up` runs with the digest override, --no-build and --pull never, and the
#     health gate waits on what actually changed;
#   - a failed gate rolls code and images back and never restores data, except
#     that a stateful service whose image changed is left for a manual restore.

load test_helper
load mock_stack

bats_require_minimum_version 1.5.0

OLD=1111111111111111111111111111111111111111
NEW=2222222222222222222222222222222222222222

setup() {
    setup_test_env
    setup_mock_stack
    install_mock_zfs

    cp "${BATS_TEST_DIRNAME}/../docker-helper.sh" "$PROJECT_DIR/scripts/docker-helper.sh"
    cp "${BATS_TEST_DIRNAME}/../deploy.sh" "$PROJECT_DIR/scripts/deploy.sh"
    cp "${BATS_TEST_DIRNAME}/../check-subnets.sh" "$PROJECT_DIR/scripts/check-subnets.sh"
    cp -r "${BATS_TEST_DIRNAME}/../check-subnets" "${BATS_TEST_DIRNAME}/../lib" "$PROJECT_DIR/scripts/"
    cp "${BATS_TEST_DIRNAME}/../snapshot.sh" "$PROJECT_DIR/scripts/snapshot.sh"
    chmod +x "$PROJECT_DIR/scripts/"*.sh

    # git: origin/master is NEW; HEAD is OLD until a pull or checkout moves
    # it (kept in $MOCK_DIR/head); every call is recorded
    export GIT_CALLS="$MOCK_DIR/git.log"
    echo "$OLD" > "$MOCK_DIR/head"
    REAL_GIT=$(command -p -v git)
    cat > "$MOCK_BIN/git" <<EOF
#!/bin/bash
echo "\$*" >> "\$GIT_CALLS"
case "\$*" in
    *"pull origin master"*) echo "$NEW" > "\$MOCK_DIR/head" ;;
    *"checkout master"*) ;;
    *checkout\ *) echo "\${@: -1}" > "\$MOCK_DIR/head" ;;
    *"rev-parse origin/master"*) echo "$NEW" ;;
    *"rev-parse HEAD"*) cat "\$MOCK_DIR/head" ;;
    *"rev-parse --verify"*)
        # only OLD and NEW are commits this repository knows
        case "\$*" in *$OLD*|*$NEW*) echo "$NEW" ;; *) exit 1 ;; esac ;;
    *rev-parse*) echo "$NEW" ;;
    show\ *) cat "\$MOCK_DIR/compose-at-commit" 2>/dev/null || exit 128 ;;
    # a commit from before #2031 has no scripts/ci/image-digests.sh
    cat-file\ *) [ ! -e "\$MOCK_DIR/pre-digests" ] || exit 128 ;;
    # provision.json differs between the two commits when the file is there.
    # With changed-files, real git runs the same diff on a scratch repository
    # where OLD to NEW changes the files listed there, so the pathspec is tested.
    diff\ *)
        if [ -f "\$MOCK_DIR/changed-files" ]; then
            r="\$MOCK_DIR/diff-repo"
            g() { "$REAL_GIT" -C "\$r" -c user.name=t -c user.email=t@t "\$@" > /dev/null; }
            mkdir -p "\$r" && g init -q && g commit -q --allow-empty -m old && g tag old
            while read -r f; do mkdir -p "\$r/\$(dirname "\$f")"; echo x > "\$r/\$f"; g add -- "\$f"; done < "\$MOCK_DIR/changed-files"
            g commit -q -m new && g tag new
            args=("\$@")
            for i in "\${!args[@]}"; do
                case "\${args[\$i]}" in $OLD) args[\$i]=old ;; $NEW) args[\$i]=new ;; esac
            done
            exec "$REAL_GIT" -C "\$r" "\${args[@]}"
        fi
        [ -e "\$MOCK_DIR/provision-changed" ] && exit 1 ;;
esac
exit 0
EOF
    # notifications: recorded, never sent; nothing reaches the real journal.
    # GitHub's list of ci-unified runs answers from $MOCK_DIR/ci-runs (one
    # answer per line, the last one repeats; "down" fails like a network
    # error); without the file CI passed.
    cat > "$MOCK_BIN/curl" <<'EOF'
#!/bin/bash
# Release assets (deploy.sh --digests) come from $MOCK_DIR/release/<name>;
# a missing file is a 404, and with $MOCK_DIR/release-down GitHub does not
# answer. -w '%{http_code}' gets the status, as from curl.
case "$*" in *releases/download/*)
    echo "$*" >> "$MOCK_DIR/release.log"
    out=""; url=""
    while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; http*) url="$1"; shift ;; *) shift ;; esac; done
    [ -e "$MOCK_DIR/release-down" ] && { printf 000; exit 7; }
    [ -f "$MOCK_DIR/release/${url##*/}" ] || { printf 404; exit 22; }
    cp "$MOCK_DIR/release/${url##*/}" "$out"; printf 200; exit 0 ;;
esac
case "$*" in *api.github.com*)
    echo "$*" >> "$MOCK_DIR/github.log"
    [ -f "$MOCK_DIR/ci-runs" ] || { echo '{"workflow_runs":[{"status":"completed","conclusion":"success"}]}'; exit 0; }
    n=$(wc -l < "$MOCK_DIR/github.log")
    line=$(sed -n "${n}p" "$MOCK_DIR/ci-runs"); [ -n "$line" ] || line=$(tail -n 1 "$MOCK_DIR/ci-runs")
    [ "$line" = down ] && exit 22
    echo "$line"; exit 0 ;;
esac
for a in "$@"; do case "$a" in text=*) echo "${a#text=}" >> "$MOCK_DIR/notify.log" ;; esac; done
echo '{"ok":true,"result":{"message_id":1}}'
EOF
    printf '#!/bin/bash\ncat > /dev/null\n' > "$MOCK_BIN/systemd-cat"
    # gh attestation verify: passes unless $MOCK_DIR/gh-fail exists
    cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "$*" >> "$MOCK_DIR/gh.log"
if [ -e "$MOCK_DIR/gh-fail" ]; then
    echo "Error: verifying with issuer \"sigstore.dev\": failed to verify signature" >&2
    exit 1
fi
echo "Verification succeeded!"
EOF
    chmod +x "$MOCK_BIN/git" "$MOCK_BIN/curl" "$MOCK_BIN/systemd-cat" "$MOCK_BIN/gh"
    echo "token" > "$PROJECT_DIR/secrets/telegram_bot_token"
    echo "chat" > "$PROJECT_DIR/secrets/telegram_chat_id"
    echo "ha-token" > "$PROJECT_DIR/secrets/ha_provision_token"
    : > "$MOCK_DIR/notify.log"

    DATA="$TEST_DIR/tank/homy"
    mkdir -p "$DATA/home-assistant"
    printf '%s\t%s\n' "$DATA" "tank/homy" > "$MOCK_DIR/zfs/datasets"

    jq -n --arg d "$DATA" '{services: {
        automations: {image: "ghcr.io/groupsky/homy/automations:tag", restart: "unless-stopped"},
        ha: {image: "ghcr.io/groupsky/homy/homeassistant:tag", restart: "unless-stopped",
             labels: {"homy.stateful": "true"},
             volumes: [{type: "bind", source: ($d + "/home-assistant"), target: "/config"}]},
        volman: {image: "ghcr.io/groupsky/homy/volman:tag", restart: "no"}
    }}' > "$MOCK_DIR/config.json"
    cat > "$MOCK_DIR/images.json" <<'EOF'
[
  {"RepoTags": ["ghcr.io/groupsky/homy/automations:tag"], "RepoDigests": ["ghcr.io/groupsky/homy/automations@sha256:aaaa"]},
  {"RepoTags": ["ghcr.io/groupsky/homy/homeassistant:tag"], "RepoDigests": ["ghcr.io/groupsky/homy/homeassistant@sha256:hhhh"]},
  {"RepoTags": ["ghcr.io/groupsky/homy/volman:tag"], "RepoDigests": ["ghcr.io/groupsky/homy/volman@sha256:vvvv"]}
]
EOF
    {
        mock_container automations c-auto-1 img-a1 running
        mock_container ha c-ha-1 img-h1 running healthy
        mock_container volman c-volman img-v1 exited "" no
    } | mock_containers
    printf 'automations hash-automations\nha hash-ha\n' > "$MOCK_DIR/hashes"

    echo "$OLD" > "$VERSION_FILE"
    export QUIET=0 YES_FLAG=0
    export HEALTH_STABLE_SECONDS=0 HEALTH_POLL_INTERVAL=0 HEALTH_GATE_MARGIN=0
    export HA_PROVISION_RETRY_SECONDS=0
}

teardown() {
    teardown_test_env
}

deploy() {
    cd "$PROJECT_DIR"
    scripts/deploy.sh --yes "$@"
}

# Compose's config hash for the service now differs from its container's
# label, so the deploy predicts it and passes it to up
mark_changed() {
    sed -i "s/^$1 hash-$1\$/$1 hash-$1-NEW/" "$MOCK_DIR/hashes"
}

# up N replaces a service's container: new id, image and start time
recreate_on_up() {
    local n="$1" svc="$2" image="$3" status="${4:-running}" health="${5:-}"
    mark_changed "$svc"
    cat >> "$MOCK_DIR/up.$n.jq" <<EOF
map(if .Config.Labels["com.docker.compose.service"] == "$svc"
    then .Id = (.Id + "-up$n") | .Image = "$image" | .State.StartedAt = "2026-09-25T1$n:00:00Z"
       | .State.Status = "$status" | .State.Running = ("$status" == "running")
       | (if "$health" == "" then . else .State.Health.Status = "$health" end)
    else . end)
EOF
}

calls() { cat "$MOCK_DIR/calls.log"; }
up_count() { cat "$MOCK_DIR/up-count" 2>/dev/null || echo 0; }

# --- snapshot first -----------------------------------------------------------

@test "deploy.sh: a failed snapshot restarts nothing and puts the code back" {
    touch "$MOCK_DIR/zfs/fail-snapshot"

    run deploy
    assert_failure
    assert_output --partial "Snapshot failed; nothing was restarted"

    run calls
    refute_output --partial "compose up"
    refute_output --partial "compose stop"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "the pre-deploy snapshot failed. Nothing was restarted."
}

@test "deploy.sh: a pinned subnet that overlaps a host network stops the deploy before the pull (#1559)" {
    jq '.networks = {ingress: {name: "homy_ingress", ipam: {config: [{subnet: "10.28.29.0/24"}]}}}' \
        "$MOCK_DIR/config.json" > "$MOCK_DIR/config.tmp" && mv "$MOCK_DIR/config.tmp" "$MOCK_DIR/config.json"
    echo '[{"Id": "n1", "Name": "homy_dmz", "IPAM": {"Config": [{"Subnet": "10.28.0.0/16"}]}}]' > "$MOCK_DIR/networks.json"

    run deploy
    assert_failure
    assert_output --partial "overlaps the existing Docker network homy_dmz"
    assert_output --partial "The subnet check failed: a pinned subnet overlaps a Docker network or route on this host; nothing was restarted"

    run calls
    refute_output --partial "compose pull"
    refute_output --partial "compose up"
    refute_output --partial "compose stop"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "a pinned subnet overlaps"
}

@test "deploy.sh: pinned subnets that fit the host's networks do not stop the deploy (#1559)" {
    jq '.networks = {ingress: {name: "homy_ingress", ipam: {config: [{subnet: "10.28.29.0/24"}]}}}' \
        "$MOCK_DIR/config.json" > "$MOCK_DIR/config.tmp" && mv "$MOCK_DIR/config.tmp" "$MOCK_DIR/config.json"
    echo '[{"Id": "n1", "Name": "homy_ingress", "IPAM": {"Config": [{"Subnet": "10.28.29.0/24"}]}}]' > "$MOCK_DIR/networks.json"

    run deploy
    assert_success
    assert_output --partial "Subnet check passed"
}

@test "deploy.sh: a version without check-subnets.sh (an older --tag) skips the check with one warning and deploys (#1559)" {
    rm "$PROJECT_DIR/scripts/check-subnets.sh"

    run deploy
    assert_success
    assert_output --partial "This version has no scripts/check-subnets.sh: the subnet check is skipped"
    assert_equal "$(grep -c 'subnet check' <<<"$output")" "1"
    run calls
    assert_output --partial "compose pull"
}

@test "deploy.sh: a subnet check that cannot run (no Node 18+, no node image) warns and deploys, with no pull of the node image (#1559)" {
    printf '#!/bin/bash\necho 16\n' > "$MOCK_BIN/node"
    chmod +x "$MOCK_BIN/node"
    echo '[{"Id": "n1", "Name": "homy_dmz", "IPAM": {"Config": [{"Subnet": "10.28.0.0/16"}]}}]' > "$MOCK_DIR/networks.json"

    run deploy
    assert_success
    assert_output --partial "the subnet check is skipped"
    assert_equal "$(grep -c 'subnet check' <<<"$output")" "1"
    # Nothing pulled or run for the check: no docker pull or run before the
    # deploy's own compose pull (ha-provision uses the node image later, as before)
    run sed -n '1,/compose pull/p' "$MOCK_DIR/calls.log"
    assert_output --partial "compose pull"
    refute_output --regexp "docker (pull|run) "
}

@test "deploy.sh: a subnet check that says the compose config is broken (exit 2) stops the deploy and puts the code back (#1559)" {
    printf '#!/bin/bash\necho "compose config failed" >&2\nexit 2\n' > "$PROJECT_DIR/scripts/check-subnets.sh"

    run deploy
    assert_failure
    assert_output --partial "The subnet check failed: docker compose config failed with this host's .env; nothing was restarted"
    run calls
    refute_output --partial "compose pull"
    refute_output --partial "compose up"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
}

@test "deploy.sh: any other status of the subnet check (here 126) warns and deploys (#1559)" {
    printf '#!/bin/bash\nexit 126\n' > "$PROJECT_DIR/scripts/check-subnets.sh"

    run deploy
    assert_success
    assert_output --partial "The subnet check could not run (exit 126); the deploy goes on without it"
}

@test "deploy.sh: a failed pull leaves no snapshot" {
    touch "$MOCK_DIR/fail-pull"
    export PULL_RETRY_DELAY=0

    run deploy
    assert_failure
    assert_output --partial "Failed to pull images from GHCR"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    run grep -sc "^zfs snapshot" "$MOCK_DIR/zfs/calls.log"
    assert_output --regexp "^0?$"
    assert_equal "$(up_count)" "0"
}

@test "deploy.sh: a pull that fails twice on a TLS timeout is tried again and the deploy goes on" {
    echo 2 > "$MOCK_DIR/fail-pull-times"
    export PULL_RETRY_DELAY=0
    recreate_on_up 1 automations img-a2

    run deploy
    assert_success
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "3"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "1"
}

@test "deploy.sh: a pull that keeps failing is tried PULL_ATTEMPTS times, then the deploy stops" {
    echo 99 > "$MOCK_DIR/fail-pull-times"
    export PULL_RETRY_DELAY=0 PULL_ATTEMPTS=3

    run deploy
    assert_failure
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "3"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
}

@test "deploy.sh: pulls one image at a time unless COMPOSE_PARALLEL_LIMIT is set" {
    unset COMPOSE_PARALLEL_LIMIT
    run deploy
    assert_success
    run head -n 1 "$MOCK_DIR/pull-limit.log"
    assert_output "1"
}

@test "deploy.sh: keeps a COMPOSE_PARALLEL_LIMIT the operator set" {
    export COMPOSE_PARALLEL_LIMIT=2
    run deploy
    assert_success
    run head -n 1 "$MOCK_DIR/pull-limit.log"
    assert_output "2"
}

@test "deploy.sh: PULL_ATTEMPTS that is not a positive number stops before any pull" {
    export PULL_ATTEMPTS=bad PULL_RETRY_DELAY=0

    run deploy
    assert_failure
    assert_output --partial "PULL_ATTEMPTS must be a positive whole number"
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "0"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    assert_equal "$(up_count)" "0"
}

@test "deploy.sh: a PULL_RETRY_DELAY that is not a number stops before any pull" {
    export PULL_RETRY_DELAY=soon

    run deploy
    assert_failure
    assert_output --partial "PULL_RETRY_DELAY must be a whole number"
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "0"
}

@test "deploy.sh: a pull that exits 0 but leaves a build image missing counts as failed, then is tried again" {
    export PULL_RETRY_DELAY=0 PULL_ATTEMPTS=3
    jq '.services.builder = {image: "ghcr.io/groupsky/homy/builder:tag", build: {context: "."}, restart: "unless-stopped"}' \
        "$MOCK_DIR/config.json" > "$MOCK_DIR/config.tmp" && mv "$MOCK_DIR/config.tmp" "$MOCK_DIR/config.json"

    run deploy
    assert_failure
    assert_output --partial "these images are not on the host: ghcr.io/groupsky/homy/builder:tag"
    assert_output --partial "Failed to pull images from GHCR"
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "3"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    assert_equal "$(up_count)" "0"
}

@test "deploy.sh: a build image that is on the host lets the pull count" {
    jq '.services.builder = {image: "ghcr.io/groupsky/homy/builder:tag", build: {context: "."}, restart: "unless-stopped"}' \
        "$MOCK_DIR/config.json" > "$MOCK_DIR/config.tmp" && mv "$MOCK_DIR/config.tmp" "$MOCK_DIR/config.json"
    jq '. + [{RepoTags: ["ghcr.io/groupsky/homy/builder:tag"], RepoDigests: ["ghcr.io/groupsky/homy/builder@sha256:bbbb"]}]' \
        "$MOCK_DIR/images.json" > "$MOCK_DIR/images.tmp" && mv "$MOCK_DIR/images.tmp" "$MOCK_DIR/images.json"

    run deploy
    assert_success
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "1"
}

# automations with a build section, all images under the tag latest, and an
# older automations:latest on the host
latest_with_build() {
    sed -i 's/:tag"/:latest"/' "$MOCK_DIR/config.json" "$MOCK_DIR/images.json"
    jq '.name = "homy" | .services.automations.build = {context: "."}' "$MOCK_DIR/config.json" > "$MOCK_DIR/config.tmp"
    mv "$MOCK_DIR/config.tmp" "$MOCK_DIR/config.json"
}

@test "deploy.sh: a refused pull of latest is not accepted because an older latest is on the host (#2067)" {
    latest_with_build
    echo "ghcr.io/groupsky/homy/automations:latest" > "$MOCK_DIR/refuse-pull"
    export PULL_RETRY_DELAY=0 PULL_ATTEMPTS=2

    run deploy --tag latest
    assert_failure
    assert_output --partial "Failed to pull images from GHCR"
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "2"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    assert_equal "$(up_count)" "0"
}

@test "deploy.sh: a good pull of latest is deployed (#2067)" {
    latest_with_build
    recreate_on_up 1 automations img-a2

    run deploy --tag latest
    assert_success
    assert_equal "$(up_count)" "1"
}

@test "deploy.sh: a failed compose config stops the pull and says why (#2067)" {
    export PULL_RETRY_DELAY=0
    cd "$PROJECT_DIR"
    touch "$MOCK_DIR/fail-config"
    run bash -c 'LOG_FILE="$1"; source scripts/docker-helper.sh; pull_images "$1"' _ "$TEST_DIR/pull.log"
    assert_failure
    assert_output --partial "docker compose config failed: mock: docker compose config failed"
    refute_output --partial "trying again"
    run cat "$TEST_DIR/pull.log"
    assert_output --partial "docker compose config failed: mock: docker compose config failed"
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "0"
}

@test "pull_images: a log that cannot be written fails the pull" {
    cd "$PROJECT_DIR"
    run bash -c 'source scripts/docker-helper.sh; pull_images "$1"' _ "$TEST_DIR/no-such-dir/pull.log"
    assert_failure
    assert_output --partial "Could not write the pull output"
}

@test "deploy.sh: the snapshot is refused when the new code keeps the data on another dataset" {
    DATA2="$TEST_DIR/tank/other"
    mkdir -p "$DATA2/home-assistant"
    printf '%s\t%s\n' "$DATA" "tank/homy" "$DATA2" "tank/other" > "$MOCK_DIR/zfs/datasets"
    jq --arg d "$DATA2" '.services.ha.volumes[0].source = ($d + "/home-assistant")' "$MOCK_DIR/config.json" > "$MOCK_DIR/config-after-pull.json"

    run deploy
    assert_failure
    assert_output --partial "would not protect it"
    assert_output --partial "tank/other now, but the running stack's data is on tank/homy"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    assert_equal "$(up_count)" "0"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
}

# --- images CI has not pushed yet (#1748) --------------------------------------

# The docker-compose.yml of the commit being deployed (git show <sha>:...)
compose_at_commit() {
    printf '    image: ghcr.io/groupsky/homy/%s:${IMAGE_TAG:-latest}\n' "$@" > "$MOCK_DIR/compose-at-commit"
}

registry_misses() {
    mkdir -p "$MOCK_DIR/registry-miss"
    echo "$2" > "$MOCK_DIR/registry-miss/$(echo "$1" | tr '/:' '__')"
}

@test "deploy.sh: waits for an image CI has not pushed yet, then deploys" {
    compose_at_commit automations homeassistant
    registry_misses "ghcr.io/groupsky/homy/automations:$NEW" 2
    export IMAGE_WAIT_INTERVAL=0

    run deploy
    assert_success
    assert_output --partial "Waiting for 1 image(s) CI has not pushed yet, e.g. ghcr.io/groupsky/homy/automations:$NEW"
    assert_output --partial "Deployment successful"
    assert_equal "$(grep -c "Waiting for" <<<"$output")" "2"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "1"
    assert_equal "$(cat "$VERSION_FILE")" "$NEW"
}

@test "deploy.sh: an image that never appears stops the deploy before the snapshot, naming image and tag" {
    compose_at_commit automations homeassistant
    registry_misses "ghcr.io/groupsky/homy/automations:$NEW" always
    export IMAGE_WAIT_SECONDS=0

    run deploy
    assert_failure
    assert_output --partial "ghcr.io/groupsky/homy/automations:$NEW was not found in the registry"

    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    run calls
    refute_output --partial "compose pull"
    refute_output --partial "compose up"
    run cat "$GIT_CALLS"
    refute_output --partial "pull origin"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "ghcr.io/groupsky/homy/automations:$NEW was not found in the registry"
    assert_output --partial "Nothing was changed."
}

@test "deploy.sh: an image the new commit no longer uses is not waited for" {
    # On disk the stack still has nodered; the new commit removed it, so CI
    # never pushes nodered with the new tag
    echo '    image: ghcr.io/groupsky/homy/nodered:${IMAGE_TAG:-latest}' >> "$PROJECT_DIR/docker-compose.yml"
    compose_at_commit automations
    registry_misses "ghcr.io/groupsky/homy/nodered:$NEW" always
    export IMAGE_WAIT_SECONDS=0

    run deploy
    assert_success
    refute_output --partial "nodered"
    run calls
    assert_output --partial "docker manifest inspect ghcr.io/groupsky/homy/automations:$NEW"
}

@test "deploy.sh: a tag that is not a commit is checked against the compose file on disk" {
    echo '    image: ghcr.io/groupsky/homy/automations:${IMAGE_TAG:-latest}' >> "$PROJECT_DIR/docker-compose.yml"
    echo '    # image: ghcr.io/groupsky/homy/old:${IMAGE_TAG:-latest}' >> "$PROJECT_DIR/docker-compose.yml"
    registry_misses "ghcr.io/groupsky/homy/automations:latest" always
    export IMAGE_WAIT_SECONDS=0

    run deploy --tag latest
    assert_failure
    assert_output --partial "ghcr.io/groupsky/homy/automations:latest was not found in the registry"
    refute_output --partial "homy/old"
}

# --- CI must be green (#1550) -------------------------------------------------

RUN_OK='{"workflow_runs":[{"status":"completed","conclusion":"success"}]}'
RUN_RED='{"workflow_runs":[{"status":"completed","conclusion":"failure"}]}'
RUN_BUSY='{"workflow_runs":[{"status":"in_progress","conclusion":null}]}'

assert_nothing_changed() {
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    run calls
    refute_output --partial "compose pull"
    refute_output --partial "compose up"
    run cat "$GIT_CALLS"
    refute_output --partial "pull origin"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
}

@test "deploy.sh: a commit whose ci-unified run failed is not deployed" {
    compose_at_commit automations
    echo "$RUN_RED" > "$MOCK_DIR/ci-runs"

    run deploy
    assert_failure
    assert_output --partial "ci-unified run of"
    assert_output --partial "failed"
    assert_output --partial "--allow-red-ci"
    assert_nothing_changed
    run cat "$MOCK_DIR/github.log"
    assert_output --partial "head_sha=$NEW"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "its ci-unified run failed. Nothing was changed."
}

@test "deploy.sh: --allow-red-ci deploys a commit whose ci-unified run failed" {
    compose_at_commit automations
    echo "$RUN_RED" > "$MOCK_DIR/ci-runs"

    run deploy --allow-red-ci
    assert_success
    assert_output --partial "--allow-red-ci"
    assert_output --partial "Deployment successful"
    [ ! -e "$MOCK_DIR/github.log" ]
    assert_equal "$(cat "$VERSION_FILE")" "$NEW"
}

@test "deploy.sh: waits for a ci-unified run that is still going, then deploys" {
    compose_at_commit automations
    printf '%s\n' '{"workflow_runs":[]}' "$RUN_BUSY" "$RUN_OK" > "$MOCK_DIR/ci-runs"
    export CI_WAIT_INTERVAL=0

    run deploy
    assert_success
    assert_equal "$(grep -c "is pending; checking again" <<<"$output")" "2"
    assert_output --partial "Deployment successful"
}

@test "deploy.sh: a green force_rebuild run makes a commit with a red push run deployable" {
    compose_at_commit automations
    echo '{"workflow_runs":[{"status":"completed","conclusion":"success"},{"status":"completed","conclusion":"failure"}]}' > "$MOCK_DIR/ci-runs"

    run deploy
    assert_success
    assert_output --partial "Deployment successful"
}

@test "deploy.sh: a green pull request run does not count" {
    compose_at_commit automations
    echo '{"workflow_runs":[{"event":"pull_request","status":"completed","conclusion":"success"},{"event":"push","status":"completed","conclusion":"failure"}]}' > "$MOCK_DIR/ci-runs"

    run deploy
    assert_failure
    assert_output --partial "ci-unified run of ${NEW:0:8} failed"
    assert_nothing_changed
}

@test "deploy.sh: GitHub that does not answer stops the deploy when the wait runs out" {
    compose_at_commit automations
    echo down > "$MOCK_DIR/ci-runs"
    export CI_WAIT_SECONDS=0

    run deploy
    assert_failure
    assert_output --partial "was not green after 0 s (last state: unknown)"
    assert_nothing_changed
}

@test "deploy.sh: a tag that is not a known commit is refused without --allow-red-ci" {
    run deploy --tag feature-x
    assert_failure
    assert_output --partial "feature-x is not a commit this repository knows"
    assert_nothing_changed
}

@test "deploy.sh: data that is not on ZFS stops the deploy before anything is touched" {
    : > "$MOCK_DIR/zfs/datasets"

    run deploy
    assert_failure
    assert_output --partial "not on ZFS"
    run calls
    refute_output --partial "compose pull"
    refute_output --partial "compose up"
}

@test "deploy.sh: --skip-snapshot deploys without a snapshot" {
    : > "$MOCK_DIR/zfs/datasets"
    mark_changed automations

    run deploy --skip-snapshot
    assert_success
    assert_output --partial "Skipping the snapshot"
    run grep -sc "^zfs snapshot" "$MOCK_DIR/zfs/calls.log"
    assert_output --regexp "^0?$"
    run calls
    assert_output --partial "compose up"
}

@test "deploy.sh: the snapshot name is in the deploy log and taken before the pull" {
    recreate_on_up 1 automations img-a2

    run deploy
    assert_success
    log=$(ls "$PROJECT_DIR"/logs/deploy-*.log)
    run grep -E "Snapshot: tank/homy@homy-deploy-[0-9]{8}T[0-9]{6}Z-2222222$" "$log"
    assert_success
    # the short SHA is the version being deployed
    [[ "$(cat "$MOCK_DIR/zfs/snapshots")" == *-2222222 ]]
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "snapshot: tank/homy@homy-deploy-"
}

# --- no stop, only what changed ---------------------------------------------------

@test "deploy.sh: never stops the stack, runs no backup and no down" {
    recreate_on_up 1 automations img-a2

    run deploy
    assert_success
    run calls
    refute_output --partial "compose stop"
    refute_output --partial "compose down"
    refute_output --partial "compose run"
}

@test "deploy.sh: --skip-backup is only the old name of --skip-snapshot and runs no down" {
    run deploy --skip-backup
    assert_success
    run calls
    refute_output --partial "compose down"
    refute_output --partial "compose stop"
    run grep -sc "^zfs snapshot" "$MOCK_DIR/zfs/calls.log"
    assert_output --regexp "^0?$"
}

@test "deploy.sh: up gets only the changed services, with the digest override, --no-deps, --no-build and --pull never" {
    mark_changed automations

    run deploy
    assert_success

    run grep "compose up" "$MOCK_DIR/calls.log"
    assert_output --partial "COMPOSE_FILE=$PROJECT_DIR/docker-compose.yml:$PROJECT_DIR/docker-compose.deploy.yml"
    # --no-deps: compose 2.18 would otherwise also recreate every dependent
    assert_output --regexp "compose up -d --no-build --pull never --no-deps automations$"
    refute_output --partial "volman"

    assert_equal "$(jq -r '.services.automations.image' "$PROJECT_DIR/docker-compose.deploy.yml")" "ghcr.io/groupsky/homy/automations@sha256:aaaa"
}

@test "deploy.sh: pulls with the committed compose files and the new tag" {
    run deploy
    assert_success
    run grep "compose pull" "$MOCK_DIR/calls.log"
    assert_output "COMPOSE_FILE=$PROJECT_DIR/docker-compose.yml IMAGE_TAG=$NEW docker compose pull"
}

@test "deploy.sh: logs the predicted recreations before up" {
    printf 'automations hash-automations-NEW\nha hash-ha\n' > "$MOCK_DIR/hashes"
    recreate_on_up 1 automations img-a2

    run deploy
    assert_success
    assert_output --partial "Services to recreate: automations"
}

@test "deploy.sh: one changed stateless service is the only one recreated and gated" {
    recreate_on_up 1 automations img-a2

    run deploy
    assert_success
    assert_output --partial "Recreated or started: automations"
    assert_output --partial "Health gate: waiting up to 0s for: automations"
    refute_output --partial "ha: healthy"
    assert_output --partial "Deployment successful!"
    assert_equal "$(cat "$VERSION_FILE")" "$NEW"
    assert_equal "$(cat "$PREVIOUS_VERSION_FILE")" "$OLD"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "Deployment successful: 22222222 (recreated: automations;"
}

@test "deploy.sh: a deploy that changes nothing restarts nothing" {
    run deploy
    assert_success
    assert_output --partial "Recreated or started: none"
    assert_output --partial "no service was recreated, nothing to check"
    assert_equal "$(cat "$VERSION_FILE")" "$NEW"
}

@test "deploy.sh: refuses to run on docker-compose v1, before touching anything" {
    export MOCK_COMPOSE_VERSION="docker-compose version 1.27.4, build 40524192"

    run deploy
    assert_failure
    assert_output --partial "docker compose v2 or newer is required"
    run cat "$GIT_CALLS"
    refute_output --partial "fetch"
    [ ! -s "$MOCK_DIR/zfs/snapshots" ]
}

# --- the gate and the rollback --------------------------------------------------

@test "deploy.sh: a failed gate on a stateless service rolls code and images back, restoring no data" {
    recreate_on_up 1 automations img-a2 exited
    recreate_on_up 2 automations img-a1 running

    run deploy
    assert_failure
    assert_output --partial "Deployment failed: unhealthy: automations"
    assert_output --partial "Rolling back code, config and images to $OLD (no data is restored)"
    assert_output --partial "Rollback to $OLD complete"

    # code back to the last good commit, previous images pulled and pinned, up again
    run cat "$GIT_CALLS"
    assert_line "-c submodule.recurse=false checkout $OLD"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
    run grep "compose pull" "$MOCK_DIR/calls.log"
    assert_line --index 1 --partial "IMAGE_TAG=$OLD docker compose pull"
    assert_equal "$(up_count)" "2"

    # no data restore of any kind
    run calls
    refute_output --partial "compose run"
    refute_output --partial "compose stop"
    run cat "$MOCK_DIR/zfs/calls.log"
    refute_output --partial "rollback"

    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "failed (unhealthy: automations"
    assert_output --partial "Rolled back to 11111111 after the failed deployment of 22222222. No data was restored."
}

@test "deploy.sh: a failed up is a failed deploy and is rolled back" {
    mark_changed automations
    touch "$MOCK_DIR/up.1.fail"

    run deploy
    assert_failure
    assert_output --partial "docker compose up failed"
    assert_output --partial "Rolling back code, config and images"
    assert_equal "$(up_count)" "2"
}

@test "deploy.sh: a stateful service with a new image is not rolled back; it is left for the manual restore" {
    recreate_on_up 1 ha img-h2 running unhealthy

    run deploy
    assert_failure
    assert_output --partial "Not rolling back: the image of stateful service(s) ha changed"
    assert_output --regexp "sudo scripts/restore-snapshot.sh --no-start --snapshot tank/homy@homy-deploy-[0-9]{8}T[0-9]{6}Z-2222222 ha"
    assert_equal "$(up_count)" "1"
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "1"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "CRITICAL: Deployment of 22222222 failed"
    assert_output --partial "NOT rolled back"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
}

@test "deploy.sh: a stateful service recreated for a config change only is rolled back with the rest" {
    recreate_on_up 1 ha img-h1 running unhealthy
    recreate_on_up 2 ha img-h1 running healthy

    run deploy
    assert_failure
    refute_output --partial "Not rolling back"
    assert_output --partial "Rollback to $OLD complete"
    assert_equal "$(up_count)" "2"
}

@test "deploy.sh: a gate that cannot check fails the deploy loudly, without success and without rollback" {
    recreate_on_up 1 automations img-a2
    # after up, docker inspect answers once (the state after up), then fails
    echo 'echo 1 > "$MOCK_DIR/inspect-budget"' > "$MOCK_DIR/up.1.sh"

    run deploy
    assert_failure
    assert_output --partial "Health gate cannot check"
    assert_output --partial "health gate could not check the services"
    refute_output --partial "Deployment successful"
    assert_equal "$(up_count)" "1"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "the health gate could NOT check the services"
}

@test "deploy.sh: container state unreadable after up is a gate that cannot check, not success" {
    recreate_on_up 1 automations img-a2
    echo 'touch "$MOCK_DIR/fail-inspect"' > "$MOCK_DIR/up.1.sh"

    run deploy
    assert_failure
    assert_output --partial "health gate could not check the services"
    refute_output --partial "Deployment successful"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
}

@test "deploy.sh: a rollback that fails its own gate is reported as critical" {
    recreate_on_up 1 automations img-a2 exited
    recreate_on_up 2 automations img-a1 exited

    run deploy
    assert_failure
    assert_output --partial "Rollback failed"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "CRITICAL: Rollback of 22222222 to 11111111 failed"
}

@test "deploy.sh: without a recorded previous version nothing is rolled back" {
    rm -f "$VERSION_FILE"
    recreate_on_up 1 automations img-a2 exited

    run deploy
    assert_failure
    assert_output --partial "The previous version (unknown in $VERSION_FILE) is not a known commit SHA"
    assert_equal "$(up_count)" "1"
}

@test "deploy.sh: a pull failure puts the code back and restarts nothing" {
    touch "$MOCK_DIR/fail-pull"

    run deploy
    assert_failure
    assert_output --partial "Failed to pull images from GHCR"
    assert_equal "$(up_count)" "0"
    run cat "$GIT_CALLS"
    assert_line "-c submodule.recurse=false checkout $OLD"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
}

# --- submodules (#2160) -----------------------------------------------------------

# Two submodules: "component" (mounted by ha) and "tool" (a test tool). Each is at
# old-<name> until `git submodule update` moves it to what HEAD records. A name
# in $MOCK_DIR/fail-submodules cannot be moved to the new commit; with
# $MOCK_DIR/fail-submodules-after-up nothing can be moved after the first up.
mock_submodules() {
    local name
    for name in component tool; do
        mkdir -p "$PROJECT_DIR/sub/$name"
        touch "$PROJECT_DIR/sub/$name/.git"
        echo "old-$name" > "$MOCK_DIR/at-$name"
    done
    : > "$MOCK_DIR/fail-submodules"
    mv "$MOCK_BIN/git" "$MOCK_BIN/git-main"
    cat > "$MOCK_BIN/git" <<EOF
#!/bin/bash
version=old
[ "\$(cat "\$MOCK_DIR/head")" = "$NEW" ] && version=new
case "\$*" in
    "ls-tree -r HEAD")
        printf '100644 blob 0\\tdocker-compose.yml\\n'
        for name in component tool; do printf '160000 commit %s\\tsub/%s\\n' "\$version-\$name" "\$name"; done
        exit 0 ;;
    "-C sub/"*" rev-parse --verify -q HEAD") cat "\$MOCK_DIR/at-\${2#sub/}"; exit 0 ;;
    "-C sub/"*" ls-files") echo file; exit 0 ;;
    "submodule update"*)
        echo "\$*" >> "\$GIT_CALLS"
        rc=0
        for name in component tool; do
            case "\$*" in *" -- "*) [[ "\$*" == *" -- sub/\$name" ]] || continue ;; esac
            if { [ "\$version" = new ] && grep -qx "\$name" "\$MOCK_DIR/fail-submodules"; } ||
               { [ -e "\$MOCK_DIR/fail-submodules-after-up" ] && [ -e "\$MOCK_DIR/up-count" ]; }; then
                echo "fatal: unable to access the remote of \$name" >&2; rc=1
            else
                echo "\$version-\$name" > "\$MOCK_DIR/at-\$name"
            fi
        done
        exit "\$rc" ;;
esac
exec "$MOCK_BIN/git-main" "\$@"
EOF
    chmod +x "$MOCK_BIN/git"
    jq --arg s "$PROJECT_DIR/sub/component/src" \
        '.services.ha.volumes += [{type: "bind", source: $s, target: "/config/c", read_only: true}]' \
        "$MOCK_DIR/config.json" > "$MOCK_DIR/config.tmp"
    mv "$MOCK_DIR/config.tmp" "$MOCK_DIR/config.json"
}

@test "deploy.sh: a mounted submodule that cannot be updated stops the deploy before the pull and any restart (#2160)" {
    mock_submodules
    echo component > "$MOCK_DIR/fail-submodules"
    recreate_on_up 1 ha img-h1 running healthy

    run deploy
    assert_failure
    assert_output --partial "Submodule sub/component is at old-component, but this version needs new-component"
    assert_output --partial "a service mounts sub/component. Nothing was restarted."
    refute_output --partial "sub/tool is at"
    assert_equal "$(up_count)" "0"
    run calls
    refute_output --partial "compose pull"
    [ ! -s "$MOCK_DIR/zfs/snapshots" ]
    # the old code is back, and with it the submodules it records
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
    assert_equal "$(cat "$MOCK_DIR/at-component")" "old-component"
    assert_equal "$(cat "$MOCK_DIR/at-tool")" "old-tool"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
    [ ! -e "$PROJECT_DIR/.deploy-blocked" ]
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "Deployment of 22222222 stopped: the submodule update failed, and a service mounts sub/component. Nothing was restarted."

    # nothing is blocked: the next try works once the submodule can be updated
    : > "$MOCK_DIR/fail-submodules"
    run deploy
    assert_success
    assert_equal "$(cat "$MOCK_DIR/at-component")" "new-component"
}

@test "deploy.sh: the same stop with --tag SHA (#2160)" {
    mock_submodules
    echo component > "$MOCK_DIR/fail-submodules"

    run deploy --tag "$NEW"
    assert_failure
    assert_output --partial "a service mounts sub/component. Nothing was restarted."
    assert_equal "$(up_count)" "0"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
}

@test "deploy.sh: a test submodule that cannot be updated does not stop the deploy (#2160)" {
    mock_submodules
    echo tool > "$MOCK_DIR/fail-submodules"
    recreate_on_up 1 automations img-a2

    run deploy
    assert_success
    assert_output --partial "WARNING: submodule update failed"
    assert_output --partial "Deployment successful"
    assert_equal "$(cat "$MOCK_DIR/at-component")" "new-component"
    assert_equal "$(cat "$MOCK_DIR/at-tool")" "old-tool"
    assert_equal "$(cat "$VERSION_FILE")" "$NEW"
}

@test "deploy.sh: a redeploy of the recorded version, the way back after a failed deploy, goes on (#2160)" {
    mock_submodules
    echo component > "$MOCK_DIR/fail-submodules"
    echo "$NEW" > "$VERSION_FILE"
    recreate_on_up 1 automations img-a2

    run deploy --tag "$NEW" --force
    assert_success
    assert_output --partial "Submodule sub/component is at old-component, but this version needs new-component"
    assert_equal "$(up_count)" "1"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "a service mounts sub/component. Going on"
}

@test "deploy.sh: a submodule never stops the rollback of a failed deploy (#2160)" {
    mock_submodules
    touch "$MOCK_DIR/fail-submodules-after-up"
    recreate_on_up 1 automations img-a2 exited
    recreate_on_up 2 automations img-a1 running

    run deploy
    assert_failure
    assert_output --partial "WARNING: submodule update failed"
    assert_output --partial "Rollback to $OLD complete"
    assert_equal "$(up_count)" "2"
}

# --- a failed deploy that was not rolled back blocks the next one --------------

@test "deploy.sh: a stateful block records how to recover and blocks the next deploy" {
    recreate_on_up 1 ha img-h2 running unhealthy

    run deploy
    assert_failure
    assert_output --partial "restore-snapshot.sh --no-start --snapshot tank/homy@homy-deploy-"
    assert_output --partial "scripts/deploy.sh --tag $OLD --force"
    [ -f "$PROJECT_DIR/.deploy-blocked" ]
    run cat "$PROJECT_DIR/.deploy-blocked"
    assert_output --partial "stateful service(s) ha got a new image"

    # the next deploy (nothing would change now) must not report success
    : > "$MOCK_DIR/notify.log"
    run deploy --force
    assert_failure
    assert_output --partial "Deploying is blocked"
    refute_output --partial "Deployment successful"
    assert_equal "$(up_count)" "1"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "Deployment refused"
}

# git cannot check OLD out any more
fail_checkout_of_old() {
    sed -i "s|^case \"\\\$\*\" in|case \"\$*\" in *\"checkout $OLD\"\|*\"checkout --force $OLD\") echo 'fatal: mock checkout' >\&2; exit 1 ;; esac\n&|" "$MOCK_BIN/git"
}

@test "deploy.sh: code that cannot be put back is reported and blocks the next deploy (#2067)" {
    touch "$MOCK_DIR/zfs/fail-snapshot"
    fail_checkout_of_old

    run deploy
    assert_failure
    assert_output --partial "Could not put the code back to $OLD"
    assert_equal "$(cat "$MOCK_DIR/head")" "$NEW"
    assert_equal "$(up_count)" "0"
    run cat "$PROJECT_DIR/.deploy-blocked"
    assert_output --partial "the code could not be put back to $OLD"
    assert_output --partial "checkout $OLD && git submodule update --init --recursive"
    assert_output --partial "snapshot: none was taken"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "CRITICAL"
    assert_output --partial "could NOT be put back"
    # the reason the deploy stopped is still reported
    assert_output --partial "the pre-deploy snapshot failed"

    rm "$MOCK_DIR/zfs/fail-snapshot"
    run deploy
    assert_failure
    assert_output --partial "Deploying is blocked"
    assert_equal "$(up_count)" "0"
}

@test "deploy.sh: code that is put back does not block the next deploy (#2067)" {
    touch "$MOCK_DIR/zfs/fail-snapshot"

    run deploy
    assert_failure
    [ ! -e "$PROJECT_DIR/.deploy-blocked" ]
}

# The host is on a detached commit (OLD), the local master is an older NEW, and
# the pull fails: only the checkout of master moves HEAD
fail_pull_after_checkout_of_master() {
    sed -i -e "s|^    \*\"pull origin master\"\*).*|    *\"pull origin master\"*) echo 'fatal: mock pull' >\&2; exit 1 ;;|" \
           -e "s|^    \*\"checkout master\"\*) ;;|    *\"checkout master\"*) echo $NEW > \"\$MOCK_DIR/head\" ;;|" "$MOCK_BIN/git"
}

@test "deploy.sh: a code pull that fails after the checkout of master puts the code back (#2126)" {
    fail_pull_after_checkout_of_master

    run deploy
    assert_failure
    assert_output --partial "Failed to update code to origin/master"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
    assert_equal "$(up_count)" "0"
    [ ! -e "$PROJECT_DIR/.deploy-blocked" ]
    run cat "$MOCK_DIR/notify.log"
    assert_output "Deployment failed: could not update code. Nothing was restarted."
}

@test "deploy.sh: a failed code pull that cannot be undone blocks the next deploy (#2126)" {
    fail_pull_after_checkout_of_master
    fail_checkout_of_old

    run deploy
    assert_failure
    assert_equal "$(cat "$MOCK_DIR/head")" "$NEW"
    run cat "$PROJECT_DIR/.deploy-blocked"
    assert_output --partial "the code could not be put back to $OLD"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "CRITICAL"
    assert_output --partial "could not update code"
}

@test "deploy.sh: a failed code pull that moved nothing leaves the code alone (#2126)" {
    sed -i "s|^    \*\"pull origin master\"\*).*|    *\"pull origin master\"*) exit 1 ;;|" "$MOCK_BIN/git"

    run deploy
    assert_failure
    refute_output --partial "Putting the code back"
    run grep "checkout $OLD" "$GIT_CALLS"
    assert_failure
}

@test "deploy.sh: a deployed version that cannot be recorded is reported after a good deploy (#2126)" {
    export VERSION_FILE="$TEST_DIR/no-such-dir/.deployed-version"

    run deploy
    assert_failure
    refute_output --partial "Deployment complete"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "done and healthy, but the version could not be recorded"
    assert_output --partial "write $NEW to .deployed-version."
    refute_output --partial "Deployment successful"
    refute_output --partial "Rolling"
}

# atomic_write renames a file next to the target; the version files are refused.
# With an argument, a shell command to run at that moment.
fail_version_files() {
    printf '#!/bin/bash\ncase "${@: -1}" in *-version) %s exit 1 ;; esac\nexec %s "$@"\n' "${1:+$1;}" "$(command -p -v mv)" > "$MOCK_BIN/mv"
    chmod +x "$MOCK_BIN/mv"
}

@test "deploy.sh: version files that cannot be recorded do not stop ha-provision or the notice (#2126)" {
    fail_version_files

    run deploy
    assert_failure
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "write $OLD to .previous-version, and $NEW to .deployed-version."
    assert_output --partial "HA up to date with provision.json"
}

@test "deploy.sh: a full disk (version files and log) after a good deploy still sends the notice (#2126)" {
    fail_version_files 'ln -sf /dev/full "$PROJECT_DIR"/logs/deploy-*.log'

    run deploy
    assert_failure
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "$NEW to .deployed-version."
    assert_output --partial "HA up to date with provision.json"
}

@test "deploy.sh: a block file that cannot be written is reported, and the deploy still says why it stopped (#2067)" {
    touch "$MOCK_DIR/zfs/fail-snapshot"
    fail_checkout_of_old
    export DEPLOY_BLOCK_FILE="$TEST_DIR/no-such-dir/.deploy-blocked"

    run deploy
    assert_failure
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "Further deploys are NOT blocked"
    assert_output --partial "the pre-deploy snapshot failed"
}

@test "deploy.sh: a block file that cannot be written does not stop the notice of a failed gate (#2067)" {
    recreate_on_up 1 automations img-a2
    echo 'echo 1 > "$MOCK_DIR/inspect-budget"' > "$MOCK_DIR/up.1.sh"
    export DEPLOY_BLOCK_FILE="$TEST_DIR/no-such-dir/.deploy-blocked"

    run deploy
    assert_failure
    assert_output --partial "the next deploy is NOT blocked"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "the health gate could NOT check the services"
}

@test "deploy.sh: a gate that could not check blocks the next deploy" {
    recreate_on_up 1 automations img-a2
    echo 'echo 1 > "$MOCK_DIR/inspect-budget"' > "$MOCK_DIR/up.1.sh"

    run deploy
    assert_failure
    [ -f "$PROJECT_DIR/.deploy-blocked" ]
}

@test "deploy.sh: a successful rollback does not block the next deploy" {
    recreate_on_up 1 automations img-a2 exited
    recreate_on_up 2 automations img-a1 running

    run deploy
    assert_failure
    [ ! -e "$PROJECT_DIR/.deploy-blocked" ]
}

@test "deploy.sh: a previous version that is not a commit SHA is not rolled back to" {
    echo "latest" > "$VERSION_FILE"
    recreate_on_up 1 automations img-a2 exited

    run deploy
    assert_failure
    assert_output --partial "is not a known commit SHA"
    assert_equal "$(up_count)" "1"
    [ -f "$PROJECT_DIR/.deploy-blocked" ]
}

@test "deploy.sh: a failed up with unreadable containers never rolls a stateful image back" {
    mark_changed automations
    touch "$MOCK_DIR/up.1.fail"
    echo 'touch "$MOCK_DIR/fail-inspect"' > "$MOCK_DIR/up.1.sh"

    run deploy
    assert_failure
    # nothing is known about what up changed: ha (stateful) may have a new image
    assert_output --partial "Not rolling back: the image of stateful service(s) ha changed"
    assert_equal "$(up_count)" "1"
}

@test "deploy.sh: a previous SHA that is not a known commit is not rolled back to" {
    echo "3333333333333333333333333333333333333333" > "$VERSION_FILE"
    recreate_on_up 1 automations img-a2 exited

    run deploy
    assert_failure
    assert_output --partial "is not a known commit SHA"
    assert_equal "$(up_count)" "1"
    [ -f "$PROJECT_DIR/.deploy-blocked" ]
}

# --- review round 2 ------------------------------------------------------------

@test "deploy.sh: nothing changed means no up at all" {
    run deploy
    assert_success
    assert_output --partial "Nothing to recreate or start"
    run grep -c "compose up" "$MOCK_DIR/calls.log"
    assert_output "0"
}

@test "deploy.sh: a stopped service is started too" {
    jq 'map(if .Id == "c-auto-1" then .State.Status = "exited" | .State.Running = false else . end)' \
        "$MOCK_DIR/containers.json" > "$MOCK_DIR/c2" && mv "$MOCK_DIR/c2" "$MOCK_DIR/containers.json"
    echo 'map(if .Id == "c-auto-1" then .State.Status = "running" | .State.Running = true | .State.StartedAt = "2026-09-25T12:00:00Z" else . end)' > "$MOCK_DIR/up.1.jq"

    run deploy
    assert_success
    run grep "compose up" "$MOCK_DIR/calls.log"
    assert_output --regexp "--no-deps automations$"
}

@test "deploy.sh: when the prediction fails, every long-running service goes to up" {
    touch "$MOCK_DIR/fail-config-hash"

    run deploy
    assert_output --partial "passing all of them to up"
    run grep "compose up" "$MOCK_DIR/calls.log"
    assert_output --regexp "--no-deps automations ha$"
}

@test "deploy.sh: a service with two containers is refused before up" {
    mock_container automations c-auto-old img-a0 exited | jq -s '.' > "$MOCK_DIR/extra.json"
    jq -s 'add' "$MOCK_DIR/containers.json" "$MOCK_DIR/extra.json" > "$MOCK_DIR/c2" && mv "$MOCK_DIR/c2" "$MOCK_DIR/containers.json"
    mark_changed automations

    run deploy
    assert_failure
    assert_output --partial "more than one container: automations"
    assert_equal "$(up_count)" "0"
    # the pins of the running version are not replaced by the refused one
    [ ! -e "$PROJECT_DIR/docker-compose.deploy.yml" ]
}

@test "deploy.sh: an up that hangs is stopped by the timeout and counts as failed" {
    mark_changed automations
    echo 'sleep 30 > /dev/null 2>&1' > "$MOCK_DIR/up.1.sh"
    export COMPOSE_TIMEOUT=1

    run deploy
    assert_failure
    assert_output --partial "docker compose up did not finish within 1s"
    assert_output --partial "Rolling back"
}

@test "deploy.sh: a failed service the rollback does not recreate fails the rollback (host-side cause)" {
    # automations breaks, and the old version recreates nothing: it is still
    # the broken container
    recreate_on_up 1 automations img-a2 exited

    run deploy
    assert_failure
    assert_output --partial "the rollback did not recreate automations"
    refute_output --partial "Rollback to $OLD complete"
    [ -f "$PROJECT_DIR/.deploy-blocked" ]
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "CRITICAL: Rollback of 22222222"
}

@test "deploy.sh: a failed forced redeploy of the running version blocks instead of rolling back" {
    echo "$NEW" > "$VERSION_FILE"
    recreate_on_up 1 automations img-a2 exited

    run deploy --force
    assert_failure
    assert_output --partial "nothing to roll back to"
    assert_equal "$(up_count)" "1"
    [ -f "$PROJECT_DIR/.deploy-blocked" ]
}

@test "deploy.sh: after a failed up, services compose never reached do not fail the rollback" {
    # up is given automations and ha, recreates automations, then fails
    mark_changed ha
    recreate_on_up 1 automations img-a2 exited
    touch "$MOCK_DIR/up.1.fail"
    recreate_on_up 2 automations img-a1 running

    run deploy
    assert_failure
    refute_output --partial "the rollback did not recreate"
    assert_output --partial "Rollback to $OLD complete"
    [ ! -e "$PROJECT_DIR/.deploy-blocked" ]
}

# --- HA provision after the gate (#1878) --------------------------------------

provision_runs() { grep -c "docker run .*ha-provision/index.mjs\$" "$MOCK_DIR/calls.log" || true; }
dry_runs() { grep -c "docker run .*ha-provision/index.mjs --dry-run" "$MOCK_DIR/calls.log" || true; }
http_runs() { grep -c "docker run .*ha-provision/index.mjs --http-only" "$MOCK_DIR/calls.log" || true; }

@test "deploy.sh: a changed provision.json is applied after the gate, then checked with a dry run" {
    touch "$MOCK_DIR/provision-changed"
    recreate_on_up 1 automations img-a2
    echo "dashboard dashboard-x: save the config from provision.json" > "$MOCK_DIR/provision.out"
    echo "dashboard dashboard-x: up to date" > "$MOCK_DIR/provision-dry.out"

    run deploy
    assert_success
    assert_equal "$(provision_runs)" 1
    assert_equal "$(dry_runs)" 1
    assert_equal "$(http_runs)" 0
    # apply comes after up, the dry run after the apply
    up_line=$(grep -n "compose up" "$MOCK_DIR/calls.log" | tail -n1 | cut -d: -f1)
    run_line=$(grep -n "docker run" "$MOCK_DIR/calls.log" | head -n1 | cut -d: -f1)
    [ "$run_line" -gt "$up_line" ]
    run grep -h "" "$PROJECT_DIR"/logs/deploy-*.log
    assert_output --partial "save the config from provision.json"
    assert_output --partial "HA provision: provision.json applied, HA up to date"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "provision.json applied, HA up to date"
    # compared the running commit with the new one, on the file and the script
    run grep "^diff" "$GIT_CALLS"
    assert_output --partial "$OLD $NEW -- config/home-assistant/provision.json scripts/ha-provision"
    assert_equal "$(cat "$VERSION_FILE")" "$NEW"
}

@test "deploy.sh: an unchanged provision.json gets only the proxy trust step and the dry run" {
    run deploy
    assert_success
    assert_equal "$(provision_runs)" 0
    assert_equal "$(http_runs)" 1
    assert_equal "$(dry_runs)" 1
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "HA up to date with provision.json"
}

@test "deploy.sh: a UI edit found by the dry run is reported, not overwritten" {
    printf '%s\n' "dashboard dashboard-x: would save the config from provision.json" '  before: {}' > "$MOCK_DIR/provision-dry.out"

    run deploy
    assert_success
    assert_equal "$(provision_runs)" 0
    assert_output --partial "HA differs from provision.json"
    run grep -h "" "$PROJECT_DIR"/logs/deploy-*.log
    assert_output --partial "would save the config from provision.json"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "not overwritten"
}

@test "deploy.sh: a failed ha-provision does not fail or roll back the deploy, and says how to run it" {
    touch "$MOCK_DIR/provision-changed" "$MOCK_DIR/provision.fail"
    recreate_on_up 1 automations img-a2
    echo "Error: connection refused" > "$MOCK_DIR/provision.out"

    run deploy
    assert_success
    assert_equal "$(up_count)" 1
    assert_output --partial "ha-provision failed. HA is running; run it by hand: docker run"
    assert_equal "$(cat "$VERSION_FILE")" "$NEW"
    [ ! -e "$PROJECT_DIR/.deploy-blocked" ]
    run grep -h "" "$PROJECT_DIR"/logs/deploy-*.log
    assert_output --partial "Error: connection refused"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "Deployment successful"
    assert_output --partial "ha-provision FAILED, run it by hand"
}

@test "deploy.sh: a failed dry run does not fail the deploy" {
    touch "$MOCK_DIR/provision-dry.fail"

    run deploy
    assert_success
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "ha-provision dry run FAILED"
}

@test "deploy.sh: a missing ha_provision_token is a warning, not a failure" {
    rm "$PROJECT_DIR/secrets/ha_provision_token"
    touch "$MOCK_DIR/provision-changed"

    run deploy
    assert_success
    assert_output --partial "WARNING: No ha_provision_token secret"
    assert_equal "$(provision_runs)" 0
    assert_equal "$(dry_runs)" 0
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "ha-provision skipped: no ha_provision_token secret"
}

@test "deploy.sh: a failed gate never applies the new provision.json, so the rollback leaves HA on the old one" {
    touch "$MOCK_DIR/provision-changed"
    recreate_on_up 1 automations img-a2 exited
    recreate_on_up 2 automations img-a1

    run deploy
    assert_failure
    assert_output --partial "Rollback to $OLD complete"
    run grep -c "docker run" "$MOCK_DIR/calls.log"
    assert_output "0"
}

@test "deploy.sh: a deploy back to an older provision.json applies it" {
    # the manual recovery after a deploy of NEW: deploy.sh --tag <OLD>
    echo "$NEW" > "$VERSION_FILE"
    touch "$MOCK_DIR/provision-changed"

    run deploy --tag "$OLD"
    assert_success
    assert_equal "$(provision_runs)" 1
    run grep "^diff" "$GIT_CALLS"
    assert_output --partial "$NEW $OLD -- config/home-assistant/provision.json"
    run grep "docker run" "$MOCK_DIR/calls.log"
    assert_output --partial "--init --network homy_automation"
    assert_output --partial "ha_provision_token:/run/secrets/ha_provision_token:ro"
}

@test "deploy.sh: a failed proxy trust step is reported and does not fail the deploy (#1820)" {
    : > "$MOCK_DIR/provision.fail"

    run deploy
    assert_success
    assert_output --partial "ha-provision --http-only failed"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "FAILED to set HA's proxy trust"
}

@test "deploy.sh: ha-provision gets the proxy address from PROXY_BACKEND_ADDRESS (#1820)" {
    echo "PROXY_BACKEND_ADDRESS=192.0.2.11" > "$PROJECT_DIR/.env"
    touch "$MOCK_DIR/provision-changed"

    run deploy
    assert_success
    run grep "docker run" "$MOCK_DIR/calls.log"
    assert_output --partial "-e TRUSTED_PROXIES=192.0.2.11"
}

@test "deploy.sh: a dry run that still differs after the apply is reported" {
    touch "$MOCK_DIR/provision-changed"
    echo "dashboard dashboard-x: save the config from provision.json" > "$MOCK_DIR/provision.out"
    echo "dashboard dashboard-x: would save the config from provision.json" > "$MOCK_DIR/provision-dry.out"

    run deploy
    assert_success
    assert_output --partial "HA still differs from provision.json after ha-provision"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "the dry run still shows changes"
}

@test "deploy.sh: ha-provision is tried again while HA is still starting" {
    touch "$MOCK_DIR/provision-changed"
    echo 2 > "$MOCK_DIR/provision.fail"

    run deploy
    assert_success
    assert_equal "$(provision_runs)" 3
    assert_output --partial "ha-provision try 1 failed (HA may still be starting)"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "provision.json applied, HA up to date"
}

@test "deploy.sh: a dry run that fails and then works counts only its last output" {
    echo 1 > "$MOCK_DIR/provision-dry.fail"

    run deploy
    assert_success
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "HA up to date with provision.json"
}

@test "deploy.sh: a change to only the docs or tests of ha-provision is not a change" {
    printf '%s\n' scripts/ha-provision/README.md scripts/ha-provision/lib.test.mjs > "$MOCK_DIR/changed-files"

    run deploy
    assert_success
    assert_equal "$(provision_runs)" 0
    assert_equal "$(dry_runs)" 1
}

@test "deploy.sh: a change to the ha-provision code or to provision.json is a change" {
    printf '%s\n' scripts/ha-provision/README.md scripts/ha-provision/lib.mjs > "$MOCK_DIR/changed-files"
    run deploy
    assert_success
    assert_equal "$(provision_runs)" 1

    rm -rf "$MOCK_DIR/diff-repo" "$MOCK_DIR/calls.log"
    echo "$OLD" > "$VERSION_FILE"
    echo config/home-assistant/provision.json > "$MOCK_DIR/changed-files"
    run deploy
    assert_success
    assert_equal "$(provision_runs)" 1
}

# --- A failed or skipped apply stays pending (#1965) --------------------------

PENDING() { echo "$PROJECT_DIR/.ha-provision-pending"; }

@test "deploy.sh: a failed apply leaves a marker, and the next deploy with no file change applies it (#1965)" {
    echo "PROXY_BACKEND_ADDRESS=192.0.2.11" > "$PROJECT_DIR/.env"
    echo "HA_GRAFANA_BASE_URL=https://grafana.example" >> "$PROJECT_DIR/.env"
    touch "$MOCK_DIR/provision-changed" "$MOCK_DIR/provision.fail"
    run deploy
    assert_success
    assert_equal "$(cat "$(PENDING)")" "$NEW"
    # the hand command has every -e value of the deploy's own run
    assert_output --partial "run it by hand: docker run"
    assert_output --partial "-e HA_GRAFANA_BASE_URL=https://grafana.example -e TRUSTED_PROXIES=192.0.2.11"
    assert_output --partial "after a good run, delete $(PENDING)"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "the apply is still pending"

    # next deploy, to another commit with the same provision.json
    rm "$MOCK_DIR/provision-changed" "$MOCK_DIR/provision.fail" "$MOCK_DIR/calls.log"
    : > "$MOCK_DIR/notify.log"
    run deploy --tag "$OLD"
    assert_success
    assert_equal "$(provision_runs)" 1
    assert_equal "$(http_runs)" 0
    assert_output --partial "An earlier apply of provision.json is pending (from ${NEW:0:7})"
    [ ! -e "$(PENDING)" ]
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "also the pending apply from ${NEW:0:7}"
}

@test "deploy.sh: a skipped apply (no token) leaves a marker, and a later deploy applies it (#1965)" {
    mv "$PROJECT_DIR/secrets/ha_provision_token" "$MOCK_DIR/token"
    touch "$MOCK_DIR/provision-changed"
    run deploy
    assert_success
    assert_equal "$(provision_runs)" 0
    assert_equal "$(cat "$(PENDING)")" "$NEW"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "no ha_provision_token secret; the apply of provision.json is still pending"

    mv "$MOCK_DIR/token" "$PROJECT_DIR/secrets/ha_provision_token"
    rm "$MOCK_DIR/provision-changed"
    run deploy --tag "$OLD"
    assert_success
    assert_equal "$(provision_runs)" 1
    [ ! -e "$(PENDING)" ]
}

@test "deploy.sh: a skip with no file change and no marker leaves no marker (#1965)" {
    rm "$PROJECT_DIR/secrets/ha_provision_token"
    run deploy
    assert_success
    [ ! -e "$(PENDING)" ]
}

@test "deploy.sh: the marker stays while the dry run still differs after the apply (#1965)" {
    echo "$OLD" > "$(PENDING)"
    echo "dashboard dashboard-x: would save the config from provision.json" > "$MOCK_DIR/provision-dry.out"
    run deploy
    assert_success
    assert_equal "$(provision_runs)" 1
    assert_equal "$(cat "$(PENDING)")" "$NEW"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "the apply is still pending"
}

@test "deploy.sh: a rollback after a failed gate leaves the marker as it was (#1965)" {
    echo "$OLD" > "$(PENDING)"
    recreate_on_up 1 automations img-a2 exited
    recreate_on_up 2 automations img-a1
    run deploy
    assert_failure
    assert_output --partial "Rollback to $OLD complete"
    assert_equal "$(cat "$(PENDING)")" "$OLD"
    run grep -c "docker run" "$MOCK_DIR/calls.log"
    assert_output "0"
}

@test "deploy.sh: no marker and a difference gives only the UI-edit warning (#1965)" {
    printf '%s\n' "dashboard dashboard-x: would save the config from provision.json" > "$MOCK_DIR/provision-dry.out"
    run deploy
    assert_success
    assert_equal "$(provision_runs)" 0
    assert_output --partial "an edit in the HA UI?"
    [ ! -e "$(PENDING)" ]
}

# --- --digests: deploy exactly the digests CI recorded and signed (#2031) ------

H64() { printf "$1%.0s" {1..64}; }
D_AUTO="ghcr.io/groupsky/homy/automations@sha256:$(H64 a)"
D_HA="ghcr.io/groupsky/homy/homeassistant@sha256:$(H64 c)"
D_VOLMAN="ghcr.io/groupsky/homy/volman@sha256:$(H64 d)"

# The release assets of commit $1 (default NEW): image-digests.json with the
# services JSON $2 (default: all three services), the sources JSON $3 (default:
# none) and its signature bundle
digests_release() {
    local commit="${1:-$NEW}"
    local services="${2:-$(jq -n --arg a "$D_AUTO" --arg h "$D_HA" --arg v "$D_VOLMAN" '{automations: $a, ha: $h, volman: $v}')}"
    local sources="${3:-null}"
    mkdir -p "$MOCK_DIR/release"
    jq -n --arg c "$commit" --argjson s "$services" --argjson src "$sources" \
        '{schema: 1, repository: "groupsky/homy", commit: $c, services: $s}
         + (if $src == null then {} else {sources: $src} end)' > "$MOCK_DIR/release/image-digests.json"
    echo '{"mediaType": "application/vnd.dev.sigstore.bundle.v0.3+json"}' > "$MOCK_DIR/release/image-digests.sigstore.json"
    # what the pull by digest leaves on the host
    jq --argjson s "$services" '. + [$s[] | {RepoTags: [], RepoDigests: [.]}]' "$MOCK_DIR/images.json" > "$MOCK_DIR/images.tmp"
    mv "$MOCK_DIR/images.tmp" "$MOCK_DIR/images.json"
}

# Every registry or image lookup deploy.sh made: manifest checks, image
# inspects and pulls
lookups() { grep -E 'docker (manifest|image|pull)' "$MOCK_DIR/calls.log" || true; }

@test "deploy.sh --digests: a signed file deploys exactly its digests" {
    digests_release
    mark_changed automations

    run deploy --digests
    assert_success
    assert_output --partial "Deployment successful"

    # the file and its bundle of exactly this commit, from the release
    run cat "$MOCK_DIR/release.log"
    assert_output --partial "releases/download/image-digests-$NEW/image-digests.json"
    assert_output --partial "releases/download/image-digests-$NEW/image-digests.sigstore.json"

    # signed by ci-unified on master, for this commit
    run cat "$MOCK_DIR/gh.log"
    assert_output --partial "attestation verify"
    assert_output --partial "--bundle"
    assert_output --partial "--repo groupsky/homy"
    assert_output --partial "--cert-identity https://github.com/groupsky/homy/.github/workflows/ci-unified.yml@refs/heads/master"
    assert_output --partial "--cert-oidc-issuer https://token.actions.githubusercontent.com"
    assert_output --partial "--source-ref refs/heads/master"
    assert_output --partial "--source-digest $NEW"

    # pulled and pinned to the file's digests
    run grep "compose pull" "$MOCK_DIR/calls.log"
    assert_output --regexp "COMPOSE_FILE=$PROJECT_DIR/docker-compose.yml:[^ ]*/override.json "
    assert_equal "$(jq -r '.services.automations.image' "$PROJECT_DIR/docker-compose.deploy.yml")" "$D_AUTO"
    assert_equal "$(jq -r '.services.ha.image' "$PROJECT_DIR/docker-compose.deploy.yml")" "$D_HA"
    assert_equal "$(jq -r '.services.volman.image' "$PROJECT_DIR/docker-compose.deploy.yml")" "$D_VOLMAN"
    assert_equal "$(cat "$VERSION_FILE")" "$NEW"
    # the code is checked out at exactly that commit
    run cat "$GIT_CALLS"
    assert_line "-c submodule.recurse=false checkout $NEW"
}

@test "deploy.sh --digests: a first pull that times out is tried again with the digest override each time" {
    digests_release
    mark_changed automations
    echo 1 > "$MOCK_DIR/fail-pull-times"
    export PULL_RETRY_DELAY=0

    run deploy --digests
    assert_success
    run grep "compose pull" "$MOCK_DIR/calls.log"
    assert_equal "${#lines[@]}" "2"
    assert_line --index 0 --regexp "docker-compose.yml:[^ ]*/override.json IMAGE_TAG=$NEW docker compose pull"
    assert_line --index 1 --regexp "docker-compose.yml:[^ ]*/override.json IMAGE_TAG=$NEW docker compose pull"
    run head -n 1 "$MOCK_DIR/pull-limit.log"
    assert_output "1"
}

@test "deploy.sh --digests: one failed digest lookup is tried again before the digest counts as missing" {
    digests_release
    mark_changed automations
    export PULL_RETRY_DELAY=0
    registry_misses "$D_AUTO" 2

    run deploy --digests
    assert_success
    run grep -c "docker manifest inspect $D_AUTO" "$MOCK_DIR/calls.log"
    assert_output "3"
}

@test "deploy.sh --digests: a digest that stays missing stops the deploy after PULL_ATTEMPTS lookups" {
    digests_release
    export PULL_RETRY_DELAY=0 PULL_ATTEMPTS=2
    registry_misses "$D_AUTO" always

    run deploy --digests
    assert_failure
    assert_output --partial "is not in the registry"
    run grep -c "docker manifest inspect $D_AUTO" "$MOCK_DIR/calls.log"
    assert_output "2"
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "0"
}

@test "deploy.sh: a snapshot.sh of the target revision that does not know --expect-dataset still works (rollback by --tag)" {
    # an older revision's snapshot.sh: unknown options are refused
    mv "$PROJECT_DIR/scripts/snapshot.sh" "$PROJECT_DIR/scripts/snapshot-real.sh"
    cat > "$PROJECT_DIR/scripts/snapshot.sh" <<'OLDSNAP'
#!/bin/bash
for a in "$@"; do
    [ "$a" != "--expect-dataset" ] || { echo "Unknown option: --expect-dataset" >&2; exit 1; }
done
exec "$(dirname "$0")/snapshot-real.sh" "$@"
OLDSNAP
    chmod +x "$PROJECT_DIR/scripts/snapshot.sh"

    run deploy
    assert_success
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "1"
}

# An older snapshot.sh: --check succeeds but prints no dataset. With
# SILENT_AFTER=n, the first n checks still print it (the running revision is
# new, the target revision is old).
old_check_snapshot() {
    mv "$PROJECT_DIR/scripts/snapshot.sh" "$PROJECT_DIR/scripts/snapshot-real.sh"
    cat > "$PROJECT_DIR/scripts/snapshot.sh" <<'OLDSNAP'
#!/bin/bash
real="$(dirname "$0")/snapshot-real.sh"
if [ "${1:-}" = "--check" ]; then
    count_file="$MOCK_DIR/check-count"
    n=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))
    echo "$n" > "$count_file"
    if [ "$n" -le "${SILENT_AFTER:-0}" ]; then
        exec "$real" "$@"
    fi
    "$real" "$@" > /dev/null
    exit $?
fi
exec "$real" "$@"
OLDSNAP
    chmod +x "$PROJECT_DIR/scripts/snapshot.sh"
}

@test "deploy.sh: the first deploy works while the running snapshot.sh --check prints no dataset" {
    old_check_snapshot
    run deploy
    assert_success
    assert_output --partial "the snapshot's dataset was not compared"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "1"
}

@test "deploy.sh: a target snapshot.sh whose --check prints no dataset is still checked by the snapshot name" {
    old_check_snapshot
    export SILENT_AFTER=1
    DATA2="$TEST_DIR/tank/other"
    mkdir -p "$DATA2/home-assistant"
    printf '%s\t%s\n' "$DATA" "tank/homy" "$DATA2" "tank/other" > "$MOCK_DIR/zfs/datasets"
    jq --arg d "$DATA2" '.services.ha.volumes[0].source = ($d + "/home-assistant")' "$MOCK_DIR/config.json" > "$MOCK_DIR/config-after-pull.json"

    run deploy
    assert_failure
    assert_output --partial "is not of the running stack's dataset tank/homy"
    assert_equal "$(up_count)" "0"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
}

@test "deploy.sh: keeps a COMPOSE_PARALLEL_LIMIT from the project's .env" {
    unset COMPOSE_PARALLEL_LIMIT
    echo "COMPOSE_PARALLEL_LIMIT=3" >> "$PROJECT_DIR/.env"
    run deploy
    assert_success
    run head -n 1 "$MOCK_DIR/pull-limit.log"
    assert_output "3"
}

@test "deploy.sh: COMPOSE_PARALLEL_LIMIT in .env may have quotes and a comment (#2067)" {
    unset COMPOSE_PARALLEL_LIMIT
    echo 'COMPOSE_PARALLEL_LIMIT="3" # not too many' >> "$PROJECT_DIR/.env"
    run deploy
    assert_success
    run head -n 1 "$MOCK_DIR/pull-limit.log"
    assert_output "3"
}

@test "deploy.sh: COMPOSE_PARALLEL_LIMIT=-1 (unlimited) is accepted" {
    export COMPOSE_PARALLEL_LIMIT=-1
    run deploy
    assert_success
    run head -n 1 "$MOCK_DIR/pull-limit.log"
    assert_output "-1"
}

@test "deploy.sh --digests: no tag is looked up" {
    digests_release
    compose_at_commit automations homeassistant volman
    mark_changed automations

    run deploy --digests
    assert_success

    # each digest is checked in the registry, nothing by tag; no local image
    # is asked for its digest (that is how the tag mode pins) and nothing is
    # pulled by name
    run grep "docker manifest" "$MOCK_DIR/calls.log"
    assert_line --partial "docker manifest inspect $D_AUTO"
    assert_line --partial "docker manifest inspect $D_HA"
    assert_line --partial "docker manifest inspect $D_VOLMAN"
    assert_equal "${#lines[@]}" "3"
    run lookups
    refute_output --partial "RepoDigests"
    refute_output --partial "docker pull"
    refute_output --regexp "homy/(automations|homeassistant|volman):"
    # the pull runs with the digest override on top, so compose pulls digests
    run grep "compose pull" "$MOCK_DIR/calls.log"
    assert_output --regexp "COMPOSE_FILE=[^ ]*docker-compose.yml:[^ ]*/override.json IMAGE_TAG=$NEW docker compose pull"
    # and ha-provision's tool image is never pulled by tag
    run grep -E 'docker run ' "$MOCK_DIR/calls.log"
    assert_output --partial "--pull never"
}

@test "deploy.sh --digests: a digest read from the SHA tag is refused without --allow-tag-sources, before the pull" {
    digests_release "$NEW" "" '{"automations": "tag", "homeassistant": "tag", "volman": "base"}'
    mark_changed automations

    run deploy --digests
    assert_failure
    # names the services, says when it happens and how to go on
    assert_output --partial "automations, ha"
    refute_output --regexp "refused.*volman"
    assert_output --partial "the first commit after signed image digests"
    assert_output --partial "--allow-tag-sources"
    assert_output --partial "Nothing was changed."

    # refused before any registry lookup, pull, snapshot or checkout
    run lookups
    assert_output ""
    run calls
    refute_output --partial "compose pull"
    refute_output --partial "compose up"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    run cat "$GIT_CALLS"
    refute_output --partial "checkout"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "--allow-tag-sources"
}

@test "deploy.sh --digests --allow-tag-sources: a digest read from the SHA tag is shown before the pull, and deployed" {
    digests_release "$NEW" "" '{"automations": "tag", "homeassistant": "base", "volman": "build"}'
    mark_changed automations

    run deploy --digests --allow-tag-sources
    assert_success
    assert_output --partial "Deployment successful"
    # one line for the one service whose source is "tag", none for the others
    assert_line --partial "WARNING: automations: its digest came from the SHA tag"
    local deploy_output="$output"
    run grep -c 'its digest came from the SHA tag' <<<"$deploy_output"
    assert_output "1"
    # shown before the pull
    run grep -m1 -E 'its digest came from the SHA tag|Pulling the images by digest' <<<"$deploy_output"
    assert_output --partial "its digest came from the SHA tag"
}

@test "deploy.sh --digests --allow-tag-sources: each service whose digest was read from the SHA tag gets its own line" {
    digests_release "$NEW" "" '{"automations": "tag", "homeassistant": "tag", "volman": "base"}'
    mark_changed automations

    run deploy --digests --allow-tag-sources
    assert_success
    assert_line --partial "WARNING: automations: its digest came from the SHA tag"
    assert_line --partial "WARNING: ha: its digest came from the SHA tag"
    refute_line --partial "WARNING: volman: its digest came from the SHA tag"
}

@test "deploy.sh --digests --allow-tag-sources: a file with no \"tag\" source deploys as without the flag" {
    digests_release "$NEW" "" '{"automations": "build", "homeassistant": "base", "volman": "base"}'
    mark_changed automations
    run deploy --digests --allow-tag-sources
    assert_success
    refute_output --partial "its digest came from the SHA tag"
}

@test "deploy.sh: --allow-tag-sources without --digests is refused, nothing is changed" {
    run deploy --allow-tag-sources
    assert_failure
    assert_output --partial "--allow-tag-sources is only for --digests"
    run calls
    refute_output --partial "compose pull"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
}

@test "deploy.sh --digests: sources without \"tag\" show no tag warning" {
    digests_release "$NEW" "" '{"automations": "build", "homeassistant": "base", "volman": "base"}'
    mark_changed automations
    run deploy --digests
    assert_success
    refute_output --partial "its digest came from the SHA tag"
}

@test "deploy.sh --digests: a file without a sources field shows no tag warning" {
    digests_release
    mark_changed automations
    run deploy --digests
    assert_success
    assert_output --partial "services have a signed digest that is in the registry"
    refute_output --partial "its digest came from the SHA tag"
}

@test "deploy.sh --digests: a bad signature is refused, nothing is pulled or changed" {
    digests_release
    touch "$MOCK_DIR/gh-fail"

    run deploy --digests
    assert_failure
    assert_output --partial "signature"
    assert_output --partial "failed to verify signature"

    run lookups
    assert_output ""
    run calls
    refute_output --partial "compose pull"
    refute_output --partial "compose up"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    run cat "$GIT_CALLS"
    refute_output --partial "checkout"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "Nothing was changed."
}

@test "deploy.sh --digests: a service without a digest is refused before the pull" {
    digests_release "$NEW" "$(jq -n --arg a "$D_AUTO" --arg v "$D_VOLMAN" '{automations: $a, volman: $v}')"

    run deploy --digests
    assert_failure
    assert_output --partial "ha has no digest in image-digests.json"

    run calls
    refute_output --partial "compose pull"
    refute_output --partial "compose up"
    run cat "$GIT_CALLS"
    assert_line "-c submodule.recurse=false checkout $OLD"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
}

@test "deploy.sh --digests: a digest of another image is refused before the pull" {
    digests_release "$NEW" "$(jq -n --arg a "$D_AUTO" --arg v "$D_VOLMAN" '{automations: $a, ha: $a, volman: $v}')"

    run deploy --digests
    assert_failure
    assert_output --partial "ha: image-digests.json has $D_AUTO, not an image of ghcr.io/groupsky/homy/homeassistant"
    run calls
    refute_output --partial "compose pull"
}

@test "deploy.sh --digests: a digest missing on the host after the pull stops the deploy before up" {
    digests_release
    jq --arg d "$D_HA" 'map(select((.RepoDigests // []) | index($d) | not))' "$MOCK_DIR/images.json" > "$MOCK_DIR/images.tmp"
    mv "$MOCK_DIR/images.tmp" "$MOCK_DIR/images.json"

    run deploy --digests
    assert_failure
    assert_output --partial "These images are not on the host after the pull: $D_HA"
    assert_equal "$(up_count)" "0"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
}

@test "deploy.sh --digests: a digest that is not in the registry is refused before the snapshot" {
    digests_release
    registry_misses "$D_HA" always

    run deploy --digests
    assert_failure
    assert_output --partial "$D_HA is not in the registry"
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    run calls
    refute_output --partial "compose pull"
    assert_equal "$(cat "$VERSION_FILE")" "$OLD"
}

@test "deploy.sh --digests: a file of another commit is refused, even when its signature is good" {
    digests_release "$OLD"

    run deploy --digests
    assert_failure
    assert_output --partial "is for commit $OLD, not $NEW"
    run lookups
    assert_output ""
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
}

@test "deploy.sh --digests: a value that is a tag, not a digest, is refused" {
    digests_release "$NEW" "$(jq -n --arg h "$D_HA" --arg v "$D_VOLMAN" '{automations: "ghcr.io/groupsky/homy/automations:latest", ha: $h, volman: $v}')"

    run deploy --digests
    assert_failure
    assert_output --partial "automations"
    assert_output --partial "not IMAGE@sha256"
    # This text also goes to Telegram as HTML, which refuses a message with an unknown tag (#2096)
    refute_output --regexp "<[a-z]+>"
    run lookups
    assert_output ""
}

@test "deploy.sh --digests: a file CI has not published is waited for, then refused" {
    export DIGESTS_WAIT_SECONDS=0
    # CI is still running: the file may still come
    echo '{"workflow_runs":[{"event":"push","status":"in_progress","conclusion":null}]}' > "$MOCK_DIR/ci-runs"

    run deploy --digests
    assert_failure
    assert_output --partial "image-digests.json of $NEW is not published"
    [ ! -s "$MOCK_DIR/gh.log" ]
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "Nothing was changed."
}

@test "deploy.sh --digests: a file published while it waits is used" {
    export IMAGE_WAIT_INTERVAL=0
    # published after the first try
    mkdir -p "$MOCK_DIR/later"
    digests_release
    mv "$MOCK_DIR/release" "$MOCK_DIR/later/release"
    cat > "$MOCK_BIN/sleep" <<'SLEEP'
#!/bin/bash
[ -d "$MOCK_DIR/later/release" ] && mv "$MOCK_DIR/later/release" "$MOCK_DIR/release"
exit 0
SLEEP
    chmod +x "$MOCK_BIN/sleep"
    # CI is running while it waits, then green
    printf '%s\n' '{"workflow_runs":[{"event":"push","status":"in_progress","conclusion":null}]}' \
        '{"workflow_runs":[{"event":"push","status":"completed","conclusion":"success"}]}' > "$MOCK_DIR/ci-runs"

    run deploy --digests
    assert_success
    assert_output --partial "Waiting for CI to publish image-digests.json"
}

@test "deploy.sh --digests: a file that is a 404 after CI finished is refused at once" {
    export IMAGE_WAIT_INTERVAL=0
    printf '#!/bin/bash\necho sleep >> "$MOCK_DIR/sleep.log"\n' > "$MOCK_BIN/sleep"
    chmod +x "$MOCK_BIN/sleep"
    # green, but its publish stage failed (continue-on-error): no release

    run deploy --digests
    assert_failure
    assert_output --partial "image-digests.json of $NEW is not published, and its ci-unified runs are over"
    [ ! -e "$MOCK_DIR/sleep.log" ]
    [ ! -s "$MOCK_DIR/gh.log" ]
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
}

@test "deploy.sh --digests: a 404 while one run of the commit still runs is waited for, even when an older one is green" {
    export DIGESTS_WAIT_SECONDS=0
    echo '{"workflow_runs":[{"event":"push","status":"completed","conclusion":"success"},{"event":"workflow_dispatch","status":"in_progress","conclusion":null}]}' > "$MOCK_DIR/ci-runs"

    run deploy --digests
    assert_failure
    assert_output --partial "is not published (or GitHub did not answer) after 0 s"
}

@test "deploy.sh --digests: a file GitHub does not answer for is waited for, not refused at once" {
    export DIGESTS_WAIT_SECONDS=0
    touch "$MOCK_DIR/release-down"

    run deploy --digests
    assert_failure
    assert_output --partial "is not published (or GitHub did not answer) after 0 s"
    # a network error says nothing about CI: it was not asked
    [ ! -s "$MOCK_DIR/github.log" ]
}

@test "deploy.sh --digests: a commit from before signed digests is refused at once" {
    touch "$MOCK_DIR/pre-digests"

    run deploy --digests
    assert_failure
    assert_output --partial "is older than signed image digests (#2031)"
    assert_output --partial "Deploy it without --digests"
    [ ! -s "$MOCK_DIR/release.log" ]
    assert_equal "$(wc -l < "$MOCK_DIR/zfs/snapshots")" "0"
}

@test "deploy.sh --digests: a branch name is refused, even one git knows" {
    run deploy --digests --tag master
    assert_failure
    assert_output --partial "'master' is not a commit SHA"
    [ ! -s "$MOCK_DIR/release.log" ]
}

@test "deploy.sh --digests: a --tag that is not a commit is refused" {
    run deploy --digests --tag feature-x
    assert_failure
    assert_output --partial "--digests needs a commit"
    [ ! -s "$MOCK_DIR/release.log" ]
}

@test "deploy.sh --digests: a failed gate rolls back to the digests that were running, pulling nothing" {
    digests_release
    jq -n --arg a "ghcr.io/groupsky/homy/automations@sha256:$(H64 1)" \
          --arg h "ghcr.io/groupsky/homy/homeassistant@sha256:$(H64 2)" \
          --arg v "ghcr.io/groupsky/homy/volman@sha256:$(H64 3)" \
        '{services: {automations: {image: $a}, ha: {image: $h}, volman: {image: $v}}}' > "$PROJECT_DIR/docker-compose.deploy.yml"
    recreate_on_up 1 automations img-a2 exited
    recreate_on_up 2 automations img-a1 running

    run deploy --digests
    assert_failure
    assert_output --partial "Rollback to $OLD complete"

    assert_equal "$(jq -r '.services.automations.image' "$PROJECT_DIR/docker-compose.deploy.yml")" "ghcr.io/groupsky/homy/automations@sha256:$(H64 1)"
    assert_equal "$(jq -r '.services.ha.image' "$PROJECT_DIR/docker-compose.deploy.yml")" "ghcr.io/groupsky/homy/homeassistant@sha256:$(H64 2)"
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "1"
    run grep "IMAGE_TAG=$OLD docker compose pull" "$MOCK_DIR/calls.log"
    assert_failure
}

@test "deploy.sh --digests: without the pins of the running version nothing is rolled back" {
    digests_release
    recreate_on_up 1 automations img-a2 exited

    run deploy --digests
    assert_failure
    assert_output --partial "Rollback failed"
    assert_output --partial "no digest pins of the running version"
    run grep -c "compose pull" "$MOCK_DIR/calls.log"
    assert_output "1"
}

@test "deploy.sh: without --digests nothing is fetched from releases and gh is not run" {
    run deploy
    assert_success
    [ ! -s "$MOCK_DIR/release.log" ]
    [ ! -s "$MOCK_DIR/gh.log" ]
}

@test "deploy.sh --digests: a stateful block prints the --digests recovery command" {
    digests_release
    recreate_on_up 1 ha img-h2 running unhealthy

    run deploy --digests
    assert_failure
    assert_output --partial "scripts/deploy.sh --digests --tag $OLD --force"
    run cat "$PROJECT_DIR/.deploy-blocked"
    assert_output --partial "scripts/deploy.sh --digests --tag $OLD --force"
}

@test "deploy.sh --digests --allow-tag-sources: a stateful block prints the recovery command with the flag" {
    digests_release "$NEW" "" '{"automations": "tag", "homeassistant": "base", "volman": "base"}'
    recreate_on_up 1 ha img-h2 running unhealthy

    run deploy --digests --allow-tag-sources
    assert_failure
    assert_output --partial "scripts/deploy.sh --digests --allow-tag-sources --tag $OLD --force"
}

@test "deploy.sh --digests: a build-only service (image: null, e.g. from a host override) is refused before the pull" {
    digests_release
    jq '.services.local = {image: null, build: {context: "/srv/local"}}' "$MOCK_DIR/config.json" > "$MOCK_DIR/config.tmp"
    mv "$MOCK_DIR/config.tmp" "$MOCK_DIR/config.json"

    run deploy --digests
    assert_failure
    assert_output --partial "local has no image (built on this host?)"
    run calls
    refute_output --partial "compose pull"
    refute_output --partial "compose up"
    assert_equal "$(cat "$MOCK_DIR/head")" "$OLD"
}
