#!/bin/bash
#
# Rollback Script
#
# This script handles rollback to a previous deployment version,
# including database restoration from a volman backup. It stops the whole
# stack and throws away everything written since that backup.
#
# deploy.sh does not call it: a failed deploy rolls back code and images
# only, and data from a deploy snapshot is restored with restore-snapshot.sh.
#

set -euo pipefail

# Source the docker-helper.sh for common functions
HELPER_SCRIPT="$(dirname "$0")/docker-helper.sh"
if [ ! -f "$HELPER_SCRIPT" ]; then
    echo "FATAL: Required helper library not found: $HELPER_SCRIPT" >&2
    exit 1
fi
# shellcheck source=scripts/docker-helper.sh
source "$HELPER_SCRIPT" || {
    echo "FATAL: Failed to load helper library: $HELPER_SCRIPT" >&2
    exit 1
}

# Tags the Telegram log line (journalctl -t homy-rollback); deploy.sh keeps homy-deploy
NOTIFY_SENDER=homy-rollback

# Lock file control
SKIP_LOCK=0

# Log file configuration
ROLLBACK_LOG="$PROJECT_DIR/logs/rollback-$(date +%Y%m%d-%H%M%S).log"
LOG_FILE="$ROLLBACK_LOG"

# Default values
BACKUP_NAME=""
LIST_BACKUPS=0
YES_FLAG=0

usage() {
    cat <<EOF
Usage: $(basename "$0") [OPTIONS] BACKUP_NAME

Rollback the homy home automation system to a previous version.

Arguments:
  BACKUP_NAME         Name of the backup to restore (format: YYYY_MM_DD_HH_MM_SS).
                      Required: the stack is restored to that moment, and every
                      write since is lost (InfluxDB alone is ~100 GB)

Options:
  -h, --help          Show this help message and exit
  -l, --list          List available backups and exit
  -y, --yes           Skip confirmation prompt
  --no-lock           Do not take the deployment lock (only when the caller
                      already holds it)

Examples:
  $(basename "$0") 2026_01_17_14_30_00    # Rollback to specific backup
  $(basename "$0") --list                 # List available backups
  $(basename "$0") -y 2026_01_17_14_30_00 # Rollback without confirmation

Warning:
  Rollback restores databases from backup. Any data written after the backup
  was created will be LOST. This includes sensor readings, state changes,
  and configuration modifications.

EOF
    exit 0
}

# Parse arguments
while [[ $# -gt 0 ]]; do
    case $1 in
        -h|--help)
            usage
            ;;
        -l|--list)
            LIST_BACKUPS=1
            shift
            ;;
        -y|--yes)
            YES_FLAG=1
            shift
            ;;
        --no-lock)
            # Internal flag: skip lock acquisition when called from deploy.sh
            SKIP_LOCK=1
            shift
            ;;
        -*)
            echo "Unknown option: $1"
            echo "Use --help for usage information"
            exit 1
            ;;
        *)
            BACKUP_NAME="$1"
            shift
            ;;
    esac
done

# Acquire lock if not skipped (internal flag for when called from deploy.sh)
acquire_lock "$SKIP_LOCK"

# Ensure log directory exists
mkdir -p "$PROJECT_DIR/logs"

# Setup emergency restart trap
setup_emergency_restart

# Send the last notice of the run. EMERGENCY_NOTICE (what the trap would send) is
# dropped first, so there is only one. The callers exit after it, so a signal is
# ignored from here on: it must not cut the notice off.
# Usage: final_notice "message"
final_notice() {
    trap '' INT TERM HUP
    EMERGENCY_NOTICE=""
    notify "$1"
}

# Load secrets for notifications (optional)
load_notification_secrets

# Change to project directory
cd "$PROJECT_DIR"

# Handle --list flag
if [ "$LIST_BACKUPS" -eq 1 ]; then
    list_backups
    exit 0
fi

log "Starting rollback..."
log "Project directory: $PROJECT_DIR"
log "Rollback log: $ROLLBACK_LOG"

# Determine what to rollback to
# No default: .pre-upgrade-backup can be weeks older than the version in
# .previous-version, and restoring it would silently throw all of that away
if [ -z "$BACKUP_NAME" ]; then
    error "Name the backup to restore: rollback.sh BACKUP_NAME (see rollback.sh --list)"
    echo "Everything written since that backup is lost. For one service, prefer scripts/restore-snapshot.sh." >&2
    exit 1
fi

# Validate backup name if provided by user
validate_backup_or_exit "$BACKUP_NAME"

log "Rolling back to backup: $BACKUP_NAME"

# Get current and previous versions
CURRENT_VERSION=$(get_deployed_version)
log "Current version: $CURRENT_VERSION"

# Determine previous version
PREV_VERSION=$(determine_previous_version "$CURRENT_VERSION")
# Reject bad targets before stopping services or overwriting data.
if [[ "$PREV_VERSION" != latest ]] &&
    ! git rev-parse --verify --end-of-options "${PREV_VERSION}^{commit}" >/dev/null 2>&1; then
    error "Invalid git reference: $PREV_VERSION"
    exit 1
fi
log "Previous version: $PREV_VERSION"

# Show rollback plan and ask for confirmation
echo ""
echo "═══════════════════════════════════════════════════════════════"
echo "                      ROLLBACK PLAN"
echo "═══════════════════════════════════════════════════════════════"
echo ""
echo "  Current version:  $CURRENT_VERSION"
echo "  Target version:   $PREV_VERSION"
echo "  Backup to restore: $BACKUP_NAME"
echo ""
echo "  This will:"
echo "    1. Stop all services"
echo "    2. Restore databases from backup"
echo "    3. Pull previous version images"
echo "    4. Start services with previous version"
echo "    5. Verify health"
echo ""
echo "  ⚠️  WARNING: Any data written after the backup will be LOST!"
echo "     This includes sensor readings, state changes, and configs."
echo ""
echo "═══════════════════════════════════════════════════════════════"

if ! confirm "Proceed with rollback?"; then
    log "Rollback cancelled by user"
    exit 0
fi

# Stop current services
log "Stopping services..."
# Before the stop: one that fails or is interrupted has stopped a part of them.
# dc_timeout runs it in its own process group, so Ctrl-C does not cut it off:
# docker would go on stopping a slow container (influxdb) in the background, and
# the start after it would skip that one as still running.
mark_services_stopped
EMERGENCY_NOTICE="CRITICAL: Rollback to $BACKUP_NAME stopped while stopping the services. Nothing was restored."
dc_timeout stop

# Restore database backup using restore.sh (services already stopped, don't start after)
log "Restoring databases from backup: $BACKUP_NAME"
EMERGENCY_NOTICE="CRITICAL: Rollback to $BACKUP_NAME stopped during the restore. The databases may be only partly restored."
if ! "$SCRIPT_DIR/restore.sh" --yes --quiet --no-lock "$BACKUP_NAME"; then
    error "Backup restoration failed"
    log "Attempting to start services without database restoration..."
    final_notice "CRITICAL: Rollback backup restoration failed. Attempting service recovery..."
    # Start the existing containers again - better than leaving the system down.
    # `start`, not `up`: up would recreate them from the current compose files
    dc_timeout start || true
    # Started already: keep the EXIT trap from starting them a second time
    mark_services_running
    exit 1
fi
log "Database restoration complete"
EMERGENCY_NOTICE="CRITICAL: Rollback to $BACKUP_NAME stopped after the restore: the databases are restored, but the previous version was not started."

# Reset code to previous commit if we know the version
if [ "$PREV_VERSION" != "latest" ]; then
    log "Resetting code to previous version..."
    if ! checkout_git_version "$PREV_VERSION" "$ROLLBACK_LOG"; then
        error "Could not check out $PREV_VERSION; the databases are already restored"
        final_notice "CRITICAL: Rollback to $BACKUP_NAME FAILED - databases restored, but the code checkout failed. Starting the existing containers again."
        # The EXIT trap starts the existing containers
        exit 1
    fi
    # The checkout leaves the submodules where they were; one is mounted into HA
    update_submodules "$ROLLBACK_LOG"
fi

# Pull previous version images
export IMAGE_TAG="$PREV_VERSION"
log "Using IMAGE_TAG: $IMAGE_TAG"

# The deploy override pins the images of the version being rolled back from;
# go by IMAGE_TAG instead, and drop the stale pins (the next deploy writes new ones)
rm -f "$DEPLOY_OVERRIDE_FILE"

log "Pulling previous version images..."
if ! dc_base pull 2>&1 | tee_log "$ROLLBACK_LOG"; then
    log "WARNING: Some images may not be available; up will fail for any image missing on this host (it never builds)."
fi

# Start services
log "Starting services with previous version..."
EMERGENCY_NOTICE="CRITICAL: Rollback to $BACKUP_NAME stopped while starting the previous version: the databases are restored, and the previous version may be partly or fully started. Check the services and $(basename "$VERSION_FILE")."
if ! COMPOSE_FILE="$(compose_base_files)" dc_timeout up -d --no-build --pull never 2>&1 | tee_log "$ROLLBACK_LOG"; then
    error "Starting the previous version failed; starting the containers that exist"
    # The containers up did not reach are still stopped. `start` runs them on
    # the images they have: with the restored data and the checked-out config
    # of the previous version, but better than leaving the system down.
    # `start` goes by the checked-out compose file: the container of a service
    # that only the newer version has stays stopped (`ps -a` below lists it).
    START_NOTE="The existing containers of the target version's services were started again, some may still run the newer image. Services that only the newer version has stay stopped."
    if ! dc_timeout start 2>&1 | tee_log "$ROLLBACK_LOG"; then
        error "Not every existing container could be started"
        START_NOTE="Starting the containers that exist failed too: services may be DOWN."
    fi
    # Tried already: keep the EXIT trap from starting them a second time
    mark_services_running
    # Held for the trap until it is sent: a signal may come during the ps
    EMERGENCY_NOTICE="CRITICAL: Rollback to $BACKUP_NAME FAILED - the databases are restored, but the previous version did not start. $START_NOTE"
    log "Services status:"
    dc_run ps -a 2>&1 | tee_log "$ROLLBACK_LOG" || true
    final_notice "$EMERGENCY_NOTICE"
    log "Manual intervention required. Check the services, then docs/DEPLOYMENT.md (rollback.sh)."
    exit 1
fi
mark_services_running
EMERGENCY_NOTICE="CRITICAL: Rollback to $BACKUP_NAME stopped before its health check was done: the databases are restored and the previous version was started. Check the services and $(basename "$VERSION_FILE")."

# Health gate over the whole stack (it was all restarted)
log "Verifying rollback health..."
if wait_for_health; then
    # Update version file
    if ! save_deployed_version "$PREV_VERSION"; then
        # The next deploy would compare against the wrong version
        error "The rollback is done and healthy, but write the version by hand: echo $PREV_VERSION > $VERSION_FILE"
        final_notice "Rollback to $BACKUP_NAME is done and healthy, but the version could not be recorded. Write $PREV_VERSION to $(basename "$VERSION_FILE") by hand before the next deploy."
        exit 1
    fi

    log "Rollback complete."
    log ""
    log "Services are healthy."

    final_notice "Rollback completed successfully to $BACKUP_NAME (version: $(format_version_short "$PREV_VERSION"))"
else
    error "Rollback health check failed"
    log "Services status:"
    dc_run ps 2>&1 | tee_log "$ROLLBACK_LOG" || true

    final_notice "CRITICAL: Rollback to $BACKUP_NAME FAILED - services unhealthy"

    log ""
    log "IMPORTANT: System may be in inconsistent state."
    log "Manual intervention required. Check service logs."
    exit 1
fi
