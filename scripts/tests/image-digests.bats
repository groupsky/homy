#!/usr/bin/env bats
# Tests for scripts/ci/image-digests.sh (#2031) against a fake registry: the
# docker stub answers `docker buildx imagetools inspect` from files.

load test_helper

bats_require_minimum_version 1.5.0

SCRIPT="${BATS_TEST_DIRNAME}/../ci/image-digests.sh"
SHA=3333333333333333333333333333333333333333
D_AUTO="sha256:$(printf 'a%.0s' {1..64})"
D_MODBUS="sha256:$(printf 'b%.0s' {1..64})"

setup() {
    setup_test_env
    export MOCK_BIN="$TEST_DIR/bin" REGISTRY="$TEST_DIR/registry"
    mkdir -p "$MOCK_BIN" "$REGISTRY"
    # The registry: $REGISTRY/<ref with / and : as _> holds the digest of that
    # tag; no file is "manifest unknown". Every call is recorded.
    cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "docker $*" >> "$REGISTRY/calls.log"
[ "$1 $2 $3" = "buildx imagetools inspect" ] || { echo "unexpected: docker $*" >&2; exit 2; }
f="$REGISTRY/$(echo "$4" | tr '/:' '__')"
[ -f "$f" ] || { echo "ERROR: $4: not found" >&2; exit 1; }
printf '{"mediaType":"application/vnd.oci.image.index.v1+json","digest":"%s","size":1609}\n' "$(cat "$f")"
EOF
    chmod +x "$MOCK_BIN/docker"
    export PATH="$MOCK_BIN:$PATH"

    # Two services share one image, as the modbus-serial instances do; one
    # image is written with quotes and one as a folded scalar
    cat > "$TEST_DIR/compose.yml" <<'EOF'
services:
  automations:
    image: ghcr.io/groupsky/homy/automations:${IMAGE_TAG:-latest}
  modbus-a:
    image: "ghcr.io/groupsky/homy/modbus-serial:${IMAGE_TAG:-latest}"
  modbus-b:
    image: >-
      ghcr.io/groupsky/homy/modbus-serial:${IMAGE_TAG:-latest}
EOF
    in_registry automations "$D_AUTO"
    in_registry modbus-serial "$D_MODBUS"
}

teardown() {
    teardown_test_env
}

# The image of $1 at the commit's SHA tag has digest $2
in_registry() {
    echo "$2" > "$REGISTRY/$(echo "ghcr.io/groupsky/homy/$1:$SHA" | tr '/:' '__')"
}

@test "image-digests: every service gets the digest of its image at the commit's SHA tag" {
    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA"
    assert_success
    jq -e . <<<"$output" > /dev/null

    assert_equal "$(jq -r .schema <<<"$output")" "1"
    assert_equal "$(jq -r .repository <<<"$output")" "groupsky/homy"
    assert_equal "$(jq -r .commit <<<"$output")" "$SHA"
    assert_equal "$(jq -c '.services | keys' <<<"$output")" '["automations","modbus-a","modbus-b"]'
    assert_equal "$(jq -r .services.automations <<<"$output")" "ghcr.io/groupsky/homy/automations@$D_AUTO"
    assert_equal "$(jq -r '.services["modbus-a"]' <<<"$output")" "ghcr.io/groupsky/homy/modbus-serial@$D_MODBUS"
    assert_equal "$(jq -r '.services["modbus-b"]' <<<"$output")" "ghcr.io/groupsky/homy/modbus-serial@$D_MODBUS"
}

@test "image-digests: looks each image up once, by the commit's SHA tag only" {
    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA"
    assert_success

    run cat "$REGISTRY/calls.log"
    assert_equal "${#lines[@]}" "2"
    assert_output --partial "inspect ghcr.io/groupsky/homy/automations:$SHA "
    assert_output --partial "inspect ghcr.io/groupsky/homy/modbus-serial:$SHA "
    refute_output --partial ":latest"
}

@test "image-digests: an image with no manifest at the SHA fails, naming it" {
    rm "$REGISTRY/$(echo "ghcr.io/groupsky/homy/modbus-serial:$SHA" | tr '/:' '__')"

    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA"
    assert_failure
    assert_equal "$output" ""
    [[ "$stderr" == *"ghcr.io/groupsky/homy/modbus-serial:$SHA"* ]]
}

@test "image-digests: a registry answer without a sha256 digest fails" {
    in_registry automations "sha256:short"

    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA"
    assert_failure
    assert_equal "$output" ""
    [[ "$stderr" == *"automations"* ]]
}

@test "image-digests: a service on an image that is not homy's fails (deploy.sh would refuse it)" {
    cat >> "$TEST_DIR/compose.yml" <<'EOF'
  other:
    image: docker.io/library/alpine:3
EOF

    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA"
    assert_failure
    [[ "$stderr" == *"other"* ]]
}

@test "image-digests: a service with no image fails" {
    cat >> "$TEST_DIR/compose.yml" <<'EOF'
  built:
    build: ./docker/built
EOF

    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA"
    assert_failure
    [[ "$stderr" == *"built"* ]]
}

@test "image-digests: a commit that is not a full SHA is refused" {
    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" latest
    assert_failure
    [ ! -f "$REGISTRY/calls.log" ]
}

@test "image-digests: the real docker-compose.yml parses into one entry per service" {
    for image in $(grep -oE 'ghcr\.io/groupsky/homy/[A-Za-z0-9._/-]+:' "${BATS_TEST_DIRNAME}/../../docker-compose.yml" | sed 's|ghcr.io/groupsky/homy/||; s/:$//' | sort -u); do
        in_registry "$image" "$D_AUTO"
    done

    run --separate-stderr "$SCRIPT" "${BATS_TEST_DIRNAME}/../../docker-compose.yml" "$SHA"
    assert_success
    want=$(python3 -c 'import sys, yaml; print(len(yaml.safe_load(open(sys.argv[1]))["services"]))' "${BATS_TEST_DIRNAME}/../../docker-compose.yml")
    assert_equal "$(jq '.services | length' <<<"$output")" "$want"
}

# --- where each digest comes from: build, signed base list, tag (#2031) ---

BASE=4444444444444444444444444444444444444444
D_OTHER="sha256:$(printf 'e%.0s' {1..64})"

# The release of the base commit: image-digests.json with services $1 (JSON)
# about commit $2 (default BASE). curl answers from $TEST_DIR/release (a
# missing file is a 404, "down" a network error); gh passes unless gh-fail.
base_release() {
    mkdir -p "$TEST_DIR/release"
    jq -n --arg c "${2:-$BASE}" --argjson s "$1" '{schema: 1, commit: $c, services: $s}' > "$TEST_DIR/release/image-digests.json"
    echo '{}' > "$TEST_DIR/release/image-digests.sigstore.json"
}
mock_release() {
    cat > "$MOCK_BIN/curl" <<'MOCK'
#!/bin/bash
echo "curl $*" >> "$REGISTRY/calls.log"
[ -e "$TEST_DIR/release-down" ] && { printf 000; exit 7; }
out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; http*) url="$1"; shift ;; *) shift ;; esac; done
[ -f "$TEST_DIR/release/${url##*/}" ] || { printf 404; exit 22; }
cp "$TEST_DIR/release/${url##*/}" "$out"; printf 200
MOCK
    cat > "$MOCK_BIN/gh" <<'MOCK'
#!/bin/bash
echo "gh $*" >> "$REGISTRY/calls.log"
[ -e "$TEST_DIR/gh-fail" ] && { echo "Error: failed to verify signature" >&2; exit 1; }
exit 0
MOCK
    chmod +x "$MOCK_BIN/curl" "$MOCK_BIN/gh"
    export TEST_DIR
}

@test "image-digests: a built image gets the digest from the build, not from its tag" {
    echo "{\"automations\": \"$D_OTHER\"}" > "$TEST_DIR/built.json"
    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA" --built "$TEST_DIR/built.json"
    assert_success
    assert_equal "$(jq -r .services.automations <<<"$output")" "ghcr.io/groupsky/homy/automations@$D_OTHER"
    assert_equal "$(jq -c .sources <<<"$output")" '{"automations":"build","modbus-serial":"tag"}'
    # the tag points elsewhere: said, so a re-pointed tag is seen
    [[ "$stderr" == *"warning: automations: ghcr.io/groupsky/homy/automations:$SHA points to $D_AUTO, not to $D_OTHER from the build"* ]]
    [[ "$stderr" == *"warning: modbus-serial: no digest from the build or from a signed base list"* ]]
}

@test "image-digests: a re-tagged image gets the digest of the base commit's signed list, checked as deploy.sh does" {
    mock_release
    base_release "{\"modbus-a\": \"ghcr.io/groupsky/homy/modbus-serial@$D_OTHER\", \"automations\": \"ghcr.io/groupsky/homy/automations@$D_OTHER\"}"
    echo "{\"automations\": \"$D_AUTO\"}" > "$TEST_DIR/built.json"
    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA" --built "$TEST_DIR/built.json" --base "$BASE"
    assert_success
    # the build wins over the base list
    assert_equal "$(jq -r .services.automations <<<"$output")" "ghcr.io/groupsky/homy/automations@$D_AUTO"
    assert_equal "$(jq -r '.services["modbus-b"]' <<<"$output")" "ghcr.io/groupsky/homy/modbus-serial@$D_OTHER"
    assert_equal "$(jq -c .sources <<<"$output")" '{"automations":"build","modbus-serial":"base"}'

    run cat "$REGISTRY/calls.log"
    assert_output --partial "releases/download/image-digests-$BASE/image-digests.json"
    assert_output --partial "--cert-identity https://github.com/groupsky/homy/.github/workflows/ci-unified.yml@refs/heads/master"
    assert_output --partial "--source-ref refs/heads/master --source-digest $BASE --deny-self-hosted-runners"
}

@test "image-digests: a base commit without a published list falls back to the tag, with a warning" {
    mock_release
    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA" --base "$BASE"
    assert_success
    assert_equal "$(jq -r '.services["modbus-a"]' <<<"$output")" "ghcr.io/groupsky/homy/modbus-serial@$D_MODBUS"
    assert_equal "$(jq -c .sources <<<"$output")" '{"automations":"tag","modbus-serial":"tag"}'
    [[ "$stderr" == *"warning: the base commit $BASE has no published image-digests.json"* ]]
    ! grep -q '^gh ' "$REGISTRY/calls.log"
}

@test "image-digests: a base list with a bad signature fails, it does not fall back to the tag" {
    mock_release
    base_release "{\"modbus-a\": \"ghcr.io/groupsky/homy/modbus-serial@$D_OTHER\"}"
    touch "$TEST_DIR/gh-fail"
    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA" --base "$BASE"
    assert_failure
    assert_equal "$output" ""
    [[ "$stderr" == *"signature of image-digests.json of the base commit $BASE does not check out"* ]]
}

@test "image-digests: a base list about another commit fails" {
    mock_release
    base_release "{\"modbus-a\": \"ghcr.io/groupsky/homy/modbus-serial@$D_OTHER\"}" "$SHA"
    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA" --base "$BASE"
    assert_failure
    [[ "$stderr" == *"about another commit"* ]]
}

@test "image-digests: a base list GitHub does not answer for fails, it does not fall back to the tag" {
    mock_release
    touch "$TEST_DIR/release-down"
    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA" --base "$BASE"
    assert_failure
    [[ "$stderr" == *"could not download image-digests.json of the base commit $BASE"* ]]
}

@test "image-digests: a built digest that is not sha256 fails" {
    echo '{"automations": "latest"}' > "$TEST_DIR/built.json"
    run --separate-stderr "$SCRIPT" "$TEST_DIR/compose.yml" "$SHA" --built "$TEST_DIR/built.json"
    assert_failure
    [[ "$stderr" == *"automations: the build digest 'latest' is not sha256"* ]]
}
