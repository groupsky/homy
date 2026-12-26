#!/usr/bin/env bats
#
# rollback.sh restores the whole stack from a volman backup. It must be told
# which backup: the one .pre-upgrade-backup names can be weeks older than the
# version it goes back to, and ~100 GB of newer data would be thrown away.

load test_helper
load mock_stack

setup() {
    setup_test_env
    setup_mock_stack
    for f in docker-helper.sh rollback.sh restore.sh; do
        cp "${BATS_TEST_DIRNAME}/../$f" "$PROJECT_DIR/scripts/$f"
    done
    chmod +x "$PROJECT_DIR/scripts/"*.sh
    printf '#!/bin/bash\ncat > /dev/null\n' > "$MOCK_BIN/systemd-cat"
    chmod +x "$MOCK_BIN/systemd-cat"
    mock_container automations c-auto img-a running | mock_containers
    echo '{"services": {"automations": {"image": "a:1", "restart": "unless-stopped"}}}' > "$MOCK_DIR/config.json"
    echo "2024_01_27_120000" > "$BACKUP_REF_FILE"
    cd "$PROJECT_DIR"
    git init -q
    git -c user.name=test -c user.email=test@example.org commit -qm previous --allow-empty
    saved=$(git rev-parse HEAD)
    echo "$saved" > "$PREVIOUS_VERSION_FILE"
    git -c user.name=test -c user.email=test@example.org commit -qm current --allow-empty
    export QUIET=0
    export HEALTH_STABLE_SECONDS=0 HEALTH_POLL_INTERVAL=0 HEALTH_GATE_MARGIN=0
}

# Notices go to $MOCK_DIR/notify.log
record_notices() {
    printf '#!/bin/bash\nfor a in "$@"; do case "$a" in text=*) echo "$a" >> "$MOCK_DIR/notify.log" ;; esac; done\n' > "$MOCK_BIN/curl"
    chmod +x "$MOCK_BIN/curl"
    echo token > secrets/telegram_bot_token
    echo chat > secrets/telegram_chat_id
}

teardown() {
    teardown_test_env
}

@test "rollback.sh: refuses to run without an explicit backup name" {
    cd "$PROJECT_DIR"
    run scripts/rollback.sh -y
    assert_failure
    assert_output --partial "Name the backup to restore"
    run grep -E "compose (stop|run)" "$MOCK_DIR/calls.log"
    assert_failure
}

@test "rollback.sh: a failed restore starts the existing containers again, it does not recreate them" {
    cd "$PROJECT_DIR"
    touch "$MOCK_DIR/fail-run"

    run scripts/rollback.sh -y 2024_01_27_120000
    assert_failure
    assert_output --partial "Backup restoration failed"
    run grep -E "compose (start|up)" "$MOCK_DIR/calls.log"
    assert_output --partial "compose start"
    refute_output --partial "compose up"
}

@test "determine_previous_version returns only the saved or parent commit" {
    bats_require_minimum_version 1.5.0
    source scripts/docker-helper.sh
    current=$(git rev-parse HEAD)
    run --separate-stderr determine_previous_version "$current"
    assert_output "$saved"

    rm "$PREVIOUS_VERSION_FILE"
    run --separate-stderr determine_previous_version "$current"
    assert_output "$saved"
}

@test "rollback.sh checks out the saved commit and exports its exact tag to compose up" {
    echo 'map(.State.Status = "running" | .State.Running = true)' > "$MOCK_DIR/up.1.jq"
    run scripts/rollback.sh -y 2024_01_27_120000
    assert_success
    assert_equal "$(git rev-parse HEAD)" "$saved"
    grep -F " IMAGE_TAG=$saved docker compose up " "$MOCK_DIR/calls.log"
}

@test "rollback.sh rejects an unknown commit before stop or restore" {
    echo "1111111111111111111111111111111111111111" > "$PREVIOUS_VERSION_FILE"
    run scripts/rollback.sh -y 2024_01_27_120000
    assert_failure
    assert_output --partial "Invalid git reference"
    run grep -E "compose (stop|run)" "$MOCK_DIR/calls.log"
    assert_failure
}

@test "rollback.sh: a failed checkout is reported and starts the existing containers again" {
    touch .git/index.lock
    run scripts/rollback.sh -y 2024_01_27_120000
    assert_failure
    assert_output --partial "the databases are already restored"
    run cat "$MOCK_DIR/calls.log"
    assert_output --partial "compose start"
    refute_output --partial "compose up"
}

@test "rollback.sh: a failed up starts the existing containers again and still fails (#2099)" {
    touch "$MOCK_DIR/up.1.fail"
    record_notices
    run scripts/rollback.sh -y 2024_01_27_120000
    assert_failure
    assert_output --partial "Starting the previous version failed"
    refute_output --partial "Rollback complete"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "only the newer version has stay stopped"
    # after the failed up, once, and not again from the EXIT trap
    run grep -oE "compose (up|start)" "$MOCK_DIR/calls.log"
    assert_output "compose up
compose start"
    assert_equal "$(jq -r '.[0].State.Status' "$MOCK_DIR/containers.json")" "running"
    [ ! -e "$VERSION_FILE" ]
}

@test "rollback.sh: a failed up and a failed start are both reported (#2099)" {
    touch "$MOCK_DIR/up.1.fail" "$MOCK_DIR/fail-start"
    record_notices
    run scripts/rollback.sh -y 2024_01_27_120000
    assert_failure
    assert_output --partial "Not every existing container could be started"
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "CRITICAL"
    assert_output --partial "services may be DOWN"
}

@test "rollback.sh: updates the submodules after the checkout and before up (#2099)" {
    real_git=$(command -v git)
    cat > "$MOCK_BIN/git" <<EOF
#!/bin/bash
[ "\$1" = submodule ] && echo "git \$* at \$($real_git rev-parse HEAD)" >> "\$MOCK_DIR/calls.log"
exec $real_git "\$@"
EOF
    chmod +x "$MOCK_BIN/git"
    echo 'map(.State.Status = "running" | .State.Running = true)' > "$MOCK_DIR/up.1.jq"
    run scripts/rollback.sh -y 2024_01_27_120000
    assert_success
    run grep -oE "git submodule.*|compose up" "$MOCK_DIR/calls.log"
    assert_output "git submodule update --init --recursive at $saved
compose up"
}

@test "log, warn and error: a log file that cannot be written does not end the script (#2099)" {
    run bash -c 'source scripts/docker-helper.sh; LOG_FILE=/dev/full; log one; warn two; error three; echo "still here"'
    assert_success
    assert_output --partial "one"
    assert_output --partial "two"
    assert_output --partial "three"
    assert_output --partial "still here"
}

@test "emergency restart: a signal starts the containers once and keeps a failure status (#2099)" {
    run bash -c 'source scripts/docker-helper.sh; setup_emergency_restart; mark_services_stopped; kill -TERM $$; sleep 5'
    assert_equal "$status" 143
    run grep -c "compose start" "$MOCK_DIR/calls.log"
    assert_output "1"
}

@test "emergency restart: a second signal during the start does not cut it off (#2099)" {
    # TERM and INT reach the script while compose start still runs
    echo 'kill -TERM "$SCRIPT_PID"; kill -INT "$SCRIPT_PID"; sleep 1' > "$MOCK_DIR/start.sh"
    jq 'map(.State.Status = "exited" | .State.Running = false)' "$MOCK_DIR/containers.json" > "$MOCK_DIR/c.tmp"
    mv "$MOCK_DIR/c.tmp" "$MOCK_DIR/containers.json"
    run bash -c 'export SCRIPT_PID=$$; source scripts/docker-helper.sh; setup_emergency_restart; mark_services_stopped; kill -TERM $$; sleep 5'
    assert_equal "$status" 143
    assert_output --partial "Emergency restart attempted"
    assert_equal "$(jq -r '.[0].State.Status' "$MOCK_DIR/containers.json")" "running"
    run grep -c "compose start" "$MOCK_DIR/calls.log"
    assert_output "1"
}

@test "a log that cannot be written does not turn a good checkout or up into a failure (#2099)" {
    run bash -c 'source scripts/docker-helper.sh; checkout_git_version "$1" /dev/full' _ "$saved"
    assert_success
    assert_equal "$(git rev-parse HEAD)" "$saved"

    # nothing has the hash compose expects, so automations goes to up
    echo "automations other-hash" > "$MOCK_DIR/hashes"
    run bash -c 'source scripts/docker-helper.sh; LOG_FILE=/dev/full; deploy_up automations'
    assert_success
    # and a failed up is still a failure
    touch "$MOCK_DIR/up.2.fail"
    run bash -c 'source scripts/docker-helper.sh; LOG_FILE=/dev/full; deploy_up automations'
    assert_failure
}

@test "rollback.sh: docker that stops answering after up still sends the CRITICAL notice (#2099)" {
    record_notices
    echo 'touch "$MOCK_DIR/fail-ps"' > "$MOCK_DIR/up.1.sh"
    run scripts/rollback.sh -y 2024_01_27_120000
    assert_failure
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "CRITICAL"
}

@test "rollback.sh: a version that cannot be recorded is reported (#2099)" {
    record_notices
    echo 'map(.State.Status = "running" | .State.Running = true)' > "$MOCK_DIR/up.1.jq"
    export VERSION_FILE="$TEST_DIR/no-such-dir/.deployed-version"
    run scripts/rollback.sh -y 2024_01_27_120000
    assert_failure
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "could not be recorded"
    assert_output --partial "$saved"
}

# --- no silent end (#2143) -----------------------------------------------------

# Runs rollback.sh; $MOCK_DIR/*.sh can signal it as $ROLLBACK_PID
rollback() {
    run bash -c 'export ROLLBACK_PID=$$; exec scripts/rollback.sh -y 2024_01_27_120000'
}

# One notice, CRITICAL, with this text
assert_one_critical() {
    run cat "$MOCK_DIR/notify.log"
    assert_equal "${#lines[@]}" 1
    assert_output --partial "CRITICAL: Rollback to 2024_01_27_120000"
    assert_output --partial "$1"
}

container_status() {
    jq -r '.[0].State.Status' "$MOCK_DIR/containers.json"
}

@test "rollback.sh: a failed stop starts the containers again and is reported (#2143)" {
    record_notices
    # a part of the stack is stopped, then the stop fails
    cat > "$MOCK_DIR/stop.sh" <<'EOF'
jq 'map(.State.Status = "exited" | .State.Running = false)' "$MOCK_DIR/containers.json" > "$MOCK_DIR/c.tmp"
mv "$MOCK_DIR/c.tmp" "$MOCK_DIR/containers.json"
kill -KILL $PPID
EOF
    rollback
    assert_failure
    assert_equal "$(container_status)" running
    run grep -cE "compose (run|up)" "$MOCK_DIR/calls.log"
    assert_output 0
    assert_one_critical "Nothing was restored. The existing containers were started again"
}

@test "rollback.sh: a signal during the stop starts the containers again and is reported (#2143)" {
    for signal in INT TERM HUP; do
        rm -rf "$MOCK_DIR/notify.log"
        record_notices
        echo "kill -$signal \$ROLLBACK_PID" > "$MOCK_DIR/stop.sh"
        rollback
        assert_failure
        assert_equal "$(container_status)" running
        assert_one_critical "stopped while stopping the services"
    done
}

@test "rollback.sh: Ctrl-C does not cut off the stop, so the start after it reaches every container (#2143)" {
    record_notices
    # Ctrl-C reaches the whole process group of the terminal
    echo 'kill -INT -- "-$ROLLBACK_PID"; sleep 1' > "$MOCK_DIR/stop.sh"
    echo 'cp "$MOCK_DIR/containers.json" "$MOCK_DIR/before-start.json"' > "$MOCK_DIR/start.sh"
    run setsid --wait bash -c 'export ROLLBACK_PID=$$; exec scripts/rollback.sh -y 2024_01_27_120000'
    assert_failure
    assert_equal "$(jq -r '.[0].State.Status' "$MOCK_DIR/before-start.json")" exited
    assert_equal "$(container_status)" running
    assert_one_critical "stopped while stopping the services"
}

@test "rollback.sh: a start that fails after an interrupted stop is reported (#2143)" {
    record_notices
    echo 'kill -TERM $ROLLBACK_PID' > "$MOCK_DIR/stop.sh"
    touch "$MOCK_DIR/fail-start"
    rollback
    assert_failure
    assert_one_critical "services may be DOWN"
}

@test "rollback.sh: a signal during up sends one CRITICAL notice (#2143)" {
    for signal in INT TERM HUP; do
        rm -rf "$MOCK_DIR/notify.log" "$MOCK_DIR/up-count"
        record_notices
        echo "kill -$signal \$ROLLBACK_PID" > "$MOCK_DIR/up.1.sh"
        rollback
        assert_failure
        assert_equal "$(container_status)" running
        assert_one_critical "the previous version may be partly or fully started"
    done
}

@test "rollback.sh: a signal during the start after a failed up sends one CRITICAL notice (#2143)" {
    record_notices
    touch "$MOCK_DIR/up.1.fail"
    echo 'kill -TERM $ROLLBACK_PID' > "$MOCK_DIR/start.sh"
    rollback
    assert_failure
    assert_equal "$(container_status)" running
    assert_one_critical "the databases are restored"
}

@test "rollback.sh: a signal after a failed up and a failed start still says that services may be down (#2143)" {
    record_notices
    touch "$MOCK_DIR/up.1.fail" "$MOCK_DIR/fail-start"
    echo 'echo "kill -TERM \$ROLLBACK_PID" > "$MOCK_DIR/ps.sh"' > "$MOCK_DIR/up.1.sh"
    rollback
    assert_failure
    assert_one_critical "services may be DOWN"
}

@test "rollback.sh: a signal while the last notice is sent does not cut it off or send another (#2143)" {
    record_notices
    sed -i '1a kill -TERM $ROLLBACK_PID; kill -INT $ROLLBACK_PID' "$MOCK_BIN/curl"
    touch "$MOCK_DIR/up.1.fail"
    rollback
    assert_failure
    assert_one_critical "the previous version did not start"
}

@test "rollback.sh: a ps that hangs does not hold back the CRITICAL notice (#2143)" {
    record_notices
    touch "$MOCK_DIR/up.1.fail"
    echo 'echo "exec sleep 60" > "$MOCK_DIR/ps.sh"' > "$MOCK_DIR/start.sh"
    export STATUS_TIMEOUT=1
    SECONDS=0
    rollback
    assert_failure
    [ "$SECONDS" -lt 30 ]
    assert_one_critical "the previous version did not start"
}

@test "rollback.sh: a ps that hangs in the health check or before the restore is reported (#2143)" {
    export STATUS_TIMEOUT=1
    record_notices
    echo 'echo "exec sleep 60" > "$MOCK_DIR/ps.sh"' > "$MOCK_DIR/up.1.sh"
    rollback
    assert_failure
    assert_one_critical "services unhealthy"

    rm "$MOCK_DIR/notify.log"
    echo "exec sleep 60" > "$MOCK_DIR/ps.sh"
    rollback
    assert_failure
    run cat "$MOCK_DIR/notify.log"
    assert_output --partial "CRITICAL: Rollback backup restoration failed"
    assert_equal "$(container_status)" running
}
