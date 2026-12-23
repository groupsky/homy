#!/usr/bin/env node
// Runs the ioniq-sessions bot offline over stored readings and prints the
// sessions it makes. Nothing is sent to a broker. How to use it:
// docs/replay-ioniq-sessions.md
const fs = require('fs')
const createIoniqSessions = require('../bots/ioniq-sessions')

const CHARGER_TOPIC = '/modbus/monitoring/charger/reading'

// One line of a raw daily file -> { rx, topic, payload }, or null when the bot
// does not read it. The car's lines (mqtt-ndjson) are { topic, payload }; the
// meter's lines (modbus-serial) are the reading itself.
function parseLine (line) {
  let record
  try {
    record = JSON.parse(line)
  } catch (e) {
    return null // a finished day can end with a line that was cut short
  }
  if (!record || typeof record !== 'object') return null
  const { topic, payload } = record.topic
    ? record
    : { topic: record.device === 'charger' ? CHARGER_TOPIC : null, payload: record }
  if (!topic || !payload || !Number.isFinite(payload._tz)) return null
  return { rx: payload._tz, topic, payload }
}

// Feeds the readings to the bot in the order they were received, on a clock
// that follows them, and returns what it publishes. Date.now and setTimeout are
// replaced while it runs, because the bot takes its time from them.
async function replay (readings, config = {}) {
  const real = { now: Date.now, setTimeout: global.setTimeout, clearTimeout: global.clearTimeout }
  const sorted = [...readings].sort((a, b) => a.rx - b.rx)
  const published = []
  const callbacks = new Map()
  const timers = new Map()
  let now = sorted.length ? sorted[0].rx : 0
  let nextId = 1

  const advance = (to) => {
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0])
      now = Math.max(now, due[1].at)
      due[1].fn()
    }
    now = Math.max(now, to)
  }

  try {
    Date.now = () => now
    global.setTimeout = (fn, ms = 0) => { timers.set(nextId, { at: now + ms, fn }); return nextId++ }
    global.clearTimeout = (id) => { timers.delete(id) }

    const bot = createIoniqSessions('replay', config)
    await bot.start({
      persistedCache: JSON.parse(JSON.stringify(bot.persistedCache.default)),
      mqtt: {
        subscribe: async (topic, cb) => { callbacks.set(topic, cb) },
        publish: async (topic, payload) => { published.push({ topic, payload }) }
      }
    })
    for (const { rx, topic, payload } of sorted) {
      advance(rx)
      const callback = callbacks.get(topic)
      if (typeof callback === 'function') callback(payload)
    }
    // let a trailing trip and a charge that waits for the meter close
    advance(now + 3600000)
  } finally {
    Date.now = real.now
    global.setTimeout = real.setTimeout
    global.clearTimeout = real.clearTimeout
  }
  return published
}

module.exports = { parseLine, replay }

if (require.main === module) {
  const files = process.argv.slice(2)
  if (!files.length) console.error('usage: node cli/replay-ioniq-sessions.js FILE.ndjson...')
  const readings = files.flatMap((file) => fs.readFileSync(file, 'utf8').split('\n').map(parseLine).filter(Boolean))
  replay(readings).then((published) => {
    for (const { payload } of published) console.log(JSON.stringify(payload))
  })
}
