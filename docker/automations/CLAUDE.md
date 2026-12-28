# CLAUDE.md - Automations Service

This file provides guidance specific to the automations service for Claude Code.

## Quick Commands from Main Directory

### Testing
```bash
# Run tests for the automations service
cd docker/automations
npm test

# Run individual test files
npx jest bots/irrigation.test.js
```

### Automation Development
```bash
# Test automation configurations
cd docker/automations
node index.js  # Uses CONFIG env var or ./config file
```

## Service Overview

The automations service is the core automation engine that processes MQTT messages and executes intelligent home automation logic. It consists of configurable "bots" that implement various automation patterns.

## Development Workflow

### Local Testing
```bash
# Run tests
npm test

# Run specific test files
npx jest bots/bath-lights.test.js

# Test with coverage
npm run test:coverage

# Run with watch mode during development
npx jest --watch
```

### Configuration Testing
```bash
# Test automation configuration without running full system
node index.js

# Test with specific config file
CONFIG=/path/to/test-config.js node index.js
```

## Bot Development Patterns

### Bot Structure
Each bot follows this standard pattern:
```javascript
module.exports = (name, config) => ({
    persistedCache: {
        version: 2,
        default: {
            count: 0,
            items: [],
            settings: { timeout: 5000 }
        },
        migrate: ({ version, defaultState, state }) => {
            // Migration logic when version or default changes
            if (!state.items) state.items = []
            if (!state.settings) state.settings = defaultState.settings
            return state
        }
    },

    start: async ({ mqtt, persistedCache }) => {
        // persistedCache is automatically created and migrated
        // Subscribe to MQTT topics
        mqtt.subscribe(config.inputTopic, (payload) => {
            // Direct property updates - automatic persistence
            persistedCache.someProperty = newValue
            persistedCache.arrayProperty[index] = newArrayValue

            // Process input and trigger outputs
            mqtt.publish(config.outputTopic, result)
        })
    }
})
```

Two optional hooks for the control topic `homy/automation/{name}/control` (the "Автоматизация" switch):

- `onDisable({ mqtt, persistedCache })`: runs once when the bot is switched off. `index.js` waits for it before it
  blocks the bot's publishes, so the bot can stop what it started. An error in it does not stop the disable.
- `restartOnEnable: true`: switching the bot off removes its subscriptions, and switching it on calls `start` again
  with the retained values. `onDisable` must clear the timers of the old start. A bot that is off when the process
  starts is started only when it is switched on.

`boiler-controller` uses both.

### Architecture Integration

The core automation logic is built around:

- **Bots**: Individual automation units defined in configuration files
- **Features**: Abstracted device states (lights, switches, sensors)
- **Functions**: Reusable transformation utilities in `funcs/`
- **Resolver**: Dynamic module loading system (`lib/resolve.js`)

Key patterns:
- Bots are configured declaratively and loaded dynamically
- MQTT topics follow structured patterns like `/modbus/{bus}/{device}/{action}`
- Feature states are managed through `homy/features/{type}/{name}/{action}` topics
- Time-based automations use cron expressions and solar calculations

### Configuration Structure

- `config/automations/config.js`: Main automation bot configurations
- `config/automations/features.js`: Feature definitions and mappings
- `config/automations/ha_discovery.js`: Home Assistant integration setup

### Common Bot Types

#### `feature-toggle-on-feature-change` - Input/output mapping
- **Purpose**: Direct mapping of input changes to output toggles with debouncing
- **Use Cases**: Light switches, relay controls, button mappings
- **State**: No persistent state - stateless operation

#### `bath-lights` - Occupancy-based lighting
- **Purpose**: Bathroom lighting automation with timeout logic
- **Features**: Door/lock sensors, toggle switches, multiple timeout scenarios
- **State**: The deadlines of the four off timers (closed, opened, toggled, unlocked)
  are in the persistent cache. After a restart the bot waits for the first live light
  status. If the light is off, it drops the deadlines and sends nothing. If it is on,
  each timer runs again for its remaining time; timers whose deadline passed during the
  downtime turn the light off once. A pending toggled timer still has priority. The
  door, lock and toggle states and the command-verification retry state are in memory
  only (#1557). The first door, lock and toggle report after a start only sets the
  state: it sends no command and starts no timer. If the door is locked, it also drops
  the saved deadlines (#2089)
- **Configuration**:
  ```javascript
  {
    type: 'bath-lights',
    door: {statusTopic: 'homy/features/open/bath1_door_open/status'},
    lock: {statusTopic: 'homy/features/lock/bath1_door_lock/status'},
    light: {
      commandTopic: 'homy/features/light/bath1_ceiling_light/set',
      statusTopic: 'homy/features/light/bath1_ceiling_light/status'
    },
    toggle: {type: 'button', statusTopic: 'homy/features/button/bath1_switch_left/status'},
    timeouts: {closed: 120000, opened: 720000, toggled: 1500000, unlocked: 180000},
  }
  ```

#### `door-alarm` - Escalating door left open alerts
- **Purpose**: Escalating alarms when doors are left open too long
- **Features**: Configurable escalation steps, volume control, timer restoration after restart
- **State**: Uses persistent cache for timer restoration and alarm tracking
- **Use Cases**: Entry doors, security areas, garage doors
- **Documentation**: See `bots/door-alarm.md` for complete configuration guide
- **Configuration**:
  ```javascript
  {
    type: 'door-alarm',
    doorSensor: {statusTopic: 'homy/features/open/front_main_door_open/status'},
    alarmDevice: {stateTopic: 'z2m/house1/floor1-alarm', commandTopic: 'z2m/house1/floor1-alarm/set'},
    escalationSteps: [
      { delayMs: 60000, durationSec: 10, volume: 'low' },
      { delayMs: 120000, durationSec: 20, volume: 'medium' },
      { delayMs: 180000, durationSec: 60, volume: 'high' }
    ],
    melody: 8,
    verbose: false
  }
  ```
- **Shared siren**: on a door close it stops the siren only while its own last sound still plays, so it does not silence a `safety-siren` alert (#1770). Both bots sound the siren through `lib/siren.js`: one key per message, `alarm` last and alone, and a safety sound goes first (#2100)

#### `safety-siren` - Life-safety alerts on the hall siren
- **Purpose**: Sounds the hall siren when a safety value stays above its limit for the confirm time with fresh readings; never for missing, stale or bad data. Rows can be day-only
- **Stop**: a hall wall button (only during a sound or the pause after it, so the lights keep working and a quiet alert at night or during the mute is never stopped by a light press), the HA button `safety_siren_stop`, the alert clearing, or the HA switch `safety_siren_mute` (it turns itself off)
- **Alive check**: one Telegram message when the siren's zigbee2mqtt `last_seen` is older than 3 h
- **Documentation**: See `docs/safety-siren.md` (#1770)

#### `irrigation` - Scheduled watering systems
- **Purpose**: Cron-based irrigation with safety timeouts
- **Features**: Schedule expressions, safety shutoffs, weather integration
- **System Reference**: See `docs/water_system_spec.md` for complete irrigation circuit specifications

#### `bac002-*` - HVAC thermostat control
- **Purpose**: BACnet thermostat synchronization and control
- **Features**: Clock sync, power management based on door/window states
- **State**: Uses persistent cache for switch state tracking
- **Old input**: `bac002-toggle-power` switches only while every contact reported within `maxInputAgeMs` (10 min default) since the start, so a stopped reader cannot keep a room off. When the contact data goes old, and again when it is back, the bots post one shared Telegram message through `telegram-bridge` that lists the rooms (reports within 60 s are joined; `lib/input-age.js`, `lib/group-alerts.js`, `lib/telegram-alert.js`, #1743)
- **Open delay**: when the mains dips, the contact modules read every contact open for about 10 s. So `bac002-toggle-power` switches a room off only when a contact has been open without a break for `openDelayMs` (30 s default): from the `_tz` of its first open reading to the `_tz` of a thermostat reading (now when missing). A closed reading starts the count again. A real open window now turns its room off about 30 s later than before. Switching back on when every contact is closed is still immediate. The open times are kept in memory only, so after a restart the count starts at the first open reading (#1797)
- **Restart**: a BAC002 that restarts loads the values last set on its panel and loses the ones written over Modbus. `bac002-restore-state` keeps each room's wanted power, mode, fan and set point from normal readings, and stores power only while every contact is fresh and closed. After a contact was open, or after the bot starts, "off" is stored only once a reading with closed contacts said "on", or after 8 min of closed contacts (`offSettleMs`) and 2 min without an "on" write (`onQuietMs`), when `bac002-toggle-power` has given up, so a lost "on" does not leave the room off (#2121). When a restart shows (no reading for 15 s to 2 min, or the unit's clock at Monday 00:xx or on a wrong week day), it waits 30 s for the unit to reload, then writes back only the values that differ, and once more the ones that still show the loaded value 30 s later. A longer silence is not taken as a restart, because the reader or the bot may have been down while a person used the panel. It does not write when the stored state is missing or older than 24 h, writes no power that was not stored for 24 h, and it writes power only while every contact is fresh and closed. Power that it may not write because a contact is open or has no fresh data waits, also over a restart of the service, and is written at the second reading with every contact closed, or up to 30 s later when a write-back still checks its other values (`heldPower` in the saved state, #2169). A wanted "off" waits until `bac002-toggle-power` has given up its tries, because that bot switches the room on after the close when the unit had loaded "on". The wait ends when the stored power is older than 24 h or the bot is switched off. A person's switch counts as the wanted power at once, also while a contact is open: a power write without `_bot`, or a change in the readings that no bot's write and no restart explains. One shared Telegram message lists what was put back. `config.js` adds one per `bac002-toggle-power` bot, with the same contacts (#1796)

#### `sr04-sync-clock` - Solar controller clock
- **Purpose**: `syncSolarHeaterClock` keeps the clock of the SR-04 solar controller on local time (`timeZone`, default `Europe/Sofia`), summer and winter time included (#1752)
- **Writes**: when the clock in a reading is more than `maxDriftSeconds` (30) off the local time of its `_tz`, or its week day does not match its date, it sends `{timer: {ss, mm, hh, dayWeek, day, month, year}}` with the local time now to `<topic>/write`. Only while the local seconds are from 5 to 50, away from a full minute, so the clock cannot reach the next minute between the driver's four register writes, and at most once in `minWriteIntervalMs` (15 min). The driver writes only the clock registers
- **State**: in memory only (the time of the last write)

#### `virtual-thermostat` - Room thermostat for the heat pump
- **Purpose**: `livingRoomThermostat` (#1753) sets the heat-pump controller's water target (`targetTemp`) from the living-room temperature, the set point from the Home Assistant "Living room" climate entity, and the outdoor temperature. The controller keeps its own start/stop band and compressor times
- **Rule**: water = (set point − 11.5 − 0.12 × outdoor) / 0.36 + 2 × (set point − room), rounded to 0.5 and kept within 22..32 °C. All numbers are in `config.js`
- **Outdoor**: the mean of the `homy/weather/current` values (internet data) of the last 24 h, because the model is a fit on daily means; the hourly value made the target follow the day and night swing. A value counts only when it is up to 1 h old on arrival, and once per `time` (the retained message comes again after a reconnect). When the newest value is over 12 h old: the mean of the month (the rules in `docker/weather/CLAUDE.md`)
- **Writes**: one check every 10 min. It writes only when the room and controller data are fresh and the controller is heating, the target moves by 1 °C or more, and the last write was 6 h ago. After a set point change, the first check that can write may write sooner
- **Old input**: room data older than 150 min (the sensor reports on change and at least once an hour, gaps of 115 min were seen), or controller data older than 15 min: no writes, the controller keeps its last target. Room data: one log line and one Telegram message, and one each when it is back
- **Target not written by the bot**: a controller reading whose target differs from the last one the bot wrote (or, before its first write, the first one it saw): one log line and one Telegram message for each change. Readings made within 15 min after the bot's own write are not checked, as they may still show the old target. A write that did not reach the controller shows the same way. No hold: the bot keeps its normal schedule
- **State**: set point (default 21.5, 16..26), time of the last write, the last known controller target and the outdoor values of the last 24 h, in the persistent cache. Status shows the outdoor value used as `outdoorTemp`, `outdoorSource` (`24 h mean` or `monthly average`) and `outdoorSampleCount`. Status (retained) on `homy/thermostat/living_room/status`; set point from `homy/thermostat/living_room/set` as `{"setPoint": 22}`. Not under `homy/automation/+/status`, where automation-events-processor expects boiler-controller events

#### `thermostat-season-guard` - Warns about a wrong thermostat mode or set point
- **Purpose**: `thermostatSeasonGuard` (#1739) sends Telegram messages when a room thermostat looks wrong for the season. It never writes to a thermostat. Details: [docs/thermostat-season-guard.md](docs/thermostat-season-guard.md)
- **Checks**: cooling valve open for over 3 h in October to April; set point under 15 °C in cooling mode; cooling mode after a cold night (needs `homy/weather/current`, skipped when the data is missing or old)
- **Exceptions**: `THERMOSTAT_GUARD_SKIP` in the real `.env` (`room:check` pairs); never committed
- **State**: the sent messages (one for each room, check and local day), the valve open times and the outdoor values of the last 36 h, in the persistent cache

#### `away-mode` - One switch sets the house back for a trip
- **Purpose**: `awayMode` (#1756): the HA switch `away_mode` and the text `away_return_date` set the heating rooms and the living room 3 K lower and put the boiler in `vacation_until`. The rooms go back 3 days before the return date, the boiler ends 6 hours before it, the switch turns itself off at the return. Details: [docs/away-mode.md](docs/away-mode.md)
- **Never**: changes a thermostat mode, or touches irrigation
- **State**: away flag, return date, saved values, boiler mode set, unconfirmed writes, in the persistent cache

#### `leaving-home-check` - What is still on when the car leaves
- **Purpose**: `leavingHomeCheck` (#1955): when the car leaves home on a workday morning (Monday to Friday, 05:00–10:00 local), one Telegram message lists lights on, oven or stove on, and open outside doors and windows. Nothing is sent when all is off and closed. Details: [docs/leaving-home-check.md](docs/leaving-home-check.md)
- **Inputs**: `homy/ioniq/home` (retained home place from ev-journal), `ioniq/parsed/gps`, light and contact feature status, oven and stove power meters
- **State**: `home` or `away`, in the persistent cache; the last values in memory (retained topics fill them at start)

#### `ioniq-notices` - ev-journal's car notices to Telegram
- **Purpose**: `ioniqNotices` (#1954): each message on `homy/ioniq/notice` (QoS 1, payload `{id, kind, time, text}`) is sent to Telegram as source `ioniq-notices`. ev-journal decides when to send one (for example the evening plug check). Quiet hours are telegram-bridge's: these are not safety messages.
- **State**: the last 200 sent ids are in the persistent cache, so a redelivered or repeated id is not sent again, also after a restart. A message without `id` or `text` is dropped with one log line.

#### `solar-emitter` - Night lights from sunset to sunrise
- **Dark sky switch** (#1751): the night light bots `nightExternalLights` and `nightExternalLightsZ2M` (`solar-emitter`) can be held off for one night by the HA switch `dark_sky_tonight`. Details: [docs/dark-sky-switch.md](docs/dark-sky-switch.md)

#### `feature-toggle-on-feature-change` - Wall-switch toggles
- **Power dips** (#1956): an input module reading that drops several inputs to zero at once is dropped, and a toggle computes from the last command until a status comes. Details: [docs/power-dip.md](docs/power-dip.md)

#### `stateful-counter` - Example with persistent cache and migration
- **Purpose**: Demonstrates persistent cache patterns with versioning
- **Features**: Incrementing counter with history tracking and reset functionality
- **State**: Complete example of persistent cache with migration
- **Example**:
  ```javascript
  module.exports = (name, config) => ({
    persistedCache: {
      version: 2,
      default: {
        count: 0,
        lastReset: new Date().toISOString(),
        totalIncrements: 0,
        history: []
      },
      migrate: ({ version, defaultState, state }) => {
        // Migration: add history array for v2
        if (!state.history) state.history = []
        return state
      }
    },

    start: async ({ mqtt, persistedCache }) => {
      mqtt.subscribe(config.incrementTopic, (message) => {
        const increment = message.increment || 1
        persistedCache.count += increment
        persistedCache.totalIncrements += 1

        // Add to history
        persistedCache.history.push({
          timestamp: new Date().toISOString(),
          increment,
          newCount: persistedCache.count
        })

        // Keep only last 10 entries
        if (persistedCache.history.length > 10) {
          persistedCache.history = persistedCache.history.slice(-10)
        }
      })
    }
  })
  ```

## Testing Guidelines

### Test Structure
- Use Jest testing framework with fake timers for timeout testing
- Create comprehensive test coverage for all bot scenarios

### Mock MQTT Infrastructure
```javascript
const mqttSubscriptions = {}
const publish = (topic, payload) => {
    if (mqttSubscriptions[topic]) {
        mqttSubscriptions[topic](payload)
    }
}
const subscribe = (topic, callback) => {
    mqttSubscriptions[topic] = callback
}
```

### Critical Test Scenarios
- **State transitions**: Test all input combinations and expected outputs
- **Timeout behavior**: Verify timeout logic with jest.advanceTimersByTime()
- **Edge cases**: Null payloads, rapid state changes, concurrent commands
- **Backward compatibility**: Ensure existing configurations continue working

## Integration Patterns

### MQTT Topic Conventions
- **Input topics**: Listen to feature status topics and modbus readings
- **Output topics**: Publish to feature command topics and automation events
- **Monitoring topics**: Publish failure events to `homy/automation/{name}/command_failed`
- **Water System Topics**: See `docs/water_system_spec.md` for complete MQTT topic mappings for pumps, sensors, and controls

### MQTT Publishing
- **Important**: The `mqtt.publish()` function expects JavaScript objects, not JSON strings
- The framework automatically adds metadata (`_bot`, `_tz`) and converts to JSON, except on zigbee2mqtt set topics (`z2m/<instance>/<device>/set...`): zigbee2mqtt logs a warning for each unknown key (#1713)
- **Correct**: `mqtt.publish(topic, { state: true, reason: 'heating' })`
- **Incorrect**: `mqtt.publish(topic, JSON.stringify({ state: true, reason: 'heating' }))`

### MQTT Subscription
- **Important**: The `mqtt.subscribe()` callback receives parsed JavaScript objects, not JSON strings
- The framework automatically parses incoming JSON payloads with `contentProcessors.json.read()`
- **Correct**: `mqtt.subscribe(topic, (payload) => { const value = payload.state })`
- **Incorrect**: `mqtt.subscribe(topic, (payload) => { const data = JSON.parse(payload) })`
- Several bots can share a topic; only the first one subscribes at the broker. When the broker has sent a retained message on the topic, a bot that joins later gets the latest value once, just after `subscribe` is called. So set up the state that the callback uses before you subscribe
- A topic with no retained message is never replayed, so a later bot does not get an old command

### Malformed Payload Handling

The single `message` handler in `index.js` dispatches every subscribed topic,
and it runs inside the MQTT client's stream: `handlePublish` emits `message`
from `writable._write`. An exception escaping the handler therefore surfaces as
an unhandled `error` event on that stream and **kills the process** — verified
against `mqtt@5.15.1` by throwing from a `message` listener, which exits node
with code 1 and this trace:

```
Error: boom from message handler
    at MqttClient.emit (node:events)
    at handlePublish (mqtt/build/lib/handlers/publish.js)
    at writable._write (mqtt/build/lib/client.js)
Emitted 'error' event on Writable instance
```

The service has `restart: unless-stopped`, so it comes back — and if the
malformed payload was published with `retain`, the broker redelivers it on
reconnect and the service crash-loops. Issue #1224 was exactly that, a bare
`JSON.parse`; its write-up understated the impact as "continues running but
silently fails".

What the framework guarantees, and what a bot can rely on:

- **A payload that is not valid JSON is dropped, not fatal.** The handler logs
  `Failed to parse payload for topic <topic> "<preview>" <error>` and returns.
  Later messages on that topic, and on every other topic, are unaffected.
- **The log carries a bounded preview.** `lib/payload-preview.js` renders at
  most the first 100 characters and appends `... (N chars)` when it truncates,
  so a chatty broken publisher cannot flood the log.
- **A throwing subscriber is also contained.** Each subscription is invoked in
  its own `try`/`catch`; one bot throwing does not stop the others from seeing
  the message.
- **`contentProcessors.json` still throws, with context.** `read()` raises
  ``Invalid JSON payload "<preview>": <reason>`` and `write()` raises
  `Payload cannot be serialized to JSON: <reason>` (circular structures,
  `BigInt`). Serialization is a programming error, so it is not swallowed — but
  the message names the payload rather than leaving a bare `SyntaxError`. The
  original error is kept as `err.cause`, so a caller that already logs its own
  preview (as the message handler does) can report the reason without printing
  the payload twice.

A bot must still validate the *shape* of what it receives: valid JSON is not
necessarily the object the bot expects, and `null` is valid JSON.
For a button payload, accept only an object: `payload !== null && typeof payload === 'object' && !Array.isArray(payload)` (`isObjectPayload` in `config/automations/config.js`).

### Feature Integration
- Use the features service for device abstraction
- Subscribe to `homy/features/{type}/{name}/status` for device states
- Publish to `homy/features/{type}/{name}/set` for device commands

### Configuration Management
- Configuration files are mounted from `config/automations/`
- Use environment variables for broker connections and client IDs
- Support for dynamic configuration reloading during development

## Best Practices

### State Management
- **Declarative cache definition**: Define cache structure in `persistedCache` object
- **Automatic cache creation**: Cache is automatically created and passed to `bot.start()`
- **Reactive persistence**: Direct property mutations trigger automatic persistence with debouncing
- **Version-based migration**: Migration function handles schema changes
- **Deterministic serialization**: Uses fast-json-stable-stringify for consistent JSON output
- **Globally gated**: Persistence only happens when `gates.state.enabled` is true in the
  automations config; `index.js` defaults it to `false`. With the gate off, a declared
  `persistedCache` still works in memory but is never read from or written to disk
- **Opt-in per bot**: A bot that reads `persistedCache` without declaring the hook gets
  `null` and a logged warning - it does not silently get an unpersisted object

**Reactive Pattern:**
```javascript
module.exports = (name, config) => ({
    persistedCache: {
        version: 2,  // Increment when cache structure changes
        default: {   // Initial cache structure
            count: 0,
            items: [],
            settings: { timeout: 5000 }
        },
        migrate: ({ version, defaultState, state }) => {
            // Called when version or defaultState changes
            // Migration logic - modify state and return it
            if (!state.items) state.items = []
            if (version >= 2 && !state.settings) {
                state.settings = defaultState.settings
            }
            return state
        }
    },

    start: async ({ mqtt, persistedCache }) => {
        // persistedCache is ready to use - no initialization needed
        persistedCache.count += 1  // Direct mutations trigger persistence
        persistedCache.items.push('item')
        persistedCache.settings.timeout = 10000
    }
})
```

**Cache Migration Design:**
- **Migration triggers**: Runs when `version` number or `default` structure changes
- **Migration function**: Receives `{ version, defaultState, state }` object
- **Failure handling**: Missing migration warns and discards old cache (safe fallback)
- **Cache semantics**: Designed for non-critical data that can be safely reset
- **Deterministic comparison**: Uses stable JSON stringification for reliable change detection

**Reactive Cache Manager Design:**
- Built on @vue/reactivity for automatic change detection
- Direct property mutations trigger persistence automatically
- Deep watching for nested objects and arrays
- File I/O happens asynchronously with debouncing in the background
- No manual synchronization required - reduces developer errors
- Persistence failures are logged internally, no error handling needed

### Error Handling
- Always handle null/undefined payloads gracefully
- Use try-catch blocks around MQTT publish operations
- Log errors with sufficient context for debugging
- Handle state persistence failures without affecting bot operation

### Performance
- Avoid blocking operations in MQTT callbacks
- Use efficient state tracking with Maps and Sets
- Clean up timers and subscriptions properly
- Update local state immediately for fast reads

### Maintainability
- Keep bot logic focused and single-purpose
- Use descriptive names for timeout and state variables
- Document complex timing logic and state transitions
- Write comprehensive tests for all scenarios

## Monitoring Integration

### Development Debugging
- Use `verbose: true` in bot configuration for detailed logging
- Monitor MQTT topics with mosquitto_sub during development
- Check Grafana dashboards for failure patterns in production
