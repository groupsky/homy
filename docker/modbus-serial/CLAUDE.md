# CLAUDE.md - Modbus Serial Service

This file provides guidance specific to the modbus-serial service for Claude Code.

## Service Overview

The modbus-serial service reads data from Modbus RTU/TCP devices and writes directly to InfluxDB. Multiple instances handle different modbus buses and device types.

## Architecture

### Service Instances
Multiple modbus-serial services run for different buses:
- **Primary Bus**: Main electrical monitoring
- **Secondary Bus**: Boiler and secondary circuits
- **Solar Bus**: Solar heater controller (Microsyst SR-04)
- **Inverter Bus**: Solar PV inverter (TCP connection)

### Data Flow
```
Modbus Device → Serial/TCP → Device Driver → integrations: InfluxDB direct write,
                                             MQTT, MongoDB, daily NDJSON files
```

## InfluxDB Integration

### Data Storage
This service writes directly to InfluxDB (not through mqtt-influx). See **[InfluxDB Schema Documentation](../../docs/influxdb-schema.md)** for complete data structure.

**Key Measurements Written:**
- `raw` - Energy meter data from secondary bus (boiler consumption)
- `xymd1` - Temperature and control data from solar controller
- `inverter` - Solar PV production data

### **IMPORTANT: Schema Updates**
When modifying this service's InfluxDB writes:
1. **Update [InfluxDB Schema Documentation](../../docs/influxdb-schema.md)**
2. **Test with existing Grafana dashboards**
3. **Verify Home Assistant entity mappings**
4. **Consider data continuity for historical analysis**

## Device Integration

### Supported Device Types
- **DDS519MR**: Energy meter (secondary bus, boiler monitoring)
- **Microsyst SR-04**: Solar controller (temperature sensors, pump control)
- **Huawei SUN2000**: Solar inverter (PV production)
- Various energy meters (DDS024MR, EX9EM, SDM630, etc.)

### Device Drivers
Device-specific drivers in `devices/` directory:
- Transform raw Modbus data to structured format
- Handle device-specific register mapping
- Provide data validation and error handling

### Microsyst SR-04: clock writes only
The SR-04 driver can write only the clock (holding registers 1024..1027). It
takes `{"timer": {"ss", "mm", "hh", "dayWeek", "day", "month", "year"}}` on
`/modbus/monitoring/solar_heater/write`, in the same form as the reading
(dayWeek 0 is Sunday, year has two digits). All seven fields must be there. Any
other key, or a value out of range, is refused before anything reaches the bus;
keys that start with `_` (the metadata the automations add) are ignored.

The device has no function 16, so the driver makes four single-register writes
(function 06), seconds and minutes first. It reads 1027 first and keeps its
undocumented low byte. After a write the next poll reads the settings again, so
the readings show them before and after the write. The `sr04-sync-clock`
automation sends these writes (#1752).

### Aspar MOD-16RO relay boards: restore after a restart

The `dry-switches` relay boards (`relays00-15`, `relays16-31`) restart in a
mains dip and come back with their outputs in the power-up state (#2008). A
board with `options.restore` in its config gets these extra steps in
`devices/aspar-mod-16ro.js`; a board without it (for example `relays32-47` on
the `monitoring` bus) is read exactly as before.

```js
{
  name: 'relays00-15',
  address: 1,
  type: 'aspar-mod-16ro',
  options: {
    maxMsBetweenReports: 7 * 60 * 1000,
    restore: {
      restoreWithinMs: 15 * 60 * 1000, // board-wide values for each listed output
      defaultState: false,
      outputs: {
        out9: {},                    // the board-wide values
        out15: {defaultState: true}, // an override for one output
      },
    },
  },
}
```

- **Restart check:** about every 1 s the driver reads only the
  received-packets counter (input registers 0x20-0x21). It publishes nothing,
  unless the counter is lower than its last value: the board restarted (a
  counter overflow looks the same and then writes nothing). The full report
  stays at `maxMsBetweenReports`, and after each write.
- **A board that does not answer** is tried again after 1 s, then 2, 4, 8 ...
  up to 60 s (`relays00-15 does not answer (...), next try in N ms`). The
  driver logs these errors and does not throw them, so they do not make the
  reader reopen the port; the other devices on the bus keep their normal poll.
  Only a closed port (`PortNotOpenError`) is thrown. A write that works ends
  the wait, so the next poll reads the board at once.
- **Restore**, at the first good contact after a restart, per listed output:
  if the board was gone (last good contact before, to first good contact
  after) no longer than `restoreWithinMs`, its wanted value: the last command
  since the last full report, even one whose write failed while the board was
  down, else the last reported value.
  Otherwise `defaultState`; with no `defaultState` the output
  stays as the board came up. The driver reads register 0x33 and writes only
  the outputs that differ, one coil each, in the same hold of the bus. Then it
  publishes a full report at once. One log line per restart:
  `relays00-15 restarted (received packets 40020 -> 4), gone 4104 ms: wrote out9=true (last report), out13=false (last command)`.
- **Power-up state:** at the first full report after the reader starts, the
  driver compares register 0x0C (`defaultOutputState`) with each listed
  output's `defaultState` and writes only the `def*` coils that differ, with a
  log line each (`relays00-15 power-up state: def14 (out14) false -> true`).
  It writes none in normal running: the board keeps them in a memory that
  wears.
- An output that is not listed is never written (`relays00-15` out0-out7 and
  out12 have no feature in `config/automations/features.js`).

Tests: `devices/aspar-mod-16ro.test.js` (the driver on a fake board) and
`relay-restore.test.js` (the real `index.js` with the deployed config on a
fake bus and clock: restarts, a 5-minute outage, the bus load).

## Configuration

### Environment Variables
- **MODBUS_DEVICE**: Device path or TCP connection
- **CONFIG_FILE**: Device configuration file path
- **INFLUXDB_***: InfluxDB connection settings
- **MODBUS_CONSOLE**: what the `console` integration prints per reading: `off` (default, nothing), `line` (one JSON line) or `full` (the whole object, one field per line). Errors are logged in every mode. To debug one reader, add `MODBUS_CONSOLE=full` to that service's `environment` and recreate only it.
- **Bus-specific settings**: Varies by instance

### Device Configuration
Device configurations in `config/modbus-serial/`:
- Register mappings
- Data types and transformations
- Polling intervals
- Device addresses

## Development Guidelines

### Adding New Devices
1. Create device driver in `devices/` directory
2. Add configuration to appropriate config file
3. **Update [InfluxDB Schema Documentation](../../docs/influxdb-schema.md)**
4. Test with existing monitoring infrastructure

### Data Quality
- Implement proper error handling for device communications
- Validate data ranges and types before InfluxDB writes
- Handle device offline scenarios gracefully
- Log meaningful error messages for debugging

### Integration Testing
```bash
# Test device communication
node cli/test-device.js

# Verify InfluxDB writes
# Check docs/influxdb-schema.md for query examples

# Test configuration
npm test
```

## NDJSON Integration (raw readings)

The `ndjson` integration (`integrations/ndjson.js`) writes every reading, as one
JSON line, to a daily file:

    <RAW_DIR>/<stream>/YYYY-MM-DD.<service>.ndjson

It replaces the `mongodb` integration (MongoDB is being retired, #1622). Until
the cut-over both run, and they must hold the same readings. A host-side job
turns finished days into Parquet; the service never compresses or deletes a file.

Each config file sets it from three environment variables, all set per service
in `docker-compose.yml`:

- `RAW_DIR` — where `${RAW_DATA_PATH}` is mounted (`/data/raw`).
- `COLLECTION` — the stream, the same name as the Mongo collection.
- `SERVICE_NAME` — the compose service name. `monitoring` and `solar` both write
  the `monitoring` stream; the service name keeps them in separate files, so
  every file has exactly one writer.

A missing or unsafe value (a path, `..`) stops the service at startup. So does
a stream directory it cannot write: at startup the integration creates it and
checks that it is writable (`ensureWritable`). `${RAW_DATA_PATH}` must exist and
be owned by uid 1000, which the image runs as; if docker created it (owned by
root), the service exits with an error, where the restart loop and the deploy
gate show it, instead of running while no reading is written. Keep it a plain
subdirectory of `DATA_PATH` on the same ZFS dataset (see `docs/DEPLOYMENT.md`,
"Where state lives").

**The line.** The same fields as the Mongo document, **without `_id`**. index.js
hands the same object to every integration, and the `mongodb` integration's
`insertOne` adds `_id` to it, so `ndjson.js` drops `_id` explicitly, in whatever
order the integrations run, without changing the shared object. The day is the
**UTC** day of the reading's `_tz`. A reading taken just before midnight but
written just after goes to the previous day's file, so the host-side job must
leave a day alone for a short while after it ends. (Here the day is always the
UTC day of `_tz`, as #1622 says: `_tz` is stamped by this process. Only
`docker/mqtt-ndjson` narrows the rule, for `_tz` values a producer sent.)

Where the line and the Mongo document can differ, which matters when the
overlap compares contents and not just counts:

- JSON has no `NaN` or `Infinity`: a driver value like that is written as
  `null`, where MongoDB kept the number.
- A field set to `undefined` is left out of the line, where the MongoDB driver
  stores it as `null` (its default `ignoreUndefined: false`).

**How it writes** (`day-file-writer.js`):

- One file descriptor per day, opened with flag `'a'`; it moves to the next
  day's file at UTC midnight.
- `fs.writeSync` per line. Not `fs.createWriteStream`: a process that exits
  (a crash, a stop) drops the stream's queued writes. Not `fs.appendFile`:
  parallel calls can finish out of order.
- Opening a file whose last byte is not `\n` writes `\n` first. A process killed
  in the middle of a line leaves it cut short; without this, the next line would
  be glued onto it. The same repair runs after a failed write (a full disk).
- That repair only runs when a file is opened. A day whose last line was cut
  (a crash just before midnight, and the next reading on the new day) is never
  opened again, so **a finished day's file can end with one partial line
  without `\n`, and the host-side job must skip it** rather than fail on it.
- A failed write after startup is logged (`[ndjson] failed to write a reading
  ...`) and that reading is skipped; the other integrations and the bus reader
  carry on. The same error is logged once, not for every reading, and
  `[ndjson] writing to <stream> works again` marks the recovery.

`day-file-writer.js` is also used by `docker/mqtt-ndjson`. The services are
separate npm packages, so it cannot be shared by `require`: the file, its test
`day-file-writer.test.js` and `test-fixtures/day-file-writer-child.js` are
identical copies. Change them together: a `cmp` step in both
`test-modbus-serial.yml` and `test-mqtt-ndjson.yml` fails when they differ. The
test runs the writer in a real
child process and kills it with `SIGKILL` in the middle of a line, then
restarts it and checks that no line is glued to another.

## MQTT Integration

The `mqtt` integration (`integrations/mqtt.js`) publishes readings to
`publishTopic` and, when `subscribeTopic` is configured, subscribes each writable
device to its own `.../write` command topic. `docker-compose.yml` sets
`SUBSCRIBE_TOPIC` for five instances, but only the four whose config passes it
as `subscribeTopic` subscribe: `monitoring`, `monitoring2`, `dry-switches` and
`solar`. `inverter` does not; the SUN2000 driver has no `write`.

### Malformed Payload Handling

The `message` listener runs inside the MQTT client's stream: `handlePublish`
emits `message` from `writable._write`. An exception escaping it surfaces as an
unhandled `error` event on that stream and **kills the process** — which stops
the bus *reader* as well as the writer, so readings stop too. The service is
`restart: unless-stopped`, so a payload published with `retain` is redelivered on
reconnect and the service crash-loops. Issue #1526 was exactly that, a bare
`JSON.parse`.

A parse failure and a subscriber failure are two distinct faults and are handled
and logged separately, so a broken publisher and a broken device driver are
distinguishable in the log:

- **A payload that is not valid JSON is dropped, not fatal.** The listener logs
  ``[mqtt] failed to parse payload for topic <topic> "<preview>" <error>`` and
  returns without invoking the subscriber. Later messages on that topic, and on
  every other topic, are unaffected.
- **A failing subscriber is contained too.** The subscriber is `async` and is
  invoked without `await`, so it can fail either by throwing synchronously or by
  rejecting — and the Dockerfile's `NODE_OPTIONS="--unhandled-rejections=strict"`
  makes an unhandled rejection fatal as well. Both are caught and logged as
  ``[mqtt] error in subscriber for topic <topic> <error>``. The next message is
  still delivered.
- **The log carries a bounded preview.** `payload-preview.js` renders at most
  the first 100 characters and appends `... (N chars)` when it truncates, so a
  chatty broken publisher cannot flood the log. It is a copy of
  `docker/automations/lib/payload-preview.js` — the services are separate npm
  packages with separate `node_modules`, so it cannot be shared by `require`; the
  behaviour and its test suite are kept identical.

A device driver's `write` must still validate the *shape* of what it receives:
valid JSON is not necessarily the command the driver expects, and `null` is valid
JSON.

## Power Dip Guard (dry-switches)

The `dry-switches` input modules (`mbsl32di1`, `mbsl32di2`) restart in a mains
dip: first a reading with many inputs dropped, then `inputs: 0` for seconds
(#2007). The optional bus-level `powerDipGuard` config
(`config/modbus-serial/dry-switches.js`) makes `index.js` pass every read of
the listed devices, also failed ones and ones with no change, to
`power-dip-guard.js`:

- a change is held for one poll pass of all listed modules, and published
  only if no dip starts (0, or `minChangedBits` or more inputs changed);
- in a dip nothing is published for these modules; each ends when it reads
  its value from before again, or a non-zero value stable for `stableMs`;
- a dip event `{state, _tz, durationMs, readings}` goes to
  `/modbus/dry-switches/power-dip/reading` (not to the reader's own
  `influxdb` integration; mqtt-influx stores it as `power_dip`);
- a false dip (no module read 0) only delays: when it ends, the held changes
  are published late, in read order, each with its own `_tz`; in a real dip
  (a module read 0) they are dropped;
- held dip readings are only in the dip event, not in the raw archives;
- a listed module that never answers delays the other's changes by `stableMs`,
  and no change is held longer than `maxHoldMs` (10 s);
- log lines `power dip start ...`, `power dip end after <N> ms ...`, and
  `power dip still on ...` every 5 minutes.

Without `powerDipGuard` every reading is published at once, as before. The
full rules are in `docker/automations/docs/power-dip.md`. Tests:
`power-dip.test.js` runs `index.js` with the deployed config on a fake bus and
fake timers.

## Read Errors and Reconnect

`index.js` does not exit on read errors. It closes the port and opens it again,
inside the process (#1368):

- at once on `PortNotOpenError` (the TCP peer dropped the session);
- after 11 identical errors in a row from one device (`Too many errors,
  reconnecting`).

A relay board with restore config does not count here: its driver backs off on
its own (see the MOD-16RO section above).

It waits 5 s before the first try, doubles the wait after each failed try, up
to 60 s, and starts again at 5 s after the next good read. A bus that dies
while the service runs therefore shows as `Reconnecting in ...` lines and
missing readings, not as container restarts. Only the first connect, at
start-up, still exits on failure, and Docker restarts the service.

The SUN2000 inverter allows only one Modbus TCP session. Any other connection
to its port, even a plain port check, drops the service's session. Check the
inverter through the service logs and InfluxDB, never by connecting to it.

## Monitoring and Debugging

### Health Checks
Monitor service health through:
- Modbus communication status logs
- InfluxDB write success/failure rates
- Device-specific data validation errors

### Common Issues
1. **Serial port access**: Ensure proper permissions for device files
2. **Device timeouts**: Check bus configuration and wiring
3. **InfluxDB connection**: Verify credentials and network connectivity
4. **Data validation**: Check device driver register mappings

### Debugging
```bash
# View service logs
docker compose logs -f modbus-serial-secondary

# Test device connectivity
docker exec -it modbus-serial-secondary node cli/test-connection.js

# Verify InfluxDB data
# Use queries from docs/influxdb-schema.md
```

## Performance Considerations

### Polling Strategy
- Balance between data freshness and device load
- Use appropriate intervals for different data types
- Implement backoff strategies for communication failures

### InfluxDB Outage

A failed write is tried again for up to one hour, and up to 32000 points wait in memory meanwhile, as in `docker/mqtt-influx/tracked-write-api.js`. A stop while InfluxDB is away loses them. See `integrations/influxdb.js`.

### InfluxDB Performance
- Write data points efficiently
- Use appropriate data types (float vs int)
- Consider retention policies for high-frequency data
- Monitor database performance impact

## Integration Points

### Home Assistant
Many Home Assistant entities depend on modbus-serial data:
- Energy sensors (from `raw` measurement)
- Temperature sensors (from `xymd1` measurement)
- Control state monitoring

### Grafana Dashboards
Modbus data feeds into multiple Grafana dashboards:
- Energy monitoring
- Temperature trending
- System status overview

### Automation Services
Automation bots subscribe to topics that may correlate with modbus data:
- Boiler controller uses temperature data
- Energy monitoring for optimization decisions

## Best Practices

### Data Integrity
1. **Validate all sensor readings** before writing to InfluxDB
2. **Handle communication errors** gracefully without stopping service
3. **Log meaningful context** for debugging communication issues
4. **Test device drivers** thoroughly with actual hardware

### Configuration Management
1. **Version control all device configs** in git
2. **Document register mappings** clearly in config files
3. **Use environment variables** for deployment-specific settings
4. **Validate configurations** on service startup

### Schema Evolution
1. **Always update schema documentation** when changing data structure
2. **Test backward compatibility** with existing queries
3. **Plan migrations** for breaking changes
4. **Coordinate with downstream consumers** (Grafana, Home Assistant)

## Service-Specific Notes

### Bus Separation
Different modbus instances handle different device groups:
- **Secondary Bus**: Critical for boiler energy monitoring
- **Solar Bus**: Temperature sensors and pump control
- **Inverter Bus**: PV production (separate electrical network)

### Data Reliability
The modbus-serial service provides authoritative data for:
- ✅ Energy consumption measurements
- ✅ Temperature sensor readings
- ✅ Device control states
- ✅ Solar production data

This data is the source of truth for system monitoring and automation decisions.

## Stopping

On `SIGTERM` or `SIGINT`, `shutdown.js` stops the poll loop, calls `close()` on
every integration that has one (the InfluxDB integration sends its pending
points), and exits. The flush is cut off after 5 s, below the 10 s that
`docker stop` waits. Exit code 0 on a clean flush, 1 if a close failed or timed
out (#1971). The "Too many errors" path does not exit: it reconnects inside the
process (#1368), so the pending points stay in the batch and no flush is needed.
