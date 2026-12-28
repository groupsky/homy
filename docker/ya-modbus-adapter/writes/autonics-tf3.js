// The write message of the old reader for the TF3 heat pump controller
// (docker/modbus-serial/devices/autonics-tf3.js) → the `target_temp` data
// point of @ya-modbus/driver-autonics-tf3. Only the water target can be
// written: {"targetTemp": 30}. virtual-thermostat sends it (#1753). The old
// reader also took the outputs and the settings; nothing sends them.

// The limits set in the controller (pg2.lowTempLimit and pg2.highTempLimit).
// virtual-thermostat stays within 22..32.
const MIN_TARGET = 20
const MAX_TARGET = 40

/**
 * Checks that the message is a water target and nothing else, so a write can
 * never reach an output or a setting. Keys that start with `_` are the metadata
 * the automations add to every message (`_bot`, `_tz`) and are ignored.
 */
module.exports = (message) => {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    throw new Error('the message must be an object')
  }
  const keys = Object.keys(message).filter((key) => !key.startsWith('_'))
  if (keys.length !== 1 || keys[0] !== 'targetTemp') {
    throw new Error(`only the targetTemp can be written, got: ${keys.join(', ') || 'nothing'}`)
  }
  const {targetTemp} = message
  if (typeof targetTemp !== 'number' || !(targetTemp >= MIN_TARGET && targetTemp <= MAX_TARGET)) {
    throw new Error(`the targetTemp must be a number from ${MIN_TARGET} to ${MAX_TARGET}`)
  }

  return {target_temp: targetTemp}
}
