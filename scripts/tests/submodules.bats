#!/usr/bin/env bats
#
# stale_mounted_submodules (docker-helper.sh) with real git repositories: which
# submodules a service mounts, and which of those are not at the commit the
# checked-out version records (#2160).

load test_helper

setup() {
    setup_test_env
    export GIT_CONFIG_GLOBAL="$TEST_DIR/gitconfig" GIT_CONFIG_SYSTEM=/dev/null
    git config --global user.name t
    git config --global user.email t@example.com
    git config --global protocol.file.allow always
    git config --global init.defaultBranch master

    local name
    for name in component tool; do
        git init -q "$TEST_DIR/remote-$name"
        git -C "$TEST_DIR/remote-$name" commit -q --allow-empty -m one
    done
    REPO="$TEST_DIR/repo"
    git init -q "$REPO"
    cd "$REPO"
    git submodule --quiet add "$TEST_DIR/remote-component" parts/component
    git submodule --quiet add "$TEST_DIR/remote-tool" parts/tool
    git commit -q -m one

    # the next version records a new commit of both; the disk stays at the old one
    for name in component tool; do
        git -C "$TEST_DIR/remote-$name" commit -q --allow-empty -m two
        git update-index --cacheinfo "160000,$(git -C "$TEST_DIR/remote-$name" rev-parse HEAD),parts/$name"
    done
    git commit -q -m two

    source_docker_helper "${BATS_TEST_DIRNAME}/../docker-helper.sh"
    cd "$REPO"
    mounts "$REPO/parts/component/src"
}

teardown() {
    teardown_test_env
}

# A compose config with one service that mounts the given host paths
mounts() {
    printf '%s\n' "$@" | jq -R . | jq -s '{services: {
        none: {},
        ha: {volumes: ([{type: "volume", source: "data"}] + map({type: "bind", source: .}))}}}' > "$TEST_DIR/config.json"
}

stale() { stale_mounted_submodules "$TEST_DIR/config.json" /dev/null 2> /dev/null; }

@test "submodules: a mounted one that cannot be updated is reported with both commits, a test tool is not" {
    local before
    before=$(git -C parts/component rev-parse HEAD)
    mv "$TEST_DIR/remote-component" "$TEST_DIR/gone"

    run stale
    assert_success
    assert_output "$(printf 'parts/component\t%s\t%s' "$(git rev-parse HEAD:parts/component)" "$before")"
}

@test "submodules: a mounted one held back by another submodule is updated on its own" {
    # git clones every missing submodule first, and stops when one clone fails
    git submodule --quiet deinit -f parts/tool
    rm -rf .git/modules/parts/tool
    mv "$TEST_DIR/remote-tool" "$TEST_DIR/gone"
    run git submodule update --init --recursive
    assert_failure
    refute [ "$(git -C parts/component rev-parse HEAD)" = "$(git rev-parse HEAD:parts/component)" ]

    run stale
    assert_success
    assert_output ""
    assert_equal "$(git -C parts/component rev-parse HEAD)" "$(git rev-parse HEAD:parts/component)"
}

@test "submodules: one that was never checked out counts as stale" {
    git submodule --quiet deinit -f parts/component
    rm -rf .git/modules/parts/component
    mv "$TEST_DIR/remote-component" "$TEST_DIR/gone"

    run stale
    assert_success
    assert_output "$(printf 'parts/component\t%s\tnone' "$(git rev-parse HEAD:parts/component)")"
}

@test "submodules: a mount of the submodule itself or of a directory above it counts, a similar name does not" {
    mv "$TEST_DIR/remote-component" "$TEST_DIR/gone"
    local source
    for source in "$REPO/parts/component" "$REPO/parts"; do
        mounts "$source"
        run stale
        assert_output --partial "parts/component"
    done
    mounts "$REPO/parts/component-2" "$REPO/part"
    run stale
    assert_success
    assert_output ""
}

@test "submodules: a config or a repository that cannot be read is a failure, not nothing stale" {
    echo "not json" > "$TEST_DIR/config.json"
    run stale
    assert_failure

    mounts "$REPO/parts/component"
    cd "$TEST_DIR"
    run stale
    assert_failure
}
