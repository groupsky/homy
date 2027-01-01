# Modbus buses on ya-modbus

The old Modbus reader is `modbus-serial`: one service per RS-485 bus. It is
being replaced, one bus at a time, by the ya-modbus MQTT bridge
([`@ya-modbus/mqtt-bridge`](https://github.com/groupsky/ya-modbus)). A bus
moves only when ya-modbus gives the same or a higher rate and the same
completeness for every device on it (ya-modbus#600).

Buses on ya-modbus today:

| bus | port holder (bridge) | adapter | bridge config | since |
|---|---|---|---|---|
| `tetriary` | `tetriary-power` | `tetriary-adapter` | `config/ya-modbus/tetriary.json` | #1707 |
| `main` | `main-power` | `main-adapter` | `config/ya-modbus/main.json` | #1759 |
| `secondary` | `secondary-power` | `secondary-adapter` | `config/ya-modbus/secondary.json` | #1803 |
| `monitoring2` | `monitoring2` | `monitoring2-adapter` | `config/ya-modbus/monitoring2.json` | #1902 |

`solar` (the SR04 solar controller) moved on 2026-12-23 (#2111) and moved back
the same day (#1903). All values were right, but the SR04 lost one to three
requests of every poll. The likely cause: the driver sent them with no pause,
and the old reader waits 25 ms before each. From 0.3.10 on, the driver waits
25 ms too. The median gap was 2.08 s, with 1.28 s on the old reader. The bridge
config, the mapping and the write function stay in the repo for the next try. In that move the port holder keeps the name `solar`, and
`solar-adapter` keeps the topic `/modbus/monitoring/solar_heater/reading`, the
stream and collection `monitoring`, and the InfluxDB measurement `xymd1`.

## How a moved bus works

```
serial port ── bridge (port holder) ── ya-modbus/<device>/data ── adapter (<bus>-adapter) ──┬─ MQTT /modbus/<bus>/<device>/reading
                                                                                            ├─ NDJSON day file
                                                                                            └─ MongoDB collection (until #1622)
```

- **Bridge** (`docker/ya-modbus-bridge`): the bridge and its drivers, with
  pinned versions, on Node 22. Its config is a JSON file in
  `config/ya-modbus/`. It publishes `ya-modbus/<deviceId>/data` with
  `{deviceId, timestamp, data}`. The prefix `ya-modbus` cannot conflict with
  `/modbus`.
- **Adapter** (`docker/ya-modbus-adapter`): turns each data message back into
  the old reader's reading, so no consumer changes (Home Assistant, the
  automations, `mqtt-influx`, the raw archive). It reads the same bridge
  config file (mounted at `/etc/ya-modbus/config.json`) for the devices,
  their addresses and drivers. It writes InfluxDB only when its
  `INFLUXDB_*` variables are set, the same points as the old reader's
  `influxdb` integration. `secondary-adapter` (measurement `raw`, tag
  `bus=secondary`) and `monitoring2-adapter` (measurement and tag
  `monitoring2`) have them.
  The InfluxDB client keeps the points in memory for up to 60 s. So on
  `SIGTERM`, and when the broker connection is lost, the adapter first sends
  the waiting points and then exits (`shutdown.js`, #2114). It waits at most
  5 s, below the 10 s that `docker stop` waits. Until the exit it still
  handles readings and commands. The exit code is 0 after `SIGTERM`, and 1
  after a lost connection or when not all points were sent. Without
  `INFLUXDB_*` it exits at once.
  While InfluxDB is away, a failed write is tried again for up to one hour and
  up to 32000 points wait in memory (`influxdb.js`), so a restart of InfluxDB
  loses none. A stop of the adapter in that time does lose them.

### Commands

The old reader took commands on `/modbus/<bus>/<device>/write`. The adapter
takes them, so no sender changes:

```
/modbus/<bus>/<device>/write ── adapter ── ya-modbus/<device>/set ── bridge ── device
```

- A device takes commands only with `"allowWrites": true` in the bridge
  config. The adapter then needs `SUBSCRIBE_TOPIC` (the old reader's value)
  and `docker/ya-modbus-adapter/writes/<type>.js`, which checks the old
  message and returns the data points to write. It does not start without
  them.
- The adapter subscribes to the full topic of each such device, never to a
  wildcard: `solar` and `monitoring` share `/modbus/monitoring/`.
- A retained command is ignored, as in the old reader (#1708).
- A refused message is logged by the adapter; a write that fails on the device
  is logged by the bridge (`Write to device ... failed`) and published on
  `ya-modbus/<device>/set/result`.
- After a write the bridge reads the device at once. The old reader did too.
  But the bridge reads `static` data points (settings) only once, at its
  start: a setting changed on the front panel of the SR04 or the TF3 shows after
  a restart of the bridge. The old reader also read them once, and again only
  after a clock write (SR04) or a write to one of the settings (TF3).

| device | senders | what can be written |
|---|---|---|
| `heatpump-ctrl` (TF3) | the `virtual-thermostat` automation (`livingRoomThermostat`) | the water target only (`targetTemp`), 20 to 40 °C |
| `solar_heater` (SR04; not on ya-modbus today) | the `sr04-sync-clock` automation | the clock only (`timer`) |

The reading of the adapter is the old reading with three differences:

- No `_ms` (the read time): the adapter does not pass it on. The bridge
  publishes it as `readMs`. Nothing that reads these buses uses it.
- `_tz` is the bridge's `timestamp`, the end of the read. The old `_tz` was
  the middle of the read, so the new one is about half a read later: about
  0.2 s on `tetriary`, about 0.4 s on `main`. The gaps between readings do
  not change.
- When the bridge cannot read the `static` data points after its start, it
  publishes the readings without them until it can. The old reader published
  nothing then. For the TF3 these are `pg1`, `pg2`, `pg3` and `mode`: without
  `mode` the `virtual-thermostat` bot does not write.

The NDJSON file name has the adapter's service name:
`<RAW_DATA_PATH>/<stream>/<day>.<bus>-adapter.ndjson`. The stream and the
Mongo collection stay the same.

**Why the bridge keeps the old service name.** Two readers on one serial port
corrupt each other's reads. The service that holds the port keeps its
name (`<bus>-power`, or `solar` and `monitoring2`), whether it runs the old reader or the bridge. So every change
of it replaces the container, and only one of them can run:

- a deploy that fails and rolls back puts the old reader back in the same
  container;
- the move back does the same.

The adapter is the new service. A deploy does not remove a service that is no
longer in `docker-compose.yml` (`docs/DEPLOYMENT.md`), so after a rollback or
the move back the adapter keeps running. That is harmless: without the bridge
it gets no messages and writes nothing. Remove it by hand when convenient
(see below).

One case needs a hand: when the **adapter itself** fails the deploy's health
gate, the rollback cannot recreate it (the old compose file does not have
it). The deploy then reports "Rollback failed" and blocks further deploys.
The port is still safe: `<bus>-power` is already back on the old reader. To
recover, remove the adapter (`docker rm -f homy-<bus>-adapter-1`), check the
stack, and remove the deploy block file named in the message.

`scripts/compose-serial-ports.test.mjs` checks that every serial port has
one reader, and which reader each moved bus has.

## Move a bus to ya-modbus

All in one PR:

1. `config/ya-modbus/<bus>.json`: the devices of the bus, with the port,
   serial settings and addresses from `config/modbus-serial/<bus>.config.js`.
   Use `"polling": {"interval": 1000, "mode": "continuous"}` on a bus with
   several devices. With one device, `continuous` reads it without a pause, so
   use `interval`. `solar.json` has 900 ms: the old reader gave a reading every
   1.28 s. Its `timeout` is 400 ms (a reply takes under 0.1 s), because the SR04
   misses a request a few times a day, and each miss makes the gap longer by up
   to 0.9 s. See "Choose the timeout" below.
   If that old config has an `influxdb` integration, the adapter does not
   write those points. Check first that nothing reads them. For `main`
   nothing did, so its `raw` points with `bus=primary` ended at the move
   (#1759). On `secondary` the boiler dashboard and an alert read them, so
   `secondary-adapter` has the old service's `INFLUXDB_*` variables and
   secrets and writes them (#1803).
2. A mapping for each new driver in `docker/ya-modbus-adapter/mappings/<type>.js`
   (old field → ya-modbus data point id), and a test with a real old reading.
   A device that takes commands also needs `writes/<type>.js`, with a test for
   each sender (see "Commands").
   `<type>` is the driver package name without `@ya-modbus/driver-`.
3. Add the driver package to `docker/ya-modbus-bridge/package.json`.
4. In `docker-compose.yml`, change `<bus>-power` to the bridge, as
   `tetriary-power` is, and add `<bus>-adapter` with the old service's `TOPIC`,
   `COLLECTION` and Mongo settings, and `SUBSCRIBE_TOPIC` when a device takes
   commands.
5. In `scripts/compose-serial-ports.test.mjs`, expect the bridge on the
   bus's port.

Keep `config/modbus-serial/<bus>.config.js` and its `.env` variable: the move
back needs them.

### `monitoring2`

- **The TF3 heat pump controller** (`heatpump-ctrl`) is read on every turn, but
  published only when a value changes, and at least every 5 minutes
  (`publish`), as the old reader did.
- **`interDeviceDelay` is 50 ms**, the `msDelayBetweenDevices` of the old
  reader. The default of 150 ms would add 0.2 s to every round.
- `stab-em` has a `meter-gap` alert: a stop of more than 90 s fires it.

## Choose the timeout

`connection.timeout` is how long the bridge waits for one answer. The default
is 1000 ms. After a miss the bridge waits 100 ms and asks again. The next
request to the same device then waits one more timeout, so that a late answer
is not taken for the next one (ya-modbus#883, from `mqtt-bridge` 0.37.10 on).
So one miss makes the gap longer by up to about `2 × timeout + 100 ms`. It is
less when the second wait overlaps with other work, for example on a miss of the
last request of a poll.

- **Not too short.** It must be longer than the slowest answer, with room to
  spare. An answer counts from the start of the request to the last byte of the
  reply. The time on the wire is
  `(13 + 2 × registers) × bits per byte / baud rate`, with 10 bits per byte
  without parity and 11 with parity. Add the time the device needs before it
  answers.
- **Not too long.** The normal gap plus `2 × timeout + 100 ms` must stay under
  the gap limit of the bus.
- The poll `interval` does not have to change: the next poll is planned only
  after the read has ended, with its waits.

| bus | timeout | longest read | normal gap | longest gap after one miss | limit |
|---|---|---|---|---|---|
| `main` | 500 ms | 80 registers, 0.18 s on the wire | 0.75 s | about 1.85 s | 2 s |
| `tetriary` | 500 ms | 56 registers, 0.14 s on the wire | 0.45 s | about 1.55 s | 2 s |
| `secondary` | 1000 ms (default) | 20 registers, 0.06 s on the wire | 5.2 s | about 7.3 s | 15 s |
| `monitoring2` | 500 ms | 60 registers, 0.15 s on the wire | 0.7 s | about 1.8 s | 2 s |

With 500 ms, one miss costs `main` and `tetriary` 1.1 s, the same as with
1000 ms before `mqtt-bridge` 0.37.10. The measured polls say that this is long
enough, but the time of a single answer was not measured. A normal `tetriary`
poll of 3 requests takes 0.45 s in all. A normal `main` poll of 6 requests takes
0.75 s, of which 0.3 s is wire time of the 5 shorter ones. That leaves at most
0.45 s for its longest answer, and more likely it takes about 0.25 s. An answer
that is a little later than the timeout costs a retry. One that is later than
the extra wait too can still give a wrong value.

## Move a bus back to the old reader

For `monitoring2` the port holder is `monitoring2`, not `monitoring2-power`:
read `monitoring2` where these steps say `<bus>-power`.

1. In `docker-compose.yml`, put back the `<bus>-power` block of the old
   reader. It is the block before the move (`tetriary`: PR #1716, `main`:
   PR #1761, `secondary`: PR #1804, `monitoring2`: PR #2175):

   ```bash
   git log --oneline -1 --grep='(#1716)'      # the move (PR #1716; #1761 for main)
   git show <that commit>^:docker-compose.yml  # copy <bus>-power from here
   ```

   Remove the `<bus>-adapter` service. For `main`, the old block also brings
   back the InfluxDB variables and secrets, so `raw` with `bus=primary` is
   written again.
2. In `scripts/compose-serial-ports.test.mjs`, expect `modbus-serial` on the
   bus's port.
3. Merge and deploy. The deploy replaces `<bus>-power`: the bridge stops and
   the old reader starts.
4. Remove the adapter container. Do not use `--remove-orphans`: it also
   removes the containers of other compose files in the same directory.

   ```bash
   docker rm -f homy-<bus>-adapter-1
   ```

The old reader writes its own file again (`<day>.<bus>-power.ndjson`).

## Checks after a move

Within 10 minutes after the deploy (replace `tetriary` and `heat_pump` for
another bus):

```bash
# MQTT: new readings, with the old fields
docker compose exec broker mosquitto_sub -t /modbus/tetriary/heat_pump/reading -C 3 -v
# The adapter and the bridge log no errors
docker compose logs --since 10m tetriary-power tetriary-adapter
# NDJSON: new lines in the adapter's file
docker compose exec tetriary-adapter sh -c 'tail -n 2 /data/raw/tetriary/$(date -u +%F).tetriary-adapter.ndjson'
```

Also check the new points in InfluxDB (`mqtt-influx` writes them from MQTT),
the Home Assistant sensors of the bus, and new documents in the Mongo
collection. For a bus with commands, the adapter's first log line lists the
`/write` topics.

These checks matter: the deploy's health gate does not see a dead port. When
the bridge cannot open its port, it keeps running and retries, so the gate
passes. (The old reader crashed instead, which failed the gate.)

**`ndjson-overlap` on the day of a move.** The check reads only the files of
the writers in `docker-compose.yml`. On the day of a move (or a move back) it
does not read the other reader's file, so that reader's records of the day
show as "only in Mongo". Leave that day out, or compare it by hand.

## MongoDB

The adapter writes Mongo only while `MONGODB_URL` is set. At the #1622
cut-over, remove the `MONGODB_*` variables and the `mongo` secrets and
`depends_on` from the adapter services.
