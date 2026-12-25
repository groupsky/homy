#!/usr/bin/env bash
# Integration test for the alerts of a power cut (#1812), with real services.
#
# "TOTAL POWER OUTAGE" (total-power-outage-alert.yaml) must stay quiet when the
# UPS of routy reports a power cut: the UPS monitor announces that one. It must
# page in every other case where all meters are silent. Checks:
#   a. all data flows: quiet;
#   b. power cut (meters silent, UPS on battery): quiet, and no message at all
#      is a "DATA SOURCE ISSUE" (DatasourceNoData, DatasourceError), while each
#      rule that must catch a silent source still sends its own message (not
#      ioniq-tpms-coldstart-stale: it looks at days of data, not at a cut);
#   c. only the meters are silent (UPS on line): pages;
#   d. the meters come back: resolves;
#   e. the meters are silent and there is no UPS data: pages;
#   f. the meters are silent and the last "on battery" is old: pages;
#   g. the meters are silent and only another machine's UPS is on battery: pages;
#   h. the meters report while the UPS is on battery: quiet;
#   i. the meters are silent and the UPS says "on battery" for more than 20
#      minutes (a stuck reading): pages.
#
# Grafana gets every alert file of this repository, with these changes: every
# webhook URL goes to `sink`, and the times are short (evaluation every 10s, a
# `for` of 10s, messages grouped for seconds). TIMING=real keeps the real times
# of the rules and runs only a, b and c; it takes about 15 minutes.
#
# Usage: run.sh [1|2|3|4]. The parts (b, c-d, e-f, g-i) do not depend on each
# other; without an argument all run at the same time, each with its own services.
#
# Needs docker (with compose), curl and jq. Run from anywhere.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
SRC="$REPO/config/grafana/provisioning/alerting"
TIMING=${TIMING:-short}
PART=${1:-}

if [ -z "$PART" ]; then
  parts='1 2 3 4'; if [ "$TIMING" = real ]; then parts='1 2'; fi
  pids=() status=0
  for part in $parts; do "$0" "$part" 2>&1 | sed -u "s/^/$part: /" & pids+=($!); done
  for pid in "${pids[@]}"; do wait "$pid" || status=1; done
  if [ "$status" -eq 0 ]; then echo "PASS: all parts"; else echo "FAIL: see above"; fi
  exit "$status"
fi
RULE='Total Power Outage (Webhook)'

image() { awk '/^FROM/ {print $2; exit}' "$REPO/docker/$1/Dockerfile"; }
GRAFANA_IMAGE=${GRAFANA_IMAGE:-$(image grafana)}
INFLUXDB_IMAGE=$(image influxdb)
export GRAFANA_IMAGE INFLUXDB_IMAGE

fail() { echo "FAIL: $*"; exit 1; }
log() { echo "[$(date +%T)] $*"; }

WORK="$(mktemp -d)"
export ALERTING_DIR="$WORK/alerting"
cp -r "$SRC" "$ALERTING_DIR"
sed -i -E 's#url: http://[^ ]+#url: http://sink:8080/webhook#' "$ALERTING_DIR/contact-points.yaml"
[ "$(grep -c 'url: http://sink:8080/webhook' "$ALERTING_DIR/contact-points.yaml")" -eq \
  "$(grep -c 'url:' "$SRC/contact-points.yaml")" ] || fail "not every url points at sink"
if [ "$TIMING" = short ]; then
  sed -i -E 's/^( +interval:) .*/\1 10s/; s/^( +for:) [1-9].*/\1 10s/' "$ALERTING_DIR"/*.yaml
  sed -i -E 's/^( +group_wait:) .*/\1 1s/; s/^( +group_interval:) .*/\1 5s/' "$ALERTING_DIR/notification-policies.yaml"
  FIRES_WITHIN=60 QUIET_FOR=50
else
  # 90 s window, then `for: 5m`, then up to 1 min to the next evaluation. The
  # UPS lasts 7-9 min; watch longer than both.
  FIRES_WITHIN=540 QUIET_FOR=720
fi
chmod -R a+rX "$WORK"

dc() { docker compose -p "power-cut-alerts-$PART-$$" --progress quiet -f "$HERE/compose.yml" "$@"; }
FEEDER=
cleanup() {
  status=$?
  [ -z "$FEEDER" ] || kill "$FEEDER" 2>/dev/null || true
  if [ "$status" -ne 0 ]; then
    echo "rule: $(state || true); newest points:"
    influx 'SELECT last(v) FROM current_power; SELECT last(status) FROM fleet_ups GROUP BY host' || true
    dc logs grafana | grep -v "logger=migrator" | grep "level=error" | grep -v "Dashboard not found" | tail -20 || true
  fi
  dc down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT

# wait_for SECONDS DESCRIPTION COMMAND...: runs COMMAND every 2s until it succeeds.
wait_for() {
  local limit=$1 what=$2; shift 2
  local end=$((SECONDS + limit))
  until "$@" >/dev/null 2>&1; do
    [ "$SECONDS" -lt "$end" ] || fail "timed out after ${limit}s waiting for: $what"
    sleep 2
  done
  log "ok: $what"
}

log "starting $GRAFANA_IMAGE and $INFLUXDB_IMAGE"
dc up -d --quiet-pull
GRAFANA="http://admin:admin@$(dc port grafana 3000)"
influx() { dc exec -T influxdb influx -database test -execute "$1" </dev/null; }
wait_for 60 "InfluxDB is up" influx 'CREATE DATABASE test'

# write: sends the points on stdin (line protocol) to InfluxDB.
write() { dc exec -T influxdb wget -q -O /dev/null --post-file=/dev/stdin 'http://localhost:8086/write?db=test'; }

# The feeder writes one point every 2s for each line in $WORK/feed.
touch "$WORK/feed"
( while sleep 2; do
    if [ -s "$WORK/feed" ]; then
      write < "$WORK/feed" || true
    fi
  done ) </dev/null &
FEEDER=$!

METERS='current_power,bus=primary,device.name=main,phase=A v=230'
ups() { echo "fleet_ups,host=$1,ups=test status=\"$2\",on_battery=$3,on_line=$4,battery_charge=100"; }
ON_LINE=$(ups routy OL false true)
ON_BATTERY=$(ups routy 'OB DISCHRG' true false)
OTHER_ON_BATTERY=$(ups other 'OB DISCHRG' true false)
OTHER_ON_LINE=$(ups other OL false true)

# feed LINE...: from now on, exactly these points are written. The short test
# then deletes the points from before, so that no look-back window holds them.
feed() {
  local since
  : > "$WORK/feed.new"
  if [ $# -gt 0 ]; then printf '%s\n' "$@" > "$WORK/feed.new"; fi
  mv "$WORK/feed.new" "$WORK/feed"
  if [ "$TIMING" = short ]; then
    sleep 1  # a write of the old points may still run
    since=$(date +%s)
    sleep 4  # the new points are there before the old ones go away
    influx "DELETE WHERE time < ${since}s" >/dev/null
  fi
}

# state: the state of the rule in Grafana (inactive, pending or firing).
state() {
  curl -fsS "$GRAFANA/api/prometheus/grafana/api/v1/rules" |
    jq -er --arg name "$RULE" '[.data.groups[].rules[] | select(.name == $name)] | first | .state'
}
state_is() { [ "$(state)" = "$1" ]; }

# alerts STATUS: names of the alerts that `sink` got with this status.
alerts() { dc logs --no-log-prefix sink | awk -F '\t' -v s="$1" '$1 == "ALERT" && $2 == s {print $3}'; }
count() { alerts "$1" | grep -cxF "$RULE" || true; }

pages() {
  local before; before=$(count firing)
  more() { [ "$(count firing)" -gt "$before" ]; }
  wait_for "$FIRES_WITHIN" "$1: the rule fires" state_is firing
  wait_for 60 "$1: the message is sent" more
}
# is_normal: the rule was evaluated in the last 90 s, and the result is a plain
# "Normal". `inactive` alone is not enough: the rule has `execErrState: OK`, so a
# failed query also shows as inactive ("Normal (Error)").
is_normal() {
  curl -fsS "$GRAFANA/api/prometheus/grafana/api/v1/rules" |
    jq -e --arg name "$RULE" '[.data.groups[].rules[] | select(.name == $name)] | first
      | .health == "ok" and all(.alerts[]?; .state == "Normal")
        and (.lastEvaluation | sub("\\.[0-9]+"; "") | sub("[+-][0-9:]+$"; "Z") | fromdate) > now - 90'
}
# has_rows QUERY: the query gives at least one value in InfluxDB. The client
# prints an error of the query on stdout; that ends the test.
has_rows() {
  local out
  out=$(influx "$1") || fail "the InfluxDB client failed"
  [[ "$out" != *ERR:* ]] || fail "the query failed: $out"
  [ -n "$out" ]
}
METER_ROWS='SELECT last(v) FROM current_power WHERE time >= now() - 90s'
UPS_ROWS="SELECT last(on_battery) FROM fleet_ups WHERE host = 'routy' AND on_battery = true AND time >= now() - 60s"
ON_LINE_ROWS="SELECT last(on_battery) FROM fleet_ups WHERE host = 'routy' AND on_battery = false AND time >= now() - 60s"
OTHER_UPS_ROWS="SELECT last(on_battery) FROM fleet_ups WHERE host = 'other' AND time >= now() - 60s"

stays_quiet() {
  local before s end=$((SECONDS + $2)); before=$(count firing)
  while [ "$SECONDS" -lt "$end" ]; do
    s=$(state); [ "$s" = inactive ] || fail "$1: the rule is $s"
    sleep 2
  done
  is_normal >/dev/null || fail "$1: the rule was not evaluated without an error"
  [ "$(count firing)" -eq "$before" ] || fail "$1: a message was sent"
  log "ok: $1: the rule stayed quiet for $2 s"
}
resolves() {
  feed "$METERS" "$ON_LINE"
  wait_for 120 "$1: back to normal" state_is inactive
}

has_receivers() { curl -fsS "$GRAFANA/api/alertmanager/grafana/config/api/v1/receivers" | grep -q telegram-webhook; }
wait_for 60 "Grafana uses the contact points of this repository" has_receivers
feed "$METERS" "$ON_LINE"
wait_for 60 "a. Grafana evaluated the rule, and it is quiet" is_normal

# ups_since LINE SECONDS: writes LINE as it was SECONDS ago.
ups_since() { echo "$1 $(( $(date +%s) - $2 ))000000000" | write; }

part1() {
  log "b. power cut: the meters are silent, the UPS is on battery"
  feed "$ON_BATTERY"
  if [ "$TIMING" = short ]; then ups_since "$ON_LINE" 420; fi  # `feed` deleted the time before the cut
  if [ "$TIMING" = short ]; then ! has_rows "$METER_ROWS" || fail "b. an old meter point is still there"; fi
  stays_quiet "b. power cut" "$QUIET_FOR"
  # Only the UPS kept the rule quiet, and the rule's own query sees it.
  ! has_rows "$METER_ROWS" || fail "b. the meters were not silent"
  has_rows "$(curl -fsS "$GRAFANA/api/v1/provisioning/alert-rules/webhook-totalout01" | jq -r '.data[0].model.query')" ||
    fail "b. the query of the rule gives no value"
  got=$(alerts firing | sort -u)
  ! grep '^Datasource' <<< "$got" || fail "b. a DATA SOURCE ISSUE message was sent"
  log "ok: b. no DATA SOURCE ISSUE message"
  if [ "$TIMING" = short ]; then
    # Rules that must catch a silent source: they send under their own name.
    for name in 'Boiler Controller Not Responding' 'Boiler Temperature Sensor Failure' \
      'Термопомпа не работи (Webhook)' 'InfluxDB Shard Failed To Open' \
      'Sunseeker Connection Lost' 'Sunseeker Telemetry Stale'; do
      grep -qxF "$name" <<< "$got" || fail "b. '$name' did not send its message"
      log "ok: b. '$name' still sends"
    done
  fi
}

part2() {
  log "c. only the meters are silent, the UPS is on line"
  feed "$ON_LINE"
  pages "c. only the meters are silent"
  has_rows "$ON_LINE_ROWS" || fail "c. no UPS data"
  [ "$TIMING" = short ] || return 0  # the resolved message takes 5 more minutes

  resolves "d. the meters are back"
  resolved() { [ "$(count resolved)" -gt 0 ]; }
  wait_for 60 "d. the resolved message is sent" resolved
}

part3() {
  log "e. the meters are silent and there is no UPS data"
  feed
  pages "e. no UPS data"
  resolves "e."

  log "f. the meters are silent and the last 'on battery' is 2 minutes old"
  feed
  ups_since "$ON_LINE" 420
  ups_since "$ON_BATTERY" 120
  pages "f. old UPS data"
  resolves "f."
}

part4() {
  log "g. the meters are silent and only another machine's UPS is on battery"
  feed "$ON_LINE" "$OTHER_ON_BATTERY"
  pages "g. another UPS"
  has_rows "$OTHER_UPS_ROWS" || fail "g. no data of the other UPS"
  resolves "g."

  log "h. the UPS is on battery, the meters report"
  feed "$METERS" "$ON_BATTERY"
  stays_quiet "h. meters report" 40
  has_rows "$METER_ROWS" && has_rows "$UPS_ROWS" || fail "h. one of the two sources has no points"

  log "i. the meters are silent and the UPS is on battery for 21 minutes"
  feed "$ON_BATTERY" "$OTHER_ON_LINE"
  ups_since "$ON_LINE" 1260
  pages "i. stuck on battery"
  has_rows "$UPS_ROWS" && has_rows "$OTHER_UPS_ROWS" || fail "i. one of the two UPSes has no data"
}

"part$PART"
got=$(alerts firing)
! grep '^Datasource' <<< "$got" || fail "a DATA SOURCE ISSUE message was sent"
log "PASS"
