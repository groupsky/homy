#!/usr/bin/env bash
# Print the manifest stage 5B copies to the new commit's SHA tag, for one
# image that this commit did not rebuild (#2035).
#
# Usage: retag-source.sh <image name> <full SHA of the base commit>
#
# Prints ghcr.io/groupsky/homy/<image>@sha256:<digest> from the base commit's
# signed image-digests.json, checked exactly as `scripts/deploy.sh --digests`
# checks it. A digest is a hash of the content and cannot be re-pointed, so
# the new SHA tag gets what CI recorded for the base, whatever the base tag
# points to now.
#
# Prints the base tag ghcr.io/groupsky/homy/<image>:<base SHA> instead, with a
# line "warning: ..." on stderr, when:
#   - the base commit has no published list (the first commit after #2031,
#     or a base whose publish failed),
#   - the list cannot be downloaded, its signature or commit does not check
#     out (stage 5D then fails too, so this commit gets no signed list and
#     `deploy.sh --digests` refuses it),
#   - the list has no sha256 digest for this image, or the registry does
#     not have that digest.
# None of these fail: stage 5B must not turn a master run red for a problem
# of the signed lists, or plain deploy.sh would refuse the commit. The caller
# checks that the printed source exists.
#
# Fails, printing nothing on stdout, only on bad arguments.
set -euo pipefail

USAGE='usage: retag-source.sh <image name> <full SHA of the base commit>'
image="${1-}"
base="${2-}"
if ! [[ "$image" =~ ^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$ ]] || [[ "$image" == *..* ]]; then
    echo "error: '$image' is not a homy image name. $USAGE" >&2
    exit 1
fi
if ! [[ "$base" =~ ^[0-9a-f]{40}$ ]]; then
    echo "error: '$base' is not a full commit SHA. $USAGE" >&2
    exit 1
fi

# shellcheck source=scripts/ci/base-list.sh
. "$(dirname "${BASH_SOURCE[0]}")/base-list.sh"

tag_ref="$BASE_LIST_PREFIX$image:$base"
use_tag() {
    echo "warning: $image: $1; copying the base tag $tag_ref" >&2
    printf '%s\n' "$tag_ref"
    exit 0
}

dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
rc=0
digests=$(base_list_digests "$base" "$dir") || rc=$?
case "$rc" in
    0) ;;
    2) use_tag "the base commit $base has no published image-digests.json" ;;
    *) use_tag "the image-digests.json of the base commit $base did not check out (see the error above)" ;;
esac

digest=$(jq -r --arg i "$image" '.[$i] // empty' <<<"$digests")
if [ -z "$digest" ]; then
    use_tag "the image-digests.json of the base commit $base has no digest for it"
fi
if ! [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    use_tag "'$digest' in the image-digests.json of the base commit $base is not a sha256 digest"
fi
ref="$BASE_LIST_PREFIX$image@$digest"
if ! docker buildx imagetools inspect "$ref" > /dev/null 2>&1; then
    use_tag "$ref of the base list is not in the registry (or the registry did not answer)"
fi
echo "$image: copying $ref from the signed image-digests.json of the base commit $base" >&2
printf '%s\n' "$ref"
