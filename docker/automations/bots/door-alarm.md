# Door Alarm Bot

## Overview

The door alarm bot monitors a door sensor and triggers escalating alarms on a Zigbee siren device when the door is left open for extended periods. The alarm escalates in both duration and volume over time to ensure the issue is addressed.

## Features

- Configurable escalation steps with custom delays, durations, and volumes
- Automatic timer cancellation when door closes
- Resets escalation sequence when door opens again
- Support for custom alarm melodies
- Optional verbose logging

## Configuration

### Basic Configuration

```javascript
{
  type: 'door-alarm',
  doorSensor: {
    statusTopic: 'homy/features/open/front_main_door_open/status'
  },
  alarmDevice: {
    commandTopic: 'z2m/house1/floor1-alarm/set'
  },
  escalationSteps: [
    { delayMs: 60000, durationSec: 10, volume: 'low' },       // 1 minute
    { delayMs: 120000, durationSec: 20, volume: 'medium' },   // 2 minutes
    { delayMs: 180000, durationSec: 60, volume: 'high' }      // 3 minutes
  ],
  melody: 10,
  verbose: false
}
```

### Configuration Parameters

#### Required Parameters

- **`doorSensor.statusTopic`** (string): MQTT topic for door sensor status
  - Example: `'homy/features/open/front_main_door_open/status'`
  - Expected payload format: `{ state: true }` (open) or `{ state: false }` (closed)

- **`alarmDevice.commandTopic`** (string): MQTT topic for alarm device commands
  - Example: `'z2m/house1/floor1-alarm/set'`
  - See Zigbee2MQTT device documentation for supported commands

- **`alarmDevice.stateTopic`** (string, optional): MQTT topic of the siren's state
  - Example: `'z2m/house1/floor1-alarm'`
  - With it the bot sounds again when the siren stops early. Without it nothing is known about the siren, so each sound gets a second alarm message after 5 s

- **`escalationSteps`** (array): Array of escalation step objects
  - Each step defines when and how to trigger the alarm
  - Steps are executed cumulatively (all alarms fire at their respective delays)
  - Format: `{ delayMs, durationSec, volume }`

#### Escalation Step Parameters

- **`delayMs`** (number): Delay in milliseconds from when door opens
  - Example: `60000` = 1 minute, `120000` = 2 minutes

- **`durationSec`** (number): Alarm duration in seconds
  - Range: 0-1800 (0-30 minutes)
  - Example: `10` = 10 seconds, `60` = 1 minute

- **`volume`** (string): Alarm volume level
  - Valid values: `'low'`, `'medium'`, `'high'`

#### Optional Parameters

- **`melody`** (number): Alarm melody/sound selection
  - Range: 1-18 (device supports 18 different tunes)
  - Default: `10`
  - See device documentation for available melodies

- **`verbose`** (boolean): Enable detailed logging
  - Default: `false`
  - When enabled, logs door state changes and alarm triggers

## Behavior

### Normal Operation

1. **Door Closed**: No alarms, all timers cleared
2. **Door Opens**: Schedules all escalation alarms
3. **Alarm Triggers**: At each configured delay the bot sends the settings, and 3 s later the alarm. If a safety alert sounds then, the step waits until it is over
4. **Door Closes**: Immediately cancels all pending alarms. It stops the siren (`{alarm: false}`) only while this bot's own last sound still plays

### Escalation Example

Using the default configuration:

1. **T+0s**: Door opens, alarms scheduled
2. **T+60s**: First alarm (10s, low volume)
3. **T+120s**: Second alarm (20s, medium volume)
4. **T+180s**: Third alarm (60s, high volume)
5. **T+any**: Door closes → all future alarms cancelled

### Edge Cases

- **Rapid open/close cycles**: Timers reset on each door state change
- **Duplicate messages**: Duplicate door state messages are ignored to prevent multiple timer sets, even when same message is received multiple times
- **Service restart with door open**: Restoration is deferred until the first live sensor reading confirms the door is still open (see State Persistence below). Only then are timers restored and the last expired step sounds. This prevents a stale or false persisted "open" from sounding the siren on startup.
- **Initial state handling**: First message initializes the door state correctly, whether door starts open or closed
- **Message republishing**: Sensors that republish the same state multiple times are handled correctly through duplicate detection
- **Door already open on startup**: Starts monitoring from first state message received
- **Door closes while its own sound plays**: Cancels the pending alarms and stops the sound (also after a restart, from the steps that had sounded)
- **Another sender's command replaces or stops the sound of the current step** (also the siren's own switch in Home Assistant): The step sounds again for the time that is left (#2006). Only the door closing, or a safety alert, ends it. See "Another sender's command during a sound" in `docs/safety-siren.md`
- **Door closes before any step, or after its sound ended**: Sends nothing. The siren is shared with the `safetySiren` bot (#1770), so a door closing must not silence a safety alert (`docs/safety-siren.md`)

### State Persistence

The bot persists door state and pending alarms to survive service restarts:

- **Door state**: Whether door is currently open or closed
- **Door open time**: Timestamp when door was opened
- **Pending alarms**: Array of scheduled alarms with trigger status

On service restart with door recorded as open, restoration is **gated on a live
sensor reading** to avoid acting on a stale/false persisted state:

- The bot waits for the first valid reading on `doorSensor.statusTopic` before
  doing anything (the feature status topic is retained, so this normally arrives
  immediately on subscribe).
- If the live reading confirms the door is **still open**:
  - Alarms that haven't triggered yet are restored with remaining time
  - When steps should have triggered during downtime, the last of them sounds immediately
  - Already-triggered alarms are not repeated
- If the live reading reports the door is **closed**, the stale "open" state is
  discarded and no alarm sounds.

This guard prevents a glitch or a stuck sensor that set the persisted state to
"open" before a restart from triggering the siren on startup.

> **Note:** The bot cannot distinguish a genuinely-open door from a sensor that
> is *stuck reporting open*. If the live reading still says "open" (e.g. a
> failed-open contact circuit), escalation resumes as designed — fix the
> underlying sensor/wiring fault at the hardware level.

> **Note:** Confirmation relies on the door status topic being retained (it is,
> via the feature layer) so the current state is redelivered immediately on
> subscribe. If the broker's retained value is ever lost (e.g. broker restart
> with cleared persistence) and the door state does not change, a
> genuinely-open door will not re-arm until the next state transition. This
> fails toward silence, which is the intended safe direction.

## MQTT Topics

### Input Topics

- `{doorSensor.statusTopic}` - Door sensor status messages
  - Expected payload: `{ state: true }` (open) or `{ state: false }` (closed)
  - Example: `homy/features/open/front_main_door_open/status`

### Output Topics

- `{alarmDevice.commandTopic}` - Alarm device commands
  - One key per message: `{ volume: string }`, `{ melody: number }`, `{ duration: number }`, then `{ alarm: true }` alone; `{ alarm: false }` stops it
  - Example: `z2m/house1/floor1-alarm/set`

## Device Compatibility

### Supported Devices

- **Neo Coolcam NAS-AB02B0**: Zigbee siren with temperature/humidity sensor
  - Product page: https://www.zigbee2mqtt.io/devices/NAS-AB02B0.html

### MQTT Command Format

Commands published to the alarm device topic:

```javascript
{ volume: 'low' }    // Volume level
{ melody: 10 }       // Melody number
{ duration: 10 }     // Duration in seconds
{ alarm: true }      // Trigger alarm (true=ON, false=OFF)
```

Only the first key of a command seems to reach the siren, so each key is its own
message (#2100). `lib/siren.js` sends them; see "Commands" in
`docs/safety-siren.md`.

## Testing

The bot includes comprehensive Jest tests covering:

- Timer scheduling and execution
- Door state change handling
- Escalation step progression
- Timer cancellation on door close
- Custom configuration support
- Verbose logging behavior
- Edge case handling

Run tests:

```bash
npm test -- door-alarm.test.js
```

## Troubleshooting

### Common Issues

**Alarms don't trigger when door left open**
- Verify door sensor is publishing state changes to correct MQTT topic
- Enable `verbose: true` to see door state transitions in logs
- Check that `doorSensor.statusTopic` matches your door sensor configuration
- Verify payload format is `{ state: boolean }`

**Alarms trigger but no sound from device**
- Check Zigbee device is online and paired to Zigbee2MQTT
- Verify `alarmDevice.commandTopic` matches your Z2M device friendly name
- Test alarm manually via Z2M web interface or MQTT publish
- Check device battery level (NAS-AB02B0 requires power for alarm)

**Alarms continue after door closes**
- Closing the door stops this bot's own sound, and sends the stop once more after 5 s when the siren still reports that it sounds
- A safety alert (`docs/safety-siren.md`) goes on: a door closing never stops it
- Check the log for `failed to publish alarm stop` (needs `verbose: true`)
- If alarms keep retriggering, check for sensor false positives or duplicate messages

**Alarms lost after service restart**
- With state persistence (implemented), alarms should restore automatically
- Check logs for "restoring timers" messages
- Verify `/app/state/` directory is writable and persisted across restarts
- If state file is corrupt, bot will start fresh with default state

**Duplicate alarm triggers**
- Enable `verbose: true` to check for duplicate door state messages
- Bot automatically ignores duplicate messages with same state
- Check sensor for rapid state flickering (faulty sensor or mounting)

### Debug Information

Enable `verbose: true` in bot configuration to see detailed logging:

```javascript
{
  type: 'door-alarm',
  // ... other config
  verbose: true
}
```

Debug logs include:
- Door state changes (open/closed)
- Duplicate message detection
- Alarm scheduling and triggering
- Timer restoration after restart
- MQTT publish failures
- Payload validation errors

### Health Monitoring

Monitor bot health through:
- **Door state**: Check `persistedCache.doorState` in state file
- **Active alarms**: Check `persistedCache.pendingAlarms` array
- **MQTT connectivity**: Check automations service logs for subscription confirmations
- **Alarm device**: Check Z2M device status and battery level

## Example Configurations

### Gentle Escalation (Long Delays)

```javascript
{
  type: 'door-alarm',
  doorSensor: { statusTopic: 'homy/features/open/front_main_door_open/status' },
  alarmDevice: { stateTopic: 'z2m/house1/floor1-alarm', commandTopic: 'z2m/house1/floor1-alarm/set' },
  escalationSteps: [
    { delayMs: 300000, durationSec: 5, volume: 'low' },    // 5 min: 5s low
    { delayMs: 600000, durationSec: 10, volume: 'medium' }, // 10 min: 10s medium
    { delayMs: 900000, durationSec: 30, volume: 'high' }    // 15 min: 30s high
  ],
  melody: 5
}
```

### Aggressive Escalation (Quick Response)

```javascript
{
  type: 'door-alarm',
  doorSensor: { statusTopic: 'homy/features/open/back_door_open/status' },
  alarmDevice: { stateTopic: 'z2m/house1/floor1-alarm', commandTopic: 'z2m/house1/floor1-alarm/set' },
  escalationSteps: [
    { delayMs: 30000, durationSec: 15, volume: 'medium' },  // 30s: 15s medium
    { delayMs: 60000, durationSec: 30, volume: 'high' },    // 1 min: 30s high
    { delayMs: 90000, durationSec: 60, volume: 'high' }     // 1.5 min: 60s high
  ],
  melody: 18,
  verbose: true
}
```

### Single-Step Alert

```javascript
{
  type: 'door-alarm',
  doorSensor: { statusTopic: 'homy/features/open/garage_door_open/status' },
  alarmDevice: { stateTopic: 'z2m/house1/floor1-alarm', commandTopic: 'z2m/house1/floor1-alarm/set' },
  escalationSteps: [
    { delayMs: 120000, durationSec: 30, volume: 'high' }    // 2 min: 30s high
  ],
  melody: 1
}
```

## Architecture

### Design Principles

- **DRY**: Escalation logic implemented once, configuration drives behavior
- **KISS**: Simple state tracking (door open/closed boolean, timer array)
- **YAGNI**: Only implements requested features, no over-engineering

### State Management

- **Persistent cache**: Door state and pending alarms are persisted to survive service restarts
- **State tracking**: `doorState` boolean (null/true/false) tracks current door state
- **Timer restoration**: Timers are automatically restored after service restart if door was left open
- **Reactive state handling**: State updates react to the new state value, not the transition, ensuring correct behavior from any initial state
- **Timer management**: All timers cleared on door close, new timers scheduled on door open

### Dependencies

- MQTT client for pub/sub
- No external dependencies beyond automation framework

## Related Documentation

- [Door Alarm Bot Implementation](door-alarm.js)
- [Door Alarm Test Suite](door-alarm.test.js)
- [Automation Service CLAUDE.md](../CLAUDE.md)
- [Configuration Examples](../../../config/automations/config.js)
- [Zigbee2MQTT NAS-AB02B0 Device](https://www.zigbee2mqtt.io/devices/NAS-AB02B0.html)
- [State Manager Documentation](../lib/state-manager.js)
