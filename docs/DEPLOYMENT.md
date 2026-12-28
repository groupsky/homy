# Production Deployment Guide

This document describes the deployment strategy for the homy home automation system, including prebuilt images, deployment procedures, and rollback capabilities.

## Overview

The deployment system uses prebuilt Docker images stored in GitHub Container Registry (GHCR). A deploy does not stop the stack: it takes a ZFS snapshot of the data, recreates only the services whose image or configuration changed, and checks those services before it reports success. A normal deploy takes one to two minutes.

### Key Benefits

- **Fast deployments**: No building on production servers, no backup copy, and unchanged services keep running
- **Consistent images**: Same image tested in CI runs in production
- **Version tracking**: Git SHA-based versioning for easy correlation
- **Safe rollback**: A failed deploy rolls code, config and images back without losing data; the snapshot allows a manual data restore

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                         GitHub Actions                           │
├─────────────────────────────────────────────────────────────────┤
│  PR/Push → Tests → Build Images → Push to GHCR (on master)      │
└───────────────────────────┬─────────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────────┐
│                    GHCR (ghcr.io/groupsky/homy)                  │
├─────────────────────────────────────────────────────────────────┤
│  App Images:  automations:sha-abc123, mqtt-influx:latest, etc.  │
└───────────────────────────┬─────────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────────┐
│                      Production Server                           │
├─────────────────────────────────────────────────────────────────┤
│  ./scripts/deploy.sh          (the stack keeps running)          │
│    1. Update code, pull new images (one at a time, with retries) │
│    2. ZFS snapshot of all data (about a second)                  │
│    3. Pin images by digest, hash mounted config files            │
│    4. docker compose up: only changed services are recreated    │
│    5. Health gate on the recreated services                      │
│    6. On failure → roll code, config and images back (no data)   │
└─────────────────────────────────────────────────────────────────┘
```

## Scripts Reference

All scripts are located in the `scripts/` directory and support `-h/--help` for usage information.

### deploy.sh

Deploy the system with prebuilt images from GHCR.

```
Usage: deploy.sh [OPTIONS]

Options:
  -h, --help          Show help message
  -t, --tag TAG       Deploy specific image tag (git SHA, branch name, or 'latest')
  -f, --force         Force redeploy even if already at target version
  -y, --yes           Skip confirmation prompt
  --skip-snapshot     Deploy without the pre-deploy ZFS snapshot (DANGEROUS)
  --skip-backup       Old name of --skip-snapshot
  --allow-red-ci      Deploy even when the commit's ci-unified run is not green
  --digests           Deploy exactly the signed image digests CI recorded for
                      the commit; never look an image tag up (needs gh)
  --allow-tag-sources With --digests: also deploy a file in which CI read some
                      digests from the SHA tag (source "tag"); refused without it
```

**Examples:**
```bash
./scripts/deploy.sh                      # Deploy latest from master
./scripts/deploy.sh --tag abc1234        # Deploy specific git SHA
./scripts/deploy.sh --tag feature-x      # Deploy from branch
./scripts/deploy.sh --tag latest -f      # Force redeploy latest
./scripts/deploy.sh -t abc1234 -y        # Deploy without confirmation
./scripts/deploy.sh --skip-snapshot      # Deploy without a snapshot (requires confirmation)
./scripts/deploy.sh --digests -t abc1234 # Deploy the signed digests of a commit
./scripts/deploy.sh --digests --allow-tag-sources -t abc1234 # ...also with "tag" sources
```

**Deploying without a snapshot (`--skip-snapshot`):**

Use it only on a host whose data is not on ZFS, or when the snapshot step itself is broken and the deploy cannot wait. You must type `yes-skip-snapshot` (unless `--yes` is given). Without a snapshot, a stateful service that breaks during the deploy cannot have its data restored from this deploy. `--skip-backup` is the old name of the same option; it does **not** stop the stack or run `docker compose down`.

### snapshot.sh

Takes the pre-deploy snapshot; `deploy.sh` calls it. Run it by hand with `--check` to see whether a host is ready:

```bash
./scripts/snapshot.sh --check            # checks everything, takes no snapshot
```

See [The pre-deploy snapshot](#the-pre-deploy-snapshot).

### restore-snapshot.sh

Copies the data directories of chosen services back from a deploy snapshot. Manual only; see [Restoring data from a deploy snapshot](#restoring-data-from-a-deploy-snapshot).

```
Usage: restore-snapshot.sh [OPTIONS] SERVICE...

Options:
  -h, --help          Show help message
  -l, --list          List the deploy snapshots
  --snapshot NAME     Snapshot to restore from (default: the last deploy's)
  --no-start          Leave the services stopped afterwards
  -y, --yes           Do not ask for confirmation
```

### rollback.sh

Rollback to a previous version with database restoration from a **volman backup** (not a snapshot). It stops the whole stack and throws away everything written since that backup. `deploy.sh` does not call it.

```
Usage: rollback.sh [OPTIONS] BACKUP_NAME

Options:
  -h, --help          Show help message
  -l, --list          List available backups
  -y, --yes           Skip confirmation prompt
  --no-lock           Do not take the deployment lock (only when the caller holds it)
```

The backup name is **required**. `.pre-upgrade-backup` can be weeks older than the version in `.previous-version`, and restoring it would throw away everything since (InfluxDB alone is about 100 GB). Check the date with `--list` first.

**Examples:**
```bash
./scripts/rollback.sh --list                 # List available backups
./scripts/rollback.sh 2026_01_17_14_30_00    # Rollback to a specific backup
./scripts/rollback.sh -y 2026_01_17_14_30_00 # ...without confirmation
```

The target version must be `latest` or a commit that exists in the local repository; otherwise it stops with an error before it stops any service. If the restore or the code checkout fails, it `start`s the existing (stopped) containers again rather than recreating them (after a failed checkout the databases are already the restored ones); the previous version is started with `up -d --no-build --pull never`, and the deploy override (whose pins point at the version being rolled back from) is deleted. After the checkout, the submodules are updated as `deploy.sh` does it; a failed submodule update is a warning.

**When `up` of the previous version fails** (for example, one of its images is not on the host), `rollback.sh` runs `docker compose start` once, so the existing containers of the target version's services run again, and exits with an error. A service that only the newer version has is not in the checked-out compose file: its container stays stopped (`docker compose ps -a` lists it). A service whose image is missing has no container, so it is down too, and so can be a service that waits for it to be healthy; compose then reports the start as failed. The state is then mixed: the restored volumes hold the data of the backup (MongoDB is not one of them, see below), the code and config are those of the target version (unless that is `latest`, which changes no code), and a container that `up` did not replace still runs the newer image. `.deployed-version` is not changed. A CRITICAL message says whether the start worked; if it did not, services may be down.

Read the log for the reason `up` failed and fix it (often: pull the missing image). Then run `rollback.sh` again with the **same backup**. Do not just run `up` with the old images: the newer images may already have migrated the restored data, and the old ones may not be able to read it. The second rollback restores the backup again, so what was written in between is lost.

**MongoDB is not restored**, in the first rollback or the second: it keeps its data, also when a newer `mongo` image has already changed it. To go back with it too, load the dump of the backup by hand ([MongoDB backup and restore](#mongodb-backup-and-restore)). The restore also unpacks over the volumes and deletes nothing: a file that exists only since the backup stays.

### backup.sh

Create an off-host-style backup (tar archives) of the stack's volumes and a MongoDB dump. It is for scheduled and manual backups; **deploys no longer use it**.

```
Usage: backup.sh [OPTIONS] [BACKUP_NAME]

Options:
  -h, --help          Show help message
  -s, --stop          Stop services before backup (recommended for consistency)
  -y, --yes           Skip confirmation prompt
  -q, --quiet         Quiet mode - output only backup name (for scripting)
  --no-lock           Do not take the deployment lock (only when the caller holds it)
```

**Examples:**
```bash
./scripts/backup.sh                      # Interactive backup with timestamp name
./scripts/backup.sh -s                   # Stop services for consistent backup
./scripts/backup.sh -s -y                # Stop services, no confirmation
./scripts/backup.sh -q                   # Quiet mode for scripts
```

**What it costs.** Measured on routy on 2026-09-09: the `influxdb` archive alone is **99.5 GiB** and takes about **60 minutes**; the whole backup about 62 minutes. With `--stop` the stack is down for all of that time.

**`--stop` is checked, not assumed** (#1589). After stopping, `backup.sh` checks that no container of the stack is running, and after the copy it checks that none was started meanwhile (a cron job or a restart policy can start one). If either check fails, the backup stops with an error and the backup is left without its completeness marker.

**Completeness marker** (#1590). Only when every volume archive and the MongoDB dump are written does `backup.sh` run `volman seal`, which writes a `COMPLETE` manifest (file names, sizes, times, and whether the services were stopped). `restore.sh` refuses, before extracting anything, a backup without `COMPLETE` or missing a volume, and names what is missing. `volman list` shows `complete` or `INCOMPLETE` for each backup. `backup.sh` also names the Mongo dump as required, so `seal` refuses a backup without `mongo.archive.gz`.

Backups made before 2026-09-25 have no marker, so `restore.sh` refuses them all. They are left that way on purpose. To make one restorable, first check it by hand: every volume archive is there and lists cleanly (`tar tf <file> > /dev/null`), and ideally a throwaway InfluxDB started on a scratch copy answers a query. Then seal it, saying it was taken with the services running (these were, see #1589):

```bash
docker compose run --rm volman seal <backup name> running
```

### restore.sh

Restore databases from a backup.

```
Usage: restore.sh [OPTIONS] [BACKUP_NAME]

Options:
  -h, --help          Show help message
  -l, --list          List available backups
  -s, --start         Start services after restore
  -y, --yes           Skip confirmation prompt
  -q, --quiet         Quiet mode (for scripting)
```

**Examples:**
```bash
./scripts/restore.sh --list                  # List available backups
./scripts/restore.sh 2026_01_17_14_30_00     # Restore specific backup
./scripts/restore.sh                         # Restore most recent backup
./scripts/restore.sh -s -y                   # Restore and start services
```

**Note:** Services must be stopped before restore. Use `docker compose stop` first, or use `rollback.sh` which handles this automatically. `-s` `start`s the existing containers; it creates none, so after a `docker compose down` start them with `docker compose -f docker-compose.yml -f docker-compose.deploy.yml up -d` instead.

## Deployment Workflows

### Standard Deployment

Deploy the latest version from master:

```bash
ssh production
cd /path/to/homy
./scripts/deploy.sh
```

The script:

1. Checks that `docker compose` v2 is installed, and stops if it is not (see [Hosts without docker compose v2](#hosts-without-docker-compose-v2)).
2. Shows the deployment plan and asks for confirmation. Then **waits for the images**: CI pushes the images of a commit some minutes after the merge. Every homy image that the new commit's `docker-compose.yml` names with `${IMAGE_TAG}` is checked in the registry (`docker manifest inspect`, in parallel, each with a 60 s timeout); while one is missing, the missing ones are checked again every `IMAGE_WAIT_INTERVAL` (30 s), for up to `IMAGE_WAIT_SECONDS` (1800 s). If one is still missing then, it stops with the image and tag in the message, before the snapshot: nothing was changed (#1748).

   Then it **waits for a green CI run**: the images exist as soon as CI has built them, before its tests run, so they say nothing about the tests. It reads the commit's `ci-unified` runs from the public GitHub API (no token needed) every `CI_WAIT_INTERVAL` (120 s). It goes on when one run succeeded (a green re-run or `force_rebuild` counts); it stops when the runs failed, or when no run is green after `CI_WAIT_SECONDS` (3600 s, also when GitHub does not answer). Both stops are before the snapshot: nothing was changed. `--allow-red-ci` skips this check; `--tag latest` skips it too, because CI moves `latest` only after all tests passed. A tag that is not a known commit is refused without `--allow-red-ci` (#1550).
3. **Checks that a snapshot can be taken** (`snapshot.sh --check`). If it cannot, the deploy stops here: nothing was changed. (The check runs with the old code; the real snapshot, step 4b, runs with the new code, so a commit that changes the mounts can still fail there. The check also records which dataset holds the running stack's data, and the real snapshot is refused when the new code keeps the data on a different dataset, so a restart never happens without the running data covered.)
4. Updates the code to `origin/master`. If that fails after the checkout of `master` moved the code (the host was on another commit, for example after a rollback), the code is put back (#2126). Then it pulls the images for that commit, **one image at a time** (`COMPOSE_PARALLEL_LIMIT` defaults to 1) and **tried again** when a pull fails (`PULL_ATTEMPTS`, default 4, with `PULL_RETRY_DELAY` seconds between tries, default 10). GHCR sometimes answers many parallel requests with a TLS handshake timeout (#1698). The pull counts only when compose exits 0 and every image of a service with a `build` section is on the host. A tag that is not a commit (`latest`) can move, so an older image on the host proves nothing: it is pulled without the `build` sections, and then a refused pull is always an error (#2067). When `docker compose config` fails, nothing is pulled and the log has its error; `PULL_ATTEMPTS` and `PULL_RETRY_DELAY` must be numbers or the deploy stops before pulling. `--digests` pulls the same way, with the signed digest override on every try. If the pull still fails, the code is put back and nothing is restarted. No snapshot exists yet, so a failed pull leaves none.
4a. Between the code update and the pull of step 4, runs [`check-subnets.sh`](#network-topology-changes-need-a-manual-network-recreate) on the updated code and this host's `.env`. Only two results stop the deploy there, before the pull, the snapshot or any restart, with the code put back: a pinned subnet that overlaps a Docker network, a route in the main routing table or another pinned subnet (exit 1), and a `docker compose config` that fails (exit 2). A check that cannot run (exit 3: no `jq`, no Node 18+ and no node image already on the host, and so on) is a warning and the deploy goes on; nothing is pulled for it. A version without the script (a `--tag` rollback to an older commit) skips it with a warning (#1559).
   Then it compares each git submodule that a service mounts (found from the bind mounts in the compose config) with the commit the new version records (#2160). When `git submodule update` fails, each submodule is tried once more on its own, because git stops for all when it cannot clone one. Each try has a limit of 120 s (`SUBMODULE_TIMEOUT`) and never asks for a password. If a mounted one still differs, the deploy stops there, puts the code back and names the submodule, because the service would run old code under the new version. Fix the cause (usually the network, or the submodule's remote) and deploy again. A submodule that no service mounts (the test tools) only gives a warning. A rollback never stops for a submodule: not `rollback.sh`, not the [automatic one](#automatic-rollback), and not a forced deploy of the version already recorded as deployed (the last step after a stateful block), which sends a message and goes on. `--tag latest` updates no code, so it skips the check.
4b. **Takes the snapshot** (`snapshot.sh`), after the pull. If it fails, the code is put back and nothing is restarted.
5. Writes `docker-compose.deploy.yml` (not in git): every service pinned to its image **digest** and labelled with a hash of the host files it mounts (see [Recreating only what changed](#recreating-only-what-changed)).
6. Refuses (before restarting anything) when a service has more than one container, for example a leftover `<id>_<name>` container from an interrupted recreate: neither the change detection nor the gate could tell which one counts. Remove the leftover by hand.
7. Works out which services to recreate: those whose config hash (`docker compose config --hash`) differs from the `com.docker.compose.config-hash` label of their container, those with no container, and those whose container is stopped. It logs them and runs `docker compose up -d --no-build --pull never --no-deps` for **only those services**, under a time limit (`COMPOSE_TIMEOUT`, 600 s; a timeout is a failed `up`). If nothing changed, `up` is not run at all. Nothing is stopped first.
8. Runs the [health gate](#the-health-gate) on the services that were actually recreated, or started because they were not running. A container that restarted by itself (already running or `restarting` before) is not counted.
9. On success, saves the old version to `.previous-version` and the new one to `.deployed-version`. When one of them cannot be written (a full disk, a wrong owner), the deploy stays as it is and the script goes on, but it ends with an error, and the log and the message name the version to write by hand. Do that before the next deploy, or it compares with the wrong version (#2126). Then it brings HA's `.storage` state to [`provision.json`](../scripts/ha-provision/README.md) (#1878). When `config/home-assistant/provision.json` or the code in `scripts/ha-provision/` (not its `*.md` or `*.test.mjs` files) changed since the running version, it runs `ha-provision`. In every case it then runs `ha-provision --dry-run`. A difference the dry run finds after an unchanged file (an edit in the HA UI) is logged, not overwritten. The output is in the deploy log. A failed run, or a missing `ha_provision_token` secret, does not fail or roll back the deploy: HA itself is fine. The success message ends with one line on the result, and on a failure the log has the command to run by hand. When the full run fails, or is skipped for a missing token, the deploy writes the marker `.ha-provision-pending` (the commit whose file was not applied) next to `.deployed-version` (#1965). Each later deploy with the marker runs the full `ha-provision`, also when the file did not change, and says so in the log and the message. It removes the marker only after the full run passed and the dry run says "up to date". A hand run does not remove it: after a good hand run, delete `.ha-provision-pending`. A failed `--http-only` step needs no marker, as it runs on every deploy.
10. Sends the success message (with the recreated services, the snapshot name and the HA provision result).
11. On failure, [rolls back](#automatic-rollback) code, config and images.

A deploy that changes nothing restarts nothing. The first deploy after this change is a special case: it moves every service from a tag to a digest, so it recreates all of them once.

### The pre-deploy snapshot

All persistent data of the stack lives in host directories (bind mounts, see [Where state lives](#where-state-lives-and-down)). When they are all on one ZFS dataset, one snapshot captures InfluxDB, Mongo, the broker, HA, zigbee2mqtt and Grafana **at the same instant**, in about a second, with the stack running.

The snapshot is **crash-consistent**, like a power cut: fine for Mongo's journal, HA's SQLite WAL and InfluxDB's WAL, but InfluxDB may need to rebuild its index after a restore. It is not a backup copy: it lives on the same pool as the data.

`snapshot.sh` finds everything at run time; nothing host-specific is in the repo:

- It reads the writable bind mounts of every long-running service from `docker compose config` (system paths such as `/dev` and `/lib/modules`, read-only config mounts and one-shot services like `volman` are left out) and asks `zfs list -H -o name <dir>` for the dataset of each.
- It **stops** when they are not all on one dataset, when a directory is not on ZFS, or when a service keeps state in a Docker volume (named, or an image `VOLUME` left unmounted), because the snapshot would miss it.
- It **refuses** when the pool has less than `SNAPSHOT_MIN_FREE_GB` (default 20) GiB free.
- It names the snapshot exactly `<dataset>@homy-deploy-<UTC yyyymmddThhmmssZ>-<short sha>`, for example `tank/homy@homy-deploy-20260925T101500Z-abc1234`, checks that it exists, and records the name in `.pre-deploy-snapshot`. The host prunes deploy snapshots by the `homy-deploy-` prefix, so keep the name exact.

The deploy user needs permission to take snapshots, and nothing more (it cannot destroy them):

```bash
sudo zfs allow <deploy user> snapshot <dataset>
```

Pruning old snapshots is done on the host, not by these scripts.

### Recreating only what changed

`IMAGE_TAG` is the commit SHA, so the image reference of every service changes on every deploy even when its image does not. Compose recreates a container when the service's config hash changes, and the image reference is part of that hash. So `deploy.sh` writes an override, `docker-compose.deploy.yml`:

- **Digest pins.** Each service's `image:` becomes `<repo>@sha256:<digest>`. CI's SHA retag copies the manifest, so an unchanged service keeps the same digest, the same config hash, and keeps running.
- **Config-file hash label.** A changed `broker.conf`, automations `config.js`, Grafana provisioning file or secret file changes no image and nothing in the compose file. Each service gets a label `homy.config-files-hash` with a hash of the contents of its read-only bind mounts (every file under a mounted directory), its secret files and its `env_file`s. Data directories (writable mounts) are left out.
- A change to `docker-compose.yml` or `.env` (environment, ports, mounts, healthchecks) changes the config hash by itself.

The time zone files (`/etc/localtime`, `/etc/timezone`, `/usr/share/zoneinfo`) are not part of the hash: they are the host's clock settings, not a service's configuration.

**Why only the changed services are passed to `up`.** Compose 2.18 (what routy runs) recreates every service that depends on a recreated one when that dependent is passed to `up`, even with `--no-deps`: with every service passed, a broker change would restart some 26 containers. So `deploy.sh` passes only the services that need it, and `--no-deps` keeps compose from touching their dependencies. When the prediction itself fails, it falls back to passing every service, and dependents may then be recreated too. `scripts/tests/compose-real.sh` checks this against a real compose 2.18.1 in CI.

`--no-build` matters: every service has a `build:` key, and without it compose would build on the host when an image is missing. `--pull never` makes compose use exactly the images just pulled.

The override stays in the project directory after the deploy. A manual `docker compose up -d` without it would see a different image reference for every service and recreate them all. To run compose by hand with the same pins:

```bash
docker compose -f docker-compose.yml -f docker-compose.deploy.yml up -d <service>
```

Do not put the override into `COMPOSE_FILE` in `.env`: `rollback.sh` deletes it (its pins point at the version being rolled back from), and the next deploy writes a new one. If the host has a `docker-compose.override.yml`, or sets `COMPOSE_FILE` in the environment or `.env`, the scripts use those files as the base.

The deploy does not pass `--remove-orphans`: a service that a new version removes from `docker-compose.yml` keeps running until it is removed by hand (`docker compose up -d --remove-orphans` with the override), and a service added by a failed version keeps running after the rollback.

### The health gate

The gate waits on the services the deploy recreated or started, not the whole stack:

- A service **with a healthcheck** passes when Docker reports it `healthy`, and fails as soon as it is `unhealthy`, exited or dead. Failures inside its start period do not count.
- A service **without a healthcheck** passes when it is running and its restart count has not changed for 30 s (`HEALTH_STABLE_SECONDS`).
- **One-shot services** (`restart: "no"`, such as `volman` and the historians) are skipped; the deploy does not start them either.
- The gate's time limit is the longest *start period + interval × retries + timeout* of the services it waits on, plus 60 s.
- When the gate **cannot check at all** (no `docker compose` v2, no `jq`, a container missing, `docker inspect` failing), it fails loudly. The deploy then reports that the check could not be done, does not report success, does not record the new version, does not roll back, and [blocks further deploys](#automatic-rollback) until someone has looked.

Healthchecks with a start period:

| Service | Where | Start period | Interval × retries |
|---|---|---|---|
| `influxdb` | `docker/influxdb/Dockerfile` | 300 s (opening the shards takes about 2 minutes) | 1 s × 3 |
| `ha` | `docker/homeassistant/Dockerfile` | 180 s | 30 s × 3 |
| `mongo` | `docker/mongo/Dockerfile` | 120 s | 30 s × 3 |
| `z2m-home1` | `docker-compose.yml` (the image cannot start without its adapter, so CI could not test it) | 120 s | 60 s × 5 |
| `broker` | `docker/mosquitto/Dockerfile` | none | 30 s × 6 |

`grafana` only lists `influxdb` in a plain `depends_on` (start order). A `service_healthy` condition is not used: it made CI's `up` fail when InfluxDB could not become healthy there, and #1365 stays open for it. The health gate still waits for a recreated `influxdb`.

### Automatic rollback

When the gate fails, or `docker compose up` fails:

- **HA dashboards**: `ha-provision` runs only after the gate passed, so a failed deploy never applied its `provision.json`. HA still has the old version's state after the rollback. A deploy back to an older commit (`deploy.sh --tag <sha> --force`) applies the older file, as its `provision.json` changed. The rollback does not run `ha-provision`, so it leaves `.ha-provision-pending` as it was.
- **Stateless services**: `deploy.sh` checks out the previous commit (compose file and config files), pulls the previous version's images, writes a new override pinned to them, and runs `up` again. The recreated services go through the gate again. **No data is restored**: that would throw away everything written since the deploy.
- **A stateful service whose image changed** (labelled `homy.stateful: "true"`: `ha`, `z2m-home1`, `mongo`, `grafana`, `influxdb`): its data may already be migrated (HA recorder schema, zigbee2mqtt database, Mongo feature compatibility version, Grafana migrations), and the old image may not read it. The deploy **does not roll back at all**: it stops, sends a CRITICAL message with the snapshot name, and prints the recovery steps. The containers are left as they are, so a slow migration is not cut short.
- A stateful service recreated only for a configuration change is rolled back with the rest.
- The rollback target is the commit in `.deployed-version` (code, config and images of the last successful deploy). When that is not a commit SHA (for example `latest`, which may already point at the failed images), nothing is rolled back and a CRITICAL message is sent.
- **A failed service the rollback does not recreate** is still the broken container: the cause is not in the code but on the host (`.env`, a secret, config outside git). The rollback is then reported as failed (CRITICAL), not as a success. The gate after a rollback covers everything the deploy or the rollback touched.
- **A failed forced redeploy of the version already running** (`--force` with nothing new) has nothing to roll back to; it is reported as a failed rollback for the same reason.

**Blocked deploys.** When a failed deploy is not rolled back (a stateful image changed, the gate could not check, the previous version is unknown, or the rollback itself failed), or when a deploy stops before restarting anything but cannot put the code back (the running containers may then read the config of another version), `deploy.sh` writes `.deploy-blocked` with the reason, the snapshot and the recovery steps, and refuses to deploy until that file is removed. Without it, the next deploy would see nothing to recreate and report success on top of a broken service.

**Going back after a stateful block.** The printed steps are, in this order:

```bash
# 1. restore the data from before the deploy, and leave the services stopped
#    (started on the new image, they would migrate the data again)
sudo ./scripts/restore-snapshot.sh --no-start --snapshot <snapshot> <services>
# 2. the old code and config
git -c submodule.recurse=false checkout <previous sha>
git submodule update --init --recursive
# 3. allow deploys again
rm .deploy-blocked
# 4. start everything the failed deploy changed on the old images
./scripts/deploy.sh --tag <previous sha> --force
```

`--tag` does not update the code, which is why step 2 comes first. The other way out is to fix forward: remove `.deploy-blocked` and deploy a fixed version.

The rollback never rolls back the ZFS dataset: it holds more than this stack.

### Restoring data from a deploy snapshot

`restore-snapshot.sh` is manual. It needs root, because the data belongs to several service users and must keep its owners.

```bash
sudo ./scripts/restore-snapshot.sh --list                 # the deploy snapshots
sudo ./scripts/restore-snapshot.sh ha                     # from the last deploy's snapshot
sudo ./scripts/restore-snapshot.sh --snapshot tank/homy@homy-deploy-20260925T101500Z-abc1234 influxdb mongo
```

It:

1. finds the data directories of the named services (their writable bind mounts) and checks that each is in the snapshot and that the copy fits in the free space;
2. shows the plan and **asks for confirmation**;
3. stops **only** the services that use those directories (for example `automations` and `boiler-controller` share one), and checks that they stopped;
4. renames each current directory to `<dir>.pre-restore-<UTC time>` (nothing is deleted) and copies the snapshot's copy from `<mountpoint>/.zfs/snapshot/<snapshot>/...` in its place;
5. starts the services again, unless `--no-start` is given. If a copy fails, it moves the current data back and leaves the services stopped.

A directory on a child dataset of the snapshot's dataset is refused: the parent's snapshot holds only an empty directory there.

Delete the `.pre-restore-` directories by hand once the services work. Everything the restored services wrote since the snapshot is replaced.

### Hosts without docker compose v2

`deploy.sh` requires the `docker compose` v2 plugin and stops before touching anything when it only finds `docker-compose` 1.x: 1.x cannot report health through `ps --format json`, and a gate that cannot check must not pass (#1545). `rollback.sh` uses the same gate, so on such a host it reports the rollback as failed instead of healthy.

### Where state lives, and `down`

Every service with state keeps it in a host directory under `${DATA_PATH}` (a bind mount), never in a Docker volume:

| Service | Host directory | Container path |
|---|---|---|
| `mongo` | `${DATA_PATH}/mongodb/db`, `${DATA_PATH}/mongodb/configdb` (owned by 999:999) | `/data/db`, `/data/configdb` |
| `broker` | `${DATA_PATH}/mosquitto/data`, `${DATA_PATH}/mosquitto/log`; reads `${SECRETS_PATH}/mosquitto` (password files, [mqtt-car-user.md](mqtt-car-user.md)) | `/mosquitto/data`, `/mosquitto/log`; `/mosquitto/secrets` |
| every `modbus-serial` service, every ya-modbus adapter (`tetriary-adapter`, `main-adapter`) and `mqtt-ndjson-ioniq` (raw readings, #1622) | `${RAW_DATA_PATH}` = `${DATA_PATH}/raw`, owned by 1000:1000, shared by all of them | `/data/raw` |

**The raw directory must be a plain subdirectory of `${DATA_PATH}`, on the same ZFS dataset — not a dataset of its own**, even though it grows by about 770 MB a day. `snapshot.sh` stops when the writable mounts are on more than one dataset, and it counts a child dataset as a different one: a separate dataset for it would stop every deploy at the snapshot step.

**Restoring the raw directory restores it for every writer.** All nine writers share one directory, so `restore-snapshot.sh` for any one of them copies back the whole directory: every stream, and days the host-side job may already have handled. It also stops all nine writers while it runs. Restore it only on purpose, and tell the host-side job.

Why: an image that declares `VOLUME /x` gets an unnamed Docker volume unless the service mounts exactly `/x`. `docker compose up -d` keeps such a volume, but `docker compose down` does not. Until 2026-09-25 this made every `down` start MongoDB from an empty database and drop the broker's retained messages. A CI test (`scripts/compose-volumes.test.mjs`) now fails if any service has an unnamed volume, and `snapshot.sh` refuses to snapshot while a running container has one.

With the bind mounts, `docker compose down` keeps the data. **Never use `docker compose down -v`.** To stop a stateful service for a moment, prefer `docker compose stop <service>`.

### MongoDB backup and restore

`scripts/backup.sh` does not tar Mongo's files (a tar of a running `mongod` is not consistent). It runs `mongodump` and saves `mongo.archive.gz` in the backup directory. To restore, with `mongo` running (this merges the dump into the live database, it does not replace it; add `--drop` for that). `<backup dir>` is your `BACKUP_PATH` from `.env`:

```bash
docker compose exec -T mongo sh -c 'mongorestore --archive --gzip --nsInclude "$MONGO_INITDB_DATABASE.*" --authenticationDatabase admin -u "$(cat /run/secrets/mongo_root_username)" -p "$(cat /run/secrets/mongo_root_password)"' < <backup dir>/<backup>/mongo.archive.gz
```

### Deploy Specific Version

Deploy a specific git SHA or branch:

```bash
./scripts/deploy.sh --tag abc1234        # Specific SHA
./scripts/deploy.sh --tag feature-branch # Branch name
./scripts/deploy.sh --tag latest         # Latest from master
```

With `--tag`, the code is not updated: the images of that tag run with the compose file already checked out.

### Deploy by digests (`--digests`)

A tag can be pushed again by anyone who can push to the image registry. The
next pull of that tag then runs an image nobody reviewed. `--digests` deploys
the exact images CI recorded for the commit, and never looks a tag up.

```bash
./scripts/deploy.sh --digests                # the commit at origin/master
./scripts/deploy.sh --digests --tag abc1234  # a given master commit
```

**What CI does (stages 5D-5F of `ci-unified.yml`, master only):**

1. After stage 5C, `scripts/ci/image-digests.sh` writes `image-digests.json`:
   each compose service and its image by digest. The digests are not read
   back from the SHA tags, which anyone who can push to the registry could
   re-point before this stage runs. Each one comes from, in this order:
   - **build**: the digest stage 3 got back from its own push, for an image
     this commit built;
   - **base**: the signed `image-digests.json` of the base commit, checked
     exactly as `deploy.sh --digests` checks it, for an image stage 5B
     re-tagged from that commit. A bad signature or a file about another
     commit fails the stage; only a 404 (never published) falls back;
   - **tag**: `<image>:<SHA>` in the registry, only when neither has it: the
     first master commit after this feature, a base whose list was not
     published, or a base CI compared against the empty tree. Every such
     image is named in a warning and in the file's `sources`, and
     `deploy.sh --digests` refuses the file unless `--allow-tag-sources` is
     given (below).

   The SHA tag is still looked up for every image; when it points somewhere
   else than the build or the base list, a warning says so (plain `deploy.sh`
   would pull what the tag points to).

   ```json
   {
     "commit": "<full SHA>",
     "repository": "groupsky/homy",
     "schema": 1,
     "services": {
       "automations": "ghcr.io/groupsky/homy/automations@sha256:<64 hex>"
     },
     "sources": {"automations": "build"}
   }
   ```

2. It signs the file with a GitHub artifact attestation (Sigstore). The
   signature names the workflow (`ci-unified.yml`), the ref (`refs/heads/master`)
   and the commit it ran from.
3. It publishes the file and its signature bundle as the assets of the
   pre-release `image-digests-<full SHA>`: `image-digests.json` and
   `image-digests.sigstore.json`. Release assets do not expire (Actions
   artifacts do, after 90 days), and the repository is public, so no token is
   needed to read them. A re-run of the commit replaces both assets with a new
   signed pair.

Stages 5D-5F are `continue-on-error`: when Sigstore, the attestation API or
the release API fails, the run stays green, so plain `deploy.sh` still
accepts the commit. The workflow summary then shows the digests as
"failure (not blocking)" with a warning; re-run the failed jobs to publish the
list. `deploy.sh --digests` refuses a commit without a valid list by itself.

**Stage 5B and the signed base list (#2035).** Stage 5B gives each image
this commit did not rebuild its SHA tag by copying a manifest of the base
commit. `scripts/ci/retag-source.sh` chooses it: the digest in the base
commit's signed `image-digests.json`, checked exactly as `deploy.sh --digests`
checks it. A digest cannot be re-pointed, so a base tag that someone
re-pointed before 5B runs does not end up under the new commit's tag, and
plain `deploy.sh` (by tag) gets the same image as `--digests`. Only when the
base has no usable list does 5B copy the base commit's SHA tag, with a
warning in the run: the list was never published (404), it cannot be
downloaded, its signature or commit does not check out, it has no sha256
digest for the image, or the registry does not have that digest. 5B never
fails for these reasons, so they do not make a master run red. On a pull
request, stage 5D asks the script, for every image of the dry-run commit,
what 5B would copy, and checks that it is the digest of the signed list.

**What is still trusted:** GitHub-hosted runners and the `GITHUB_TOKEN` of
the run (they push the images and sign the file); GHCR to store a pushed
manifest under its digest (a digest is a hash of the content, so it cannot
be re-pointed); the Sigstore signature and GitHub's OIDC identity; and, for
images with source `tag` (only deployed with `--allow-tag-sources`), the SHA
tag between stage 3/5B and 5D. Every later commit that re-tags such an image
inherits that digest through the signed chain of base lists.

On a pull request from this repository, stages 5D and 5E are a dry run: they
record the digests of the newest master commit with a green push run (with
that commit's own signed list as the base, so the base check runs), sign
the file and check that the signature is refused for `refs/heads/master`.
Nothing is published.

**What `deploy.sh --digests` does:**

1. Resolves the target to a full commit SHA. Only a commit SHA (7 to 40 hex
   characters) is taken: a branch name or `latest` is refused. A commit
   without `scripts/ci/image-digests.sh` is older than this feature and never
   gets a file: it is refused at once.
2. Downloads the two assets. If they are not there yet, it waits up to
   `DIGESTS_WAIT_SECONDS` (default 3600: CI publishes them in its last
   stages), then refuses. A 404 while no ci-unified push run of the commit
   is still running (the run is over, so the file will not come) is refused
   at once.
3. Checks the signature with `gh attestation verify` (below). It refuses when
   the check fails, when the file is for another commit, or when a value is not
   `ghcr.io/groupsky/homy/IMAGE@sha256:<digest>`.
4. Refuses a file in which a service's image has the source `tag` (CI read
   its digest from the SHA tag, not from the build or a signed base list),
   unless `--allow-tag-sources` is given. The refusal names the services.
   With the flag, it prints one warning line for each of them before the
   pull. See "When `--allow-tag-sources` is needed" below.
5. Checks that every digest is in the registry (`docker manifest inspect`).
6. Steps 1-5 happen before the snapshot; a refusal there changes nothing.
7. After the code checkout it pins each compose service to its digest. A
   service with no digest in the file, a digest of another image, or a
   service with no image at all (a build-only service, for example from a
   host override), is refused before anything is pulled (the code goes back).
8. Pulls with that override on top, so compose pulls digests, not tags, and
   checks that every digest is on the host after the pull.
9. A failed deploy rolls back to the digests that were running (the deploy
   override `docker-compose.deploy.yml` from before), without a pull. If that
   file is missing (for example the first deploy after a manual `up`), the
   rollback stops and further deploys are blocked, as for any failed rollback.

The file is made from `docker-compose.yml` alone. A service that a host
compose file adds (`docker-compose.override.yml`, or more `COMPOSE_FILE`
entries), or one whose image it changes, has no digest in the file, so every
`--digests` deploy on that host is refused until that is changed.

The ha-provision tool image (`node`) is not in the file. With `--digests` it
is used only if it is already on the host; it is not pulled by tag.

The host needs the GitHub CLI (`gh`). The check reads only the bundle file
and Sigstore's public trust root, so `gh` does not need a login.

The tag mode (no `--digests`) is unchanged; `--allow-tag-sources` without
`--digests` is refused.

**When `--allow-tag-sources` is needed:** only for a commit whose
`image-digests.json` has a `"tag"` source. That happens when CI had no other
digest for an image it re-tagged:

- the first master commit after signed image digests (#2031): its base had no
  list yet (commit `ebf8fe7`, where all images have the source `tag`);
- a commit whose base commit's list was not published (stages 5D-5F of the
  base failed or were not re-run), or whose base list did not check out;
- a commit CI compared against the empty tree while some image was re-tagged.

Use the flag only after you checked the named images some other way, for
example that each digest is the one the build of that image pushed (the
stage 3 "Build App Images" log of the run that built it shows the digest of
its push; a "Retag" log only shows the tag it copied). The flag trusts
the SHA tag as it was when CI read it.

**The refusal covers only that commit.** The next master commit that does
not rebuild such an image copies its digest from the signed list of its base
(stage 5B) and records it with the source `base`, not `tag`. So a later
commit is deployed without the flag, and it runs the same digest. A deploy of
a later commit is therefore no check of these images: check them as above,
or rebuild them (`force_rebuild=true`, see `.github/workflows/CLAUDE.md`).
Marking such digests `tag` again in each later list would make every deploy
need the flag until a full rebuild; that is not done.

Check the sources of a commit with:

```bash
curl -sfL https://github.com/groupsky/homy/releases/download/image-digests-<SHA>/image-digests.json | jq .sources
```

**Check a file by hand:**

```bash
SHA=<full commit SHA>
BASE=https://github.com/groupsky/homy/releases/download/image-digests-$SHA
curl -sfLO "$BASE/image-digests.json"
curl -sfLO "$BASE/image-digests.sigstore.json"
gh attestation verify image-digests.json --bundle image-digests.sigstore.json \
  --repo groupsky/homy \
  --cert-identity https://github.com/groupsky/homy/.github/workflows/ci-unified.yml@refs/heads/master \
  --cert-oidc-issuer https://token.actions.githubusercontent.com \
  --source-ref refs/heads/master --source-digest "$SHA" \
  --deny-self-hosted-runners
jq -r '.commit, (.services | to_entries[] | "\(.key)  \(.value)")' image-digests.json
```

`Verification succeeded!` and a `commit` equal to `$SHA` mean CI on master
wrote this file for this commit. To compare with what a tag points to now:
`docker buildx imagetools inspect ghcr.io/groupsky/homy/automations:$SHA`.

### Force Redeploy

Redeploy the current version (e.g., after configuration changes):

```bash
./scripts/deploy.sh --force
./scripts/deploy.sh -t abc1234 -f        # Force specific version
```

A forced redeploy recreates only the services whose configuration (or config files) changed.

### Deploys that restart a device or port holder

`influxdb`, `broker`, `z2m-home1`, `vpn` and the Modbus pollers hold host ports or USB/serial devices, so a second copy cannot run beside the old one. When their image or configuration changes, that deploy restarts them; for InfluxDB that is about 2 minutes. Such deploys are rare and should be announced.

### Manual Rollback from a volman backup

`rollback.sh` restores the databases from a volman backup and starts the previous version. It stops the whole stack and loses everything written since that backup; prefer `restore-snapshot.sh` for one service.

```bash
./scripts/rollback.sh --list                 # list backups; check the date
./scripts/rollback.sh 2026_01_17_14_30_00    # the backup to restore (required)
```

It rolls back to the version in `.previous-version`, falling back to git history when that file does not exist.

### Manual Backup and Restore

For maintenance or migration, you can backup and restore independently:

```bash
# Create a backup before maintenance (the stack is down for about an hour)
./scripts/backup.sh -s maintenance-backup

# ... perform maintenance ...

# Restore if needed
docker compose stop
./scripts/restore.sh -s maintenance-backup
```

**Note:** The backup script uses `docker compose stop` instead of `docker compose down` to preserve container state and networks, allowing for faster restart with `docker compose start`.

### Network topology changes need a manual network recreate

Preserving networks has a consequence: **`deploy.sh` cannot apply a change to a
network's `ipam` settings** (subnet, `ip_range`, gateway). Compose compares only
whether a network *exists*, never whether its settings still match the compose
file, so it reuses the old network and then fails when a container asks for a
static `ipv4_address` the old subnet does not contain:

```
Error response from daemon: invalid config for network homy_ingress:
user specified IP address is supported only when connecting to networks with user configured subnets
```

`deploy.sh` treats the failed `up` as a failed deploy and rolls back, but the
change cannot be applied that way. Deploy such a change by hand instead:

```bash
# 1. Add any new variables to .env FIRST, then check THIS host. It reads the
#    host's own .env (not example.env), runs `docker compose config` (aborts on
#    a missing required variable), and fails if a pinned subnet overlaps an
#    existing Docker network, a host route or another pinned subnet.
#    It stops, pulls and changes nothing. Exit 0 ok (read the warnings),
#    1 overlap, 2 compose config failed, 3 the check could not run.
#    Run this step alone, not pasted with the rest: go on only when it ends
#    with "Subnet check passed".
./scripts/check-subnets.sh

# 2. Stop only the services attached to the network being changed.
docker compose stop ingress ha grafana z2m-home1 mongo-express

# 3. Remove it. This succeeds once its containers are stopped.
docker network rm homy_ingress

# 4. Bring them back, with --force-recreate; compose recreates the network
#    from the compose file. Use the same compose files the check read (the
#    host's COMPOSE_FILE, or docker-compose.override.yml when there is one),
#    each with -f, before the deploy file.
docker compose -f docker-compose.yml -f docker-compose.deploy.yml up -d --force-recreate ingress ha grafana z2m-home1 mongo-express
```

Step 1 matters because the CI guards read `example.env`, and a host's `.env`
does not have to match it. A subnet that is fine in `example.env` can sit inside
a bigger network on the host, and then `docker network create` fails in step 4,
when the services are already stopped (#1559). `deploy.sh` runs the same check
after the code update and before the pull, the snapshot or any restart, and
stops the deploy when it fails. The overlap logic is `scripts/lib/cidr.mjs`,
shared with the CI test.

Required variables use the `${VAR:?message}` form, so step 1 fails loudly and
touches nothing if `.env` is incomplete. Do not skip it: with the network still
present from a previous deploy, an empty value would otherwise be accepted
silently, leaving the network unpinned and the stack green but broken — this is
exactly how issue #1555 happened.

**Why `--force-recreate` in step 4.** Right after `docker network rm`, a plain
`up -d --no-deps` can start some containers and fail the others with
`Error response from daemon: network <old-network-id> not found`: those
containers still exist, created against the removed network's ID, and compose
does not see a reason to recreate them. If you see this, run the same `up -d`
again with `--force-recreate` and the names of the failed services. Passing it
from the start avoids the failed run.

HA trusts the proxy at `PROXY_BACKEND_ADDRESS`. HA keeps this in its
`.storage`, not in YAML; `scripts/ha-provision` sets it after a deploy that
changes it, and HA restarts once to apply it (#1820, see
`scripts/ha-provision/README.md`).

## Image Management

### Built Images

The following services are built as prebuilt images in CI:

| Service | Description |
|---------|-------------|
| automations | Core automation engine |
| automation-events-processor | Automation event processing |
| dmx-driver | DMX lighting control |
| energy-report | Monthly energy report from the meter counters to InfluxDB and Telegram |
| grafana | Metrics visualization |
| historian | Historical data processing |
| homeassistant | Home Assistant integration |
| influxdb | Time-series database |
| modbus-serial | Modbus device communication |
| mosquitto | MQTT broker |
| mqtt-influx | MQTT to InfluxDB bridge |
| mqtt-mongo | MQTT to MongoDB bridge |
| mqtt-ndjson | MQTT to daily NDJSON files |
| sunseeker-monitoring | Lawn mower monitoring |
| telegram-bridge | Telegram notifications |
| volman | Volume backup management |
| weather | Outdoor weather from Open-Meteo to InfluxDB |
| ya-modbus-adapter | ya-modbus bridge messages to the old reader's outputs |
| ya-modbus-bridge | ya-modbus MQTT bridge (Modbus buses moved off modbus-serial) |
| zigbee2mqtt | Zigbee device integration |

### Image Tags

Each push to master creates images with multiple tags:

- `ghcr.io/groupsky/homy/SERVICE:FULL_SHA` - Full git commit SHA
- `ghcr.io/groupsky/homy/SERVICE:SHORT_SHA` - First 7 characters of SHA
- `ghcr.io/groupsky/homy/SERVICE:latest` - Most recent build

A service whose image did not change is retagged with the new SHA; the retag copies the manifest, so its digest stays the same. `deploy.sh` relies on that.

CI also records the digest of every service at each master commit, signed, in the release `image-digests-<SHA>`; `deploy.sh --digests` deploys exactly those (see "Deploy by digests" above).

The retag copies from the previous master tip, so it waits until that tip's CI run has finished. A few merges close together are fine; a long burst can still fail the retag. See "Which commit is the base, and rapid merges" in `.github/workflows/CLAUDE.md`.

### Manual Image Pull

To manually pull a specific version:

```bash
IMAGE_TAG=abc1234 docker compose pull automations mqtt-influx
```

## Database Rollback Strategy

### Understanding Data Loss on Rollback

A failed deploy rolls back **code and images only**. Data is never rolled back automatically, so nothing written since the deploy is lost.

Restoring data is a separate, manual decision:

- `restore-snapshot.sh` restores chosen services from the deploy snapshot; only what those services wrote since the deploy is replaced.
- `rollback.sh` restores the whole stack from a volman backup; everything written since that backup is lost.

### Database Types and Impact

| Database | Type | Impact of a restore | Notes |
|----------|------|-----------------|-------|
| InfluxDB | Time-series | Lose sensor readings since the snapshot/backup | Index may be rebuilt on start after a snapshot restore |
| MongoDB | Document | Lose historical records | Journal recovery on start |
| HA SQLite | Config/state | Lose state changes | WAL replay on start |

### When a Data Restore is Acceptable

A data restore is for emergencies where:
- A stateful service cannot start on its migrated data
- A critical bug corrupted data
- System stability is more important than recent data

For most home automation use cases, losing a few hours of sensor data is acceptable to restore system functionality.

## Configuration

### Environment Variables

Set in your `.env` file:

```bash
# Use latest for development (default)
IMAGE_TAG=latest

# Or pin to specific git SHA for production
IMAGE_TAG=abc1234567890123456789012345678901234abcd

# Short SHA also works
IMAGE_TAG=abc1234
```

**Note:** The CI workflow creates SHA-based tags only (full SHA, short SHA, and `latest`). Semantic version tags (v1.2.3) are not automatically created.

Deploy tuning (environment of `deploy.sh`):

| Variable | Default | Meaning |
|---|---|---|
| `SNAPSHOT_MIN_FREE_GB` | 20 | Refuse the snapshot when the pool has less free space (GiB) |
| `SUBMODULE_TIMEOUT` | 120 | The limit in seconds for one `git submodule update` |
| `HEALTH_STABLE_SECONDS` | 30 | A service without a healthcheck passes after running this long without a restart |
| `HEALTH_POLL_INTERVAL` | 5 | Seconds between health checks |
| `HEALTH_GATE_MARGIN` | 60 | Seconds added to the gate's time limit |
| `COMPOSE_TIMEOUT` | 600 | Seconds a `docker compose up` or `start` may take ; a timeout counts as a failure |

### Docker Compose Dual-Mode

The docker-compose.yml supports both modes:

- **Development**: `docker compose build` uses local Dockerfile
- **Production**: `docker compose pull` uses prebuilt GHCR images

```yaml
services:
  automations:
    image: ghcr.io/groupsky/homy/automations:${IMAGE_TAG:-latest}
    build: docker/automations
```

## Troubleshooting

### Deployment Logs

Deployment logs are stored in `logs/deploy-*.log`. They include the snapshot name, the services compose was expected to recreate, the ones it did recreate, and each service's health result:

```bash
# View most recent deployment log
ls -lt logs/deploy-*.log | head -1 | xargs cat
```

### Snapshot Failures

```bash
./scripts/snapshot.sh --check
```

names what is wrong: data on more than one dataset, a directory not on ZFS, a Docker volume holding state, too little free space, or a missing `zfs allow ... snapshot` permission.

### Health Check Failures

If deployment fails due to health check:

1. Check service logs:
   ```bash
   docker compose logs automations mqtt-influx
   ```

2. Check container status and health:
   ```bash
   docker compose ps
   docker inspect --format '{{json .State.Health}}' <container>
   ```

3. Review the deployment log for specific errors

### Image Pull Failures

If GHCR pull fails:

1. Verify GHCR authentication:
   ```bash
   docker login ghcr.io
   ```

2. Check if the image exists:
   ```bash
   docker manifest inspect ghcr.io/groupsky/homy/automations:latest
   ```

3. Fall back to local build:
   ```bash
   docker compose build automations
   docker compose up -d automations
   ```

### Backup Issues

List available backups (with `complete` / `INCOMPLETE`):

```bash
./scripts/backup.sh --list
# or
./scripts/restore.sh --list
```

Create a manual backup:

```bash
./scripts/backup.sh                      # Interactive
./scripts/backup.sh -s pre-maintenance   # Stop services, named backup
```

Restore from backup:

```bash
docker compose stop
./scripts/restore.sh -s BACKUP_NAME      # Restore and start services
```

Direct volman commands (advanced):

```bash
docker compose run --rm volman list
docker compose run --rm volman backup
docker compose run --rm volman seal BACKUP_NAME stopped
docker compose run --rm volman restore BACKUP_NAME
```

## Prerequisites

The following must be in place on the production server:

| Requirement | Purpose | Installation |
|------|---------|--------------|
| docker | Container runtime | https://docs.docker.com/engine/install/ |
| docker compose **v2** (plugin) | Orchestration, `--no-build`/`--pull never`, the health gate | https://docs.docker.com/compose/install/linux/ |
| git | Version control | `apt install git` |
| jq | JSON processing for the override and the health gate | `apt install jq` |
| curl | API requests (notifications) | `apt install curl` |
| ZFS | The stack's data on **one** dataset | host setup |
| `zfs allow <deploy user> snapshot <dataset>` | Deploy snapshots without sudo | host setup |
| Pruning of `@homy-deploy-*` snapshots | Snapshots are never destroyed by these scripts | host setup |
| No cron job that runs `docker compose start` | It would restart services behind the deploy's and `backup.sh --stop`'s back (#1589) | host setup |

## Pre-Deployment Checklist

Before deploying to production:

1. [ ] All tests pass in CI
2. [ ] App images built and pushed to GHCR
3. [ ] GHCR authentication configured on production server
4. [ ] All prerequisites installed (docker compose v2, jq, git, curl)
5. [ ] `./scripts/snapshot.sh --check` passes
6. [ ] Telegram notifications configured (optional)
7. [ ] A deploy that changes `influxdb`, `broker`, `z2m-home1`, `vpn` or a Modbus poller is announced

## Post-Deployment Verification

After successful deployment:

1. Check Grafana dashboards for data continuity
2. Verify Home Assistant entities are responding
3. Confirm MQTT messages are flowing
4. Check Telegram for successful deployment notification

## Notifications

The deployment scripts send Telegram notifications for:

- Successful deployments (with the recreated services and the snapshot name)
- Deployment failures, including a snapshot that failed and a health gate that could not check
- A good deployment whose version could not be recorded, with the version to write by hand
- Rollback completion, and CRITICAL messages when a stateful service is left for a manual restore, the rollback itself fails, or a stopped deploy cannot put the code back

Configure by creating the secrets:

```bash
echo "your-bot-token" > secrets/telegram_bot_token
echo "your-chat-id" > secrets/telegram_chat_id
```

The scripts read them from the directory named by `SECRETS_PATH` (environment, else the `SECRETS_PATH=` line in `.env`, else `secrets/`), the same directory `docker-compose.yml` uses. Each message is also recorded as a `telegram.sent` JSON line: `journalctl -t homy-deploy` (`-t homy-rollback` for rollbacks).
