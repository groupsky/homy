#!/usr/bin/env bash
# Print image-digests.json for one master commit: each compose service and the
# exact image (IMAGE@sha256:...) CI built or reused for it.
#
# Usage: image-digests.sh <docker-compose.yml> <full commit SHA>
#            [--built <file>] [--base <full SHA of the base commit>]
#
# CI runs it after stage 5C. The digest of each image comes, in this order, from:
#   1. build: --built, a JSON object {"<image name>": "sha256:..."} with the
#      digests stage 3 got back from its own push (the build output, not a
#      registry lookup), for the images this commit built;
#   2. base: the signed image-digests.json of the --base commit, for the
#      images stage 5B re-tagged from it. The file is checked exactly as
#      `scripts/deploy.sh --digests` checks it: signed by ci-unified.yml on
#      master for that commit, and about that commit;
#   3. tag: the registry's answer for <image>:<SHA>, only when neither has
#      it (the first commit after #2031, or a base whose list was never
#      published). Each such image is named in a warning and in "sources".
# The SHA tag is still looked up for every image: when it points to another
# digest than 1. or 2., someone re-pointed it, and a warning says so.
# The file is then signed and published, and `scripts/deploy.sh --digests`
# deploys exactly these digests (#2031, docs/DEPLOYMENT.md).
#
# Output (keys sorted):
#   {"commit": SHA, "repository": "groupsky/homy", "schema": 1,
#    "services": {"<service>": "ghcr.io/groupsky/homy/<image>@sha256:<hex>"},
#    "sources": {"<image>": "build" | "base" | "tag"}}
# Warnings go to stderr as lines that start with "warning: ".
#
# Fails, printing nothing on stdout, when a service has no homy image, or an
# image has no manifest at the SHA tag, or a digest is not sha256, or the base
# list is there but its signature or commit does not check out. A file that
# misses a service is worse than no file: deploy.sh refuses it.
set -euo pipefail

PREFIX='ghcr.io/groupsky/homy/'
USAGE='usage: image-digests.sh <docker-compose.yml> <commit sha> [--built <file>] [--base <sha>]'
compose="${1:?$USAGE}"
sha="${2:?$USAGE}"
shift 2
built_file="" base=""
while [ $# -gt 0 ]; do
    case "$1" in
        --built) built_file="${2:?$USAGE}"; shift 2 ;;
        --base) base="${2:?$USAGE}"; shift 2 ;;
        *) echo "$USAGE" >&2; exit 1 ;;
    esac
done
# The same signer and release as scripts/deploy.sh --digests
RELEASE_URL="${DIGESTS_RELEASE_URL:-https://github.com/groupsky/homy/releases/download}"
REPO=groupsky/homy
SIGNER="https://github.com/$REPO/.github/workflows/ci-unified.yml@refs/heads/master"
ISSUER=https://token.actions.githubusercontent.com
DIGEST_RE='^sha256:[0-9a-f]{64}$'

for c in "$sha" ${base:+"$base"}; do
    if ! [[ "$c" =~ ^[0-9a-f]{40}$ ]]; then
        echo "error: '$c' is not a full commit SHA" >&2
        exit 1
    fi
done

# 1. The digests of the images this commit built
built='{}'
if [ -n "$built_file" ]; then
    if ! built=$(jq -ce 'if type == "object" then . else error("not an object") end' "$built_file" 2>/dev/null); then
        echo "error: $built_file is not a JSON object of image name -> digest" >&2
        exit 1
    fi
fi

# 2. The signed list of the base commit: image name -> digest. A 404 means it
# was never published (the tag is used instead); anything else that does not
# check out fails, as it would fail deploy.sh --digests.
base_digests='{}'
if [ -n "$base" ]; then
    dir=$(mktemp -d)
    trap 'rm -rf "$dir"' EXIT
    published=1
    for name in image-digests.json image-digests.sigstore.json; do
        if ! code=$(curl -sfL --retry 5 --max-time 60 -w '%{http_code}' -o "$dir/$name" \
                "$RELEASE_URL/image-digests-$base/$name"); then
            if [ "$code" = 404 ]; then
                published=0
                break
            fi
            echo "error: could not download $name of the base commit $base (HTTP ${code:-none})" >&2
            exit 1
        fi
    done
    if [ "$published" -eq 0 ]; then
        echo "warning: the base commit $base has no published image-digests.json; the images re-tagged from it are taken from their tag" >&2
    else
        if ! out=$(gh attestation verify "$dir/image-digests.json" --bundle "$dir/image-digests.sigstore.json" \
                --repo "$REPO" --cert-identity "$SIGNER" --cert-oidc-issuer "$ISSUER" \
                --source-ref refs/heads/master --source-digest "$base" --deny-self-hosted-runners 2>&1); then
            printf '%s\n' "$out" >&2
            echo "error: the signature of image-digests.json of the base commit $base does not check out" >&2
            exit 1
        fi
        if [ "$(jq -r '.commit // empty' "$dir/image-digests.json")" != "$base" ]; then
            echo "error: image-digests.json of the base commit $base is about another commit" >&2
            exit 1
        fi
        # ghcr.io/groupsky/homy/<image>@sha256:... -> {"<image>": "sha256:..."}
        base_digests=$(jq -c --arg p "$PREFIX" '[.services[] | strings
            | select(startswith($p)) | ltrimstr($p) | split("@")
            | select(length == 2) | {(.[0]): .[1]}] | add // {}' "$dir/image-digests.json")
    fi
fi

# service<TAB>image name, read as YAML (a grep misses quoted or folded values,
# as stage 5C explains)
rows=$(python3 - "$compose" "$PREFIX" <<'PY'
import sys, yaml

path, prefix = sys.argv[1], sys.argv[2]
with open(path) as fh:
    services = (yaml.safe_load(fh) or {}).get('services') or {}
if not services:
    sys.exit(f'error: no services in {path}')
bad = []
for name, config in services.items():
    image = str((config or {}).get('image') or '').strip()
    if not image.startswith(prefix):
        bad.append(f'{name} ({image or "no image"})')
        continue
    # the name without the tag; a digest in the compose file is not expected
    print(f"{name}\t{image[len(prefix):].split('@')[0].split(':')[0]}")
if bad:
    sys.exit('error: these services are not on a ' + prefix + ' image, so CI has no digest for them: ' + ', '.join(bad))
PY
)

# One registry lookup per distinct image; several services share one
declare -A digest_of=() source_of=()
while IFS=$'\t' read -r _ image; do
    [ -z "${digest_of[$image]+x}" ] || continue
    ref="$PREFIX$image:$sha"
    if ! answer=$(docker buildx imagetools inspect "$ref" --format '{{json .Manifest}}'); then
        echo "error: no manifest at $ref" >&2
        exit 1
    fi
    at_tag=$(jq -r '.digest // empty' <<<"$answer" 2>/dev/null || true)
    if ! [[ "$at_tag" =~ $DIGEST_RE ]]; then
        echo "error: the registry gave no sha256 digest for $ref (got '${at_tag}')" >&2
        exit 1
    fi
    digest=$(jq -r --arg i "$image" '.[$i] // empty' <<<"$built")
    source=build
    if [ -z "$digest" ]; then
        digest=$(jq -r --arg i "$image" '.[$i] // empty' <<<"$base_digests")
        source=base
    fi
    if [ -z "$digest" ]; then
        digest="$at_tag"
        source=tag
        echo "warning: $image: no digest from the build or from a signed base list; taken from its tag $ref" >&2
    elif ! [[ "$digest" =~ $DIGEST_RE ]]; then
        echo "error: $image: the $source digest '$digest' is not sha256" >&2
        exit 1
    elif [ "$digest" != "$at_tag" ]; then
        echo "warning: $image: $ref points to $at_tag, not to $digest from the $source; recording $digest. Someone may have re-pointed the tag: plain deploy.sh would pull $at_tag." >&2
    fi
    digest_of[$image]="$digest"
    source_of[$image]="$source"
done <<<"$rows"

sources=$(for image in "${!source_of[@]}"; do printf '%s\t%s\n' "$image" "${source_of[$image]}"; done |
    jq -R -s -c 'split("\n") | map(select(length > 0) | split("\t") | {(.[0]): .[1]}) | add')

while IFS=$'\t' read -r service image; do
    printf '%s\t%s\n' "$service" "$PREFIX$image@${digest_of[$image]}"
done <<<"$rows" | jq -R -s -S --arg sha "$sha" --argjson sources "$sources" '{
    schema: 1,
    sources: $sources,
    repository: "groupsky/homy",
    commit: $sha,
    services: (split("\n") | map(select(length > 0) | split("\t") | {(.[0]): .[1]}) | add)
}'
