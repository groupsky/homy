const { describe, test, expect, jest, afterEach } = require('@jest/globals')
const path = require('path')

// The committed bot config, so these tests check the live values.
const CONFIG = require(path.resolve(__dirname, '../../../config/automations/boiler-controller-config.js'))
  .bots.boilerController

const SEC = 1000
const MIN = 60 * SEC
const READ_EVERY = 5 * SEC
// Midday in winter: outside the night tariff hold and the plan windows
const MIDDAY = '2026-11-02T12:00:00+02:00'

const startAt = (localIso) => {
  jest.useFakeTimers({ now: new Date(localIso) })
  const subscriptions = new Map()
  const published = []
  const mqtt = {
    subscribe: (topic, callback) => { subscriptions.set(topic, callback) },
    publish: (topic, payload) => {
      published.push({ topic, payload, at: Date.now() })
      // The relay reader reports each command back as the contactor state.
      if (topic === CONFIG.boilerRelayTopic) {
        const echoTo = subscriptions.get(CONFIG.contactorStatusTopic)
        if (typeof echoTo === 'function') echoTo({ state: payload.state })
      }
    }
  }
  const publishNow = mqtt.publish
  const bot = require('./boiler-controller')('boilerController', {
    ...CONFIG,
    verbose: false,
    httpPost: jest.fn().mockResolvedValue({ ok: true })
  })
  bot.start({ mqtt, persistedCache: { controlMode: 'automatic', manualOverrideExpires: null } })
  const deliver = (topic, payload) => {
    const callback = subscriptions.get(topic)
    if (typeof callback !== 'function') throw new Error(`no subscription for ${topic}`)
    callback(payload)
  }
  deliver(CONFIG.contactorStatusTopic, { state: false })
  let now = null // the last readings
  const read = ({ top, bottom }) => {
    now = { top, bottom }
    // Two messages from one reading, as the features service sends them
    deliver(CONFIG.temperatureBottomTopic, { state: Math.round(bottom * 10) / 10, _tz: Date.now() })
    deliver(CONFIG.temperatureTopTopic, { state: Math.round(top * 10) / 10, _tz: Date.now() })
  }
  const all = (topic) => published.filter((m) => m.topic === topic)
  return {
    bot,
    read,
    // Readings every 5 s that go in a straight line to `to`
    run: (minutes, to = {}) => {
      const from = now
      const target = { ...from, ...to }
      const steps = minutes * MIN / READ_EVERY
      for (let i = 1; i <= steps; i++) {
        jest.advanceTimersByTime(READ_EVERY)
        const at = (key) => from[key] + (target[key] - from[key]) * i / steps
        read({ top: at('top'), bottom: at('bottom') })
      }
    },
    // From now on the broker takes nothing / takes all again
    offline: () => { mqtt.publish = () => Promise.reject(new Error('offline')) },
    online: () => { mqtt.publish = publishNow },
    bottom: (state) => deliver(CONFIG.temperatureBottomTopic, { state, _tz: Date.now() }),
    mode: (mode) => deliver(CONFIG.controlModeTopic, mode),
    statuses: () => all(CONFIG.automationStatusTopic),
    status: () => all(CONFIG.automationStatusTopic).at(-1).payload,
    relay: () => all(CONFIG.boilerRelayTopic).map(({ payload }) => payload)
  }
}

// The start, five quiet minutes, and the number of statuses until then
const settled = (temperatures, mode) => {
  const c = startAt(MIDDAY)
  c.read(temperatures)
  if (mode) c.mode(mode)
  c.run(5)
  return { ...c, before: c.statuses().length, relayBefore: c.relay().length }
}

const expectOnceAMinute = (statuses) => {
  for (let i = 1; i < statuses.length; i++) {
    expect(statuses[i].at - statuses[i - 1].at).toBeGreaterThanOrEqual(MIN)
  }
}

describe('boiler-controller status on change and drawRunning (#2109)', () => {
  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  test('steady readings: no extra status, drawRunning false', () => {
    const c = settled({ top: 55, bottom: 50 })
    expect(c.status().drawRunning).toBe(false)
    c.run(9)
    expect(c.statuses().length).toBe(c.before)
  })

  // manual_off: the decision never changes, so every status here is an extra one
  test('a draw: the numbers follow it, at most once a minute, and no relay command goes out', () => {
    const c = settled({ top: 55, bottom: 55 }, 'manual_off')
    const full = c.status().usableLitres
    c.run(9, { top: 48, bottom: 15 })
    const during = c.statuses().slice(c.before)
    expect(during.length).toBeGreaterThanOrEqual(5)
    expect(during.length).toBeLessThanOrEqual(9)
    expectOnceAMinute(during)
    expect(c.status().drawRunning).toBe(true)
    expect(c.status().usableLitres).toBeLessThan(full - 100)

    // The end: 3 minutes with no fall, then one status at most a minute later
    c.run(2)
    expect(c.status().drawRunning).toBe(true)
    c.run(2.5)
    expect(c.status().drawRunning).toBe(false)
    expect(c.relay().length).toBe(c.relayBefore)
  })

  test('every change of 10 L or more is sent, a smaller one is not', () => {
    const c = settled({ top: 55, bottom: 50 }, 'manual_off')
    const first = c.status().usableLitres
    c.run(1, { bottom: 49 }) // about 5 L
    c.run(1)
    expect(c.statuses().length).toBe(c.before)
    c.run(1, { bottom: 47.5 })
    c.run(1)
    expect(c.statuses().length).toBe(c.before + 1)
    expect(first - c.status().usableLitres).toBeGreaterThanOrEqual(10)
    expect(c.status().drawRunning).toBe(false)
  })

  test('exactly 10 L is enough, down and up', () => {
    const c = settled({ top: 55, bottom: 50 }, 'manual_off')
    c.run(2, { bottom: 48.6 })
    c.run(2, { bottom: 50 })
    expect(c.statuses().slice(c.before - 1).map(({ payload }) => payload.usableLitres)).toEqual([206, 196, 206])
  })

  test('a change inside the minute goes out when the minute is over, with no new reading needed', () => {
    const c = settled({ top: 55, bottom: 55 }, 'manual_off')
    c.read({ top: 55, bottom: 45 })
    jest.advanceTimersByTime(2 * SEC)
    expect(c.statuses().length).toBe(c.before + 1)
    expect(c.status().drawRunning).toBe(true)
    c.read({ top: 55, bottom: 30 })
    jest.advanceTimersByTime(55 * SEC)
    expect(c.statuses().length).toBe(c.before + 1)
    jest.advanceTimersByTime(5 * SEC)
    expect(c.statuses().length).toBe(c.before + 2)
    expect(c.status().bathInputs).toMatchObject({ top: 55, bottom: 30 })
  })

  test('a draw with the element on: the flag is true, ends, and the only relay command is the draw start', () => {
    const c = settled({ top: 49, bottom: 45 })
    expect(c.status().heaterState).toBe(false)
    c.run(6, { bottom: 32 })
    expect(c.status()).toMatchObject({ heaterState: true, reason: 'draw_heating', drawRunning: true })
    c.run(3, { top: 48 })
    // The element heats on after the water stopped
    c.run(5, { bottom: 33 })
    expect(c.status()).toMatchObject({ heaterState: true, reason: 'draw_heating', drawRunning: false })
    expect(c.relay().slice(c.relayBefore)).toEqual([
      expect.objectContaining({ state: true, reason: 'draw_heating' })
    ])
    expect(c.statuses().length).toBeGreaterThan(c.before + 2)
  })

  test('missing readings: drawRunning null', () => {
    const c = startAt(MIDDAY)
    jest.advanceTimersByTime(10 * SEC)
    expect(c.status().drawRunning).toBeNull()
  })

  test.each(['automatic', 'manual_off'])('old readings in a draw: null goes out in %s, then false when they are back', (mode) => {
    const c = settled({ top: 55, bottom: 55 }, mode)
    c.run(2, { bottom: 40 })
    expect(c.status().drawRunning).toBe(true)
    jest.advanceTimersByTime(12 * MIN) // the reader is silent
    expect(c.status()).toMatchObject({ drawRunning: null, usableLitres: null })
    c.read({ top: 50, bottom: 20 })
    c.run(1)
    expect(c.status().drawRunning).toBe(false)
    expect(c.status().usableLitres).toBeGreaterThan(0)
  })

  test('the clock set back an hour: the numbers still go out on change', () => {
    const c = settled({ top: 55, bottom: 55 }, 'manual_off')
    jest.setSystemTime(Date.now() - 60 * MIN)
    c.read({ top: 55, bottom: 55 })
    c.run(3, { bottom: 40 })
    expect(c.statuses().length).toBeGreaterThan(c.before)
    expect(c.status().drawRunning).toBe(true)
  })

  test('the top is back after a long silence in a draw: no status says the draw still runs', () => {
    const c = settled({ top: 55, bottom: 55 })
    c.run(2, { bottom: 45 })
    expect(c.status().drawRunning).toBe(true)
    for (let i = 0; i < 12; i++) {
      jest.advanceTimersByTime(MIN)
      c.bottom(45 - i)
    }
    expect(c.status().drawRunning).toBeNull()
    const count = c.statuses().length
    c.read({ top: 55, bottom: 33 })
    expect(c.statuses().slice(count).map(({ payload }) => payload.drawRunning)).not.toContain(true)
    expect(c.statuses().length).toBeGreaterThan(count)
  })

  test('a status that could not be sent is sent again a minute later', async () => {
    const c = settled({ top: 55, bottom: 55 }, 'manual_off')
    c.offline()
    c.read({ top: 55, bottom: 40 })
    await jest.advanceTimersByTimeAsync(2 * SEC)
    expect(c.statuses().length).toBe(c.before)
    c.online()
    // The same readings: only the failed status is a reason to send
    c.read({ top: 55, bottom: 40 })
    await jest.advanceTimersByTimeAsync(50 * SEC)
    expect(c.statuses().length).toBe(c.before)
    await jest.advanceTimersByTimeAsync(10 * SEC)
    expect(c.statuses().length).toBe(c.before + 1)
    expect(c.status()).toMatchObject({ drawRunning: true, bathInputs: { top: 55, bottom: 40 } })
  })

  test('switched off: no status goes out after it', () => {
    const c = settled({ top: 55, bottom: 55 }, 'manual_off')
    c.read({ top: 55, bottom: 40 })
    c.bot.onDisable()
    const count = c.statuses().length
    jest.advanceTimersByTime(20 * MIN)
    expect(c.statuses().length).toBe(count)
  })
})
