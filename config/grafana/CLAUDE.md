# CLAUDE.md - Grafana Configuration

This directory contains Grafana configuration, dashboards, and provisioning for the home automation monitoring system.

## Directory Structure

- `config.ini` - Main Grafana configuration
- `dashboards/` - Dashboard JSON definitions
- `provisioning/` - Auto-provisioning configurations
  - `alerting/` - Alert rules and notification configurations
  - `dashboards/` - Dashboard provisioning settings
  - `datasources/` - Data source configurations
  - `plugins/` - Plugin configurations

## Dashboard Development

### Dashboard Standards

**Panel Types and Usage:**
- **Stat panels**: Current values, status indicators, key metrics
- **Timeseries panels**: Trend visualization, historical data analysis  
- **Table panels**: Detailed data views, logs, event listings
- **Gauge panels**: Percentage values, thresholds (battery levels, temperatures)

**Time Ranges:**
- **Overview dashboards**: Last 24 hours default, 7 days max
- **Detail dashboards**: Last 6 hours default, 24 hours max
- **Historical analysis**: Last 30 days default, custom ranges available

**Refresh Intervals:**
- **Real-time monitoring**: 5s-30s for active monitoring
- **General dashboards**: 1m-5m for regular use
- **Historical dashboards**: 1h for analysis views

### SI-prefixed units change unit below 1

**A Grafana unit built with `SIPrefix` is not a fixed suffix.** It is a
thousand-based scale in *both* directions: the formatter takes
`Math.floor(log1000(|value|))`, and for any value below 1 that exponent is
negative, so the number is multiplied by 1000 and the suffix picks up a smaller
prefix. Nothing warns you; the panel just changes unit.

The worked example is `pressurebar` (`SIPrefix('bar')`), verified against the
value formatter in `ghcr.io/groupsky/homy/grafana:9.5.21`:

| value | `"unit": "pressurebar"` | `"unit": "suffix: bar"` |
|---|---|---|
| 2.07 | `2.070 bar` | `2.070 bar` |
| 0.80 | `800.000 mbar` | `0.800 bar` |
| 0.21 | `210.000 mbar` | `0.210 bar` |

The four raw tyre tiles on `Ioniq EV / Overview` used `pressurebar`. Normal
readings looked right; a genuinely flat tyre rendered `800.00 mbar` — coloured
red, correctly, and in a different unit from the alert text, the door placard
and the three healthy tiles beside it. That is the one moment the tile most
needed to be unambiguous. Issue #1481.

**Which units do this:** `volt`, `mvolt`, `amp`, `watt`, `kwatt`, `kwatth`,
`pressurebar`, `pressurepa`, `ohm`, `hertz`, `litre` and about ninety more —
the full list is `SI_SCALING_UNITS` in
`.github/scripts/validate-grafana-alerts/src/lib/units.ts`, derived from the
deployed image. The dynamic `"unit": "si: bar"` spelling does it too: Grafana
turns it into the same `SIPrefix` formatter for an arbitrary base unit.

**Which do not:** `celsius`, `kelvin`, `percent`, `percentunit`, `humidity`,
`degree`, `none` and every custom `suffix: x` / `prefix: x` are fixed strings.
`short` and `pressurepsi` are scaled but clamp at zero, so they scale up and
never down.

**What to do:**
- A series that must always read in one unit gets a fixed suffix. The pattern
  in this repository is `"unit": "suffix: bar"`, alongside `"suffix: km"`,
  `"suffix: V"`, `"suffix: A"`, `"suffix: W"` and `"suffix: kΩ"`.
- A series that genuinely spans decades — appliance power from standby to
  kilowatts — should keep the SI unit; auto-scaling is the reason to use it.
- **A panel whose own thresholds are written below 1 in magnitude must be
  fixed, not excused.** A threshold is written in the base unit, so a step at
  `0.1` (or `-0.5` — the formatter scales on `|value|`) says the interesting
  part of the series lies exactly where the formatter switches:
  the tile reads `100.00 mV` beside a threshold written `0.1`. The two `12 V
  Sag` panels on `Ioniq EV / 12 V & LDC` were that case, and so were the two
  mower current panels (thresholds 5 A and 10 A, idle current below 1 A) and
  the heat-pump `Power` panel (25 W / 3000 W).
- Either way the decision is recorded. `SI_UNIT_EXCEPTIONS` in the file above
  lists every panel that keeps an SI-scaling unit, with the reason, and
  `npm run validate` fails on any panel that uses one without an entry. It
  reads `fieldConfig.defaults.unit`, per-series unit overrides
  (`{ id: "unit", value: … }`), and `yaxes[].format` on legacy angular `graph`
  panels — and it refuses an exception outright when the panel has a threshold
  below 1 in magnitude. It also fails when `docker/grafana/Dockerfile` no longer
  pins the Grafana version the unit list was derived from, since a bump can add
  or re-base a unit without anything else noticing.

### Dashboard Navigation

**Connected Dashboards:**
- Use dashboard links panel for navigation between related views
- Implement consistent navigation patterns across dashboard families
- Provide both overview → detail and detail → overview navigation paths

**URL Parameters:**
- Use consistent variable names across dashboards (e.g., `device_id`, `time_range`)
- Include device/service selection variables where applicable
- Enable variable persistence for user convenience

### Data Source Integration

**InfluxDB Queries:**

**InfluxDB v2 (Flux):**
```flux
from(bucket: "home_automation")
  |> range(start: v.timeRangeStart, stop: v.timeRangeStop)
  |> filter(fn: (r) => r["_measurement"] == "sunseeker_mode")
  |> filter(fn: (r) => r["device_id"] == "${device_id}")
  |> aggregateWindow(every: v.windowPeriod, fn: last, createEmpty: false)
```

**InfluxDB v1 (InfluxQL) - Used for Alerting:**
```sql
-- Correct syntax for ALERTS - explicit time filtering required  
SELECT last("battery_percentage") FROM "sunseeker_power" WHERE time >= now() - 4h
SELECT last("voltage") FROM "sunseeker_battery_detail" WHERE time >= now() - 4h
SELECT last("temperature") FROM "sunseeker_battery_detail" WHERE time >= now() - 15m

-- Incorrect syntax - will cause alert failures in Grafana 9.5+
SELECT last("battery_percentage") FROM "sunseeker_power" WHERE $timeFilter
-- Also incorrect - no time filtering means data from any time period
SELECT last("battery_percentage") FROM "sunseeker_power"
```

**Best Practices:**
- **Alert queries**: Do NOT use `$timeFilter` in Grafana 9.5+ (known issue with provisioned alerts)  
- **Alert time filtering**: `relativeTimeRange` does NOT filter InfluxQL queries - must use explicit `WHERE time >= now() - [duration]`
- **All alert queries need explicit time filtering** to prevent using stale data from disconnected devices
- **`last()` over a long window is not "the current value"**: it returns the newest point in the window and keeps returning it until a newer one arrives, so `for:` cannot be relied on to filter transients -- see "`last()` Over a Long Window Defeats `for:`" under Troubleshooting
- **Data frequency varies**: Temperature data ~15min intervals, battery data ~1-4h intervals (device-dependent)
- **Dashboard queries**: Can use `$timeFilter` normally - works fine in dashboard context
- Use appropriate time aggregation (`aggregateWindow` for Flux, aggregate functions for InfluxQL)
- Filter by measurement and device_id early in queries
- Use dashboard variables for dynamic filtering
- Implement proper null handling with `createEmpty: false` (Flux) or appropriate WHERE clauses (InfluxQL)

### Alerting Integration

**Alert Rule Organization:**
- Group related alerts in single YAML files (e.g., `sunseeker-alerts.yaml`)
- Use descriptive alert names and labels
- Evaluation interval (per group): the longest that fits how fast the fault matters (#1746). Every
  look-back must cover the interval, or samples between evaluations are never seen. Make `for:` a
  whole number of intervals: Grafana 9.5 fires when the pending time is at least `for`, so
  `for` equal to the interval fires on the second evaluation
- A rule that must ring at night carries the label `safety: "true"`; all other messages arrive
  without sound from 23:00 to 07:00. The list and the reasons are in `docker/telegram-bridge/CLAUDE.md`
  ("Quiet hours")
- Include recovery conditions for all alerts

**Supported `classic_conditions` evaluators:**

Grafana 9.5 knows exactly five evaluator types. There are no others:

| `type` | `params` | meaning |
|---|---|---|
| `gt` | `[x]` | value > x |
| `lt` | `[x]` | value < x |
| `within_range` | `[lo, hi]` | lo < value < hi |
| `outside_range` | `[lo, hi]` | value < lo or value > hi |
| `no_value` | `[]` | the series produced no value |

The `threshold` expression (`type: threshold`) uses a **different, smaller** set —
`pkg/expr/threshold.go` `supportedThresholdFuncs` omits `no_value`. No rule in this
directory uses it today, but do not assume one list covers both.

- ❌ **`gte` and `lte` do not exist.** They look plausible, the YAML provisioner accepts
  them without complaint, and the rule appears in the UI looking perfectly healthy — but the
  scheduler logs `Failed to build rule evaluator ... invalid evaluator type` on **every tick**
  and never evaluates the query. With `execErrState: OK` that permanent error is reported as
  Normal, so the rule is **silently dead** with nothing to see anywhere in the UI. This has
  bitten twice: `boiler-solar-circulation-stuck` (`lte`, issue #1472) and
  `boiler-controller-emergency-heating` (`gte`, issue #1475 — dead from the day it was written)
- **Rewrite**: on an integer count `gte N` is `gt N-1` and `lte N` is `lt N+1`; `gte 1` is
  `gt 0`. On a float threshold just move the bound — the boundary case is not meaningful
- **Checked in CI, but not yet blocking**: `.github/workflows/validate-grafana-alerts.yml`
  runs `.github/scripts/validate-grafana-alerts/` over every `.yaml`, `.yml` **and `.json`**
  file in `provisioning/alerting/` on every change, and fails with the file, document path,
  rule uid and offending type. It parses the files rather than grepping them, so formatting
  cannot hide an evaluator from it. Run it locally with
  `cd .github/scripts/validate-grafana-alerts && npm ci && npm run validate`.
  ⚠️ The `master` ruleset requires only `CodeQL` and `Workflow Summary`, so **a red result
  reports but does not block merge**. Add `Validate Alert Evaluators` to the branch ruleset
  to make it enforcing
- **Diagnosing a suspected dead rule**:
  `docker logs homy_grafana_1 2>&1 | grep "Failed to build rule evaluator"`

**Working Alert Configuration Example:**
```yaml
- uid: sunseeker-battery-temp-high
  title: "Sunseeker Battery Temperature High"
  condition: A                    # References the expression refId
  data:
    - refId: temperature          # Data query
      queryType: ""
      relativeTimeRange:
        from: 900                 # 15 minutes lookback
        to: 0
      datasourceUid: P3C6603E967DC8568
      model:
        query: 'SELECT last("temperature") FROM "sunseeker_battery_detail" WHERE time >= now() - 15m'
        rawQuery: true
        resultFormat: time_series
    - refId: A                    # Condition expression
      queryType: ""
      relativeTimeRange:
        from: 0
        to: 0
      datasourceUid: __expr__
      model:
        type: classic_conditions  # ✅ Use classic_conditions
        conditions:
          - evaluator:
              params: [45]
              type: gt
            operator:
              type: and
            query:
              params: [temperature]  # References data query refId
            reducer:
              type: last
            type: query
        expression: temperature
  noDataState: OK
  execErrState: OK
```
**Why `OK`/`OK` here**: `sunseeker_battery_detail` can legitimately stop ingesting (mower asleep,
or the InfluxDB int/float shard-poisoning bug that dropped it for days — PR #1430). A threshold
rule may only speak about data it can actually see, so both the absence path (`NoData`) and the
query-failure path (`Error`) are silenced on all four `sunseeker-battery-*` threshold rules — the
`Error` path (InfluxDB down, auth failure, "database is locked") would otherwise page the identical
four false battery/temperature emergencies with `[no value]` in the description. Absence detection
is delegated to a single dedicated rule; see "Staleness / Absence Alerts" below.

**Connectivity Alert Configuration Example:**
```yaml
- uid: sunseeker-connection-lost
  title: "Sunseeker Connection Lost"
  condition: A                     # References the expression refId
  data:
    - refId: connection            # Data query (count)
      queryType: ""
      relativeTimeRange:
        from: 1800                 # 30 minutes lookback
        to: 0
      datasourceUid: P3C6603E967DC8568
      model:
        query: 'SELECT count("connected") FROM "sunseeker_connection" WHERE "connected" = true AND time >= now() - 30m'
        rawQuery: true
        resultFormat: time_series
    - refId: A                     # Condition expression
      queryType: ""
      relativeTimeRange:
        from: 0
        to: 0
      datasourceUid: __expr__
      model:
        type: classic_conditions   # ✅ Use classic_conditions
        conditions:
          - evaluator:
              params: [1]
              type: lt             # count < 1 = disconnected
            operator:
              type: and
            query:
              params: [connection] # References data query refId
            reducer:
              type: last
            type: query
        expression: connection
  noDataState: NoData
  execErrState: Alerting
  for: 30m                         # Wait 30 minutes before alerting
```

**Alert Patterns:**

*Threshold Alerts (with conditions):*
- Use for numeric comparisons (temperature > 45°C, battery < 15%)
- Require both data query and condition expression with explicit time filtering
- Data query: `refId: "field_name"` (e.g., "temperature") with `WHERE time >= now() - [duration]`
- Condition: `refId: "A"`, references data query in `expression` and `query.params`
- **Critical**: Without time filtering, alerts use stale data and won't detect device disconnection

*Connectivity Alerts (count-based):*
- Use for heartbeat/connectivity monitoring where only positive states are recorded
- Count records of positive connectivity states in time window
- Use `SELECT count("field") WHERE "field" = true AND time >= now() - 30m` with threshold `< 1`
- Example: `SELECT count("connected") FROM "sunseeker_connection" WHERE "connected" = true AND time >= now() - 30m`
- Alert when count = 0 (no positive connectivity records in time window)
- **Important**: Include explicit time filtering with `time >= now() - [duration]` as `relativeTimeRange` alone doesn't limit InfluxQL queries
- **Count a named field, not `count(*)`.** Not for the reason it looks like: `count(*)` returns
  one column per field, but a multi-series frame does **not** produce one alert instance per
  series. `ConditionsCmd.Execute` (v9.5.21 `pkg/expr/classic/classic.go`) builds exactly one
  unlabelled `mathexp.NewNumber("", nil)`; series are OR-folded inside `executeCond` (any series
  firing makes the condition fire) and the per-series outcomes survive only as `EvalMatch`
  metadata. One instance, one notification, whatever the column count — consistent with the
  folding note under *Staleness / Absence Alerts* below. The real problems are:
  - **The column set is unstable.** It depends on which fields exist in the shards the range
    touches. `count(*)` on `automation_status` returned **7** columns over 30 days and **9** over
    330 days (measured 2026-08-09) — the query silently changes shape with its own time window
  - **It drags in fields the rule never meant to read.** On `automation_status` those are the
    legacy `controlMode` and `reason` *string fields* (distinct from the same-named tags), plus
    `manualOverrideExpires`, which `SHOW FIELD KEYS` reports with **conflicting types, `integer`
    AND `string`**. Because series are OR-folded, any of them can decide the condition
  - **A field with no points is not omitted and is not `0`** — it comes back as a column present
    with null values. `last` over an all-null series returns a Number with a **nil** value
    (`pkg/expr/classic/reduce.go`: `if allNull { return num }` after `num.SetValue(nil)`), which
    the evaluator treats as not-firing. So it raises no false positive — but it does mean a
    `lt 1` condition over `count(*)` is **unreachable**, and such a rule only ever fires through
    its `noDataState`

  Use `count("heaterState")` — one named field with full coverage (4851/4851 points over the 30
  days to 2026-08-09) — so the query means what the rule intends

*Staleness / Absence Alerts:*
- Use when a threshold rule's own `noDataState`/`execErrState` must be `OK` (its measurement can
  legitimately stop ingesting) but something still needs to page on prolonged absence — **one
  dedicated rule per data source**, not duplicated across every threshold rule reading it
- **Single count query, `noDataState: Alerting`.** Do NOT build absence detection as a two-query AND
  ("field is stale AND source is alive"). ❌ **Tested and rejected**: InfluxQL `count()` over an
  entirely empty time range returns **no rows**, not `0` — even `GROUP BY time() fill(0)` does not
  synthesize a row when the whole range is empty. An AND across two such queries collapses to
  `NoData` exactly when it should fire, so it silently never alerts. Use one `count()` query against
  the field you want freshness on, with `noDataState: Alerting`
- **The counted field defines "stale"**: counting a field that is simply absent from an otherwise-
  populated window is indistinguishable from no data at all. Pick the field with the best coverage
  on the measurement — e.g. `percentage` on `sunseeker_battery_detail` (~99% of points; see
  `docs/influxdb-schema.md`)
- **Threshold headroom, not `lt 1`**: a partial outage produces a trickle, not a clean absence. `lt
  1` lets a single straggler point flip the rule back to `OK` and emit a false all-clear, which then
  re-fires on the next gap — several page/resolve cycles per day through a degraded period. Set the
  count threshold with headroom below the healthy per-window floor, not at the absolute minimum.
  Worked example: `sunseeker_battery_detail` normally logs 5-6 points/30m; the July 2026 incident was
  a trickle (4-11 points/day instead of ~288) that a `lt 1` threshold would have flapped on
  repeatedly, while `lt 2` requires a ~6x cadence collapse before it fires (it only fires at <=1
  point per 30m window, against a healthy floor of 5-6)
- **`for:` is a genuine transient filter here** — unlike `last()` over a long window (see
  Troubleshooting, "`last()` Over a Long Window Defeats `for:`"). A sliding `count()` window has no
  single point to latch onto: every evaluation during the pending window is an independent
  observation of absence, so a corrective sample immediately un-trips it. Contrast: `last()` keeps
  returning the same stale point on every evaluation until a newer one arrives, so a transient can
  ride out the whole `for:` window as if it were still true
- Example: `sunseeker-telemetry-stale`
  (`config/grafana/provisioning/alerting/sunseeker-telemetry-alerts.yaml`) —
  `SELECT count("percentage") FROM "sunseeker_battery_detail" WHERE time >= now() - 30m`, `lt 2`,
  `noDataState: Alerting`, `execErrState: Alerting`, `for: 1h`. Time to page ≈ 90-95 min after the
  last point (30m for the window to empty + 1h pending) — deliberately after
  `sunseeker-connection-lost` (~30-35 min), so a genuinely unreachable mower is named as a connection
  loss first. This is an accepted trade-off, not a bug: a real outage produces two alerts, and
  collapsing them to one needs the two-query AND that provably does not work (above)

*Duty-Cycle Alerts (an actuator that must have been running):*
- Use when the question is "did this thing actually run?" and the actuator's own state signal is
  polluted by periodic self-test / anti-seize pulses. **Do not alert on state changes.** Alert on how
  many samples were in the active state: `SELECT count("field") ... WHERE "field" = true AND time >=
  now() - Nh`, thresholded well above what the pulses alone contribute
- **Worked example** (issue #1472): the SR-04 solar controller pulses its pump for 2-3 s roughly every
  22 minutes all day (`kick`), so `outputs.p1` toggles in every daylight hour whether or not heat is
  moving, and holds one value all night when the pump is correctly idle. The old
  `count(DISTINCT "outputs.p1") <= 1, for: 1h` rule was therefore exactly inverted: replayed over 107
  days of production data it fired on **45% of all hours** — every night, all 107 days — and on **zero**
  daylight hours through a 63-day total solar outage. The replacement counts `outputs.p1 = true`
  samples over 6 h against a threshold ~2x the pulse contribution, and fires 0 times in 44 healthy
  days
- **Gate on an independent sensor, not the suspect one.** The #1472 fault *was* the collector probe
  (`t3`) reporting ~35 °C against >110 °C actual, so any rule gated on `t3` would have stayed silent.
  Both replacement rules gate on PV inverter output (`inverter.ap`) instead — a different device on a
  different bus
- **Sample-count thresholds are tied to the poll rate.** Write the observed rate and the arithmetic
  into a comment on the rule so the next person knows to re-measure if the bus changes
- **Gate on a time-weighted aggregate, not a bare `mean()`.** InfluxQL `mean()` averages over *points*,
  not over time, so any source that publishes on change is over-weighted in whichever conditions make
  it publish more. The SUN2000 inverter logs ~60-77 points/hour while generating against ~11/hour at
  night, which biases `mean("ap")` over a 12 h window high by 30-40% — enough that a gate calibrated
  on summer data fired on ordinary winter days. Use `GROUP BY time(1h) fill(0)` with `reducer: avg`
  (equal weight per bucket ⇒ true time-weighted average, and `threshold × window hours` really is
  energy), or `integral("field", 1h)` for a direct kWh figure. Validate the gate across at least one
  full year, not one season
- **`noDataState: OK` is usually forced here.** Be precise about *why*, because the obvious
  explanation is wrong: a multi-condition `classic_conditions` does **not** go NoData just because one
  input is empty. Grafana v9.5 (`pkg/expr/classic`) combines the per-condition NoData flag with the
  same operator as the firing flag, so under `and` a single empty input among several populated ones
  collapses NoData to false; the empty condition simply evaluates **false** and the rule reports OK.
  Either way `count(... = true)` over a window with no matching rows returns no rows rather than `0`
  (see above), so "actuator wedged fully off, self-test included" is invisible to this rule — pair it
  with a second rule that infers the same fault from its *effect* and never reads the actuator state
  at all (here, `boiler-solar-no-contribution`: tank top never exceeded the electric cutoff while PV
  yield was meaningful)
- **Expect the pair to double-page.** Both rules fire on most of the same days during a real fault
  under different alertnames, so a sustained outage notifies roughly twice as often as one rule would
  — the same accepted trade-off as the sunseeker connectivity/staleness pair above. Say so on the
  rules rather than leaving it to be discovered
- **`noDataState: OK` + `execErrState: OK` makes a rule unfalsifiable — say so on the rule.** Such a
  rule reads Normal when nothing is wrong *and* when it is completely broken: InfluxDB unreachable,
  measurement or field renamed, a reducer that yields nil, a typo'd `refId`, a changed
  `datasourceUid`, or — for a rule matching on a tag — the producer changing the strings the regex
  is written against. Nothing in the alert UI distinguishes these from health. A companion
  "not responding" rule covers only the subset where the *data* stops, not where the *rule* breaks,
  and the CI evaluator check closes exactly one syntactic member of the class. The only thing that
  actually proves an `OK`/`OK` rule is alive is an external check on Grafana's error log or on
  `grafana_alerting_rule_evaluation_failures_total`. For scale: on 2026-08-09 the live log held
  **over 65,000** `Failed to build rule evaluator` lines for a single dead rule — still growing by one
  a minute while this was being written — and no one had noticed

*A Target From a Placard, a Datasheet or a Manual Comes With a Condition — Alert at That Condition:*
- A manufacturer's number is not a bare number. "2.5 bar" on a tyre placard means *2.5 bar with the
  tyre at ambient*; a boiler's rated flow assumes a stated ΔT; a battery's capacity assumes a stated
  discharge rate and temperature. **Write the condition down next to the threshold**, then make sure
  the series you evaluate is measured at it
- **A normalisation is not a substitute for the condition.** It is tempting to compensate a reading
  to a fixed reference and compare that to the spec. This is only correct when the reference *is*
  the spec's condition. If the spec says "at ambient" and the series is normalised to a constant,
  the rule carries a seasonal error equal to the gap between the two — and it is largest in exactly
  the season the fault it looks for happens
- **Worked example** (issue #1479): `ioniq-tpms-<w>-psi-low` thresholded a pressure normalised to
  15 °C against a placard defined at ambient. The error is `0.0124 × (T_ambient − 15)` bar — **0.12
  bar low** at a 25 °C August ambient (cries wolf) and **0.19 bar high** at 0 °C in January (stays
  silent). Winter is when pressures genuinely fall, so the rule was loudest when it should have been
  calm and mute when it should have been shouting. Raising the threshold would have hidden the
  defect, not fixed it
- **Prefer a measurement genuinely taken at the spec's condition, even if it is rare.** The fix was
  not a better compensation formula — it was to find the moment the condition actually holds and
  publish that. A tyre reaches ambient overnight, so the first fresh TPMS frame after a ≥6 h park is
  a true cold reading: no reference temperature, no external sensor, nothing to drift.
  `derived/tire_<w>_bar_coldstart` carries one point per wheel per morning and the rules read that
- **One point per event fixes the *fast* flapping, not all of it.** The old signal republished on
  every fresh frame (median 46 s) and sat within one sensor quantisation step of its trip point, so
  it crossed and re-crossed all drive: 22 fire/resolve pairs inside a single wake cycle over 27.5
  days. Replacing it with a once-per-occurrence signal measured **0** such pairs, swept across every
  threshold from 1.79 to 2.30 bar. But a once-a-day signal still moves day to day — the cold-start
  reading tracks overnight ambient at ~0.011 bar/°C, a 0.2 bar swing over a summer — and with
  `last()` that produced 7 fires and 7 resolves in 27 days on tyres nobody touched. **Measure the
  slow scale separately from the fast one; fixing one does not fix the other**
- **Aggregate for the error that is expensive, and say which one you chose.** The general advice
  below ("for an `lt` threshold use `max()`, so a lone outlier cannot drive the rule") guards
  against a lone *low* reading firing. When the fault is persistent and the noise reads *high*, the
  expensive error is the false all-clear and the choice inverts: `min()` over the window, so no
  single good reading can clear it. On the TPMS rules `min()` over 7 d gave 2 fires / 0 resolves
  where `last()` gave 7 / 7 and `max()` gave 0 / 0 — i.e. `max()` muted the real fault entirely
- **Cost, and say it on the rule**: a once-per-event series needs a query window measured in days;
  it can only tell you about the last event; a `min()` over the window means the alert persists for
  the whole window after the fault is fixed; and past the window it goes NoData, so a dedicated
  staleness rule has to own absence. The gate that selects the event is now part of the alert's
  semantics even though it lives in the producer — document it where the threshold is

**Alert Thresholds:**
- **Battery alerts**: <15% critical, <25% warning
- **Temperature alerts**: >40°C high, <5°C low
- **Connection alerts**: >30 minutes no data
- **Telemetry staleness**: `sunseeker-telemetry-stale` pages ~90-95 min after the last
  `sunseeker_battery_detail` point — see "Staleness / Absence Alerts" above
- **`noDataState`/`execErrState` on threshold rules reading a measurement that can stop ingesting**:
  set BOTH to `OK`, and delegate absence detection to exactly one dedicated staleness rule per data
  source (PR #1430 postmortem). Otherwise every threshold rule on that measurement becomes a
  duplicate, mis-named alarm for the same pipeline fault. The staleness rule is the sole owner of "I
  cannot see this data" and takes `Alerting` on both paths

**Deleting Provisioned Alerts:**
File-provisioned alerts cannot be deleted through the Grafana UI or standard API calls. To remove them, create a temporary deletion configuration file:

```yaml
apiVersion: 1

deleteRules:
  - orgId: 1
    uid: alert-rule-uid-1
  - orgId: 1
    uid: alert-rule-uid-2
```

**Step-by-Step Deletion Process:**
1. **Identify alert UIDs**: Find the `uid` values from the alert YAML files you want to delete
2. **Create permanent deletion file**: Create a `delete-[name]-alerts.yaml` file in `config/grafana/provisioning/alerting/`
3. **Commit to git**: Keep the deletion file in version control as permanent record
4. **Deploy**: Grafana will process the deletions automatically (usually within 30 seconds)
5. **Verify deletion**: Check Grafana UI to confirm alerts are removed

**Example workflow:**
```bash
# 1. Create permanent deletion file
echo "apiVersion: 1

deleteRules:
  - orgId: 1
    uid: problematic-alert-uid" > config/grafana/provisioning/alerting/delete-problematic-alerts.yaml

# 2. Commit the deletion file
git add config/grafana/provisioning/alerting/delete-problematic-alerts.yaml
git commit -m "fix: remove problematic alert using proper deletion method"

# 3. Deploy and verify in Grafana UI
```

**Important Notes:**
- Keep deletion files in git history as permanent record of what was removed and when
- Use descriptive filenames (e.g., `delete-boiler-manual-mode-alert.yaml`)
- This is the proper method for cleaning up orphaned alerts in Grafana v9.5+
- Simply removing alerts from their original YAML files will NOT delete them from Grafana
- Deletion files remain active and will delete the alerts if they're ever re-created

### Dashboard Families

**Service Monitoring Pattern:**
1. **Overview Dashboard**: Service status, key metrics, recent activity
2. **Detail Dashboard**: Deep-dive metrics, troubleshooting data
3. **Navigation Dashboard**: Service discovery and quick access (optional)

**Example - Sunseeker Monitoring:**
- `sunseeker-overview.json` - Battery level, current mode, connection status
- `sunseeker-battery.json` - Detailed battery health, voltage trends, temperature
- `sunseeker-navigation.json` - Quick navigation between views

**Water System Monitoring:**
- `heatpump.json` - Heat pump energy consumption and performance metrics
- **System Reference**: See `docs/water_system_spec.md` for complete MQTT topic mappings and monitoring points

### Variable Configuration

**Standard Variables:**
```json
{
  "name": "device_id",
  "type": "query",
  "query": "from(bucket: \"home_automation\") |> range(start: -24h) |> filter(fn: (r) => r[\"_measurement\"] == \"sunseeker_mode\") |> keyValues(keyColumns: [\"device_id\"]) |> group()",
  "refresh": "on_dashboard_load"
}
```

**Variable Types:**
- **Query variables**: Dynamic device/service selection
- **Constant variables**: Fixed values, configuration
- **Interval variables**: Time window selection
- **Custom variables**: Manual value lists

## Provisioning Configuration

### Dashboard Provisioning

**Dashboard Provider Configuration:**
```yaml
providers:
  - name: 'default'
    type: file
    disableDeletion: false
    updateIntervalSeconds: 30
    options:
      path: /etc/grafana/provisioning/dashboards
```

**Dashboard Properties:**
- Set appropriate folder organization
- Use consistent tagging for dashboard categories
- Enable JSON model export for version control

### Data Source Configuration

**InfluxDB Data Source:**
```yaml
datasources:
  - name: InfluxDB
    type: influxdb
    url: http://influxdb:8086
    database: home_automation
    user: $INFLUXDB_READ_USER
    secureJsonData:
      password: $INFLUXDB_READ_USER_PASSWORD
```

**Security:**
- Use environment variables for credentials
- Implement read-only access for dashboard queries
- Configure appropriate retention policies

**VictoriaMetrics Data Source** (`provisioning/datasources/victoriametrics.yaml`):
a store outside this stack, read with the built-in `prometheus` type (uid
`victoriametrics`). Its address is `VICTORIAMETRICS_URL` in `.env`. Metric and
label names there have dots, so select by name with a matcher:
`{__name__="phone.hw.battery.charge"}`. The dashboard `android-devices.json`
reads it. It must show no location data.

### Alert Configuration

**Contact Points:**
```yaml
contactPoints:
  - name: telegram
    type: telegram
    settings:
      botToken: $TELEGRAM_BOT_TOKEN
      chatId: $TELEGRAM_CHAT_ID
```

**Notification Policies:**
- Configure alert routing based on severity and service
- One message per cause (#1745): the two mower rules (connection lost, telemetry stale) share one
  group with a 6 h group interval and a 24 h repeat, and all tyre rules share one group with a 24 h
  repeat. Grafana 9.5 has no inhibit rules, so grouping is the tool
- Implement escalation for critical alerts
- Use mute timings for maintenance windows

**Alert state history** (`config.ini`, `[unified_alerting.state_history]`):
Grafana stores every alert state change (Normal, Pending, Alerting, NoData,
Error, with the reason, e.g. `Pending (Error)`) as an annotation in
`grafana.db`, also when no message is sent. Alert annotations are kept forever.
Use it to find alerts that changed state silently (#1670). In the UI: open the
rule under Alerting → Alert rules → state history. On the host, in the
project directory, read-only, the last 7 days (the file is
`${GRAFANA_DATA_PATH}/grafana.db`; adjust the path if it is not `data/grafana`):

```bash
python3 - <<'EOF'
import sqlite3, time
c = sqlite3.connect("file:data/grafana/grafana.db?mode=ro", uri=True)
since = int(time.time() * 1000) - 7 * 86400 * 1000
for r in c.execute("SELECT datetime(epoch/1000, 'unixepoch'), prev_state, new_state, substr(text, 1, 60)"
                   " FROM annotation WHERE alert_id > 0 AND epoch > ? ORDER BY epoch", (since,)):
    print(*r, sep="  ")
EOF
```

## Database Configuration

Grafana's own internal state (users, dashboard metadata, alert rule state, ngalert scheduler bookkeeping) lives in its own SQLite store (`grafana.db`, under `GRAFANA_DATA_PATH`) -- this is separate from InfluxDB, which only holds time-series sensor data.

**WAL mode (`config.ini` `[database]` section):**
- `wal = true` enables SQLite Write-Ahead Logging so the ngalert scheduler's reads aren't blocked by concurrent writes (alert state, annotations, session cleanup).
- Without it, Grafana 9.5.21's default rollback-journal mode takes an exclusive lock on the whole file per write, which intermittently produced "database is locked" errors and silently missed rule evaluations (issue #1404).
- `cache_mode` and the `max_open_conn` / `max_idle_conn` / `conn_max_lifetime` pool settings are intentionally left at Grafana defaults -- see the comment in `config.ini` for why they wouldn't help here.
- **Requires a restart**: `[database]` settings, including `wal`, are read only at Grafana startup and are not hot-reloadable. Recreate/restart the `grafana` container (e.g. `docker compose up -d --build grafana`) for the change to take effect -- editing `config.ini` alone does nothing until the process restarts.

## Development Workflow

### Dashboard Development

1. **Design Phase**: Define metrics, layout, user workflows
2. **Implementation**: Create dashboard using Grafana UI
3. **Export**: Export JSON model for version control
4. **Testing**: Verify with real data, test variables and filters
5. **Documentation**: Update dashboard descriptions and variable help

### Version Control

**JSON Management:**
- Export dashboards with consistent formatting
- Remove dynamic IDs and timestamps before commit
- Use meaningful commit messages for dashboard changes
- Include screenshots in pull requests for visual changes

**Configuration Changes:**
- Test provisioning changes in development environment
- Validate YAML syntax before deployment
- Document configuration changes in commit messages

### Testing and Validation

**Dashboard Testing:**
- Run `npm run validate` in `.github/scripts/validate-grafana-alerts` — it
  checks alert evaluator types and dashboard panel units (see
  "SI-prefixed units change unit below 1")
- Verify all panels load data correctly
- Test variable interactions and filtering
- Confirm time range handling and refresh behavior
- Validate alert conditions with test data

**Performance Considerations:**
- Monitor query execution times
- Optimize complex queries with appropriate filtering
- Use dashboard query inspector for troubleshooting
- Implement query result caching where appropriate

## System Documentation

### InfluxDB Integration
- **[Complete InfluxDB Schema](../../docs/influxdb-schema.md)** - Comprehensive documentation of all measurements, fields, tags, and data sources for effective dashboard and alert development

## Troubleshooting

### Common Issues

**Dashboard Loading Problems:**
- Check InfluxDB connectivity and credentials
- Verify query syntax and data availability
- Review Grafana logs for provisioning errors
- Validate JSON syntax in dashboard files

**Alert Configuration:**
- Test alert queries independently
- Verify contact point configurations
- Check notification policy routing
- Review alert rule evaluation frequency

**Alert Query Syntax Issues:**
- **Symptoms**: Alerts showing "Error" state with "[no value]" in descriptions, "condition must not be empty", or "time series data and only reduced data can be alerted on"
- **Primary Causes**: 
  1. `$timeFilter` variable incompatibility in Grafana 9.5+ provisioned alerts
  2. Incorrect condition `type` configuration (`threshold` vs `classic_conditions`)
  3. Time series queries used directly as conditions without proper reduction
- **Solutions**: 
  1. Remove `$timeFilter` from alert queries, time filtering handled by `relativeTimeRange`:
     ```sql
     ✅ SELECT last("field_name") FROM "measurement"
     ❌ SELECT last("field_name") FROM "measurement" WHERE $timeFilter
     ```
  2. Use `classic_conditions` type for reliable alert evaluation:
     ```yaml
     model:
       type: classic_conditions  # ✅ Works reliably
       # type: threshold         # ❌ Can cause "condition must not be empty" errors
     ```
  3. For connectivity alerts, use count queries with proper conditions:
     ```sql
     ✅ SELECT count("connected") WHERE "connected" = true  # Returns single value
     ❌ SELECT last("connected")                          # May return time series
     ```
- **GitHub Issues**: Known problems documented in issues #77466 and #8195
- **Testing**: Use data source query editor to validate syntax before provisioning
- **Verification**: Check alert instances via `/api/alertmanager/grafana/api/v2/alerts` for error details

**`last()` Over a Long Window Defeats `for:`:**
- **Not the same failure as staleness/absence rules**: this trap is specific to `last()` (or `first()`/`mean()`) collapsing a long window to one point that `for:` can't tell apart from a fresh sample. A sliding `count()` doesn't have this problem — every evaluation re-counts the window from scratch, so `for:` genuinely filters transients there. See "Staleness / Absence Alerts" under Alert Patterns for the contrast.
- **Symptoms**: A rule with `for: 10m` pages on a single spurious sample anyway; once firing it stays firing long after the bad sample, and only recovers when the next good sample is published (or when the spike ages out of the query window)
- **Mechanism**: `SELECT last("value") ... WHERE time >= now() - 6h` means "the newest point in the last 6 hours", **not** "the value right now". With nothing newer published, every evaluation returns the same point. `for:` requires the condition to be *continuously true* for the given duration -- it does **not** require *fresh* data. So a spike that happens to be the last published value stays true across every evaluation in the pending window, `for:` elapses, and the rule fires. `for:` only suppresses an artefact that a corrective sample **overwrites inside the for-window**; it is not a general transient filter.
- **Recognising an affected rule** -- all three hold:
  1. The query collapses to a single point with `last()` (or `first()`/`mean()` over the whole range) over a window much longer than the source's publish interval
  2. `for:` is set, and its comment or PR description describes it as filtering transients
  3. The source can go quiet -- a sleeping vehicle, a docked battery device, a store-and-forward logger
- **Worked example** (`ioniq-tpms-*-temp-excess`, group `interval: 1m`, `for: 10m`, `SELECT last("value") ... - 6h`):
  ```
  12:00  car wakes, publishes tire_rr_temp_excess = 12.3 (TPMS refresh artefact)
  12:01  eval -> last() = 12.3 > 8  -> Pending
  12:02  car sleeps, nothing more is published
  12:03..12:10  eval -> last() = 12.3 (same point, still inside the 6h window) -> still Pending
  12:11  for: 10m has elapsed with the condition continuously true -> Alerting, pages
  18:00  the 12:00 point finally ages out of the 6h window -> NoData -> noDataState: OK -> clears
  ```
  Had a corrective frame arrived at 12:02, `last()` would have returned it and the rule would have resolved from Pending without paging. That is the only case `for:` covers. (Since #1746 these rules are evaluated every 5 min, still with `for: 10m`; the mechanism is the same.)
- **Practical test**: `for:` is a real transient filter only when the source reliably publishes **several** samples inside the for-window. If `for` is smaller than ~2x the publish interval, or the source can stop publishing entirely, treat `for:` as best-effort and say so in a comment on the rule.
- **Solutions**, in order of preference:
  1. **Shorten the query window** so `last()` cannot hold a stale point. Only safe when the source publishes reliably -- and check `noDataState` first: `NoData` will page on every quiet period, `OK` will *silently clear* a real alert instead of holding last known state.
  2. **Aggregate in InfluxQL, not in the reducer.** For a `gt` threshold use `min()`, for an `lt` threshold use `max()`, so a lone outlier cannot drive the rule:
     ```sql
     ✅ SELECT max("soh") FROM "ioniq" WHERE "group"='bms/2105' AND time >= now() - 24h
     ❌ SELECT last("soh") FROM "ioniq" WHERE "group"='bms/2105' AND time >= now() - 24h
     ```
     **Gotcha**: the `classic_conditions` `reducer` is applied to the *query result*, and `SELECT last(...)` has already collapsed that to a single point -- so changing `reducer: last` to `reducer: min`/`avg` does nothing. The aggregation has to happen in the query. The cost is detection latency: with `max()` over 24h a genuine step down is only reported once it dominates the whole window, so use this only for slow-moving signals.
  3. **Add an explicit freshness gate**: a second query `SELECT count("value") ... time >= now() - 20m` with a `gt 0` condition ANDed in, so the rule can only fire on recent data. This costs persistence -- the alert clears as soon as the source sleeps, which is often exactly what the long window was there to prevent.
  4. **Fix upstream and document it**: where the long window is deliberate (keeping an alert visible after a device sleeps), the transient filter belongs in the producer, not the alert rule. Keep `for:` as a cheap backstop, but comment on the rule that it is not a guarantee.
- **Still worth setting `for:`**: it reliably absorbs a one-off evaluation glitch and it genuinely filters transients on fast, always-on sources (e.g. `sunseeker-battery-*`, which publish every 2-5 min while awake). The failure is specific to the combination of a long `last()` window and a source that can go silent.
- **Reference**: issues #1417 (analysis) and #1419 (per-rule audit of the provisioned rules)

**"database is locked" Errors (ngalert scheduler):**
- **Symptoms**: Grafana logs show `database is locked` errors, alert rule evaluations silently missed
- **Cause**: SQLite (`grafana.db`) in default rollback-journal mode takes an exclusive whole-file lock per write, blocking the ngalert scheduler's concurrent reads
- **Fix**: Enable WAL mode via `[database] wal = true` in `config.ini` (see "Database Configuration" above), then restart/recreate the `grafana` container -- the setting is not hot-reloadable
- **If it recurs after WAL is enabled**: Confirm `GRAFANA_DATA_PATH` is a local filesystem, not a network mount (NFS/SMB) -- WAL relies on shared-memory locking that networked filesystems don't support correctly

**$timeFilter Variable Limitations:**
- **Grafana 9.5+ Alerting**: `$timeFilter` gets stripped or causes evaluation failures
- **Dashboard Context**: `$timeFilter` works normally in dashboard panels
- **Provisioned vs UI**: File-provisioned alerts more affected than UI-created alerts
- **Workaround**: Use alert's `relativeTimeRange` parameter instead of `WHERE $timeFilter`

### Monitoring Grafana Health

**Key Metrics:**
- Dashboard load times
- Query execution performance
- Alert evaluation success rate
- Data source connectivity status

**Log Locations:**
- Grafana server logs: `/var/log/grafana/grafana.log`
- Provisioning logs: Check Grafana systemd service output
- Alert manager logs: Available through Grafana UI