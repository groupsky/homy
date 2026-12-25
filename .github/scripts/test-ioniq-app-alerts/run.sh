#!/usr/bin/env bash
# Integration test for the car app's alerts (#1881), with real services.
#
# The app publishes ioniq/parsed/alerts/<uid> (retained). mqtt-influx stores it,
# and the thin rule <uid>-app in ioniq-app-alerts.yaml reads it. Every webhook
# goes to `sink`, a fake telegram-bridge that logs each message.
#
# Two parts, each with its own containers, so they can run at the same time:
#
# run.sh switch
#   a. before the switch (old-rules/ next to the thin rules on the silent
#      receiver): healthy made-up data fires no old rule; faulty data fires
#      every old rule, and the app's message fires every thin rule. The old
#      rules send, the thin rules do not;
#   b. the switch, with all of these alerts still firing: Grafana restarts on
#      its own database with the files of this repository, and the app sends
#      its firing alerts again, as at each wake-up. The old rules are gone,
#      ioniq-tpms-coldstart-stale is still there, each app alert is sent
#      exactly once with the app's text, and nothing is sent as resolved. One
#      of the app messages is 20 days old: a sleeping car resolves nothing;
#   c. the way back: Grafana starts again with the files from before the
#      switch, plus a delete file for the rule that is new in the switch. The
#      old rules are back, and nothing is left that sends the app's alerts.
#
# run.sh episodes
#   d. each app alert is sent once; a firing and a resolved message that arrive
#      together are both stored, and send nothing;
#   e. `firing: 0` resolves each alert, once;
#   f. a second episode with another text sends one message, with that text.
#
# Changes to the copied files: rules are evaluated every 10s, `for` of the old
# rules is 10s, the policies' group_wait is 15s (Grafana spreads the rules of one
# evaluation over 10s) and group_interval 20s, and
# every webhook URL goes to `sink`. mqtt-influx is not changed: it writes every
# 60s, which is most of the test's time.
#
# Needs docker (with compose), curl and jq. Run from anywhere.
set -euo pipefail

PART=${1:-}
case "$PART" in switch | episodes) ;; *) echo "usage: run.sh switch|episodes"; exit 2 ;; esac

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
SRC="$REPO/config/grafana/provisioning/alerting"

SLEEPING=ioniq-tpms-rr-psi-low      # b: its message is 20 days old
TOGETHER=ioniq-isolation-critical   # d
AGAIN=ioniq-isolation-low           # b, f
NEW=ioniq-pack-temp-warm            # came with the switch, was not there before

WORK="$(mktemp -d)"
export ALERTING_DIR="$WORK/alerting"
mkdir "$ALERTING_DIR" "$WORK/before" "$WORK/after"

fast_rules() { sed -E 's/^(    interval:) .*$/\1 10s/; s/^(        for:) (5m|10m|15m|1h)$/\1 10s/' "$1"; }

# After the switch: the files of this repository.
for f in ioniq-app-alerts ioniq-tpms-alerts delete-ioniq-computed-alerts; do
  fast_rules "$SRC/$f.yaml" > "$WORK/after/$f.yaml"
done
sed -E 's#url: http://[^ ]+#url: http://sink:8080/webhook#' "$SRC/contact-points.yaml" > "$WORK/after/contact-points.yaml"
sed -E 's/(group_wait:) .*/\1 15s/; s/(group_interval:) .*/\1 20s/' "$SRC/notification-policies.yaml" > "$WORK/after/notification-policies.yaml"

# Before: no delete file, the old rules, and the thin rules (without $NEW)
# with side_by_side.
cp "$WORK/after/contact-points.yaml" "$WORK/after/notification-policies.yaml" "$WORK/before/"
for f in "$HERE"/old-rules/*.yaml; do fast_rules "$f" > "$WORK/before/old-$(basename "$f")"; done
fast_rules "$SRC/ioniq-tpms-alerts.yaml" | sed 's/name: Ioniq TPMS Alerts/name: Ioniq TPMS Stale/' > "$WORK/before/ioniq-tpms-alerts.yaml"
sed 's/^\(        labels: {.*[^ ]\) }$/\1, side_by_side: "true" }/' "$WORK/after/ioniq-app-alerts.yaml" |
  awk -v new="$NEW-app" '/^      - uid: /{skip = ($3 == new)} !skip' > "$WORK/before/ioniq-app-alerts.yaml"

uids_in() { sed -n 's/^      - uid: //p' "$@"; }
mapfile -t APP < <(uids_in "$SRC/ioniq-app-alerts.yaml" | sed 's/-app$//')
mapfile -t APP_BEFORE < <(uids_in "$WORK/before/ioniq-app-alerts.yaml")
mapfile -t OLD < <(uids_in "$HERE"/old-rules/*.yaml)

fail() { echo "FAIL: $*"; exit 1; }
log() { echo "[$(date +%T)] $*"; }

if [ "${#OLD[@]}" -eq 0 ] || [ "${#APP[@]}" -le "${#OLD[@]}" ]; then fail "read ${#OLD[@]} old and ${#APP[@]} app rules"; fi
[ "$(grep -c 'side_by_side: "true"' "$WORK/before/ioniq-app-alerts.yaml")" -eq "${#APP_BEFORE[@]}" ] || fail "side_by_side not added to every rule"
[ "${#APP_BEFORE[@]}" -eq $((${#APP[@]} - 1)) ] || fail "want one app rule less before the switch"
[ "$(grep -c 'url: http://sink:8080/webhook' "$WORK/after/contact-points.yaml")" -eq \
  "$(grep -c 'url:' "$SRC/contact-points.yaml")" ] || fail "not every url points at sink"

# use_files before|after: puts these files where Grafana reads them.
use_files() {
  rm -f "${ALERTING_DIR:?}"/*.yaml
  cp "$WORK/$1"/*.yaml "$ALERTING_DIR/"
  chmod -R a+rX "$WORK"
}

# The images must be the ones deployed on routy.
for svc in grafana influxdb mosquitto; do
  from=$(awk '/^FROM/ {print $2; exit}' "$REPO/docker/$svc/Dockerfile")
  grep -q "image: $from\$" "$HERE/compose.yml" || fail "compose.yml must use $from"
done

dc() { docker compose -p "ioniq-app-alerts-$PART" -f "$HERE/compose.yml" "$@"; }
cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    dc logs --no-log-prefix sink | cut -c1-600 | tail -10 || true
    dc logs grafana mqtt-influx | grep -vE "logger=(migrator|settings)" | cut -c1-300 | tail -30 || true
  fi
  dc down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "${WORK:?}"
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

influx() { dc exec -T influxdb influx -database test -precision ms -format csv -execute "$1"; }

# --- Grafana ---------------------------------------------------------------
rules() { curl -fsS "$GRAFANA/api/ruler/grafana/api/v1/rules" | jq -r '.[][].rules[].grafana_alert.uid' | sort; }
# The host port changes at each start.
wait_grafana() {
  GRAFANA="http://admin:admin@$(dc port grafana 3000)"
  wait_for 90 "Grafana is up" curl -fsS "$GRAFANA/api/health"
}
# rules_are UID...: Grafana has exactly these rules, and ioniq-tpms-coldstart-stale.
rules_are() {
  local want; want=$(printf '%s\n' "$@" ioniq-tpms-coldstart-stale | sort)
  [ "$(rules)" = "$want" ] || fail "wrong rules in Grafana: $(diff <(rules) <(echo "$want"))"
}
# firing_in FOLDER: titles of the rules that fire in this folder.
firing_in() {
  curl -fsS "$GRAFANA/api/prometheus/grafana/api/v1/rules" |
    jq -r --arg f "$1" '.data.groups[] | select(.file == $f) | .rules[] | select(.state == "firing") | .name' | sort
}
count_firing() { [ "$(firing_in "$1" | grep -c .)" -eq "$2" ]; }

# --- messages --------------------------------------------------------------
# alerts: every alert of every message since mark, one JSON object per line,
# with the number of its message.
MARK=0
webhooks() { dc logs --no-log-prefix sink | sed -n 's/^REQUEST POST \/webhook //p'; }
mark() { MARK=$(webhooks | wc -l); }
alerts() {
  webhooks | tail -n "+$((MARK + 1))" |
    jq -c --slurp 'to_entries[] | .key as $n | .value.alerts[] | {n: $n, status, labels, summary: .annotations.summary, startsAt}'
}
# count JQ_FILTER JQ_KEY: how many different values KEY has in the alerts that match FILTER.
count() { alerts | jq --slurp "[.[] | select($1) | $2] | unique | length"; }
# has_text STATUS UID: jq filter for this app alert with the app's text as its Telegram text.
has_text() { jq -rn --arg s "$1" --arg t "$(text_of "$2")" '".status == \($s|tojson) and .labels.alert_summary == \($t|tojson) and .summary == \($t|tojson)"'; }
count_is() { [ "$(count "$1" "$2")" -eq "$3" ]; }

# --- the app ---------------------------------------------------------------
text_of() {
  if [ "$1" = ioniq-dtc-present ]; then echo "🚗 Diagnostic trouble code(s) present: 1 active (P0AA6)"; else echo "🚗 made-up text of $1"; fi
}
# message UID FIRING TS [TEXT]: one line "topic<TAB>payload", as the app sends it.
message() {
  printf 'ioniq/parsed/alerts/%s\t' "$1"
  jq -cn --arg uid "$1" --argjson firing "$2" --argjson ts "$3" --arg summary "${4:-$(text_of "$1")}" \
    '{_type: "ioniq", group: ("alerts/" + $uid), ts: $ts, uid: $uid, title: "test", summary: $summary,
      severity: "warning", firing: $firing, starts_at: ($ts - 60000), value: 1, seq: 1, boot_id: "test", vin: "TEST"}'
}
# publish: sends the lines from stdin, retained.
publish() {
  dc exec -T broker sh -c 'tab=$(printf "\t"); while IFS="$tab" read -r topic payload; do
    mosquitto_pub -h localhost -q 1 -r -t "$topic" -m "$payload" </dev/null || exit 1; done'
}
now() { date +%s%3N; }
stored_is() { [ "$(influx "SELECT firing FROM ioniq WHERE \"group\"='alerts/$1'" | tail -n +2 | cut -d, -f3 | paste -sd,)" = "$2" ]; }

# --- made-up data for the old rules ----------------------------------------
# car_data ISOLATION CELL_MIN CELL_MAX TEMP_MAX AVAIL_DIS SOH LDC_OK DTCS CELL_SPREAD
#          MODULE_SPREAD TYRE_COLDSTART TYRE_COLD TYRE_SPREAD TYRE_EXCESS
car_data() {
  local w
  {
    echo "ioniq,group=bms/2101 isolation_kohm=$1,cell_min_v=$2,cell_max_v=$3,temp_max=$4,avail_dis=$5,soc=60,hv_v=360"
    echo "ioniq,group=bms/2105 soh=$6"
    echo "ioniq,group=derived/ldc_ok value=$7"
    echo "ioniq,group=derived/dtc_count value=$8"
    echo "ioniq,group=derived/cell_spread_mv value=$9"
    echo "ioniq,group=derived/module_temp_spread_c value=${10}"
    echo "ioniq,group=derived/tire_spread_bar value=${13}"
    for w in fl fr rl rr; do
      echo "ioniq,group=derived/tire_${w}_bar_coldstart value=${11}"
      echo "ioniq,group=derived/tire_${w}_bar_cold value=${12}"
      echo "ioniq,group=derived/tire_${w}_temp_excess value=${14}"
    done
  } | dc exec -T influxdb sh -c 'while read -r l; do influx -database test -execute "INSERT $l" </dev/null || exit 1; done'
}

# ===========================================================================
if [ "$PART" = switch ]; then use_files before; else use_files after; fi
log "starting services: ${#OLD[@]} old rules, ${#APP[@]} app rules"
dc up -d --build --quiet-pull
wait_for 60 "InfluxDB is up" influx 'CREATE DATABASE test'
wait_grafana

# Control: the webhook host is reachable from Grafana's container, so "no
# message" can not mean "sink was unreachable".
dc exec -T grafana wget -q -O /dev/null --post-data=control http://sink:8080/control ||
  fail "control: Grafana's container cannot reach sink"
mqtt_influx_subscribed() { dc logs mqtt-influx | grep -q 'subscribed to'; }
wait_for 60 "mqtt-influx is subscribed" mqtt_influx_subscribed

part_switch() {
  rules_are "${OLD[@]}" "${APP_BEFORE[@]}"
  log "a. healthy data"
  car_data 2000 3.9 4.0 30 98 99 1 0 20 3 2.5 2.5 0.05 1
  sleep 30
  count_firing "Ioniq EV" 0 || fail "a. healthy data fires: $(firing_in "Ioniq EV")"
  log "ok: a. healthy data fires no old rule"

  log "a. faulty data, and the app's messages"
  influx 'DROP SERIES FROM ioniq'
  car_data 50 2.0 4.3 60 40 80 0 1 150 20 1.5 3.2 0.5 15
  local uid ts n
  for uid in "${APP[@]}"; do
    ts=$(now); [ "$uid" != "$SLEEPING" ] || ts=$((ts - 20 * 86400000))
    message "$uid" 1 "$ts"
  done | publish
  wait_for 60 "a. every old rule fires (${#OLD[@]})" count_firing "Ioniq EV" "${#OLD[@]}"
  wait_for 60 "a. every old rule sent a message" count_is '.labels.grafana_folder == "Ioniq EV"' .labels.alertname "${#OLD[@]}"
  wait_for 100 "a. every thin rule fires (${#APP_BEFORE[@]})" count_firing "Ioniq EV (app)" "${#APP_BEFORE[@]}"
  sleep 20
  count_is '.labels.grafana_folder != "Ioniq EV"' .labels.alertname 0 || fail "a. a side-by-side rule sent a message"
  log "ok: a. the thin rules sent nothing"

  log "b. the switch: new files, Grafana restarts on the same database; the app sends its alerts again"
  for uid in "${APP[@]}"; do [ "$uid" = "$SLEEPING" ] || message "$uid" 1 "$(now)"; done | publish
  dc stop grafana
  mark
  use_files after
  dc start grafana
  wait_grafana
  rules_are "${APP[@]/%/-app}"
  log "ok: b. the old rules are gone, ioniq-tpms-coldstart-stale is there"
  wait_for 60 "b. every app alert was sent" count_is '.status == "firing"' .labels.alert_summary "${#APP[@]}"
  wait_for 90 "b. Influx has the messages the app sent again" stored_is "$AGAIN" 1,1
  # Long enough for the states with the side_by_side label to end (Grafana
  # drops them after 2 evaluations) and for one more message of each group.
  sleep 50
  for uid in "${APP[@]}"; do
    n=$(count "$(has_text firing "$uid")" .n)
    [ "$n" -eq 1 ] || fail "b. $uid is in $n messages, want 1"
  done
  count_is '.status != "firing"' .summary 0 || fail "b. a resolved alert was sent"
  count_is '.labels.side_by_side' .summary 0 || fail "b. an alert has the side_by_side label"
  count_is true .labels.alert_summary "${#APP[@]}" || fail "b. an alert that is not the app's was sent"
  count_firing "Ioniq EV (app)" "${#APP[@]}" || fail "b. not every thin rule fires"
  log "ok: b. each of the ${#APP[@]} alerts was sent once, none as resolved, also the one of 20 days ago"

  log "c. back to the files from before the switch"
  dc stop grafana
  use_files before
  printf 'apiVersion: 1\ndeleteRules:\n  - orgId: 1\n    uid: %s-app\n' "$NEW" > "$ALERTING_DIR/delete-new.yaml"
  chmod a+r "$ALERTING_DIR/delete-new.yaml"
  dc start grafana
  wait_grafana
  rules_are "${OLD[@]}" "${APP_BEFORE[@]}"
  log "ok: c. Grafana starts, the old rules are back and $NEW-app is gone"
}

part_episodes() {
  local uid n s key next='🚗 HV isolation resistance 380 kΩ, below 500 kΩ'
  rules_are "${APP[@]/%/-app}"
  log "d. every app alert fires; $TOGETHER is resolved five seconds later, before Grafana sees it"
  {
    message "$TOGETHER" 1 "$(($(now) - 5000))"
    for uid in "${APP[@]}"; do if [ "$uid" = "$TOGETHER" ]; then message "$uid" 0 "$(now)"; else message "$uid" 1 "$(now)"; fi; done
  } | publish
  wait_for 120 "d. every other app alert was sent" count_is '.status == "firing"' .labels.alert_summary $((${#APP[@]} - 1))
  stored_is "$TOGETHER" 1,0 || fail "d. Influx does not have both messages of $TOGETHER"
  sleep 20
  count_is "$(has_text firing "$TOGETHER")" .n 0 || fail "d. $TOGETHER was sent"
  log "ok: d. nothing was sent for $TOGETHER"

  log "e. every alert resolves"
  for uid in "${APP[@]}"; do message "$uid" 0 "$(now)"; done | publish
  wait_for 150 "e. every sent alert was sent as resolved" count_is '.status == "resolved"' .labels.alert_summary $((${#APP[@]} - 1))
  count_firing "Ioniq EV (app)" 0 || fail "e. still firing: $(firing_in "Ioniq EV (app)")"
  sleep 25
  for uid in "${APP[@]}"; do
    [ "$uid" != "$TOGETHER" ] || continue
    # The tyre alerts share one message, so one tyre alert can be in two
    # messages when another one joins; the start of its episode is the same.
    case "$uid" in ioniq-tpms-*) key=.startsAt ;; *) key=.n ;; esac
    for s in firing resolved; do
      n=$(count "$(has_text $s "$uid")" $key)
      [ "$n" -eq 1 ] || fail "e. $uid was $s $n times, want 1"
    done
  done
  log "ok: e. each alert fired once and resolved once"

  log "f. $AGAIN: a new episode with another text"
  mark
  message "$AGAIN" 1 "$(now)" "$next" | publish
  wait_for 100 "f. the new episode was sent" count_is '.status == "firing"' .n 1
  sleep 25
  [ "$(alerts | jq -c '[.status, .summary]')" = "$(jq -cn --arg t "$next" '["firing", $t]')" ] ||
    fail "f. want one message with one alert, got: $(alerts | cut -c1-300)"
  log "ok: f. one message, only with the new text"
}

"part_$PART"
log "PASS"
