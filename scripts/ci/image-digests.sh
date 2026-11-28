#!/usr/bin/env bash
# Print image-digests.json for one master commit: each compose service and the
# exact image (IMAGE@sha256:...) that the commit's SHA tag points to now.
#
# Usage: image-digests.sh <docker-compose.yml> <full commit SHA>
#
# CI runs it after stage 5C, when every service has an image at the SHA tag:
# built ones from stage 5A, unchanged ones re-tagged by stage 5B (a re-tag
# copies the manifest, so it keeps the base commit's digest). The file is then
# signed and published, and `scripts/deploy.sh --digests` deploys exactly
# these digests without looking a tag up (#2031, docs/DEPLOYMENT.md).
#
# Output (keys sorted):
#   {"commit": SHA, "repository": "groupsky/homy", "schema": 1,
#    "services": {"<service>": "ghcr.io/groupsky/homy/<image>@sha256:<hex>"}}
#
# Fails, printing nothing on stdout, when a service has no homy image, or an
# image has no manifest at the SHA tag, or the registry answer has no digest.
# A file that misses a service is worse than no file: deploy.sh refuses it.
set -euo pipefail

PREFIX='ghcr.io/groupsky/homy/'
compose="${1:?usage: image-digests.sh <docker-compose.yml> <commit sha>}"
sha="${2:?usage: image-digests.sh <docker-compose.yml> <commit sha>}"

if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    echo "error: '$sha' is not a full commit SHA" >&2
    exit 1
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
declare -A digest_of=()
while IFS=$'\t' read -r _ image; do
    [ -z "${digest_of[$image]+x}" ] || continue
    ref="$PREFIX$image:$sha"
    if ! answer=$(docker buildx imagetools inspect "$ref" --format '{{json .Manifest}}'); then
        echo "error: no manifest at $ref" >&2
        exit 1
    fi
    digest=$(jq -r '.digest // empty' <<<"$answer" 2>/dev/null || true)
    if ! [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
        echo "error: the registry gave no sha256 digest for $ref (got '${digest}')" >&2
        exit 1
    fi
    digest_of[$image]="$digest"
done <<<"$rows"

while IFS=$'\t' read -r service image; do
    printf '%s\t%s\n' "$service" "$PREFIX$image@${digest_of[$image]}"
done <<<"$rows" | jq -R -s -S --arg sha "$sha" '{
    schema: 1,
    repository: "groupsky/homy",
    commit: $sha,
    services: (split("\n") | map(select(length > 0) | split("\t") | {(.[0]): .[1]}) | add)
}'
