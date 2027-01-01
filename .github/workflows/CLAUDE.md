# CLAUDE.md - GitHub Workflows

This file provides guidance to Claude Code when working with GitHub Actions workflows in this repository.

## Docker Hub Authentication

**IMPORTANT**: All workflows that build or interact with Docker images MUST include Docker Hub login before any Docker operations.

### Required Login Step

Always add the following step before building, pulling, or pushing Docker images:

```yaml
- name: Login to Docker Hub
  uses: docker/login-action@v3
  with:
    username: ${{ secrets.DOCKER_HUB_USERNAME }}
    password: ${{ secrets.DOCKER_HUB_ACCESS_TOKEN }}
```

### When to Add Docker Hub Login

Add Docker Hub login to workflows that:
- Build Docker images (`docker build`)
- Use docker compose with build operations
- Pull from private Docker repositories
- Push images to Docker Hub
- Run Docker containers that may need private image access

### Required Secrets

Ensure these secrets are configured in the repository settings:
- `DOCKER_HUB_USERNAME` - Docker Hub username
- `DOCKER_HUB_ACCESS_TOKEN` - Docker Hub access token (not password)

### Example Workflow Structure

```yaml
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout code
        uses: actions/checkout@v5.0.0
        
      - name: Login to Docker Hub
        uses: docker/login-action@v3
        with:
          username: ${{ secrets.DOCKER_HUB_USERNAME }}
          password: ${{ secrets.DOCKER_HUB_ACCESS_TOKEN }}
        
      - name: Build Docker image
        run: docker build -t my-image .
```

## Caching Best Practices

**IMPORTANT**: Always implement appropriate caching to improve workflow performance and reduce CI costs.

### Node.js and npm Caching

For workflows using Node.js, always enable built-in npm caching with `setup-node`:

```yaml
- name: Setup Node.js
  uses: actions/setup-node@v4
  with:
    node-version-file: 'path/to/.nvmrc'
    cache: 'npm'
    cache-dependency-path: 'path/to/package-lock.json'
```

**Key Points:**
- Use `cache: 'npm'` (or 'yarn', 'pnpm') to enable dependency caching
- Specify `cache-dependency-path` when package-lock.json is not in repository root
- The setup-node action uses `actions/cache` internally with optimized cache keys
- Never cache `node_modules` directly - use the package manager cache instead

### Docker Build Caching

For workflows building Docker images, always use Docker Buildx with GitHub Actions cache backend:

#### Single Image Builds (Recommended)

Use `docker/build-push-action` with optimized GitHub Actions cache:

```yaml
- name: Set up Docker Buildx
  uses: docker/setup-buildx-action@v3

- name: Build Docker image
  uses: docker/build-push-action@v6
  with:
    context: ./path/to/build/context
    push: false
    load: true
    tags: image-name
    cache-from: type=gha,scope=service-name
    cache-to: type=gha,mode=max,scope=service-name,ignore-error=true
```

**Note**: Services use pinned base image versions (e.g., `ghcr.io/groupsky/homy/node:18.20.8-alpine`), so `pull: true` is not needed. Dependabot manages version updates through separate PRs.

#### Docker Compose Builds

For multi-container builds with docker compose, use `docker compose config` to resolve environment variables:

```yaml
- name: Set up Docker Buildx
  uses: docker/setup-buildx-action@v3

- name: Generate resolved compose config
  run: |
    docker compose --env-file example.env --file docker-compose.yml config > resolved-docker-compose.yml

- name: Build containers
  uses: docker/bake-action@v6
  with:
    source: .
    files: |
      ./resolved-docker-compose.yml
    set: |
      *.cache-from=type=gha,scope=compose-project
      *.cache-to=type=gha,mode=max,scope=compose-project,ignore-error=true
    load: true
    
- name: Start containers
  run: |
    docker compose --env-file example.env up --no-start
```

**Why docker compose config?**
- **Clean environment**: Doesn't pollute GitHub Actions environment variables
- **Complete resolution**: Handles all variable expansion, defaults, and substitutions
- **Works with any env file**: Can use `example.env`, `.env.production`, etc.
- **Self-contained**: Generated file has all variables resolved and requires no external dependencies
- **Standard approach**: Uses Docker Compose's built-in configuration resolution

**Benefits:**
- **GitHub Actions Cache (`type=gha`)**: Fastest cache backend for GitHub Actions
- **Layer Caching**: Reuses Docker layers between workflow runs
- **Significant Speed Improvements**: Can reduce build times by 90% on cache hits
- **Automatic Cache Management**: GitHub automatically manages cache storage and cleanup

**Important Notes:**
- GitHub Actions cache requires `docker/build-push-action@v6` or later
- Use `load: true` when `push: false` to make images available in local Docker daemon
- Use `mode=max` to cache all intermediate layers (recommended for CI)
- Use unique `scope` values for different services to prevent cache conflicts
- Add `ignore-error=true` to prevent cache export failures from breaking builds
- Cache is automatically shared across workflow runs and branches
- Works only within GitHub Actions environment

**Optimization Parameters:**
- `load: true`: Loads built image into local Docker daemon (required when push: false)
- `scope=service-name`: Creates isolated cache namespace for each service
- `ignore-error=true`: Continues build even if cache export fails
- `mode=max`: Exports all build layers for maximum cache reuse
- `ghtoken=${{ github.token }}`: Uses GitHub token to avoid API rate limiting (optional)

### Arduino CLI Caching

For Arduino workflows, cache the CLI installation and libraries:

```yaml
- name: Cache Arduino CLI and libraries
  uses: actions/cache@v4
  with:
    path: |
      ~/.arduino15
      ~/Arduino/libraries
    key: arduino-${{ runner.os }}-${{ hashFiles('arduino/arduino.ino') }}
    restore-keys: |
      arduino-${{ runner.os }}-
```

### When to Use Caching

Apply caching to workflows that:
- Install Node.js dependencies (`npm ci`, `yarn install`)
- Build Docker images
- Install system packages or tools (Arduino CLI, etc.)
- Download or compile dependencies that don't change frequently

### Cache Action Version Requirements

**IMPORTANT**: Use `actions/cache@v4` or later. GitHub will only support Cache service API v2 starting April 15th, 2025. Older versions will stop working.

## Workflow Standards

- Use `actions/checkout@v5.0.0` for consistency
- Place Docker Hub login immediately after checkout
- Always add appropriate caching based on the technology stack
- Use meaningful job and step names
- Include proper error handling and cleanup steps
- Give every workflow a top-level `permissions:` block (see below)

### Check of the workflow files

`test-workflows.yml` runs `actionlint` on every change in `.github/workflows/`; ignored findings are in `.github/actionlint.yaml`, each with its reason.

### Token permissions

Every workflow file has its own top-level `permissions:` block, so no job depends on the
default token setting of the repository.

- A workflow that only reads the code has `contents: read` at the top and nothing in its jobs.
- `ci-unified.yml` has `permissions: {}` at the top. Each of its jobs lists what it needs,
  with the reason in a comment. A new job without a block gets a token with no rights.
- Give a write right to the one job that needs it, never to the whole workflow.
- A `permissions:` block replaces the one above it, it does not add to it. A job that lists
  only `packages: read` has no `contents: read`.
- Caches, artifacts and the Codecov upload need no extra right.

## Service-Specific Workflow Patterns

### Node.js Service Testing

**For Node.js services with Jest:**
```yaml
- name: Setup Node.js
  uses: actions/setup-node@v4
  with:
    node-version-file: 'docker/service-name/.nvmrc'
    cache: 'npm'
    cache-dependency-path: 'docker/service-name/package-lock.json'

- name: Install dependencies
  working-directory: docker/service-name
  run: npm ci

- name: Run tests
  working-directory: docker/service-name
  run: npm test

- name: Run linting
  working-directory: docker/service-name
  run: npm run lint
```

### Docker Health Check Testing

For services with Docker HEALTHCHECK in Dockerfile, validate the container health status:

```yaml
- name: Verify Docker healthcheck status
  run: |
    # Wait for healthcheck to run multiple times
    sleep 35

    # Check container is marked as healthy or unhealthy (not starting)
    HEALTH_STATUS=$(docker inspect --format='{{.State.Health.Status}}' service-name-healthcheck)
    echo "Docker health status: $HEALTH_STATUS"

    if [ "$HEALTH_STATUS" != "healthy" ]; then
      echo "ERROR: Container is not healthy"
      docker inspect --format='{{json .State.Health}}' service-name-healthcheck | jq .
      docker logs service-name-healthcheck
      exit 1
    fi

    echo "✅ Docker healthcheck is working correctly"
```

### Version Consistency Checks

**For services with package.json:**
```yaml
- name: Check version consistency
  working-directory: docker/service-name
  run: |
    DOCKER_VERSION=$(grep 'LABEL version=' Dockerfile | cut -d'"' -f2)
    PACKAGE_VERSION=$(node -p "require('./package.json').version")
    if [ "$DOCKER_VERSION" != "$PACKAGE_VERSION" ]; then
      echo "Version mismatch: Dockerfile=$DOCKER_VERSION, package.json=$PACKAGE_VERSION"
      exit 1
    fi
```

### Test Coverage and Quality Gates

**Recommended quality gates:**
```yaml
- name: Generate test coverage
  working-directory: docker/service-name
  run: npm run test:coverage

- name: Upload coverage to Codecov
  uses: codecov/codecov-action@v4
  with:
    file: docker/service-name/coverage/lcov.info
    flags: service-name
```

## Unified CI/CD Pipeline

The repository uses a unified CI/CD pipeline (`ci-unified.yml`) that implements a 6-stage architecture for building, testing, and deploying Docker images.

### Migration Status

**Migration Complete**: The unified CI/CD pipeline has replaced all previous fragmented workflows with feature parity. The following workflows have been disabled (renamed to `.disabled`) as their functionality is now fully integrated into `ci-unified.yml`:

**Disabled Workflows and Replacements (9/9):**

| Disabled Workflow | Replacement | Migration Date |
|-------------------|-------------|----------------|
| `base-images.yml.disabled` | Stage 2 (Prepare Base Images) | 2026-01 |
| `app-images.yml.disabled` | Stages 1,3,5,6 (detect, build, push, summary) | 2026-01 |
| `validate-base-images.yml.disabled` | Stage 1 (dynamic discovery) + Stage 2 (runtime validation) | 2026-01 |
| `automations-tests.yml.disabled` | `test-automations.yml` (standalone) | 2026-01 |
| `modbus-serial-tests.yml.disabled` | `test-modbus-serial.yml` (standalone) | 2026-01 |
| `telegram-bridge-tests.yml.disabled` | `test-telegram-bridge.yml` (standalone) + Stage 4C | 2026-01 |
| `automation-events-processor-tests.yml.disabled` | `test-automation-events-processor.yml` (standalone) + Stage 4C | 2026-01 |
| `sunseeker-monitoring-tests.yml.disabled` | `test-sunseeker-monitoring.yml` (standalone) + Stage 4C | 2026-01 |
| `lights-test.yml.disabled` | Stage 4D (Lights Integration Test) | 2026-01 |

**Converted to Scheduled Workflows:**

| Workflow | Trigger Changes | Reason |
|----------|----------------|--------|
| `infrastructure.yml` | Push/PR (path-filtered) + Weekly schedule (Mon 2 AM UTC) | Infrastructure validation, not application CI - 86% CI quota savings |
| `routing.yml` | Scheduled only (Mon 3 AM UTC) | Network security boundary testing, infrastructure focus |

**Why These Workflows Were Disabled:**

1. **Race Conditions**: `base-images.yml` and `app-images.yml` both pushed `:latest` tags, creating non-deterministic manifest assignment (last workflow to finish wins)
2. **No Test-Gating**: Previous workflows could push broken builds to `:latest` without test validation
3. **Duplicate Work**: Service test workflows ran redundantly with unified pipeline tests
4. **Inefficient Resource Usage**: Infrastructure tests ran on every commit regardless of changes

**Key Improvements in Unified Pipeline:**

- ✅ **Deterministic Builds**: Single source of truth for `:latest` tags
- ✅ **Test-Gated Promotion**: All Stage 4 tests must pass before `:latest` tagging
- ✅ **Least Token Rights**: Each job gets only the registry access it uses; test jobs cannot push
- ✅ **Efficient Change Detection**: Only rebuilds affected services
- ✅ **Cascading Updates**: Base image changes automatically rebuild dependent services

### Stage 5: image tags and the deploy contract

`deploy.sh` exports `IMAGE_TAG="$NEW_VERSION"` (the full commit SHA) and every service in
`docker-compose.yml` resolves `${IMAGE_TAG:-latest}`. **A default deploy therefore needs a
SHA-tagged image for every service in the compose file, not just the ones a run rebuilt** —
and for *every commit that can become `origin/master`'s tip*, because that is what
`deploy.sh` targets.

- Stage 5A (`Tag Built Images`) supplies that tag for services this run built.
- Stage 5B (`Retag Unchanged Images`) supplies it for everything else, by retagging the
  existing manifest: the digest in the base commit's signed `image-digests.json` when it
  has a usable one (`scripts/ci/retag-source.sh`, #2035), else the base commit's SHA tag,
  with a warning. It never fails on a problem of the signed list. `to_retag` is *all compose services minus `to_build`* — see
  `servicesNeedingShaTag` in `.github/scripts/detect-changes/src/lib/build-strategy.ts`.
- Stage 5C (`Verify SHA Tag Coverage`) re-reads `docker-compose.yml` and fails the run if
  any service has no manifest at the commit SHA. It trusts neither list.
- Stages 5D-5F (`Record`, `Sign`, `Publish Image Digests`, #2031) then write
  `image-digests.json` (each service → `IMAGE@sha256:…`, with
  `scripts/ci/image-digests.sh`: the digest from stage 3's build output, else from the
  base commit's signed list, else from the SHA tag with a warning; `deploy.sh --digests`
  refuses such a `"tag"` source unless `--allow-tag-sources`), sign it with an artifact attestation and publish both as
  the assets of the pre-release `image-digests-<SHA>`. `deploy.sh --digests` deploys exactly
  those digests. These jobs need `id-token`/`attestations: write` (5E) and `contents: write`
  (5F, master only). On a same-repo pull request 5D and 5E are a dry run that publishes
  nothing. They are `continue-on-error`: a failure there shows as a warning in the summary
  and does not make the run red (plain `deploy.sh` needs a green run). Details: "Deploy by
  digests" in `docs/DEPLOYMENT.md`.

#### Issue #1544: two independent causes, not one

The issue's evidence table listed four master commits whose `Retag Unchanged Images` job
was `skipped` and read them as one failure. They are two:

| commit | Detect Changes | Retag Unchanged Images | cause |
|---|---|---|---|
| `15e926d` | **skipped** | skipped | Stage 0 skipped the whole pipeline |
| `57437ba` | success | skipped | `to_retag` was empty |
| `70a0cd7` | success | skipped | `to_retag` was empty |
| `c92cae9` | success | skipped | `to_retag` was empty |

**Cause 1 — `to_retag` answered a different question.** `partitionBuildStrategy` answers
"may this service's image be reused rather than rebuilt?", over changed and affected
services only. Untouched services were never in that pool, so on a typical commit ~27 of
them landed in neither `to_build` nor `to_retag`. Do not confuse the two: the reuse decision
keeps its own name, `existsAtBaseSha`, where the test-only optimisation consumes it.

**Cause 2 — Stage 0 skipped the pipeline entirely.** `RELEVANT_PATHS` covered
`base-images`, `docker`, `ci-unified.yml` and `detect-changes`. A commit touching only
`config/`, `docs/` or `scripts/` set `should_run=false`, which skipped `detect-changes` and
stages 5A and 5B with it — **zero** of the 38 services tagged, not 27. Over the 40 commits
ending at `c92cae9`, 12 changed none of those paths, mostly Grafana dashboard and alert
work. `docker-compose.yml` was also absent, so adding a new service skipped CI and that
service was never tagged at all.

Fixing only cause 1 would have left every one of those 12 commits undeployable. A push to
master now always runs, whatever changed, and `docker-compose.yml` is a relevant path. PRs
keep path filtering — nothing is deployed from them.

#### Why Stage 5B writes only immutable tags

The master concurrency group is `ci-master-{sha}`: **per commit, so master runs do not
serialize.** A re-run or `workflow_dispatch` of an older master commit overlaps freely with
newer runs. If Stage 5B wrote `:latest` for images it did not rebuild, that replay would
move `:latest` *backward* for ~20 images — and `:latest` is the bootstrap source Stage 5B
reads, so the corruption would propagate into later retags. Stage 5B writes only
`:<sha>` and `:<short-sha>`. For an image it did not rebuild, `:latest` already points at
that same manifest, so nothing is lost. Stage 5A still writes `:latest`, for images built
from this commit's source.

#### Why Stage 5B matrixes on image names

Every tag Stage 5B writes addresses a GHCR *image*, and several services share one (five
`modbus-serial` instances, two `mqtt-mongo` archivers): 38 services, 20 images. A
service-name matrix spawned up to 38 runners for 20 manifest copies, and — worse — an image
shared by a rebuilt service and an untouched one was written by Stage 5A and Stage 5B
*concurrently*, both claiming `<image>:<sha>`. `imageNamesNeedingShaTag` collapses to
distinct images and subtracts everything Stage 5A owns.

#### Why Stage 5B depends on `build-app-images`

Stage 5A skips when the build fails. Without the same gate, Stage 5B would still tag the
other ~19 images at the new SHA, producing a commit that *looks* deployable and is not,
because the services that actually changed have no image at it. The SHA tag is
all-or-nothing.

#### Stage 5B sources ONLY the base commit's image (its signed digest, else its SHA tag)

The first version of this fix fell back to `:latest` whenever the base commit had no SHA
tag, on the argument that *"this image was not rebuilt, so `:latest` is its current
content"*. **That argument is false, and false silently.** "Not rebuilt in this run" is not
"not rebuilt since `:latest` was written", and they come apart routinely:

| shape | what the fallback would have done |
|---|---|
| Two master merges minutes apart | Master runs do not serialize, so run C reaches 5B while run B is still building. B's images are not pushed yet, so `<image>:<C>` gets **A's** manifest — shipping code that predates B. |
| A base commit whose run never pushed | A cancelled run, or a base run still going when `wait-for-base-run` gave up. Its SHA tags do not exist, so the fallback would read a `:latest` older or newer than the base. |
| A red run, then a green one | Nothing was tagged at the red commit, so the next commit bootstraps from a `:latest` older than the changes between. |

In each case the SHA tag **exists** and its **content is stale**, and Stage 5C cannot tell
the difference — it inspects for a manifest. Before #1544 those commits failed loudly at
`deploy.sh`'s pull guard. A silent stale deploy is strictly worse than a loud
`manifest unknown`, so Stage 5B now **fails** instead.

Recovery: re-run the base commit's workflow to create its SHA tags, then re-run the newer
one. Do not deploy the newer commit until it is green.

#### Cold start and unwedging: `force_rebuild=true`

There is exactly one recovery, and it is not a seed from `:latest`:

```
gh workflow run ci-unified.yml --ref master -f force_rebuild=true
```

`force_rebuild` compares against the empty tree, so every service lands in `to_build`,
`to_retag` is empty, **Stage 5B skips entirely**, and Stage 5A tags all 20 images from real
builds of that commit's source. Verified against the real repo:

```
To build: 38, To retag: 0 (0 distinct images)
```

Nothing reads `:latest`, so there is no way for it to produce a tag whose content does not
match the commit. It costs a full rebuild — that is the price of the guarantee, and it is
the right trade whenever the alternative is a manifest nobody can verify.

Use it for **all** of these:

- **Cold start** — no image has ever been SHA-tagged, because Stage 5B never created SHA
  tags before #1544. This is the state at the moment this change merges.
- **A red or cancelled run at commit N**, which leaves N with SHA tags only for the images
  Stage 3 happened to build. Re-running N's workflow just re-runs the same failing tests, so
  it does not help; rebuild N+1 instead.
- **A base run still going after 55 minutes**, when `wait-for-base-run` gave up (see
  below). Waiting for the older run and re-running the newer one also works here, and is
  cheaper.

#### Which commit is the base, and rapid merges (issue #1549)

The base of a master push is `github.event.before`, the tip before the push, from
`scripts/ci/master-base-ref.sh` (tests: `scripts/tests/master-base-ref.bats`). It was
`HEAD^1`, which in a push of several commits is an intermediate commit: it never had a
run, so it has no images, and change detection did not see the earlier commits' changes.
The script falls back to `HEAD^1` for `workflow_dispatch`, branch creation (null SHA) and
force-push (`before` is not an ancestor). Detect Changes exports it as `base_ref`, and
Stage 5B reuses images from that same commit.

Rapid merges broke the chain too. On 2026-09-10, 49 Dependabot merges about 4 s apart
turned ~20 master runs red in a row: each run reached 5B while its base's run was still
building. Job `wait-for-base-run` now waits until every `ci-unified.yml` run of the base
commit has finished (polling every 30 s, up to 55 min), and 5B needs it. Builds and tests
still run in parallel; the wait job starts only after this run's own tests, and only the
retag waits. Runs chain: C waits for B, which waits for A.

This is enough for a few merges close together. A long burst (like the 49 merges above)
can still go past 55 minutes or the account's limit of parallel jobs; then 5B fails
loudly, as before. Recovery is `force_rebuild=true` on the tip (above). Still merge large
batches one at a time.

To test the wait: merge two small doc-only PRs within 30 s. A master push always runs,
so both runs reach 5B. The second run's `wait-for-base-run` job must wait for the first
run, and both runs must end green.

Decision: a wait, not a queue-by-branch concurrency group. With `cancel-in-progress:
false` GitHub keeps only one *pending* run per group and cancels the others. A cancelled
run tags nothing, so a burst of merges would again leave commits with no images.

**The chain is only self-sustaining while every master run is green through Stage 5.** Each
green run tags every image at its own SHA, so the next run finds its base — but one flaky
healthcheck, one cancelled run or one overlapping merge breaks the link, and the next commit
fails at Stage 5B by design rather than inventing a manifest. That failure is loud and does
not compound silently: `force_rebuild=true` restores the chain from source in one run.

An earlier draft of this change added a `bootstrap_sha_tags` dispatch input that let Stage
5B seed from `:latest`. It was removed. It bought nothing `force_rebuild` does not already
do, and it was re-runnable: "Re-run all jobs" preserves `github.sha` and the inputs, so
re-running an old bootstrap weeks later would have sourced today's `:latest` and minted
`<image>:<old-sha>` containing *newer* code — the same silent-stale failure as the one
above, running backwards in time, and `deploy.sh --tag <old-sha>` and `rollback.sh` would
both have believed it.

#### Residual risk: Stage 5A can still move `:latest` backward

Stage 5B no longer writes `:latest`, but **Stage 5A does** (`ci-unified.yml`, "Determine
tags"), and it has the same exposure the argument above describes: a re-run or a
`workflow_dispatch` of an older master commit rebuilds that commit's images and re-points
`:latest` at them. This is **not closed, only narrowed** — 5A writes `:latest` for images it
actually built from that commit's source, so the tag is never *invented*, only older than
the tip.

**`:latest` still has readers.** A default `deploy.sh` is not one of them — it always
exports `IMAGE_TAG` (`scripts/deploy.sh:192`), so `${IMAGE_TAG:-latest}` never falls back.
But four other paths do read it, and none has `deploy.sh`'s loud pull guard:

| reader | how it gets there |
|---|---|
| `scripts/rollback.sh:188` | `determine_previous_version` (`docker-helper.sh:656,658`) returns the literal string `latest` when there is no saved previous version and none can be derived from git. `rollback.sh` then exports `IMAGE_TAG=latest`, and a failed pull only **warns** before `up -d --no-build --pull never` (since #1607 a missing image makes that `up` fail rather than build). |
| `scripts/restore.sh` | Before #1607, `dc_run up -d` with no `IMAGE_TAG` exported at all. Since #1607 it only `start`s existing containers, so it no longer reads `:latest`. |
| `docker-helper.sh` | Before #1607, the interrupt cleanup's `dc_run up -d || true`. Since #1607 it only `start`s existing containers. |
| `ci-unified.yml` lights integration test | pulls `<image>:latest` and locally `docker tag`s it to `:$SHA` when the SHA tag is absent. Local only — nothing is pushed — but the job can then validate `:latest` content while reporting it tested the commit. |

So a `restore.sh`, or a `rollback.sh` that fell back, can bring up **older** code than the
tip after a re-run of an old master commit moved `:latest` back. That is a pre-existing
exposure which this change narrows (5B no longer writes `:latest` at all) rather than
widens, and it is why the "a missing tag fails loudly" argument that underpins Stage 5B's
strictness must not be extended to those scripts — it holds for `deploy.sh:196-208` only.

Closing it properly means gating 5A's `:latest` on `github.sha` being the current tip, and
giving `rollback.sh`/`restore.sh` a real pin. Neither is done here.

#### The invariant is checked, not argued

Stage 5C is the only thing that verifies the actual contract. It reads `docker-compose.yml`
directly rather than trusting `to_build`/`to_retag`, so it catches what those lists cannot
report on themselves: a service in neither list, a service dropped by the detector's
`build:` directive filter, an empty matrix that skipped silently, and a single failed matrix
leg. `tests/integration/sha-tag-coverage.integration.test.ts` asserts the same invariant
against the committed compose file at PR time.

It parses the compose file with `yaml.safe_load`, **not** `grep`. A grep for
`image: ghcr.io/...` anchors on the registry being the first token after the key, so a
legal `image: "ghcr.io/..."` or an `image: >-` folded scalar is invisible to it — and an
invisible service is reported as verified. Measured on a copy of the real file with one of
each injected: the grep saw 38 services / 20 images, the parser saw 40 / 22.

**What 5C does not check is content.** It verifies that a manifest exists at the commit SHA,
not that the manifest was built from that commit's source. That is why Stage 5B's source
rule above has to be strict — 5C cannot be the backstop for a stale tag.

**Nor does it mean the commit passed CI.** Stage 3 pushes `<image>:<sha>` and
`<image>:<short-sha>` itself, with `--push`, and depends only on
`[detect-changes, prepare-base-images]` — it runs *before* any test. So the SHA tags exist as
soon as the builds finish, whatever the tests then do; only `:latest` is test-gated, which is
what the "Critical rule" comment in the Stage 5 header means. `deploy.sh` deploys by SHA,
not by `:latest`, so **the test gate for a deploy is in `deploy.sh`** (issue #1550): before
the snapshot it reads the commit's `ci-unified` runs from the GitHub API and goes on only
when one of them succeeded. A failed run stops the deploy; a run that is still going is
waited for (`CI_WAIT_SECONDS`, default 3600). `--allow-red-ci` skips the check. A green
re-run or `force_rebuild` dispatch of the same commit counts, so a red run never leaves a
commit undeployable for good.

The SHA tags stay ungated on purpose. That is what makes the `force_rebuild` recovery
terminate: it needs all 20 builds to succeed, not a fully green run, so a red run never
leaves the next commit unable to produce SHA tags.

It also enumerates services by their `image:` field, so a service that CI *builds* but that
carries no homy image would be absent from 5C's count and silently reported as covered. The
integration test asserts both directions — every homy-image service has a `build:`, and
every `build:` service has a homy image — so the two sets cannot drift apart unnoticed.

### Standalone Unit Test Workflows

**Purpose**: Provide fast feedback for test-only changes without Docker build overhead.

The following standalone workflows run unit tests independently from the unified CI pipeline:

| Workflow | Service | Triggers On |
|----------|---------|-------------|
| `test-automations.yml` | automations | `docker/automations/**` |
| `test-automation-events-processor.yml` | automation-events-processor | `docker/automation-events-processor/**` |
| `test-dmx-driver.yml` | dmx-driver | `docker/dmx-driver/**` |
| `test-energy-report.yml` | energy-report | `docker/energy-report/**`, `scripts/energy-backfill/**` (the tests compare the copied rules), `config/home-assistant/energy.json` and `config/grafana/dashboards/energy-monthly.json` (the tests check its queries) |
| `test-modbus-serial.yml` | modbus-serial | `docker/modbus-serial/**`, mqtt-ndjson's `day-file-writer` copies (a `cmp` step checks the two copies are identical) |
| `test-mqtt-influx.yml` | mqtt-influx | `docker/mqtt-influx/**` |
| `test-mqtt-mongo.yml` | mqtt-mongo | `docker/mqtt-mongo/**` |
| `test-mqtt-ndjson.yml` | mqtt-ndjson | `docker/mqtt-ndjson/**`, modbus-serial's `day-file-writer` copies (same `cmp` step) |
| `test-sunseeker-monitoring.yml` | sunseeker-monitoring | `docker/sunseeker-monitoring/**` |
| `test-telegram-bridge.yml` | telegram-bridge | `docker/telegram-bridge/**` |
| `test-weather.yml` | weather | `docker/weather/**` |
| `test-ya-modbus-adapter.yml` | ya-modbus-adapter | `docker/ya-modbus-adapter/**`, modbus-serial's `day-file-writer` copies (same `cmp` step) |
| `test-detect-changes.yml` | detect-changes (CI's own change detector) | `.github/scripts/detect-changes/**`, `docker-compose.yml`, `.github/workflows/*.yml` (the `workflow-rules` test checks the skipped-job conditions of `ci-unified.yml` and the `jq` calls of every workflow) |

**Key Characteristics:**
- **Fast execution**: ~3-4 minutes (no Docker build required)
- **Path filtering**: Only run when service files change
- **Parallel execution**: Run independently and in parallel with ci-unified.yml
- **Minimal permissions**: `contents: read` only
- **npm caching**: Configured for optimal performance
- **Coverage reporting**: Upload to Codecov with service-specific flags

**Exception**: `test-dmx-driver.yml` installs with `npm ci --ignore-scripts`. The
`dmx` dependency is a native addon built against libftdi, which the runner does
not have; the unit tests exercise `message-handler.js`, which does not require
it.

**Exception**: `test-energy-report.yml` has no `npm ci` and no npm cache. The
service has no dependencies, and its tests use `node:test`. It also runs when
`scripts/energy-backfill/` or `config/home-assistant/energy.json` changes,
because the tests read them: they check that the copied backfill rules still
give the same results.

**Exception**: `test-detect-changes.yml` covers CI's own tooling rather than a compose
service, and also runs `npm run typecheck`. Until issue #1544 nothing ran this suite at all
— `ci-unified.yml` invokes `npm run detect-changes` (the CLI) and never `npm test` — so the
tests deciding which images get built and tagged were green only on a developer's machine.
It triggers on `docker-compose.yml` too, because
`tests/integration/sha-tag-coverage.integration.test.ts` reads the real compose file.

Its test step runs with `--coverage`, so it also gates on the 80% global threshold in
`jest.config.js`. If a change drops coverage below it, add tests; do **not** lower the
threshold or pass `--coverageThreshold='{}'`.

**Workflow Structure** (consistent across the 7 service workflows):
```yaml
on:
  push:
    branches: [master]
    paths: ['docker/<service>/**', '.github/workflows/test-<service>.yml']
  pull_request:
    paths: ['docker/<service>/**', '.github/workflows/test-<service>.yml']
  workflow_dispatch:

permissions:
  contents: read

jobs:
  test:
    steps:
      - Checkout (v6.0.1)
      - Setup Node.js (v6.2.0) with npm cache
      - npm ci
      - npm test -- --coverage
      - Upload to Codecov (v5)
```

**Relationship to Unified Pipeline:**
- These workflows provide **fast feedback** during development
- ci-unified.yml Stage 4C (Health Checks) provides **integration testing**
- **Both run in parallel** for comprehensive validation
- **Branch protection recommended**: Configure required status checks to enforce test passage before merge

**Branch Protection Configuration:**

To ensure tests pass before merge, add these required status checks:
1. Navigate to repository Settings → Branches → master
2. Enable "Require status checks to pass before merging"
3. Add required checks:
   - `Test Automations / test`
   - `Test Automation Events Processor / test`
   - `Test Modbus Serial / test`
   - `Test Sunseeker Monitoring / test`
   - `Test Telegram Bridge / test`

**Performance Benefits:**
- 50-60% faster than dockerized unit tests in ci-unified.yml
- Eliminates Docker image load overhead
- Direct npm execution with proper caching

### Architecture Overview

The pipeline consists of 7 sequential stages with parallel execution within stages. The workflow always runs and produces a summary, with intelligent path-based optimization to skip unnecessary work.

```
┌─────────────────────────────────────────────────────────────────┐
│ Stage 0: Check Relevant Paths                                   │
│ - Determine if Docker-related files changed                     │
│ - Skip build pipeline if no relevant changes                    │
│ - Always run workflow summary for visibility                    │
└────────────────┬────────────────────────────────────────────────┘
                 │
                 v
┌─────────────────────────────────────────────────────────────────┐
│ Stage 1: Detect Changes (Conditional)                           │
│ - Only runs if Stage 0 detected relevant changes                │
│ - Analyze git diff to detect changed files                      │
│ - Parse Dockerfiles to extract base image dependencies          │
│ - Check GHCR for existing images                                │
│ - Generate build matrix and retag lists                         │
└────────────────┬────────────────────────────────────────────────┘
                 │
                 v
┌─────────────────────────────────────────────────────────────────┐
│ Stage 2: Prepare Base Images (Sequential)                       │
│ - Pull from Docker Hub → GHCR (or build if Dockerfile exists)   │
│ - Process one at a time to avoid rate limits                    │
│ - Push them to GHCR, where Stage 3 pulls them                   │
└────────────────┬────────────────────────────────────────────────┘
                 │
                 v
┌─────────────────────────────────────────────────────────────────┐
│ Stage 3: Build App Images (Parallel, max 10)                    │
│ - Pull base images from GHCR                                    │
│ - Build app images using matrix strategy                        │
│ - Push the :sha images to GHCR (needs packages: write)          │
└────────────────┬────────────────────────────────────────────────┘
                 │
                 v
┌─────────────────────────────────────────────────────────────────┐
│ Stage 3.5: Pull Images for Testing (Parallel, max 10)           │
│ - Pull existing images from GHCR for test-only changes          │
│ - Retag from base SHA to current SHA                            │
│ - Save as artifacts (same format as Stage 3)                    │
│ - Enables testing without unnecessary rebuilds                  │
└────────────────┬────────────────────────────────────────────────┘
                 │
                 v
┌─────────────────────────────────────────────────────────────────┐
│ Stage 4: Tests (4 parallel jobs)                                │
│ 4A: Version Check  4B: Unit Tests  4C: Health Checks  4D: MQTT  │
│ - Dockerfile vs    - npm test      - Container      - Lights    │
│   package.json                        health          integration│
│ - All jobs must pass for promotion to succeed                   │
└────────────────┬────────────────────────────────────────────────┘
                 │
                 v
┌─────────────────────────────────────────────────────────────────┐
│ Stage 5: Push and Tag (Test-Gated)                              │
│ 5A: Push Built Images    5B: Retag Unchanged Images             │
│ - Tag images of Stage 3  - Copy the base commit's image         │
│ - Only if all tests pass - Only if all tests pass               │
│ - Add :latest (master)   - Add the :sha tags (master)           │
└────────────────┬────────────────────────────────────────────────┘
                 │
                 v
┌─────────────────────────────────────────────────────────────────┐
│ Stage 6: Workflow Summary                                       │
│ - Aggregate all stage results                                   │
│ - Send Telegram notifications                                   │
│ - Fail workflow if any critical stage failed                    │
└─────────────────────────────────────────────────────────────────┘
```

### Two rules for jobs and outputs

Breaking either rule has already caused a bug in `ci-unified.yml`.

#### A job after a skipped job is skipped too

GitHub skips a job when a job in its `needs` was skipped or failed, unless its `if` has a
status check function such as `always()`
([GitHub docs for `needs`](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idneeds)).
Stage 2 is skipped when no base image needs work, so without the rule below Stage 3 would
build nothing. The tests after it then failed, because there was no image
([PR #1229](https://github.com/groupsky/homy/pull/1229)).

Use `always()`, and then say which results are fine for each job in `needs`. This is
`build-app-images`:

```yaml
build-app-images:
  needs: [detect-changes, prepare-base-images]
  if: |
    always() &&
    needs.detect-changes.result == 'success' &&
    needs.detect-changes.outputs.build_groups != '[]' &&
    (needs.prepare-base-images.result == 'success' || needs.prepare-base-images.result == 'skipped')
```

- This also holds for a skipped job further back in the chain, even when the job right
  before succeeded. Stage 2 is skipped, Stage 3 runs: a Stage 4 job that needs only
  Stage 3 is still skipped without `always()`. So every later job needs the pattern too.
- `always()` alone is not enough: the job would also run after a **failed** job.
- The result check alone is not enough: without a status check function GitHub adds
  `success()` to the condition, and a skipped job makes that false.

Jobs that use this pattern, and the jobs that may be skipped before them:

| Job | May be skipped before it |
|-----|--------------------------|
| `build-app-images` | `prepare-base-images` |
| `healthcheck-tests`, `lights-integration-test` | `build-app-images` |
| `push-built-images`, `wait-for-base-run`, `retag-unchanged-images` | `build-app-images` and the Stage 4 jobs (`version-consistency-check`, `healthcheck-tests`, `lights-integration-test`) |

`prepare-base-images` has the same check for `validate-base-images`. That job has
`if: always()`, so today it is never skipped.

#### An output value must be one line

`echo "name=$VALUE" >> $GITHUB_OUTPUT` works only when the value has one line. With more
lines the step fails with `Invalid format`
([PR #1237](https://github.com/groupsky/homy/pull/1237)). `jq` prints an array or an object
on several lines, unless it gets `-c`:

```bash
# ❌ Wrong: several lines
IMAGES_JSON=$(printf '%s\n' "${IMAGES[@]}" | jq -R . | jq -s .)

# ✅ Right: one line
IMAGES_JSON=$(printf '%s\n' "${IMAGES[@]}" | jq -R . | jq -sc .)
echo "images=$IMAGES_JSON" >> "$GITHUB_OUTPUT"
```

A value that needs several lines uses a delimiter. The delimiter must not be a line of the
value itself, so make it random when the value is not yours
([GitHub docs for multiline strings](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#multiline-strings)):

```bash
DELIMITER="EOF_$(openssl rand -hex 8)"
{
  echo "notes<<$DELIMITER"
  echo "$NOTES"
  echo "$DELIMITER"
} >> "$GITHUB_OUTPUT"
```

### Stage 0: Check Relevant Paths

**Purpose**: Determine if Docker-related files changed to enable intelligent workflow execution with guaranteed summary generation.

**Key Behavior:**
- The workflow **always runs** on all pushes and pull requests
- Stage 0 checks if relevant paths changed:
  - `base-images/**`
  - `docker/**`
  - `.github/workflows/ci-unified.yml`
  - `.github/scripts/detect-changes/**`
- If no relevant paths changed:
  - Stages 1-5 are **skipped** (saving CI resources)
  - Stage 6 (Workflow Summary) **always runs** to report status
- If relevant paths changed or `workflow_dispatch` triggered:
  - Full pipeline executes normally

**Benefits:**
- ✅ **Always visible**: PR checks always show ci-unified status
- ✅ **Resource efficient**: Skips Docker builds for non-Docker changes
- ✅ **Clear reporting**: Summary explains why pipeline was skipped
- ✅ **Manual override**: `workflow_dispatch` bypasses path check

**Example Scenarios:**

| Change Type | Stage 0 Result | Pipeline Behavior |
|-------------|----------------|-------------------|
| Update `docker/automations/bot.js` | `should_run=true` | Full pipeline executes |
| Update `scripts/backup.sh` | `should_run=false` | Stages 1-5 skipped, summary shows "no Docker changes" |
| Update `README.md` | `should_run=false` | Stages 1-5 skipped, summary shows "no Docker changes" |
| Manual trigger (`workflow_dispatch`) | `should_run=true` | Full pipeline executes regardless of changes |

**Previous Behavior:**
- Workflow used path filtering at trigger level (`on.pull_request.paths`)
- PRs without Docker changes had **no ci-unified check at all**
- Users saw "waiting for workflow" with no explanation
- No visibility into why workflow didn't run

**Current Behavior:**
- Workflow triggers on **all PRs and pushes**
- Path check determines execution strategy
- Summary **always generated** with clear explanation
- Better user experience and CI visibility

### Stage 3.5: Pull Images for Testing

**Purpose**: Optimize CI performance for test-only changes by pulling existing images instead of rebuilding.

**When Stage 3.5 Runs:**

Stage 3.5 activates when the change detection logic identifies services with **test-only changes**:
- Only test files modified (`*.test.js`, `*.spec.ts`, `__tests__/*`)
- Only test configuration changed (`jest.config.js`, `jest.setup.js`)
- Only `devDependencies` changed in `package.json`
- **AND** the service image exists at the base SHA in GHCR

**How It Works:**

1. **Detection Phase** (Stage 1):
   ```typescript
   // Service has changes, but are they test-only?
   if (isTestOnlyChange(baseRef, service)) {
     // Does image exist at base SHA?
     if (imageExistsInGHCR(baseSha)) {
       toPullForTesting.push(service);
     } else {
       toBuild.push(service); // Must build despite test-only change
     }
   }
   ```

2. **Pull Phase** (Stage 3.5):
   ```yaml
   # Pull existing image from base SHA
   docker pull ghcr.io/groupsky/homy/automations:abc123 # base SHA

   # Retag to current SHA for artifact compatibility
   docker tag ghcr.io/groupsky/homy/automations:abc123 \
              ghcr.io/groupsky/homy/automations:def456 # current SHA

   # Save as artifact (identical format to Stage 3)
   docker save ghcr.io/groupsky/homy/automations:def456 -o automations.tar
   sha256sum automations.tar > automations.tar.sha256
   ```

3. **Test Phase** (Stage 4):
   - Tests download artifacts from **either** Stage 3 or Stage 3.5
   - Artifact format is identical, so tests work transparently
   - No changes needed to test jobs

**Test Pattern Detection:**

The following patterns are recognized as test-only changes:

```typescript
const TEST_FILE_PATTERNS = [
  /\.test\.(js|ts|jsx|tsx)$/,    // Jest/Mocha test files
  /\.spec\.(js|ts|jsx|tsx)$/,    // Spec test files
  /\/__tests__\//,               // __tests__ directories
  /\/tests\//,                   // tests directories
  /^jest\.config\.(js|ts)$/,     // Jest configuration
  /^jest\.setup\.(js|ts)$/,      // Jest setup files
  /\.test\.env$/,                // Test environment files
  /^vitest\.config\.(js|ts)$/,   // Vitest configuration
];
```

**Special Handling:**
- **package.json changes**: Only test-only if ONLY `devDependencies` changed
  - Changes to `dependencies`, `scripts`, `version`, `main`, etc. trigger rebuild
  - Script parses JSON to compare base vs. current versions
- **Mixed changes**: Any production file change forces full rebuild
- **Missing base image**: Falls back to rebuild if base SHA image doesn't exist

**Performance Benefits:**

| Scenario | Without Stage 3.5 | With Stage 3.5 | Time Saved |
|----------|-------------------|----------------|------------|
| Test-only change (1 service) | ~7 min | ~3 min | 57% |
| Test-only change (3 services) | ~12 min | ~5 min | 58% |
| Production code change | ~12 min | ~12 min | 0% (no change) |
| Mixed (1 test-only, 2 prod) | ~12 min | ~9 min | 25% |

**Example Scenarios:**

**Scenario 1: Add test coverage**
```bash
# Edit test file
vim docker/automations/bots/irrigation.test.js

# Commit and push
git commit -m "test: Add edge case coverage for irrigation bot"
git push

# CI Behavior:
# ✅ Stage 1: Detects test-only change → adds to toPullForTesting
# ⏩ Stage 3: Skipped (no rebuild needed)
# ✅ Stage 3.5: Pulls existing image, saves as artifact
# ✅ Stage 4: Runs new tests against pulled image
# ✅ Stage 5: Retagging (no new image to push)
```

**Scenario 2: Update Jest configuration**
```bash
# Edit Jest config
vim docker/telegram-bridge/jest.config.js

# CI Behavior:
# ✅ Test-only change detected
# ✅ Pulls existing telegram-bridge image
# ✅ Runs tests with new configuration
# ✅ Promotes if tests pass
```

**Scenario 3: Update devDependencies only**
```bash
# Update testing framework
vim docker/mqtt-influx/package.json
# Only changed: "jest": "^29.0.0" → "jest": "^29.7.0" in devDependencies

# CI Behavior:
# ✅ Detects package.json change
# ✅ Parses JSON to verify only devDependencies changed
# ✅ Classified as test-only change
# ✅ Pulls existing image and runs tests
```

**Scenario 4: Mixed changes (NOT test-only)**
```bash
# Edit both production and test code
vim docker/automations/bots/irrigation.js      # Production
vim docker/automations/bots/irrigation.test.js  # Test

# CI Behavior:
# ❌ NOT test-only (production code changed)
# ✅ Stage 3: Full rebuild
# ✅ Stage 4: Run tests
# ✅ Stage 5: Push new image
```

**Artifact Compatibility:**

Stage 3.5 produces **identical artifact format** to Stage 3:
- **Artifact name**: `service-<service-name>`
- **Contents**:
  - `<service-name>.tar` - Docker image tarball
  - `<service-name>.tar.sha256` - SHA-256 checksum
- **Image tag**: Current SHA (not base SHA)
- **Retention**: 2 days

This ensures Stage 4 test jobs can consume artifacts from either source without modification.

**Error Handling:**

1. **Base image not found in GHCR**:
   ```
   Error: ghcr.io/groupsky/homy/automations:abc123 not found
   ```
   - **Cause**: Base SHA image doesn't exist (possibly deleted or never built)
   - **Solution**: Fallback to rebuild (already handled by detection logic)

2. **Image pull failed (transient)**:
   ```
   Error: manifest unknown
   ```
   - **Retry logic**: 3 attempts with exponential backoff (2s, 4s delays)
   - **Fallback**: Job fails, but build-app-images will rebuild service

3. **Artifact too large**:
   ```
   Error: Image size exceeds 500MB limit
   ```
   - **Validation**: Size check before artifact upload
   - **Solution**: Image optimization or increase limit

**Monitoring:**

Check Stage 3.5 effectiveness in workflow summary:
- **Services to Pull for Testing**: Shows count of test-only services
- **Stage 3.5 Status**: ✅ (success), ⏩ (skipped), or ❌ (failed)
- **Duration**: Typical pull time ~30s per service

### Security Model: Least Token Rights

**Key Security Principles:**

1. **Minimal Registry Access**: Only the jobs of Stages 2, 3, 5A and 5B have `packages: write`
2. **Images Pass Through GHCR**: Stage 3 pushes each image at the commit SHA; Stages 4 and 5 use it from there
3. **Tests Cannot Push**: The Stage 4 jobs that pull images have `packages: read` only
4. **Fork PR Isolation**: Fork PRs cannot access secrets or push to GHCR

**Why This Matters:**

- **Supply Chain Security**: A compromised test or dependency in a job without `packages: write` cannot change an image
- **Small Damage**: A leaked job token can do only what that one job needs

### Test-Gated Promotion

The `:latest` tag promotion is **test-gated**, meaning it only occurs after ALL Stage 4 tests pass:

```yaml
# Stage 5A: Push Built Images
push-built-images:
  needs: [detect-changes, build-app-images, version-consistency-check, unit-tests, healthcheck-tests, lights-integration-test]
  # ↑ Depends on ALL test jobs

# Stage 5B: Retag Unchanged Images
retag-unchanged-images:
  needs: [detect-changes, version-consistency-check, unit-tests, healthcheck-tests, lights-integration-test]
  # ↑ Also depends on ALL test jobs
```

**Stage 4 Test Jobs:**

1. **Stage 4A: Version Consistency Check** - Validates that `package.json` and Dockerfile `LABEL version` match for services with package.json
2. **Stage 4B: Unit Tests** - Runs `npm test` for services with test suites (automations, modbus-serial, telegram-bridge, automation-events-processor, sunseeker-monitoring)
3. **Stage 4C: Healthcheck Tests** - Validates Docker HEALTHCHECK functionality by starting containers and verifying healthy status
4. **Stage 4D: Lights Integration Test** - MQTT integration testing between automations, features, and broker services using docker/test suite

**What This Prevents:**

- ❌ Broken builds being tagged as `:latest`
- ❌ Version inconsistencies in production
- ❌ Failed health checks reaching deployment
- ❌ Untested code being promoted

**What This Allows:**

- ✅ `:sha` tags pushed immediately (for debugging)
- ✅ Test failures block promotion but preserve artifacts
- ✅ Retag operations respect test results
- ✅ Rollback to last known-good `:latest`

### Stage 4D: Lights Integration Test

**Purpose**: Validates end-to-end MQTT message flow between core automation services (automations, features, broker).

**Test Behavior**:
1. Logs in to GHCR with `packages: read`
2. Pulls the automations, broker and features images at the commit SHA, or `:latest` when that tag is missing
3. Starts services using `docker compose` with `example.env` configuration
4. Waits 30 seconds for service initialization (exact match to previous lights-test.yml)
5. Runs `docker/test/index.js` integration test which:
   - Subscribes to MQTT topics to listen for automation responses
   - Publishes test messages to trigger light automation
   - Validates that automation produces expected output (`out8: true` on `/modbus/dry-switches/relays00-15/write`)
   - Asserts response received within 2-second timeout

**When Stage 4D Runs**:
- Triggered when changes detected in `automations`, `broker`, or `features` services
- Runs in parallel with other Stage 4 tests (4A, 4B, 4C)
- Uses Node.js version from `docker/test/.nvmrc` with npm cache enabled
- Test dependencies installed from `docker/test/package-lock.json`

**Integration with CI Pipeline**:
- **Read-Only Registry Access**: Pulls the images from GHCR; cannot push (`packages: read`)
- **Test-Gated**: Must pass for `:latest` tag promotion
- **Failure Handling**: Captures service logs on failure for debugging
- **Cleanup**: Always stops and removes containers after test

**Environment Configuration**:
```yaml
BROKER: mqtt://localhost  # Points to docker compose broker service
```

**Replaced Workflow**: Previously implemented as standalone `lights-test.yml`, now integrated as Stage 4D for unified test-gating and better resource utilization.

### Node.js Base Image Variants

**Stage 4A (Version Consistency Check)** supports both standard and variant Node.js base images.

**Supported Patterns:**
- **Standard**: `ghcr.io/groupsky/homy/node:18.20.8-alpine`
- **Variant**: `ghcr.io/groupsky/homy/node-ubuntu:18.12.1`
- **Future variants**: `node-alpine:`, `node-slim:`, etc.

**Version Extraction Logic:**

The check uses extended regex to match both patterns (ci-unified.yml line 753):

```bash
# Grep pattern - matches both node: and node-<variant>:
grep -E "^FROM.*node(-[a-z]+)?:" Dockerfile | tail -1

# Sed extraction - captures version from group 2
sed -E 's/.*node(-[a-z]+)?:([0-9.]+).*/\2/'
```

**How It Works:**
- `(-[a-z]+)?` - Optional variant suffix (e.g., `-ubuntu`, `-alpine`, `-slim`)
- Capture group 1: Variant name (may be empty for standard pattern)
- Capture group 2: Version number (always present)
- Returns version from group 2 regardless of variant presence

**Example Extractions:**
```dockerfile
FROM ghcr.io/groupsky/homy/node:18.20.8-alpine → "18.20.8"
FROM ghcr.io/groupsky/homy/node-ubuntu:18.12.1 → "18.12.1"
FROM ghcr.io/groupsky/homy/node-slim:22.22.0 → "22.22.0"
```

**Limitations:**
- ⚠️ Cannot extract from Debian codename suffixes (e.g., `node:18.20.8-bookworm`)
- ⚠️ Supports single-hyphen variants only (e.g., `node-ubuntu:`, not `node-custom-variant:`)
- ✅ All current base images in this repository use supported patterns

**Services Using Variants:**
- None currently. All services use standard Alpine-based Node images.

### Fork PR Handling

Fork PRs have restricted capabilities for security:

| Feature | Main Repo PR | Fork PR |
|---------|-------------|---------|
| Build images | ✅ Yes | ✅ Yes |
| Run tests | ✅ Yes | ✅ Yes |
| Access secrets | ✅ Yes | ❌ No |
| Push to GHCR | ✅ Yes | ❌ No |
| Base image preparation | ✅ Yes | ❌ No* |

\* A new base image, or a new version of one, must first come from a PR of this repository. Without it, Stage 1 stops with
"Fork PR is missing required base images in GHCR".

**Fork PR Workflow:**

1. Fork PR opens → Stage 1 detects changes and sets the output `is_fork`
2. Stage 2 is skipped
3. Stage 3 builds with the base images from GHCR, but with `--load` instead of `--push`: GitHub gives a fork's PR a
   read-only token. It fails when an image does not build. It keeps the images that Stage 4 tests (services with a
   `HEALTHCHECK`, and `automations`, `broker` and `features`) as artifacts `built-image-<image>` for one day; after
   that day use "Re-run all jobs", because "Re-run failed jobs" no longer finds them
4. Stage 4 runs all tests. The health check and the lights test load the images from these artifacts, not from GHCR.
   As in every PR, the lights test takes an image that this run did not build from GHCR (`:latest`)
5. Stage 5 is skipped, so nothing is pushed, tagged or signed
6. Stage 6 reports results; skipped stages do not make it red

No job gets more rights for a fork, and the workflow must never use `pull_request_target`: it would run the fork's code
with a token that can write (#2130).

**Manual run with an extra image tag:**

Use `workflow_dispatch` with `publish_pr_images=true` to push the images of a branch of this repository with an extra tag:

```yaml
inputs:
  publish_pr_images: true
  pr_number: "123"
```

This requires repository write access. It does not fetch the fork's code: it builds the branch given with `--ref`, and
`pr_number` only names the extra tag `pr-<number>`.

### Change Detection Logic

Stage 1 uses TypeScript-based detection (`.github/scripts/detect-changes/`) with sophisticated logic:

**Inputs:**
- Git diff between base and head commits
- Dockerfile parsing for base image dependencies
- GHCR existence checks via `docker buildx imagetools`

**Outputs:**
- `changed_services`: Services with Dockerfile/code changes (JSON array)
- `changed_base_images`: Base images with Dockerfile changes (JSON array)
- `base_images_needed`: Dependencies for changed services (JSON array)
- `to_build`: Services requiring build (JSON array)
- `to_retag`: Every compose service NOT in `to_build`, needing a SHA tag (JSON array)
- `retag_image_names`: `to_retag` collapsed to distinct GHCR image names, minus every
  image `to_build` covers — this is what drives the Stage 5B matrix (JSON array)
- `testable_services`: Services with test suites (JSON array)
- `healthcheck_services`: Services with HEALTHCHECK (JSON array)

**Detection Strategy:**

```typescript
// Simplified logic flow
if (serviceDockerfileChanged || serviceCodeChanged) {
  if (!imageExistsInGHCR(sha)) {
    to_build.push(service);
  }

  // Extract base image from Dockerfile
  baseImage = parseDockerfile(service);
  if (!imageExistsInGHCR(baseImage)) {
    base_images_needed.push(baseImage);
  }
}

// Separately, and NOT from the branch above: every compose service that is not
// being built needs its existing image tagged at this commit's SHA, because
// deploy.sh pins IMAGE_TAG to that SHA for all of them. See issue #1544.
to_retag = allComposeServices.filter((s) => !to_build.includes(s));
```

### Environment Variables

**Required Secrets:**

| Secret | Used In | Purpose |
|--------|---------|---------|
| `GITHUB_TOKEN` | Every job that uses GHCR or the GitHub API | GHCR authentication (auto-provided) |
| `DOCKER_HUB_USERNAME` | Stage 2 | Docker Hub authentication |
| `DOCKER_HUB_ACCESS_TOKEN` | Stage 2 | Docker Hub authentication |
| `TELEGRAM_BOT_TOKEN` | Stage 2, 6 | Build notifications |
| `TELEGRAM_CHAT_ID` | Stage 2, 6 | Notification recipient |

**Optional Inputs (workflow_dispatch):**

| Input | Type | Default | Description |
|-------|------|---------|-------------|
| `force_rebuild` | boolean | false | Bypass change detection, rebuild all |
| `publish_pr_images` | boolean | false | Push the images of the branch with an extra tag (requires write access) |
| `pr_number` | string | '' | PR number for the extra tag `pr-<number>` |

### Troubleshooting Guide

#### Build Failures

**Problem: "Base image not found in GHCR"**

```
Error: ghcr.io/groupsky/homy/node:18.20.8-alpine not found
```

**Solution:**
1. Check if base image exists in `base-images/` directory
2. If yes, Stage 2 should have built it - check Stage 2 logs
3. If no, add to `base-images/` and commit
4. For fork PRs: a new base image must first be merged from a PR of this repository

**Problem: "Stage 3 cannot pull a base image"**

```
ERROR: pull access denied for xyz
```

**Solution:**
1. Dockerfile should only reference base images in `base-images/`
2. Check Dockerfile FROM statements
3. Ensure all base images in GHCR via Stage 2

#### Test Failures

**Problem: "Version consistency check failed"**

```
Version mismatch: Dockerfile=1.2.3, package.json=1.2.4
```

**Solution:**
1. Update Dockerfile LABEL version to match package.json
2. Or update package.json to match Dockerfile
3. Versions must be identical

**Problem: "Healthcheck timeout"**

```
Container still in 'starting' state after 35s
```

**Solution:**
1. Check service logs: `docker logs <container>`
2. Verify HEALTHCHECK command in Dockerfile
3. Increase timeout if service has slow startup
4. Ensure service exposes health endpoint

#### Promotion Issues

**Problem: ":latest not updated despite passing tests"**

**Checklist:**
1. Is this a master branch push? (PRs don't get :latest)
2. Did ALL test jobs pass? (Check Stage 4A, 4B, 4C)
3. Check Stage 5 logs for push errors
4. Verify `packages:write` permission granted

**Problem: "Retag failed for unchanged service"**

**Solution:**
1. Check if :sha image exists in GHCR
2. Service may have been changed in previous commits
3. Re-run workflow to rebuild missing images

#### Performance Issues

**Problem: "Workflow taking >30 minutes"**

**Typical Duration:**
- Clean build (all services): ~25 minutes
- Incremental (1-2 services): ~8-12 minutes
- No changes: ~2 minutes (detection only)

**Optimization:**
1. Check Docker layer cache hit rate (should be >80%)
2. Review base image count (Stage 2 is sequential)
3. Consider splitting large services
4. Check for excessive test execution time

### Monitoring and Metrics

**Key Performance Indicators:**

| Metric | Target | Red Flag |
|--------|--------|----------|
| Workflow duration (incremental) | <12 min | >20 min |
| Workflow duration (full rebuild) | <30 min | >45 min |
| Docker cache hit rate | >80% | <50% |
| Test execution time | <5 min | >10 min |
| Base image preparation | <3 min | >10 min |

**GitHub Actions Quotas:**

- Free tier: 2,000 min/month for private repos
- Estimated usage: ~1,640 min/month (82% of quota)
- Cache limit: 10GB (currently at ~10GB)

**Cost Optimization:**
- Enable Docker layer caching (saves 8 min/build)
- Prune old cache entries regularly
- Use `ignore-error=true` on cache exports
- Consider composite actions for repeated patterns

### Development Workflow Examples

**Scenario 1: Add new service**

1. Create `docker/new-service/Dockerfile`
2. Add service to `docker-compose.yml`
3. Commit and push
4. Workflow auto-detects:
   - New base image dependency → Stage 2 prepares
   - New service → Stage 3 builds
   - Tests → Stage 4 runs (if applicable)
   - Master push → Stage 5 tags :latest

**Scenario 2: Update existing service**

1. Modify `docker/existing-service/index.js`
2. Commit and push
3. Workflow:
   - Detects code change → rebuilds only that service
   - Other services → retagged (no rebuild)
   - Tests run → promotion gated on success

**Scenario 3: Update base image**

1. Modify `base-images/node/Dockerfile` (18.20.8 → 18.20.9)
2. Commit and push
3. Workflow:
   - Stage 2 builds new base image
   - Stage 3 rebuilds ALL services using that base
   - Cascading update ensures consistency

**Scenario 4: Fork PR contribution**

1. Fork repository
2. Make changes
3. Open PR
4. Workflow:
   - Builds the changed images (if base images exist in GHCR), without a push to GHCR (security boundary)
   - Runs the tests on these images, which go from job to job as artifacts
   - "Workflow Summary" is green when the images build and the tests pass
5. Maintainer reviews and merges
6. Master build publishes images

### Best Practices

**When Adding New Services:**

1. ✅ Use base images from `ghcr.io/groupsky/homy/*`
2. ✅ Add HEALTHCHECK to Dockerfile if service has health endpoint
3. ✅ Include version LABEL in Dockerfile
4. ✅ Add npm test script if Node.js service
5. ✅ Update documentation

**When Updating Dependencies:**

1. ✅ Let Dependabot handle base image updates
2. ✅ Test locally before pushing
3. ✅ Monitor workflow for cascading rebuild impact
4. ✅ Review test results before merging

**When Debugging Build Failures:**

1. ✅ Check Stage 1 outputs for detection logic
2. ✅ Verify base images exist in GHCR
3. ✅ Inspect Dockerfile FROM statements
4. ✅ Run locally with `docker compose build`

### Advanced Features

**Force Rebuild All Images:**

Use `workflow_dispatch` with `force_rebuild=true`:

```bash
gh workflow run ci-unified.yml \
  --ref master \
  -f force_rebuild=true
```

**Push the images of a branch with an extra tag:**

Requires repository write access:

```bash
gh workflow run ci-unified.yml \
  --ref master \
  -f publish_pr_images=true \
  -f pr_number=123
```

**Manual Retag Operation:**

Stage 5B handles automatic retagging, but for manual operations:

```bash
# Retag existing :sha to :latest
docker buildx imagetools create \
  --tag ghcr.io/groupsky/homy/service:latest \
  ghcr.io/groupsky/homy/service:abc123def
```

### Related Documentation

- **Base Images**: `base-images/CLAUDE.md` - Base image management and Dependabot workflow
- **Project Root**: `CLAUDE.md` - Docker base image policy and GHCR-only requirement
- **Architecture**: `ARCHITECTURE.md` - System architecture and data flow
