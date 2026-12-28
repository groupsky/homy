// Is hot water running now? (#2109)
//
// Read from the two tank sensors, as there is no water meter. A draw starts
// when one of the readings falls by `startK` within `startWindowMs`. It goes
// on while a reading still falls: each further `fallK` down is a fall. It
// ends when both sensors have reported for `endMs` with no fall. The time is
// the time of the readings, so a short silence of the reader does not end a
// draw.
//
// Only computed and published: the heating rules have their own detection
// (`drawSeenAt` in bots/boiler-controller.js) and never use this one.

// The readings have one decimal; the slack keeps 47.6 -> 44.6 a fall of 3 K
// in floating point.
const SLACK = 1e-9

// A reading this much older than the last one means the clock was set back
const CLOCK_STEP_MS = 60 * 1000

const createDrawDetector = ({ sensors, startK, startWindowMs, fallK, endMs, maxGapMs }) => {
  // Per sensor: the last reading { at, temp }, the readings of the start
  // window, and the level the next fall is counted from.
  const state = new Map(sensors.map((key) => [key, { last: null, window: [], level: null }]))
  let running = false
  let fallAt = null // the time of the last fall

  // After a draw only readings from here on can start the next one.
  const end = () => {
    running = false
    fallAt = null
    for (const s of state.values()) s.window = s.last ? [s.last] : []
  }

  const seen = (key, temp, at) => {
    const s = state.get(key)
    if (s.last && at < s.last.at - CLOCK_STEP_MS) {
      // The clock went back: no earlier time can be compared with this one
      for (const other of state.values()) other.last = null
      end()
    }
    // A slightly older reading than the last one says nothing about now
    if (s.last && at < s.last.at) return
    if (s.last && at - s.last.at > maxGapMs) {
      // What happened in a long gap is not known
      s.last = null
      end()
    }
    s.last = { at, temp }

    if (!running) {
      s.window = [...s.window.filter((r) => r.at >= at - startWindowMs), s.last]
      if (Math.max(...s.window.map((r) => r.temp)) - temp < startK - SLACK) return
      running = true
      fallAt = at
      for (const other of state.values()) other.level = other.last?.temp ?? null
      return
    }

    // A reading that goes up lifts the level, so noise of 0.1 K never adds
    // up to a fall
    if (s.level === null || temp > s.level) s.level = temp
    if (s.level - temp >= fallK - SLACK) {
      s.level = temp
      fallAt = Math.max(fallAt, at)
    }
    const reportedUntil = Math.min(...[...state.values()].map(({ last }) => last?.at ?? -Infinity))
    if (reportedUntil - fallAt >= endMs) end()
  }

  return { seen, isRunning: () => running }
}

module.exports = { createDrawDetector }
