// The write message of the old reader for the SR04
// (docker/modbus-serial/devices/microsyst-sr04.js) → the `clock` data point of
// @ya-modbus/driver-microsyst-sr04. Only the clock can be written:
// {"timer": {"ss", "mm", "hh", "dayWeek", "day", "month", "year"}}, where
// dayWeek 0 is Sunday and year has two digits. sr04-sync-clock sends it.

// The allowed range of each clock field, as in the old reader.
const TIMER_RANGES = {
  ss: [0, 59],
  mm: [0, 59],
  hh: [0, 23],
  dayWeek: [0, 6],
  day: [1, 31],
  month: [1, 12],
  year: [0, 99],
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const pad = (value) => String(value).padStart(2, '0')

/**
 * Checks that the message is a full clock and nothing else, so a write can
 * never reach a setting. Keys that start with `_` are the metadata the
 * automations add to every message (`_bot`, `_tz`) and are ignored.
 */
module.exports = (message) => {
  if (!isObject(message)) throw new Error('the message must be an object')
  const keys = Object.keys(message).filter((key) => !key.startsWith('_'))
  if (keys.length !== 1 || keys[0] !== 'timer') {
    throw new Error(`only the timer can be written, got: ${keys.join(', ') || 'nothing'}`)
  }
  const {timer} = message
  if (!isObject(timer)) throw new Error('the timer must be an object')
  const unknown = Object.keys(timer).filter((key) => !Object.hasOwn(TIMER_RANGES, key))
  if (unknown.length > 0) throw new Error(`unknown timer fields: ${unknown.join(', ')}`)
  for (const [field, [min, max]] of Object.entries(TIMER_RANGES)) {
    const value = timer[field]
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`the timer ${field} must be a whole number from ${min} to ${max}`)
    }
  }

  const {ss, mm, hh, dayWeek, day, month, year} = timer
  const date = new Date(Date.UTC(2000 + year, month - 1, day))
  if (date.getUTCDate() !== day) throw new Error('the timer is not a real date')
  // The driver takes the week day from the date, so another one would be lost.
  if (date.getUTCDay() !== dayWeek) throw new Error(`the timer dayWeek ${dayWeek} does not match its date`)

  return {clock: `20${pad(year)}-${pad(month)}-${pad(day)}T${pad(hh)}:${pad(mm)}:${pad(ss)}`}
}
