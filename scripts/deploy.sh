#!/bin/bash
#
# Production Deployment Script
#
# Deploys the homy stack from prebuilt GHCR images while it keeps running:
#   0. wait until CI has pushed the images of the new version and its
#      ci-unified run is green (--allow-red-ci skips the second part)
#   1. update the code and pull the images (one at a time, tried again when a
#      pull fails)
#   2. one ZFS snapshot of all the stack's data (about a second, nothing
#      stops), taken after the pull so a failed pull leaves no snapshot
#   3. pin every service to its image digest and a hash of the config files it
#      mounts, so compose recreates only the services that really changed
#   4. health-gate the recreated services
#   5. on failure, roll code, config and images back together - never data.
#      A stateful service whose image changed is left for a manual restore
#      from the snapshot (restore-snapshot.sh).
#
# With --digests the images are not found by tag. Step 0 gets the commit's
# image-digests.json from CI (a release asset), checks its signature with
# `gh attestation verify` and checks each digest in the registry; steps 2 and 3
# pull and pin exactly those digests. See docs/DEPLOYMENT.md (#2031).
#

set -euo pipefail

# Load common helper functions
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

# Configuration
DEPLOY_LOG_DIR="$PROJECT_DIR/logs"
LOG_FILE="$DEPLOY_LOG_DIR/deploy-$(date +%Y%m%d-%H%M%S).log"
# snapshot.sh logs into the same file
export LOG_FILE

# Default values
FORCE_DEPLOY=0
IMAGE_TAG="${IMAGE_TAG:-}"
YES_FLAG=0
SKIP_SNAPSHOT=0
ALLOW_RED_CI=0
CI_WAIT_SECONDS="${CI_WAIT_SECONDS:-3600}"
CI_WAIT_INTERVAL="${CI_WAIT_INTERVAL:-120}"
CI_RUNS_URL="${CI_RUNS_URL:-https://api.github.com/repos/groupsky/homy/actions/workflows/ci-unified.yml/runs}"
IMAGE_WAIT_SECONDS="${IMAGE_WAIT_SECONDS:-1800}"
IMAGE_WAIT_INTERVAL="${IMAGE_WAIT_INTERVAL:-30}"
FROM_DIGESTS=0
# --digests refuses a file with a "tag" source unless this is set (#2035)
ALLOW_TAG_SOURCES=0
# Where CI publishes image-digests.json and its signature: the assets of the
# release image-digests-<commit SHA>. Public, so no token is needed.
DIGESTS_RELEASE_URL="${DIGESTS_RELEASE_URL:-https://github.com/groupsky/homy/releases/download}"
# Who may sign it: the ci-unified workflow of this repository, run on master.
# An exact match of the certificate's identity, not gh's --signer-workflow
# (a prefix regex, in which the dots match any character).
DIGESTS_REPO="groupsky/homy"
DIGESTS_SIGNER="https://github.com/groupsky/homy/.github/workflows/ci-unified.yml@refs/heads/master"
DIGESTS_OIDC_ISSUER="https://token.actions.githubusercontent.com"
# CI publishes the file in its last stages, after the tests and the retag,
# so it may take longer to appear than the images
DIGESTS_WAIT_SECONDS="${DIGESTS_WAIT_SECONDS:-3600}"

usage() {
    cat <<EOF
Usage: $(basename "$0") [OPTIONS]

Deploy the homy home automation system with prebuilt images from GHCR.
The stack keeps running; only services whose image or configuration changed
are recreated.

Options:
  -h, --help          Show this help message and exit
  -t, --tag TAG       Deploy specific image tag (git SHA, branch name, or 'latest')
                      Examples: -t abc1234, -t feature-branch, -t latest
  -f, --force         Force redeploy even if already at target version
  -y, --yes           Skip confirmation prompt
  --skip-snapshot     Deploy without the pre-deploy ZFS snapshot (DANGEROUS:
                      a stateful service that breaks cannot be restored)
  --skip-backup       Old name of --skip-snapshot
  --allow-red-ci      Deploy even when the commit's ci-unified run on GitHub
                      is not green (failed, still running, or unknown)
  --digests           Deploy exactly the image digests CI recorded for the
                      commit (origin/master, or --tag SHA): get its signed
                      image-digests.json, check the signature with gh, and
                      never look an image tag up. Needs gh on the host.
  --allow-tag-sources With --digests: also deploy a file in which CI read some
                      digests from the SHA tag (source "tag"). Without it such
                      a file is refused. This happens on the first commit
                      after signed image digests, or when the base commit's
                      image-digests.json was not published.

Examples:
  $(basename "$0")                    # Deploy latest from master
  $(basename "$0") --tag abc1234      # Deploy specific git SHA
  $(basename "$0") --tag latest -f    # Force redeploy latest
  $(basename "$0") -t feature-x -y    # Deploy branch without confirmation
  $(basename "$0") --skip-snapshot    # Deploy on a host without ZFS (requires confirmation)
  $(basename "$0") --digests -t abc1234  # Deploy the signed digests of a commit

Environment Variables:
  IMAGE_TAG             Alternative way to specify image tag (--tag takes precedence)
  SNAPSHOT_MIN_FREE_GB  Refuse the snapshot below this much free pool space (default 20)
  HEALTH_STABLE_SECONDS A service without a healthcheck passes after running
                        this long without a restart (default 30)
  IMAGE_WAIT_SECONDS    Wait this long for CI to push the images of the new
                        version before giving up (default 1800)
  IMAGE_WAIT_INTERVAL   Seconds between two registry checks (default 30)
  DIGESTS_WAIT_SECONDS  With --digests: wait this long for CI to publish
                        image-digests.json (default 3600)
  CI_WAIT_SECONDS       Wait this long for the commit's ci-unified run to
                        finish before giving up (default 3600)
  CI_WAIT_INTERVAL      Seconds between two GitHub checks (default 120)

EOF
    exit 0
}

# Parse arguments
while [[ $# -gt 0 ]]; do
    case $1 in
        -h|--help)
            usage
            ;;
        -t|--tag)
            IMAGE_TAG="$2"
            shift 2
            ;;
        -f|--force)
            FORCE_DEPLOY=1
            shift
            ;;
        -y|--yes)
            YES_FLAG=1
            shift
            ;;
        --skip-snapshot|--skip-backup)
            SKIP_SNAPSHOT=1
            shift
            ;;
        --allow-red-ci)
            ALLOW_RED_CI=1
            shift
            ;;
        --digests)
            FROM_DIGESTS=1
            shift
            ;;
        --allow-tag-sources)
            ALLOW_TAG_SOURCES=1
            shift
            ;;
        *)
            echo "Unknown option: $1"
            echo "Use --help for usage information"
            exit 1
            ;;
    esac
done

if [ "$ALLOW_TAG_SOURCES" -eq 1 ] && [ "$FROM_DIGESTS" -eq 0 ]; then
    echo "--allow-tag-sources is only for --digests: a deploy by tag uses no image-digests.json. Nothing was changed." >&2
    exit 1
fi

# Ensure log directory exists
mkdir -p "$DEPLOY_LOG_DIR"

# Acquire deployment lock
acquire_lock

# Load notification secrets
load_notification_secrets

# A deploy that failed and could not be rolled back automatically leaves the
# stack between versions. Running another deploy on top would compare against
# the wrong "before" (and could roll a stateful image back onto migrated
# data), so it waits until someone has looked.
DEPLOY_BLOCK_FILE="${DEPLOY_BLOCK_FILE:-$PROJECT_DIR/.deploy-blocked}"
if [ -f "$DEPLOY_BLOCK_FILE" ]; then
    error "A previous deploy failed and was not rolled back. Deploying is blocked until it is resolved:"
    cat "$DEPLOY_BLOCK_FILE" >&2
    echo "" >&2
    echo "When the stack is sorted out, remove $DEPLOY_BLOCK_FILE and deploy again." >&2
    notify "Deployment refused: a previous failed deploy is not resolved ($(basename "$DEPLOY_BLOCK_FILE") is present)"
    exit 1
fi

# Change to project directory
cd "$PROJECT_DIR"

WORK_DIR=$(mktemp -d)
trap 'rm -rf "$WORK_DIR"' EXIT

# Pre-flight checks
log "Starting deployment..."
log "Project directory: $PROJECT_DIR"
log "Deployment log: $LOG_FILE"

validate_compose_file
require_jq

if ! require_compose_v2; then
    notify "Deployment failed: docker compose v2 is required on this host"
    exit 1
fi

# Record current state
CURRENT_VERSION=$(get_deployed_version)
log "Current version: $CURRENT_VERSION"

# Validate IMAGE_TAG if provided
if [ -n "$IMAGE_TAG" ]; then
    if ! validate_image_tag "$IMAGE_TAG"; then
        exit 1
    fi
fi

# Fetch latest and determine new version
log "Fetching latest changes from origin..."
# Non-recursive for the same reason as the pull below - `git fetch` is one of
# the commands submodule.recurse applies to. See git_no_submodules(), #1406.
git_no_submodules fetch origin master

NEW_VERSION="${IMAGE_TAG:-$(git rev-parse origin/master)}"

# --digests: CI records digests only for commits, so the target must resolve to
# one. It is then checked out exactly (as --tag SHA is), not pulled from
# origin/master, which may have moved on since the fetch.
if [ "$FROM_DIGESTS" -eq 1 ]; then
    # A (short or full) commit SHA only: a branch name such as master would
    # resolve to the local branch, which may not be the commit CI signed
    if [ -n "${IMAGE_TAG:-}" ] && ! [[ "$IMAGE_TAG" =~ ^[0-9a-f]{7,40}$ ]]; then
        error "--digests needs a commit: '$IMAGE_TAG' is not a commit SHA (a branch name or latest is refused). Nothing was changed."
        exit 1
    fi
    if ! sha=$(git rev-parse --verify -q "${NEW_VERSION}^{commit}" 2>/dev/null) || \
       ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
        error "--digests needs a commit: '$NEW_VERSION' is not a commit this repository knows. Nothing was changed."
        exit 1
    fi
    NEW_VERSION="$sha"
    IMAGE_TAG="$sha"
    if ! command -v gh > /dev/null 2>&1; then
        error "--digests needs the GitHub CLI (gh) to check the signature of image-digests.json. Nothing was changed."
        exit 1
    fi
fi
log "Target version: $NEW_VERSION"

if [ "$CURRENT_VERSION" = "$NEW_VERSION" ] && [ "$FORCE_DEPLOY" -eq 0 ]; then
    log "Already at target version. Use --force to redeploy."
    exit 0
fi

# Short SHA for the snapshot name: a full or short SHA as given, else what git
# resolves the tag or branch to, else the tag itself made safe for ZFS
deploy_short_sha() {
    local version="$1" sha
    if [[ "$version" =~ ^[0-9a-f]{7,40}$ ]]; then
        echo "${version:0:7}"
        return
    fi
    for ref in "$version" "origin/$version"; do
        if sha=$(git rev-parse --verify -q --short=7 "${ref}^{commit}" 2>/dev/null) && [ -n "$sha" ]; then
            echo "$sha"
            return
        fi
    done
    echo "$version" | tr -c 'A-Za-z0-9._\n-' '-'
}

# Show deployment plan and ask for confirmation
echo ""
echo "═══════════════════════════════════════════════════════════════"
echo "                     DEPLOYMENT PLAN"
echo "═══════════════════════════════════════════════════════════════"
echo ""
echo "  Current version:  $CURRENT_VERSION"
echo "  Target version:   $NEW_VERSION"
echo "  Force deploy:     $FORCE_DEPLOY"
if [ "$FROM_DIGESTS" -eq 1 ]; then
    echo "  Images:           the digests in the signed image-digests.json (--digests)"
fi
echo ""
echo "  This will:"
if [ "$FROM_DIGESTS" -eq 1 ]; then
    echo "    0. Get the signed image digests from CI (up to ${DIGESTS_WAIT_SECONDS} s), check"
    echo "       the signature and that every digest is in the registry"
else
    echo "    0. Wait until CI has pushed the new images (up to ${IMAGE_WAIT_SECONDS} s)"
fi
if [ "$ALLOW_RED_CI" -eq 0 ]; then
    echo "       and its ci-unified run is green (up to ${CI_WAIT_SECONDS} s)"
else
    echo "       NOT checking that its ci-unified run is green (--allow-red-ci)"
fi
echo "    1. Update the code and pull the new images from GHCR"
if [ "$SKIP_SNAPSHOT" -eq 0 ]; then
    echo "    2. Snapshot the stack's data (ZFS; nothing is stopped)"
else
    echo "    2. NOT snapshot the data (--skip-snapshot)"
fi
echo "    3. Recreate only the services whose image or configuration changed"
echo "    4. Health-check the recreated services; on failure roll code and"
echo "       images back (data is never rolled back automatically)"
echo "    5. On success, bring HA's dashboards and proxy trust to provision.json (ha-provision)"
echo ""
echo "═══════════════════════════════════════════════════════════════"

if ! confirm "Proceed with deployment?"; then
    log "Deployment cancelled by user"
    exit 0
fi

# Extra confirmation for --skip-snapshot
if [ "$SKIP_SNAPSHOT" -eq 1 ]; then
    log ""
    log "⚠️  WARNING: You are deploying WITHOUT a snapshot of the data!"
    log "⚠️  If a stateful service breaks, its data cannot be restored from this deploy."
    log ""

    # Only require manual confirmation if --yes flag was not provided
    if [ "$YES_FLAG" -eq 0 ]; then
        read -r -p "Type 'yes-skip-snapshot' to confirm: " confirmation
        if [ "$confirmation" != "yes-skip-snapshot" ]; then
            log "Deployment cancelled. Use without --skip-snapshot for safe deployment."
            exit 1
        fi
    fi
    log "Proceeding without a snapshot as confirmed..."
fi

# 0. Wait for the images. CI pushes them some minutes after a merge, and a
#    deploy started before that failed at the pull with "manifest unknown",
#    after the snapshot (#1748). Checked before the snapshot, a tag that never
#    appears leaves nothing behind.

# The tag the pull will use: what --tag resolves to as a commit, else as given
PULL_TAG="$NEW_VERSION"
if [ -n "$IMAGE_TAG" ] && sha=$(git rev-parse --verify -q "${IMAGE_TAG}^{commit}" 2>/dev/null) && [ -n "$sha" ]; then
    PULL_TAG="$sha"
fi

# Prints the images of $1 (one per line) that are not in the registry. A check
# takes about 2.5 s from routy, so they run in parallel; the timeout keeps a
# registry that stops answering (#1698) from holding the deploy forever.
# With a second argument (a number of attempts) a failed lookup is tried again
# that many times in all, PULL_RETRY_DELAY seconds apart, before the image
# counts as missing: one TLS timeout is not a missing digest.
missing_images() {
    local img tries="${2:-1}" delay="${PULL_RETRY_DELAY:-10}"
    [[ "$tries" =~ ^[1-9][0-9]*$ ]] || tries=1
    [[ "$delay" =~ ^[0-9]+$ ]] || delay=10
    for img in $1; do
        (
            n=1
            while ! timeout -k 5 60 docker manifest inspect "$img" > /dev/null 2>&1; do
                if [ "$n" -ge "$tries" ]; then
                    echo "$img"
                    break
                fi
                n=$((n + 1))
                sleep "$delay"
            done
        ) &
    done
    wait
}

# --digests: the release assets of commit $1 into $DIGESTS_DIR. Fails when
# one is missing (CI has not published it yet) or GitHub does not answer.
DIGESTS_DIR="$WORK_DIR/digests"
DIGESTS_FILE="$DIGESTS_DIR/image-digests.json"
DIGESTS_BUNDLE="$DIGESTS_DIR/image-digests.sigstore.json"
DIGESTS_PINS="$DIGESTS_DIR/pins.json"
# Returns 2 when GitHub answers 404 (not published), 1 on any other failure.
fetch_digests() {
    local name code
    mkdir -p "$DIGESTS_DIR"
    for name in image-digests.json image-digests.sigstore.json; do
        if ! code=$(curl -sfL --max-time 60 -w '%{http_code}' -o "$DIGESTS_DIR/$name" \
                "$DIGESTS_RELEASE_URL/image-digests-$1/$name"); then
            [ "$code" = 404 ] && return 2
            return 1
        fi
    done
}

# --digests: succeeds when commit $1 has ci-unified push runs and none of them
# is still running, so no run can still publish its image-digests.json. Fails
# while one runs, when there is none yet, or when GitHub does not answer.
ci_runs_over() {
    local json
    json=$(curl -sf --max-time 30 -H 'Accept: application/vnd.github+json' \
        "$CI_RUNS_URL?head_sha=$1&per_page=100") || return 1
    jq -e '[.workflow_runs[] | select(.event != "pull_request")]
        | length > 0 and all(.[]; .status == "completed")' <<<"$json" > /dev/null
}

# Refuse (exit) with a reason; nothing has been changed yet
refuse_digests() {
    error "$1 Nothing was changed."
    notify "Deployment of $(format_version_short "$PULL_TAG") refused (--digests): $1 Nothing was changed."
    exit 1
}

if [ "$FROM_DIGESTS" -eq 1 ]; then
    log "Getting image-digests.json of $(format_version_short "$PULL_TAG") from the release image-digests-$PULL_TAG..."
    WAIT_DEADLINE=$((SECONDS + DIGESTS_WAIT_SECONDS))
    # A commit without the script that writes the file is older than #2031:
    # CI never recorded its digests, so there is nothing to wait for
    if ! git cat-file -e "$PULL_TAG:scripts/ci/image-digests.sh" 2>/dev/null; then
        refuse_digests "$(format_version_short "$PULL_TAG") is older than signed image digests (#2031): CI never published image-digests.json for it. Deploy it without --digests."
    fi
    # GitHub allows 60 unauthenticated API calls an hour: ask about CI at
    # most every CI_WAIT_INTERVAL
    CI_ASKED_AT=""
    while :; do
        FETCH_RC=0
        fetch_digests "$PULL_TAG" || FETCH_RC=$?
        [ "$FETCH_RC" -eq 0 ] && break
        # Not published (404) and every ci-unified run of the commit is over:
        # it will not appear by waiting. A failed publish stage does not make
        # the run red (it is continue-on-error), so a green run can end here.
        if [ "$FETCH_RC" -eq 2 ] && { [ -z "$CI_ASKED_AT" ] || [ $((SECONDS - CI_ASKED_AT)) -ge "$CI_WAIT_INTERVAL" ]; }; then
            CI_ASKED_AT=$SECONDS
            if ci_runs_over "$PULL_TAG"; then
                refuse_digests "image-digests.json of $PULL_TAG is not published, and its ci-unified runs are over. See the run's Record, Sign or Publish Image Digests job; re-run it, or deploy without --digests."
            fi
        fi
        if [ "$SECONDS" -ge "$WAIT_DEADLINE" ]; then
            refuse_digests "image-digests.json of $PULL_TAG is not published (or GitHub did not answer) after ${DIGESTS_WAIT_SECONDS} s. Check that CI finished for this commit."
        fi
        log "Waiting for CI to publish image-digests.json of $(format_version_short "$PULL_TAG")..."
        sleep "$IMAGE_WAIT_INTERVAL"
    done

    # Signed by the ci-unified workflow of this repository, run on master from
    # exactly this commit, on a GitHub-hosted runner
    log "Checking the signature of image-digests.json..."
    if ! VERIFY_OUT=$(gh attestation verify "$DIGESTS_FILE" --bundle "$DIGESTS_BUNDLE" \
            --repo "$DIGESTS_REPO" --cert-identity "$DIGESTS_SIGNER" \
            --cert-oidc-issuer "$DIGESTS_OIDC_ISSUER" --source-ref refs/heads/master --source-digest "$PULL_TAG" \
            --deny-self-hosted-runners 2>&1); then
        printf '%s\n' "$VERIFY_OUT" | tee -a "$LOG_FILE" >&2
        refuse_digests "The signature of image-digests.json does not check out: it is not signed by ci-unified.yml on master for commit $PULL_TAG."
    fi
    log "The signature checks out: signed by ci-unified.yml on master for $(format_version_short "$PULL_TAG")"

    # The signature covers the file; it must also be about this commit, and
    # hold only image references by digest
    FILE_COMMIT=$(jq -r '.commit // empty' "$DIGESTS_FILE" 2>/dev/null || true)
    if [ "$FILE_COMMIT" != "$PULL_TAG" ]; then
        refuse_digests "image-digests.json is for commit ${FILE_COMMIT:-unknown}, not $PULL_TAG."
    fi
    if ! jq -e '.services | type == "object" and length > 0' "$DIGESTS_FILE" > /dev/null 2>&1; then
        refuse_digests "image-digests.json has no services."
    fi
    while IFS=$'\t' read -r svc ref; do
        if ! [[ "$ref" =~ ^ghcr\.io/groupsky/homy/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]]; then
            refuse_digests "image-digests.json gives $svc '$ref', not IMAGE@sha256:DIGEST of a homy image."
        fi
    done < <(jq -r '.services | to_entries[] | [.key, (.value | tostring)] | @tsv' "$DIGESTS_FILE")
    jq '.services' "$DIGESTS_FILE" > "$DIGESTS_PINS"

    # CI read these digests from the SHA tag (no build output and no base list
    # had them): signed, but only as trusted as the tag was when CI read it.
    # Someone who could re-point the tag then could have put their image in
    # the list, so such a file is refused unless --allow-tag-sources (#2035)
    TAG_SOURCED=$(jq -r '(.sources | if type == "object" then . else {} end) as $s
        | .services | to_entries[]
        | select($s[.value | split("@")[0] | ltrimstr("ghcr.io/groupsky/homy/")] == "tag")
        | .key' "$DIGESTS_FILE")
    if [ -n "$TAG_SOURCED" ]; then
        if [ "$ALLOW_TAG_SOURCES" -eq 0 ]; then
            refuse_digests "In image-digests.json, CI read the digest of $(wc -l <<<"$TAG_SOURCED") service(s) from the SHA tag, not from the build or a signed base list: $(paste -sd, <<<"$TAG_SOURCED" | sed 's/,/, /g'). This happens on the first commit after signed image digests (#2031), or when the image-digests.json of the base commit was not published. Check those images (see docs/DEPLOYMENT.md), then deploy again with --allow-tag-sources."
        fi
        while IFS= read -r svc; do
            warn "$svc: its digest came from the SHA tag, not from the build or the base list (source \"tag\" in image-digests.json; --allow-tag-sources)"
        done <<<"$TAG_SOURCED"
    fi

    # A digest is never re-pointed, so one that is missing will not appear later
    log "Checking that every digest is in the registry..."
    MISSING=$(missing_images "$(jq -r '[.services[]] | unique[]' "$DIGESTS_FILE")" "${PULL_ATTEMPTS:-4}" | LC_ALL=C sort)
    if [ -n "$MISSING" ]; then
        refuse_digests "$(head -n 1 <<<"$MISSING") is not in the registry (or the registry did not answer); $(wc -l <<<"$MISSING") digest(s) missing."
    fi
    log "All $(jq '.services | length' "$DIGESTS_FILE") services have a signed digest that is in the registry"
else
    # The images CI pushes with that tag: every homy image named with ${IMAGE_TAG}
    # in the new commit's docker-compose.yml (the file on disk when the tag is not
    # a commit). Not the compose files on disk: an image the new commit removes
    # would never appear.
    COMPOSE_TEXT=$(git show "$PULL_TAG:docker-compose.yml" 2>/dev/null || true)
    [ -n "$COMPOSE_TEXT" ] || COMPOSE_TEXT=$(cat "$PROJECT_DIR/docker-compose.yml" 2>/dev/null || true)
    # shellcheck disable=SC2016  # matches the literal ${IMAGE_TAG} in the file
    WAIT_IMAGES=$(grep -E '^[[:space:]]*image:' <<<"$COMPOSE_TEXT" |
        grep -oE 'ghcr\.io/groupsky/homy/[A-Za-z0-9._/-]+:\$\{IMAGE_TAG' |
        sed 's/:\${IMAGE_TAG$//' | LC_ALL=C sort -u | sed "s|\$|:$PULL_TAG|" || true)

    if [ -z "$WAIT_IMAGES" ]; then
        warn "Found no homy images in docker-compose.yml to check in the registry; not waiting for them"
    fi
    log "Checking that the images for $(format_version_short "$PULL_TAG") are in the registry..."
    WAIT_DEADLINE=$((SECONDS + IMAGE_WAIT_SECONDS))
    while WAIT_IMAGES=$(missing_images "$WAIT_IMAGES" | LC_ALL=C sort) && [ -n "$WAIT_IMAGES" ]; do
        FIRST_MISSING=$(head -n 1 <<<"$WAIT_IMAGES")
        if [ "$SECONDS" -ge "$WAIT_DEADLINE" ]; then
            error "$FIRST_MISSING was not found in the registry (or the registry did not answer) for ${IMAGE_WAIT_SECONDS} s. Nothing was changed. Check that CI finished for this commit."
            notify "Deployment of $(format_version_short "$PULL_TAG") stopped: $FIRST_MISSING was not found in the registry (or the registry did not answer) for ${IMAGE_WAIT_SECONDS} s. Nothing was changed."
            exit 1
        fi
        log "Waiting for $(wc -l <<<"$WAIT_IMAGES") image(s) CI has not pushed yet, e.g. $FIRST_MISSING..."
        sleep "$IMAGE_WAIT_INTERVAL"
    done
fi

# 0b. Wait for a green CI run. Stage 3 of ci-unified pushes the SHA tags
#     before any test runs, so images in the registry say nothing about the
#     tests (#1550). The repository is public: GitHub answers without a token.

# Prints the state of the ci-unified runs of commit $1: "success" when one of
# them succeeded (a re-run or a force_rebuild dispatch that went green
# counts), "pending" when none did yet and one is still running or none has
# started, else "failed". Pull request runs do not count: their jobs can all
# be skipped by the path filter and still end as success. Fails when GitHub
# does not answer.
ci_state() {
    local json
    json=$(curl -sf --max-time 30 -H 'Accept: application/vnd.github+json' \
        "$CI_RUNS_URL?head_sha=$1&per_page=100") || return 1
    jq -er '[.workflow_runs[] | select(.event != "pull_request")] as $r
        | if any($r[]; .conclusion == "success") then "success"
          elif ($r | length) == 0 or any($r[]; .status != "completed") then "pending"
          else "failed" end' <<<"$json"
}

if [ "$ALLOW_RED_CI" -eq 1 ]; then
    warn "Not checking that CI passed for $(format_version_short "$PULL_TAG") (--allow-red-ci)"
elif [ "$PULL_TAG" = "latest" ]; then
    # CI moves :latest only after every test passed
    log "Tag latest is set only by a green CI run; not checking CI"
elif [[ ! "$PULL_TAG" =~ ^[0-9a-f]{40}$ ]]; then
    error "$PULL_TAG is not a commit this repository knows, so its CI run cannot be checked. Nothing was changed. Use --allow-red-ci to deploy it anyway."
    notify "Deployment of $PULL_TAG stopped: its CI run cannot be checked. Nothing was changed."
    exit 1
else
    log "Checking that the ci-unified run of $(format_version_short "$PULL_TAG") is green..."
    CI_DEADLINE=$((SECONDS + CI_WAIT_SECONDS))
    while :; do
        CI_STATE=$(ci_state "$PULL_TAG") || CI_STATE="unknown"
        case "$CI_STATE" in
            success)
                log "CI passed for $(format_version_short "$PULL_TAG")"
                break
                ;;
            failed)
                error "The ci-unified run of $(format_version_short "$PULL_TAG") failed. Nothing was changed. Fix CI (or re-run it), or deploy with --allow-red-ci."
                notify "Deployment of $(format_version_short "$PULL_TAG") stopped: its ci-unified run failed. Nothing was changed."
                exit 1
                ;;
        esac
        if [ "$SECONDS" -ge "$CI_DEADLINE" ]; then
            error "The ci-unified run of $(format_version_short "$PULL_TAG") was not green after ${CI_WAIT_SECONDS} s (last state: $CI_STATE). Nothing was changed. Deploy again later, or with --allow-red-ci."
            notify "Deployment of $(format_version_short "$PULL_TAG") stopped: its ci-unified run was not green after ${CI_WAIT_SECONDS} s (last state: $CI_STATE). Nothing was changed."
            exit 1
        fi
        log "CI for $(format_version_short "$PULL_TAG") is $CI_STATE; checking again in ${CI_WAIT_INTERVAL} s..."
        sleep "$CI_WAIT_INTERVAL"
    done
fi

# 1. Check that a snapshot can be taken, before anything is touched. The
#    snapshot itself comes after the pull (2b).
#    This runs on the code of the running stack, so it also tells which dataset
#    holds the data that is running now; the snapshot (2b) must be of that one.
#    A snapshot.sh from before this check printed the dataset prints nothing
#    on success; then the running dataset is not known and 2b cannot compare.
RUNNING_DATASET=""
if [ "$SKIP_SNAPSHOT" -eq 0 ]; then
    if ! RUNNING_DATASET=$("$SCRIPT_DIR/snapshot.sh" --check); then
        error "A snapshot cannot be taken; nothing was changed. Fix it, or deploy with --skip-snapshot."
        notify "Deployment of $(format_version_short "$NEW_VERSION") stopped: a pre-deploy snapshot cannot be taken. Nothing was changed."
        exit 1
    fi
fi

# 2. Code and images
PREV_HEAD=$(git rev-parse HEAD 2>/dev/null || echo "")
CODE_UPDATED=0
SNAPSHOT_NAME=""

# Stop further deploys until a human has looked (see the check at the top)
# Returns 1 when the file cannot be written (a full disk); the caller must go
# on to its notice then
# Usage: block_deploys "reason" [recovery text]
block_deploys() {
    {
        echo "time: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
        echo "failed deploy: $NEW_VERSION (from $CURRENT_VERSION)"
        echo "reason: $1"
        echo "snapshot: ${SNAPSHOT_NOTE:-${SNAPSHOT_NAME:-none was taken}}"
        if [ -n "${2:-}" ]; then
            echo ""
            echo "$2"
        fi
    } > "$DEPLOY_BLOCK_FILE" || {
        error "Could not write $DEPLOY_BLOCK_FILE: the next deploy is NOT blocked"
        return 1
    }
    log "Further deploys are blocked until $DEPLOY_BLOCK_FILE is removed"
}

# Put the working tree back where it was: the running containers mount their
# config from it. When that fails, they may read the config of the new version
# while the old one is recorded as deployed, so further deploys are blocked
# until the checkout is fixed (#2067).
restore_previous_code() {
    if [ "$CODE_UPDATED" -eq 0 ] || [ -z "$PREV_HEAD" ]; then
        return 0
    fi
    log "Putting the code back to $PREV_HEAD..."
    if checkout_git_version "$PREV_HEAD" "$LOG_FILE"; then
        update_submodules
        return 0
    fi
    error "Could not put the code back to $PREV_HEAD: the running containers may read the config of another version"
    local blocked="Further deploys are blocked ($(basename "$DEPLOY_BLOCK_FILE"))."
    if ! block_deploys "the deploy stopped before restarting anything, and the code could not be put back to $PREV_HEAD" \
        "The running containers read their config from this checkout. Put it back:
  1. git -c submodule.recurse=false checkout $PREV_HEAD && git submodule update --init --recursive
  2. rm $DEPLOY_BLOCK_FILE"; then
        blocked="Further deploys are NOT blocked: $(basename "$DEPLOY_BLOCK_FILE") could not be written."
    fi
    notify "CRITICAL: Deployment of $(format_version_short "$NEW_VERSION") stopped, and the code could NOT be put back to $(format_version_short "$PREV_HEAD"). Nothing was restarted, but the running containers may read the config of another version. $blocked"
}

if [ -z "$IMAGE_TAG" ]; then
    if ! update_code; then
        error "Failed to update code to origin/master"
        # The checkout of master may have worked before the pull failed: with the
        # host on a detached commit, the running containers would then read the
        # config of the local master (#2126)
        if [ "$(git rev-parse HEAD 2>/dev/null)" != "$PREV_HEAD" ]; then
            CODE_UPDATED=1
        fi
        restore_previous_code
        notify "Deployment failed: could not update code. Nothing was restarted."
        exit 1
    fi
    CODE_UPDATED=1
    NEW_VERSION=$(git rev-parse HEAD)
elif git rev-parse --verify -q "${IMAGE_TAG}^{commit}" >/dev/null 2>&1; then
    # --tag names a commit we have (typically a SHA on master, just fetched
    # above): check the working tree out to it too, or the scripts and
    # compose file used to build the deploy override are whatever the host
    # happened to have on disk, not what this deploy is meant to run (#1607:
    # the first deploy used a fixed jq bug that was still on disk because
    # only the image tag, not the code, had moved).
    if ! checkout_git_version "$IMAGE_TAG" "$LOG_FILE"; then
        error "Failed to check out code at $IMAGE_TAG"
        notify "Deployment failed: could not check out code at $(format_version_short "$IMAGE_TAG")"
        exit 1
    fi
    update_submodules
    CODE_UPDATED=1
    NEW_VERSION=$(git rev-parse HEAD)
else
    log "WARNING: '$IMAGE_TAG' is not a git commit reachable from origin/master; only the images for that tag are pulled. The scripts and compose file on disk are not changed."
fi

# Set image tag for prebuilt images
export IMAGE_TAG="$NEW_VERSION"
log "Using IMAGE_TAG: $IMAGE_TAG"

# The subnets this code pins must not collide with what this host already has
# (Docker networks, routes). example.env is not the host's .env, so only the
# host can tell; fail now, before the pull, the snapshot or any restart (#1559).
# Only a sure overlap (exit 1) and a broken compose config (exit 2) stop the
# deploy. A check that cannot run (3, or any other status) is one warning, and an
# older commit without the script (a --tag rollback) skips it: the check must
# never stop a deploy or a rollback that works without it.
SUBNET_CHECK="$SCRIPT_DIR/check-subnets.sh"
if [ ! -f "$SUBNET_CHECK" ]; then
    warn "This version has no scripts/check-subnets.sh: the subnet check is skipped"
else
    log "Checking the pinned subnets against this host..."
    subnet_status=0
    bash "$SUBNET_CHECK" || subnet_status=$?
    case "$subnet_status" in
        0) ;;
        1|2)
            if [ "$subnet_status" -eq 1 ]; then
                reason="a pinned subnet overlaps a Docker network or route on this host"
            else
                reason="docker compose config failed with this host's .env"
            fi
            error "The subnet check failed: $reason; nothing was restarted."
            restore_previous_code
            notify "Deployment of $(format_version_short "$NEW_VERSION") stopped: $reason. Nothing was restarted."
            exit 1
            ;;
        3) ;; # it could not run, and has said why in one warning line
        *) warn "The subnet check could not run (exit $subnet_status); the deploy goes on without it" ;;
    esac
fi

# A failed submodule update is only a warning (most submodules are test tools),
# but a service that mounts one would run its old code under the new version.
# Stop here, before the pull and any restart: the old version keeps running as
# it was, and a second try is cheap (#2160). Not when the code was not updated
# (--tag latest): that deploy brings no new submodule commit. A deploy of the
# version that is recorded as deployed is the way back after a failed one (the
# last recovery step in block_deploys), with services stopped: it goes on.
if [ "$CODE_UPDATED" -eq 1 ]; then
    log "Checking the submodules that services mount..."
    stale_reason=""
    if ! dc_base config --format json > "$WORK_DIR/submodule-config.json" || \
       ! STALE_SUBMODULES=$(stale_mounted_submodules "$WORK_DIR/submodule-config.json"); then
        stale_reason="could not check the submodules that services mount"
    elif [ -n "$STALE_SUBMODULES" ]; then
        while IFS=$'\t' read -r path recorded actual; do
            error "Submodule $path is at $actual, but this version needs $recorded"
        done <<<"$STALE_SUBMODULES"
        stale_reason="the submodule update failed, and a service mounts $(cut -f1 <<<"$STALE_SUBMODULES" | paste -sd, | sed 's/,/, /g')"
    fi
    if [ -n "$stale_reason" ] && [ "$CURRENT_VERSION" = "$NEW_VERSION" ]; then
        error "$stale_reason. Going on, because this version is the one already deployed; a service may run other code than the version records."
        notify "Deployment of $(format_version_short "$NEW_VERSION"): $stale_reason. Going on, because this version is the one already deployed. Check that service by hand."
    elif [ -n "$stale_reason" ]; then
        error "Deployment stopped: $stale_reason. Nothing was restarted."
        restore_previous_code
        notify "Deployment of $(format_version_short "$NEW_VERSION") stopped: $stale_reason. Nothing was restarted."
        exit 1
    fi
fi

CONFIG_JSON="$WORK_DIR/config.json"
if [ "$FROM_DIGESTS" -eq 1 ]; then
    # 2 and 3 with --digests: the override pins every service to its digest
    # from the file first, and the pull runs with it on top, so compose pulls
    # those digests and never resolves a tag
    if ! dc_base config --format json > "$CONFIG_JSON" || \
       ! generate_deploy_override "$CONFIG_JSON" "$WORK_DIR/override.json" "$DIGESTS_PINS" image-digests.json; then
        error "image-digests.json does not fit the compose services of $(format_version_short "$NEW_VERSION"); nothing was pulled or restarted"
        restore_previous_code
        notify "Deployment of $(format_version_short "$NEW_VERSION") refused (--digests): image-digests.json does not fit its compose services. Nothing was restarted."
        exit 1
    fi
    log "Pulling the images by digest..."
    if ! pull_images "$LOG_FILE" "$WORK_DIR/override.json"; then
        error "Failed to pull the images by digest from GHCR"
        restore_previous_code
        notify "Deployment failed: Could not pull the images of $(format_version_short "$NEW_VERSION") by digest. Nothing was restarted."
        exit 1
    fi
    # compose may only warn when the pull of a service with a build section
    # fails; up runs with --pull never, so every digest must be here now
    NOT_PULLED=""
    for ref in $(jq -r '[.services[] | .image // empty] | unique[]' "$WORK_DIR/override.json"); do
        docker image inspect "$ref" > /dev/null 2>&1 || NOT_PULLED="$NOT_PULLED $ref"
    done
    if [ -n "$NOT_PULLED" ]; then
        error "These images are not on the host after the pull:$NOT_PULLED"
        restore_previous_code
        notify "Deployment failed: the images of $(format_version_short "$NEW_VERSION") were not all pulled by digest. Nothing was restarted."
        exit 1
    fi
else
    # Pull prebuilt images from GHCR (while services are still running)
    log "Pulling prebuilt images from GHCR..."
    if ! pull_images "$LOG_FILE"; then
        error "Failed to pull images from GHCR"
        log "This usually means:"
        log "  - Images for tag '$IMAGE_TAG' don't exist in GHCR"
        log "  - Network connectivity issues"
        log "  - Authentication problems"
        log ""
        log "Please check:"
        log "  1. CI workflow completed successfully for this version"
        log "  2. Images exist: docker manifest inspect ghcr.io/groupsky/homy/automations:$IMAGE_TAG"
        log "  3. GHCR authentication: docker login ghcr.io"
        restore_previous_code
        notify "Deployment failed: Could not pull images for tag $IMAGE_TAG. Nothing was restarted."
        exit 1
    fi

    # 3. Pin images by digest and label config hashes; compose then recreates
    #    only what differs from the running containers
    if ! dc_base config --format json > "$CONFIG_JSON" || \
       ! generate_deploy_override "$CONFIG_JSON" "$WORK_DIR/override.json"; then
        error "Could not prepare the deploy override"
        restore_previous_code
        notify "Deployment of $(format_version_short "$NEW_VERSION") failed before restarting anything: could not prepare the deploy override"
        exit 1
    fi
fi

# 2b. Snapshot, after the pull: a pull that fails (registry trouble) must not
#    leave a snapshot behind, and the deploy user cannot destroy snapshots
#    (#1698). The pull changes no data, so the snapshot still holds the data
#    as it was before anything is restarted.
if [ "$SKIP_SNAPSHOT" -eq 0 ]; then
    # The new revision's snapshot.sh may be older (a rollback by --tag) and not
    # know newer options, so the dataset is compared here: first from its
    # --check output, and again from the name of the snapshot it took
    # (DATASET@NAME), because an old --check prints no dataset.
    log "Taking the pre-deploy snapshot..."
    NEW_DATASET=$("$SCRIPT_DIR/snapshot.sh" --check) || NEW_DATASET=""
    SNAP_RC=0
    if [ -n "$NEW_DATASET" ] && [ -n "$RUNNING_DATASET" ] && [ "$NEW_DATASET" != "$RUNNING_DATASET" ]; then
        error "The data mounts are on dataset $NEW_DATASET now, but the running stack's data is on $RUNNING_DATASET; a snapshot of $NEW_DATASET would not protect it"
        SNAP_RC=1
    elif SNAPSHOT_NAME=$("$SCRIPT_DIR/snapshot.sh" --sha "$(deploy_short_sha "$NEW_VERSION")"); then
        if [ -n "$RUNNING_DATASET" ] && [ "${SNAPSHOT_NAME%%@*}" != "$RUNNING_DATASET" ]; then
            error "The snapshot $SNAPSHOT_NAME is not of the running stack's dataset $RUNNING_DATASET, so it would not protect it"
            SNAP_RC=1
        elif [ -z "$RUNNING_DATASET" ]; then
            warn "The running snapshot.sh did not say which dataset holds the data, so the snapshot's dataset was not compared"
        fi
    else
        SNAP_RC=1
    fi
    if [ "$SNAP_RC" -ne 0 ]; then
        error "Snapshot failed; nothing was restarted (the new code may keep the data on another dataset than the running stack). Fix it, or deploy with --skip-snapshot."
        restore_previous_code
        notify "Deployment of $(format_version_short "$NEW_VERSION") stopped: the pre-deploy snapshot failed. Nothing was restarted."
        exit 1
    fi
    log "Snapshot: $SNAPSHOT_NAME"
else
    log "Skipping the snapshot (as requested)..."
fi

mapfile -t SERVICES < <(long_running_services "$CONFIG_JSON")

# 4. Recreate what changed, then gate it
BEFORE_OK=1
if ! container_states > "$WORK_DIR/before"; then
    warn "Could not read the containers before up; the gate will check every service"
    BEFORE_OK=0
fi

# Two containers for one service (a leftover from an interrupted recreate):
# neither the change detection nor the gate could tell which one counts.
# Checked before the new override replaces the old one, so a refusal leaves
# the pins of the running version in place.
mapfile -t DUPLICATES < <(duplicate_services "$WORK_DIR/before")
if [ "${#DUPLICATES[@]}" -gt 0 ]; then
    error "These services have more than one container: ${DUPLICATES[*]}. Remove the leftover ones (docker ps -a) and deploy again."
    restore_previous_code
    notify "Deployment of $(format_version_short "$NEW_VERSION") refused before restarting anything: more than one container for ${DUPLICATES[*]}"
    exit 1
fi

# The pins of the running version: a --digests rollback goes back to them
if [ -f "$DEPLOY_OVERRIDE_FILE" ]; then
    cp "$DEPLOY_OVERRIDE_FILE" "$WORK_DIR/previous-override.json"
fi
mv "$WORK_DIR/override.json" "$DEPLOY_OVERRIDE_FILE"

UP_OK=1
log "Starting services (only changed ones are recreated)..."
if ! deploy_up "${SERVICES[@]}"; then
    error "docker compose up failed"
    UP_OK=0
fi

AFTER_OK=1
if ! container_states > "$WORK_DIR/after"; then
    error "Could not read the containers after up"
    AFTER_OK=0
fi
if [ "$BEFORE_OK" -eq 1 ] && [ "$AFTER_OK" -eq 1 ]; then
    mapfile -t CHANGED < <(changed_services "$WORK_DIR/before" "$WORK_DIR/after")
    mapfile -t IMAGE_CHANGED < <(image_changed_services "$WORK_DIR/before" "$WORK_DIR/after")
else
    # Unknown: assume everything changed (gate all; roll no stateful image back)
    [ "$AFTER_OK" -eq 1 ] || : > "$WORK_DIR/after"
    CHANGED=("${SERVICES[@]}")
    IMAGE_CHANGED=("${SERVICES[@]}")
fi
log "Recreated or started: ${CHANGED[*]:-none}"

GATE_RC=1
FAILURE="docker compose up failed"
# What failed: the unhealthy services, or after a failed up what it did change
# (not every service passed to it: compose may have stopped before reaching some)
FAILED_SERVICES=("${CHANGED[@]}")
if [ "$UP_OK" -eq 1 ] && [ "$AFTER_OK" -eq 0 ]; then
    GATE_RC=2
elif [ "$UP_OK" -eq 1 ]; then
    GATE_RC=0
    health_gate "${CHANGED[@]}" || GATE_RC=$?
    FAILURE="unhealthy: ${HEALTH_GATE_FAILURES:-}"
    read -r -a FAILED_SERVICES <<<"${HEALTH_GATE_FAILED_SERVICES:-}"
fi

SHORT_NEW=$(format_version_short "$NEW_VERSION")
SNAPSHOT_NOTE="${SNAPSHOT_NAME:-none (--skip-snapshot)}"

# scripts/ha-provision as its README runs it. ha_provision adds the arguments
# (--dry-run, --http-only or none) and prints the output of its last try; HA_PROVISION_TEXT
# is the command for a human to run. HA has no healthcheck, so the gate may
# pass while it is still starting: a failed try is repeated a few times.
HA_PROVISION_IMAGE=ghcr.io/groupsky/homy/node:22.22.0-alpine3.23
HA_PROVISION_ATTEMPTS="${HA_PROVISION_ATTEMPTS:-5}"
HA_PROVISION_RETRY_SECONDS="${HA_PROVISION_RETRY_SECONDS:-30}"
# --init: a timeout stops node too, not only the docker client
# --digests looks no tag up: the tool image is used only if already on the host
HA_PROVISION_PULL=()
[ "$FROM_DIGESTS" -eq 0 ] || HA_PROVISION_PULL=(--pull never)
HA_PROVISION_CMD=(docker run ${HA_PROVISION_PULL[@]+"${HA_PROVISION_PULL[@]}"} --rm --init --network homy_automation
    -v "$PROJECT_DIR":/w:ro
    -v "$(resolve_secrets_dir)/ha_provision_token":/run/secrets/ha_provision_token:ro
    -e HA_GRAFANA_BASE_URL="$(dotenv_value HA_GRAFANA_BASE_URL)"
    -e TRUSTED_PROXIES="$(dotenv_value PROXY_BACKEND_ADDRESS)"
    "$HA_PROVISION_IMAGE"
    node /w/scripts/ha-provision/index.mjs)
HA_PROVISION_TEXT=$(printf '%q ' "${HA_PROVISION_CMD[@]}")
ha_provision() {
    local out attempt=1
    while ! out=$(timeout -k 5 120 "${HA_PROVISION_CMD[@]}" "$@" 2>&1); do
        if [ "$attempt" -ge "$HA_PROVISION_ATTEMPTS" ]; then
            printf '%s\n' "$out"
            return 1
        fi
        warn "ha-provision try $attempt failed (HA may still be starting), trying again in ${HA_PROVISION_RETRY_SECONDS} s: $(tail -n 1 <<<"$out")"
        attempt=$((attempt + 1))
        sleep "$HA_PROVISION_RETRY_SECONDS"
    done
    printf '%s\n' "$out"
}

# A marker that provision.json was not applied: its full run failed, or was
# skipped for a missing token (#1965). It holds the commit whose file was not
# applied, for information only. While it is there, every deploy runs the full
# ha-provision, so the next deploy does not read the old difference as an edit
# in the HA UI. Removed only after a full run passed and the dry run said "up
# to date". A hand run does not remove it: delete it after a good hand run.
HA_PROVISION_PENDING_FILE="${HA_PROVISION_PENDING_FILE:-$PROJECT_DIR/.ha-provision-pending}"
mark_provision_pending() {
    # A failed write must not stop the deploy before its success notice
    if echo "$NEW_VERSION" 2>/dev/null > "$HA_PROVISION_PENDING_FILE"; then
        log "provision.json is not applied; $HA_PROVISION_PENDING_FILE makes the next deploy apply it"
    else
        warn "Could not write $HA_PROVISION_PENDING_FILE: the next deploy will not know that provision.json is not applied"
    fi
}

# Brings HA's .storage state (dashboards, exposure, registry names) to
# provision.json (#1878). It runs only after the gate passed, so a failed
# deploy never applies the new file and its rollback leaves HA as it was (and
# the pending marker as it was). A failure here does not fail the deploy: HA
# itself is fine. Sets HA_PROVISION_NOTE, one line for the notice.
provision_ha() {
    local changed=1 pending="" out
    if [ -f "$HA_PROVISION_PENDING_FILE" ]; then
        pending=$(head -n 1 "$HA_PROVISION_PENDING_FILE")
        pending="${pending:0:7}"
        pending="${pending:-unknown}"
    fi
    # The file and the script that applies it, between the running and the new
    # commit; not the script's docs or tests, which change nothing in HA.
    # Unknown (no commit to compare) counts as changed.
    if [[ "$CURRENT_VERSION" =~ ^[0-9a-f]{40}$ ]] && \
       git diff --quiet "$CURRENT_VERSION" "$NEW_VERSION" -- config/home-assistant/provision.json scripts/ha-provision \
           ':(exclude)scripts/ha-provision/*.md' ':(exclude)scripts/ha-provision/*.test.mjs' 2>/dev/null; then
        changed=0
    fi
    if [ -n "$pending" ]; then
        log "An earlier apply of provision.json is pending (from $pending): applying it now"
        changed=1
    fi
    if [ ! -f "$(resolve_secrets_dir)/ha_provision_token" ]; then
        warn "No ha_provision_token secret: provision.json was not applied or checked"
        HA_PROVISION_NOTE="ha-provision skipped: no ha_provision_token secret"
        if [ "$changed" -eq 1 ]; then
            mark_provision_pending
            HA_PROVISION_NOTE="$HA_PROVISION_NOTE; the apply of provision.json is still pending"
        fi
        return 0
    fi
    # Pulled first, so docker's pull messages are not read as a difference
    if ! docker image inspect "$HA_PROVISION_IMAGE" > /dev/null 2>&1; then
        if [ "$FROM_DIGESTS" -eq 1 ]; then
            warn "$HA_PROVISION_IMAGE for ha-provision is not on this host, and --digests does not pull it by tag"
        elif ! timeout -k 5 300 docker pull -q "$HA_PROVISION_IMAGE" > /dev/null 2>&1; then
            warn "Could not pull $HA_PROVISION_IMAGE for ha-provision"
        fi
    fi
    if [ "$changed" -eq 1 ]; then
        log "provision.json changed: applying it to HA (scripts/ha-provision)..."
        if ! ha_provision | tee_log "$LOG_FILE"; then
            mark_provision_pending
            error "ha-provision failed. HA is running; run it by hand: $HA_PROVISION_TEXT; after a good run, delete $HA_PROVISION_PENDING_FILE"
            HA_PROVISION_NOTE="ha-provision FAILED, run it by hand (scripts/ha-provision/README.md); the apply is still pending"
            return 0
        fi
    else
        # The proxy HA trusts comes from .env, which git does not see change:
        # its step runs on every deploy, and does nothing when HA already
        # trusts that address (#1820). Its failure needs no marker: it runs
        # again on the next deploy anyway.
        log "Checking HA's proxy trust (ha-provision --http-only)..."
        if ! ha_provision --http-only | tee_log "$LOG_FILE"; then
            error "ha-provision --http-only failed. HA is running; run it by hand: $HA_PROVISION_TEXT --http-only"
            HA_PROVISION_NOTE="ha-provision FAILED to set HA's proxy trust, run it by hand (scripts/ha-provision/README.md)"
            return 0
        fi
    fi
    log "Checking HA against provision.json (ha-provision --dry-run)..."
    if ! out=$(ha_provision --dry-run); then
        printf '%s\n' "$out" | tee_log "$LOG_FILE"
        error "The ha-provision dry run failed. HA is running; check it by hand: $HA_PROVISION_TEXT --dry-run"
        HA_PROVISION_NOTE="ha-provision dry run FAILED, check it by hand (scripts/ha-provision/README.md)"
        [ "$changed" -eq 1 ] && mark_provision_pending
        return 0
    fi
    printf '%s\n' "$out" | tee_log "$LOG_FILE"
    if grep -qv ': up to date$' <<<"$out"; then
        if [ "$changed" -eq 1 ]; then
            mark_provision_pending
            warn "HA still differs from provision.json after ha-provision"
            HA_PROVISION_NOTE="ha-provision applied, but the dry run still shows changes, the apply is still pending; see the deploy log"
        else
            warn "HA differs from provision.json (an edit in the HA UI?). Not overwritten; to apply the file: $HA_PROVISION_TEXT"
            HA_PROVISION_NOTE="HA differs from provision.json (edited in the UI?); not overwritten, see the deploy log"
        fi
        return 0
    fi
    if [ "$changed" -eq 1 ]; then
        rm -f "$HA_PROVISION_PENDING_FILE"
        HA_PROVISION_NOTE="provision.json applied, HA up to date"
        if [ -n "$pending" ]; then
            HA_PROVISION_NOTE="provision.json applied (also the pending apply from $pending), HA up to date"
        fi
    else
        HA_PROVISION_NOTE="HA up to date with provision.json"
    fi
}

if [ "$GATE_RC" -eq 0 ]; then
    log "Deployment successful!"

    # Save previous version before updating. A file that cannot be written (a
    # full disk, a wrong owner) must not end the script here: the next deploy
    # would compare with the wrong version, and nobody would know (#2126)
    UNSAVED=()
    if [ "$CURRENT_VERSION" != "unknown" ]; then
        if save_previous_version "$CURRENT_VERSION"; then
            log "Previous version saved: $CURRENT_VERSION"
        else
            UNSAVED+=("$CURRENT_VERSION to $(basename "$PREVIOUS_VERSION_FILE")")
        fi
    fi

    if ! save_deployed_version "$NEW_VERSION"; then
        UNSAVED+=("$NEW_VERSION to $(basename "$VERSION_FILE")")
    fi
    HA_PROVISION_NOTE=""
    provision_ha
    log "HA provision: $HA_PROVISION_NOTE"
    if [ "${#UNSAVED[@]}" -gt 0 ]; then
        UNSAVED_TEXT=$(printf '%s, and ' "${UNSAVED[@]}")
        UNSAVED_TEXT="write ${UNSAVED_TEXT%, and }"
        error "The deployment is done and healthy, but the version could not be recorded. By hand, before the next deploy: $UNSAVED_TEXT (in $PROJECT_DIR)"
        notify "Deployment of $SHORT_NEW is done and healthy, but the version could not be recorded. By hand, before the next deploy: $UNSAVED_TEXT. (recreated: ${CHANGED[*]:-none}; snapshot: $SNAPSHOT_NOTE; $HA_PROVISION_NOTE)"
        exit 1
    fi
    notify "Deployment successful: $SHORT_NEW (recreated: ${CHANGED[*]:-none}; snapshot: $SNAPSHOT_NOTE; $HA_PROVISION_NOTE)"
    cleanup_old_logs "$DEPLOY_LOG_DIR" "deploy-*.log" 30
    log "Deployment complete."
    exit 0
fi

if [ "$GATE_RC" -eq 2 ]; then
    error "The health gate could not check the services; not reporting success and not rolling back"
    dc_run ps 2>&1 | tee -a "$LOG_FILE" || true
    block_deploys "the health gate could not check the services" \
        "Check the services by hand. If they are fine, record the version: echo $NEW_VERSION > $VERSION_FILE" || true
    notify "Deployment of $SHORT_NEW: the health gate could NOT check the services. Not rolled back - check them by hand. Snapshot: $SNAPSHOT_NOTE"
    exit 1
fi

# 5. Rollback
error "Deployment failed: $FAILURE"
dc_run ps 2>&1 | tee -a "$LOG_FILE" || true

# A stateful service that got a new image may already have migrated its data
# (HA recorder schema, zigbee2mqtt database, Mongo, Grafana); the old image
# cannot read it. Leave it for the manual restore from the snapshot.
mapfile -t STATEFUL < <(stateful_services "$CONFIG_JSON")
mapfile -t BLOCKERS < <(comm -12 <(printf '%s\n' "${STATEFUL[@]}" | LC_ALL=C sort -u) \
                                 <(printf '%s\n' "${IMAGE_CHANGED[@]}" | LC_ALL=C sort -u) | sed '/^$/d')

if [ "${#BLOCKERS[@]}" -gt 0 ]; then
    error "Not rolling back: the image of stateful service(s) ${BLOCKERS[*]} changed"
    # The same mode as this deploy: with --digests, the signed digests of the
    # old version, not its tags
    REDEPLOY="scripts/deploy.sh --tag $CURRENT_VERSION --force"
    [ "$FROM_DIGESTS" -eq 1 ] && REDEPLOY="scripts/deploy.sh --digests --tag $CURRENT_VERSION --force"
    # the previous version may have "tag" sources too (if refused, the refusal says so)
    [ "$ALLOW_TAG_SOURCES" -eq 1 ] && REDEPLOY="scripts/deploy.sh --digests --allow-tag-sources --tag $CURRENT_VERSION --force"
    if [ -n "$SNAPSHOT_NAME" ]; then
        RECOVERY="Either fix forward, or go back to $CURRENT_VERSION with its data from before this deploy:
  1. sudo scripts/restore-snapshot.sh --no-start --snapshot $SNAPSHOT_NAME ${BLOCKERS[*]}
     (restores their data and leaves them stopped, so the new image does not migrate it again)
  2. git -c submodule.recurse=false checkout $CURRENT_VERSION && git submodule update --init --recursive
  3. rm $DEPLOY_BLOCK_FILE
  4. $REDEPLOY
     (recreates every service the failed deploy changed on the old images)"
    else
        RECOVERY="No snapshot was taken (--skip-snapshot): their data cannot be restored from this deploy. Fix forward."
    fi
    log "$RECOVERY"
    block_deploys "stateful service(s) ${BLOCKERS[*]} got a new image and the deploy failed ($FAILURE)" "$RECOVERY" || true
    notify "CRITICAL: Deployment of $SHORT_NEW failed ($FAILURE) and changed the image of stateful service(s) ${BLOCKERS[*]}. NOT rolled back: their data may already be migrated. Snapshot: $SNAPSHOT_NOTE. Restore by hand with scripts/restore-snapshot.sh."
    exit 1
fi

rollback_failed() {
    error "Rollback failed: $1"
    block_deploys "the deploy failed ($FAILURE) and so did the rollback: $1" || true
    notify "CRITICAL: Rollback of $SHORT_NEW to $(format_version_short "$CURRENT_VERSION") failed: $1. Manual intervention required. Snapshot: $SNAPSHOT_NOTE"
    exit 1
}

# A forced redeploy of the running version that fails: the cause is on the
# host (.env, a secret, config outside git), and the same commit cannot fix it
if [ "$CURRENT_VERSION" = "$NEW_VERSION" ]; then
    rollback_failed "the failed deploy was of the version already running ($SHORT_NEW), so there is nothing to roll back to; the cause is on the host (.env, secrets or config outside git)"
fi

# The rollback goes to the commit (code, config) and the images of the last
# successful deploy. Only a commit SHA names both; a tag such as "latest" may
# point at the failed images by now.
if ! [[ "$CURRENT_VERSION" =~ ^[0-9a-f]{40}$ ]] || \
   ! git rev-parse --verify -q "${CURRENT_VERSION}^{commit}" > /dev/null 2>&1; then
    error "The previous version ($CURRENT_VERSION in $VERSION_FILE) is not a known commit SHA; roll back by hand"
    block_deploys "the deploy failed ($FAILURE) and the previous version '$CURRENT_VERSION' is not a commit SHA, so nothing was rolled back" || true
    notify "CRITICAL: Deployment of $SHORT_NEW failed ($FAILURE). The previous version is not a known commit, so nothing was rolled back."
    exit 1
fi

# --digests: back to the digests that were running (the deploy override before
# this deploy), with no pull, so no tag is looked up in a rollback either
ROLLBACK_PINS=""
if [ "$FROM_DIGESTS" -eq 1 ]; then
    ROLLBACK_PINS="$WORK_DIR/rollback-pins.json"
    if [ ! -f "$WORK_DIR/previous-override.json" ] || \
       ! jq -e '.services | with_entries(select(.value.image)) | map_values(.image)' \
            "$WORK_DIR/previous-override.json" > "$ROLLBACK_PINS" 2>/dev/null; then
        rollback_failed "there are no digest pins of the running version ($(basename "$DEPLOY_OVERRIDE_FILE") before this deploy) to roll back to"
    fi
fi

notify "Deployment of $SHORT_NEW failed ($FAILURE). Rolling code and images back to $(format_version_short "$CURRENT_VERSION"); no data is restored..."
log "Rolling back code, config and images to $CURRENT_VERSION (no data is restored)..."

log "Checking out $CURRENT_VERSION..."
if checkout_git_version "$CURRENT_VERSION" "$LOG_FILE"; then
    update_submodules
else
    rollback_failed "could not check out $CURRENT_VERSION"
fi

export IMAGE_TAG="$CURRENT_VERSION"
log "Using IMAGE_TAG: $IMAGE_TAG"
if [ -n "$ROLLBACK_PINS" ]; then
    log "Not pulling: rolling back to the digests that were running (--digests)"
elif ! pull_images "$LOG_FILE"; then
    warn "Pulling the previous images failed; using the images already on this host"
fi

ROLLBACK_CONFIG="$WORK_DIR/rollback-config.json"
if ! dc_base config --format json > "$ROLLBACK_CONFIG" || \
   ! generate_deploy_override "$ROLLBACK_CONFIG" "$WORK_DIR/rollback-override.json" \
        ${ROLLBACK_PINS:+"$ROLLBACK_PINS" "the pins of the running version"}; then
    rollback_failed "could not prepare the override for $CURRENT_VERSION"
fi
mv "$WORK_DIR/rollback-override.json" "$DEPLOY_OVERRIDE_FILE"
mapfile -t SERVICES < <(long_running_services "$ROLLBACK_CONFIG")

container_states > "$WORK_DIR/rollback-before" || : > "$WORK_DIR/rollback-before"
if ! deploy_up "${SERVICES[@]}"; then
    rollback_failed "docker compose up failed"
fi
if ! container_states > "$WORK_DIR/rollback-after"; then
    rollback_failed "could not read the containers after up"
fi
# An empty "before" makes every service count as changed, so all are gated
mapfile -t ROLLBACK_CHANGED < <(changed_services "$WORK_DIR/rollback-before" "$WORK_DIR/rollback-after")
log "Rollback recreated: ${ROLLBACK_CHANGED[*]:-none}"

# A failed service the rollback did not recreate is still the broken
# container: its cause is not in the code (.env, a secret, config outside git)
NOT_RECREATED=()
for svc in "${FAILED_SERVICES[@]}"; do
    if ! printf '%s\n' "${ROLLBACK_CHANGED[@]}" | grep -qxF -- "$svc"; then
        NOT_RECREATED+=("$svc")
    fi
done
if [ "${#NOT_RECREATED[@]}" -gt 0 ]; then
    if [ "$AFTER_OK" -eq 0 ]; then
        rollback_failed "the containers could not be read after the failed up, and the rollback did not recreate ${NOT_RECREATED[*]}; check them by hand"
    fi
    rollback_failed "the rollback did not recreate ${NOT_RECREATED[*]}, so they are still the failed containers; the cause is likely on the host (.env, secrets or config outside git)"
fi

# Gate what either the deploy or the rollback touched
mapfile -t GATE_SERVICES < <(printf '%s\n' "${CHANGED[@]}" "${ROLLBACK_CHANGED[@]}" | sed '/^$/d' | LC_ALL=C sort -u)
if health_gate "${GATE_SERVICES[@]}"; then
    log "Rollback to $CURRENT_VERSION complete; the deploy of $NEW_VERSION failed"
    notify "Rolled back to $(format_version_short "$CURRENT_VERSION") after the failed deployment of $SHORT_NEW. No data was restored."
    exit 1
fi
rollback_failed "the rolled-back services are not healthy (${HEALTH_GATE_FAILURES:-could not check})"
