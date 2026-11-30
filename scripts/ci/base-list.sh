# shellcheck shell=bash
# Shared by scripts/ci/image-digests.sh (stage 5D) and scripts/ci/retag-source.sh
# (stage 5B): get the signed image-digests.json of a master commit and check it
# exactly as `scripts/deploy.sh --digests` checks it (#2031, #2035).
#
# base_list_digests <full commit SHA> <empty work dir>
#   Prints {"<image name>": "sha256:..."} of the commit's list on stdout.
#   Returns 0 when the list is published and checks out,
#           2 when it is not published (a 404: the commit's run never
#             published it, or it is older than #2031),
#           1 when it cannot be downloaded, its signature does not check out
#             or it is about another commit. The reason goes to stderr as a
#             line that starts with "error: ".
# Each download and the signature check have a time limit, so a slow GitHub
# ends in an error, not a hang: about 3 minutes in the worst case.
# Needs curl, gh, timeout (coreutils) and jq (1.5 is enough).

BASE_LIST_RELEASE_URL="${DIGESTS_RELEASE_URL:-https://github.com/groupsky/homy/releases/download}"
BASE_LIST_REPO=groupsky/homy
BASE_LIST_SIGNER="https://github.com/$BASE_LIST_REPO/.github/workflows/ci-unified.yml@refs/heads/master"
BASE_LIST_ISSUER=https://token.actions.githubusercontent.com
BASE_LIST_PREFIX='ghcr.io/groupsky/homy/'

base_list_digests() {
    local base="$1" dir="$2" name code out
    for name in image-digests.json image-digests.sigstore.json; do
        if ! code=$(curl -sfL --retry 3 --max-time 30 --retry-max-time 60 -w '%{http_code}' -o "$dir/$name" \
                "$BASE_LIST_RELEASE_URL/image-digests-$base/$name"); then
            if [ "$code" = 404 ]; then
                return 2
            fi
            echo "error: could not download $name of the base commit $base (HTTP ${code:-none})" >&2
            return 1
        fi
    done
    if ! out=$(timeout "${BASE_LIST_VERIFY_TIMEOUT:-60}" gh attestation verify "$dir/image-digests.json" --bundle "$dir/image-digests.sigstore.json" \
            --repo "$BASE_LIST_REPO" --cert-identity "$BASE_LIST_SIGNER" --cert-oidc-issuer "$BASE_LIST_ISSUER" \
            --source-ref refs/heads/master --source-digest "$base" --deny-self-hosted-runners 2>&1); then
        printf '%s\n' "$out" >&2
        echo "error: the signature of image-digests.json of the base commit $base does not check out" >&2
        return 1
    fi
    if [ "$(jq -r '.commit // empty' "$dir/image-digests.json" 2>/dev/null)" != "$base" ]; then
        echo "error: image-digests.json of the base commit $base is about another commit" >&2
        return 1
    fi
    # ghcr.io/groupsky/homy/<image>@sha256:... -> {"<image>": "sha256:..."}
    if ! jq -c --arg p "$BASE_LIST_PREFIX" '[.services[] | strings
            | select(startswith($p)) | ltrimstr($p) | split("@")
            | select(length == 2) | {(.[0]): .[1]}] | add // {}' "$dir/image-digests.json"; then
        echo "error: image-digests.json of the base commit $base has no readable services" >&2
        return 1
    fi
}
