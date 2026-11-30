#!/usr/bin/env bats
# Tests for scripts/ci/retag-source.sh (#2035): which manifest stage 5B copies
# to the new commit's SHA tag. A fake registry (docker stub), a fake release
# (curl stub) and a fake signature check (gh stub).

load test_helper

bats_require_minimum_version 1.5.0

SCRIPT="${BATS_TEST_DIRNAME}/../ci/retag-source.sh"
BASE=4444444444444444444444444444444444444444
D_LIST="sha256:$(printf 'a%.0s' {1..64})"
D_TAG="sha256:$(printf 'b%.0s' {1..64})"
P=ghcr.io/groupsky/homy

setup() {
    setup_test_env
    export MOCK_BIN="$TEST_DIR/bin" REGISTRY="$TEST_DIR/registry" TEST_DIR
    mkdir -p "$MOCK_BIN" "$REGISTRY" "$TEST_DIR/release"
    # The registry: a file named after the ref (/ : @ as _) is a manifest
    cat > "$MOCK_BIN/docker" <<'EOF'
#!/bin/bash
echo "docker $*" >> "$REGISTRY/calls.log"
[ "$1 $2 $3" = "buildx imagetools inspect" ] || { echo "unexpected: docker $*" >&2; exit 2; }
[ -e "$REGISTRY/down" ] && { echo "ERROR: connection refused" >&2; exit 1; }
[ -f "$REGISTRY/$(echo "$4" | tr '/:@' '___')" ] || { echo "ERROR: $4: not found" >&2; exit 1; }
echo "Name: $4"
EOF
    # The release: a missing file is a 404, "release-down" a network error
    cat > "$MOCK_BIN/curl" <<'EOF'
#!/bin/bash
echo "curl $*" >> "$REGISTRY/calls.log"
[ -e "$TEST_DIR/release-down" ] && { printf 000; exit 7; }
out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; http*) url="$1"; shift ;; *) shift ;; esac; done
[ -f "$TEST_DIR/release/${url##*/}" ] || { printf 404; exit 22; }
cp "$TEST_DIR/release/${url##*/}" "$out"; printf 200
EOF
    cat > "$MOCK_BIN/gh" <<'EOF'
#!/bin/bash
echo "gh $*" >> "$REGISTRY/calls.log"
[ -e "$TEST_DIR/gh-fail" ] && { echo "Error: failed to verify signature" >&2; exit 1; }
exit 0
EOF
    chmod +x "$MOCK_BIN/docker" "$MOCK_BIN/curl" "$MOCK_BIN/gh"
    export PATH="$MOCK_BIN:$PATH"

    in_registry "$P/modbus-serial@$D_LIST"
    in_registry "$P/modbus-serial:$BASE"
}

teardown() {
    teardown_test_env
}

in_registry() {
    touch "$REGISTRY/$(echo "$1" | tr '/:@' '___')"
}

# The signed list of the base commit with services $1 (JSON), about commit $2
base_release() {
    jq -n --arg c "${2:-$BASE}" --argjson s "$1" '{schema: 1, commit: $c, services: $s}' > "$TEST_DIR/release/image-digests.json"
    echo '{}' > "$TEST_DIR/release/image-digests.sigstore.json"
}
list_with_modbus() {
    base_release "{\"modbus-a\": \"$P/modbus-serial@$D_LIST\", \"modbus-b\": \"$P/modbus-serial@$D_LIST\", \"automations\": \"$P/automations@$D_TAG\"}"
}

@test "retag-source: copies the digest of the base commit's signed list, not the base tag" {
    list_with_modbus
    run --separate-stderr "$SCRIPT" modbus-serial "$BASE"
    assert_success
    assert_equal "$output" "$P/modbus-serial@$D_LIST"
    [[ "$stderr" != *"warning:"* ]]
    # the list is checked as deploy.sh --digests checks it
    run cat "$REGISTRY/calls.log"
    assert_output --partial "releases/download/image-digests-$BASE/image-digests.json"
    assert_output --partial "releases/download/image-digests-$BASE/image-digests.sigstore.json"
    assert_output --partial "--cert-identity https://github.com/groupsky/homy/.github/workflows/ci-unified.yml@refs/heads/master"
    assert_output --partial "--source-ref refs/heads/master --source-digest $BASE --deny-self-hosted-runners"
    # the base tag is never read
    refute_output --partial "modbus-serial:$BASE"
}

@test "retag-source: a base commit without a published list falls back to the base tag, with a warning" {
    run --separate-stderr "$SCRIPT" modbus-serial "$BASE"
    assert_success
    assert_equal "$output" "$P/modbus-serial:$BASE"
    [[ "$stderr" == *"warning: modbus-serial: the base commit $BASE has no published image-digests.json; copying the base tag $P/modbus-serial:$BASE"* ]]
    ! grep -q '^gh ' "$REGISTRY/calls.log"
}

@test "retag-source: a base list with a bad signature falls back to the tag with a warning, it does not fail" {
    list_with_modbus
    touch "$TEST_DIR/gh-fail"
    run --separate-stderr "$SCRIPT" modbus-serial "$BASE"
    assert_success
    assert_equal "$output" "$P/modbus-serial:$BASE"
    [[ "$stderr" == *"signature of image-digests.json of the base commit $BASE does not check out"* ]]
    [[ "$stderr" == *"warning: modbus-serial: the image-digests.json of the base commit $BASE did not check out"* ]]
}

@test "retag-source: a base list about another commit falls back to the tag with a warning" {
    base_release "{\"modbus-a\": \"$P/modbus-serial@$D_LIST\"}" 5555555555555555555555555555555555555555
    run --separate-stderr "$SCRIPT" modbus-serial "$BASE"
    assert_success
    assert_equal "$output" "$P/modbus-serial:$BASE"
    [[ "$stderr" == *"about another commit"* ]]
    [[ "$stderr" == *"warning: modbus-serial:"* ]]
}

@test "retag-source: a base list GitHub does not answer for falls back to the tag with a warning" {
    list_with_modbus
    touch "$TEST_DIR/release-down"
    run --separate-stderr "$SCRIPT" modbus-serial "$BASE"
    assert_success
    assert_equal "$output" "$P/modbus-serial:$BASE"
    [[ "$stderr" == *"could not download"* ]]
    [[ "$stderr" == *"warning: modbus-serial:"* ]]
}

@test "retag-source: an image the base list does not name falls back to the tag with a warning" {
    base_release "{\"automations\": \"$P/automations@$D_TAG\"}"
    run --separate-stderr "$SCRIPT" modbus-serial "$BASE"
    assert_success
    assert_equal "$output" "$P/modbus-serial:$BASE"
    [[ "$stderr" == *"warning: modbus-serial: the image-digests.json of the base commit $BASE has no digest for it"* ]]
}

@test "retag-source: a listed digest the registry does not have falls back to the tag with a warning" {
    base_release "{\"modbus-a\": \"$P/modbus-serial@$D_TAG\"}"
    run --separate-stderr "$SCRIPT" modbus-serial "$BASE"
    assert_success
    assert_equal "$output" "$P/modbus-serial:$BASE"
    [[ "$stderr" == *"warning: modbus-serial: $P/modbus-serial@$D_TAG of the base list is not in the registry"* ]]
}

@test "retag-source: a listed digest that is not sha256 falls back to the tag with a warning" {
    base_release "{\"modbus-a\": \"$P/modbus-serial@latest\"}"
    run --separate-stderr "$SCRIPT" modbus-serial "$BASE"
    assert_success
    assert_equal "$output" "$P/modbus-serial:$BASE"
    [[ "$stderr" == *"warning: modbus-serial:"*"not a sha256 digest"* ]]
}

@test "retag-source: a base that is not a full SHA is refused" {
    run --separate-stderr "$SCRIPT" modbus-serial master
    assert_failure
    assert_equal "$output" ""
    [ ! -f "$REGISTRY/calls.log" ]
}

@test "retag-source: an image name with a tag or a path outside homy is refused" {
    run --separate-stderr "$SCRIPT" "modbus-serial:latest" "$BASE"
    assert_failure
    run --separate-stderr "$SCRIPT" "../evil" "$BASE"
    assert_failure
    run --separate-stderr "$SCRIPT" "" "$BASE"
    assert_failure
    [ ! -f "$REGISTRY/calls.log" ]
}


@test "retag-source: a signature check that hangs is stopped and falls back to the tag with a warning" {
    list_with_modbus
    cat > "$MOCK_BIN/gh" <<'MOCK'
#!/bin/bash
sleep 10
MOCK
    chmod +x "$MOCK_BIN/gh"
    SECONDS=0
    BASE_LIST_VERIFY_TIMEOUT=1 run --separate-stderr "$SCRIPT" modbus-serial "$BASE"
    assert_success
    [ "$SECONDS" -lt 8 ]
    assert_equal "$output" "$P/modbus-serial:$BASE"
    [[ "$stderr" == *"warning: modbus-serial: the image-digests.json of the base commit $BASE did not check out"* ]]
}
