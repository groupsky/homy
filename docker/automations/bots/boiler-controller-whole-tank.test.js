const { describe, test, expect, jest, afterEach } = require('@jest/globals')
const path = require('path')

// The committed bot config, so these tests check the live limits (#1976).
const CONFIG = require(path.resolve(__dirname, '../../../config/automations/boiler-controller-config.js'))
  .bots.boilerController

const MIN = 60 * 1000

// Local wall-clock times with their offset: +02:00 is winter (Europe/Sofia).
// Winter hold: 21:00-22:15.
const DAY = '2026-11-05T14:00:00+02:00'
const IN_HOLD = '2026-11-05T21:30:00+02:00'

const startAt = (localIso, { config = CONFIG, controlMode = 'automatic' } = {}) => {
  jest.useFakeTimers({ now: new Date(localIso) })
  const subscriptions = new Map()
  const published = []
  const mqtt = {
    subscribe: (topic, callback) => { subscriptions.set(topic, callback) },
    publish: (topic, payload) => {
      published.push({ topic, payload })
      // The relay reader reports each command back as the contactor state.
      if (topic === config.boilerRelayTopic && config.contactorStatusTopic) {
        const echoTo = subscriptions.get(config.contactorStatusTopic)
        if (typeof echoTo === 'function') echoTo({ state: payload.state })
      }
    }
  }
  const persistedCache = {
    controlMode,
    manualOverrideExpires: controlMode === 'automatic' ? null : Date.now() + 24 * 60 * MIN
  }
  require('./boiler-controller')('boiler', { ...config, verbose: false, httpPost: async () => ({ ok: true }) })
    .start({ mqtt, persistedCache })
  // The contactor status is retained, so it comes at once after the start.
  const retained = config.contactorStatusTopic && subscriptions.get(config.contactorStatusTopic)
  if (typeof retained === 'function') retained({ state: false })
  const deliver = (topic, payload) => {
    const callback = subscriptions.get(topic)
    if (typeof callback !== 'function') throw new Error(`no subscription for ${topic}`)
    callback(payload)
  }
  const boiler = {
    temperatures: ({ top, bottom }) => {
      deliver(config.temperatureBottomTopic, { state: bottom, _tz: Date.now() })
      deliver(config.temperatureTopTopic, { state: top, _tz: Date.now() })
    },
    // Advances the clock in 30 s steps with fresh temperatures.
    run: (ms, temperatures) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 30 * 1000) {
        jest.setSystemTime(Date.now() + 30 * 1000)
        boiler.temperatures(temperatures)
      }
    },
    // Phase A's current (A) on the main meter reading.
    phaseA: (ac) => deliver(config.mainMeterTopic, { ac, _tz: Date.now() }),
    top: (state) => deliver(config.temperatureTopTopic, { state, _tz: Date.now() }),
    at: (localIso) => jest.setSystemTime(new Date(localIso)),
    mode: (payload) => deliver(config.controlModeTopic, payload),
    relay: () => published.filter(m => m.topic === config.boilerRelayTopic).at(-1).payload,
    modeStatus: () => published.filter(m => m.topic === config.controlModeStatusTopic).at(-1).payload,
    persistedCache
  }
  return boiler
}

describe('boiler-controller: heat on a draw in the night hold and the whole tank (#1976)', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  test('the committed config has the mode targets and the top guard; the automatic rules keep 55 °C (#2074)', () => {
    expect(CONFIG).toMatchObject({
      boostBottomTarget: 60,
      manualOnBottomTarget: 55,
      modeTopGuard: 70,
      automaticTopStop: 60,
      hotWaterLimit: 55
    })
    expect(CONFIG).not.toHaveProperty('manualOnTopLimit')
    expect(CONFIG).not.toHaveProperty('boostTopLimit')
    expect(CONFIG.modeTopGuard).toBeLessThan(CONFIG.maxSafe)
  })

  describe('a draw during the night-tariff hold', () => {
    // A fall of the bottom reading of 3.5 K within 2 minutes is a draw.
    const draw = (boiler, top) => {
      boiler.at('2026-11-05T21:32:00+02:00')
      boiler.temperatures({ top, bottom: 41.5 })
    }

    test('starts the element and heats the top to the draw target, then the hold is back', () => {
      const boiler = startAt(IN_HOLD)
      boiler.temperatures({ top: 48, bottom: 45 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
      draw(boiler, 48)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'draw_heating' })
      boiler.temperatures({ top: 49.9, bottom: 40 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'draw_heating' })
      // The draw target outside the top-up and boost windows: comfortMin + hysteresis
      boiler.temperatures({ top: 50, bottom: 40 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
      boiler.temperatures({ top: 49, bottom: 40 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
    })

    test('starts while phase A has room', () => {
      const boiler = startAt(IN_HOLD)
      boiler.phaseA(15)
      boiler.temperatures({ top: 48, bottom: 45 })
      draw(boiler, 48)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'draw_heating' })
    })

    test('the phase A gate holds it back', () => {
      const boiler = startAt(IN_HOLD)
      boiler.phaseA(25)
      boiler.temperatures({ top: 48, bottom: 45 })
      draw(boiler, 48)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
    })

    test('without a draw, a high phase A holds back the floor heating in the hold', () => {
      const boiler = startAt(IN_HOLD)
      boiler.phaseA(25)
      boiler.temperatures({ top: 38, bottom: 37 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
    })

    test('with the top at the draw target it waits; the hold stays', () => {
      const boiler = startAt(IN_HOLD)
      boiler.temperatures({ top: 52, bottom: 45 })
      draw(boiler, 52)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
    })

    test('old temperatures still stop it', () => {
      const boiler = startAt(IN_HOLD)
      boiler.temperatures({ top: 48, bottom: 45 })
      draw(boiler, 48)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'draw_heating' })
      jest.advanceTimersByTime(11 * MIN)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
    })
  })

  describe('boost heats the whole tank (#2074)', () => {
    test('runs until the bottom is at 60 °C, also with the top over 60 °C, then goes back to automatic', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 51.5, bottom: 50.5 })
      boiler.mode({ mode: 'boost', _src: 'ha' })
      expect(boiler.modeStatus().lastCommand).toMatchObject({ mode: 'boost', result: 'applied', reason: 'ok' })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
      boiler.temperatures({ top: 64, bottom: 59.9 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
      expect(boiler.modeStatus().mode).toBe('boost')
      boiler.temperatures({ top: 64, bottom: 60 })
      expect(boiler.modeStatus()).toMatchObject({ mode: 'automatic', manualOverrideExpires: null })
      // The automatic rules take over; they never heat a top at 60 °C
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'top_at_limit' })
    })

    test('starts with the top over 55 °C and a cold bottom', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 56.2, bottom: 43 })
      boiler.mode('boost')
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
    })

    test('a bottom target reached with the top under 55 °C hands over to the automatic rules', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 50, bottom: 40 })
      boiler.mode('boost')
      boiler.temperatures({ top: 54, bottom: 60.2 })
      expect(boiler.modeStatus().mode).toBe('automatic')
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'temperature_sufficient' })
    })

    test('stops when the top reaches the 70 °C guard', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 50, bottom: 40 })
      boiler.mode('boost')
      boiler.temperatures({ top: 69.9, bottom: 55 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
      boiler.temperatures({ top: 70, bottom: 55 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'top_at_limit' })
      expect(boiler.modeStatus().mode).toBe('automatic')
    })

    test('the 70 °C guard is a hard stop, also with a cold bottom', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 50, bottom: 29 })
      boiler.mode('boost')
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
      boiler.temperatures({ top: 70, bottom: 29 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'top_at_limit' })
      expect(boiler.modeStatus().mode).toBe('automatic')
      // The automatic rules (the cold bottom) do not start it again
      boiler.run(5 * MIN, { top: 70, bottom: 29 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'top_at_limit' })
    })

    test('the automatic rules never heat with the top at 60 °C', () => {
      const boiler = startAt(IN_HOLD)
      boiler.temperatures({ top: 61, bottom: 45 })
      // A draw that takes the bottom under emergencyMin (30 °C): neither the
      // cold-bottom rule nor the draw rule heats
      boiler.at('2026-11-05T21:32:00+02:00')
      boiler.temperatures({ top: 61, bottom: 29 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'top_at_limit' })
    })

    test('does not heat before both temperatures have come', () => {
      const boiler = startAt(DAY)
      boiler.mode('boost')
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_missing' })
      // Only the top: still off
      boiler.top(50)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_missing' })
      boiler.temperatures({ top: 50, bottom: 40 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
      expect(boiler.modeStatus().mode).toBe('boost')
    })

    test('stops after 2 h', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 56, bottom: 40 })
      boiler.mode('boost')
      boiler.run(119 * MIN, { top: 56, bottom: 40 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
      boiler.run(MIN, { top: 56, bottom: 40 })
      expect(boiler.modeStatus().mode).toBe('automatic')
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'temperature_sufficient' })
    })

    test('ignores the night hold and the load gate', () => {
      const boiler = startAt(IN_HOLD)
      boiler.phaseA(30)
      boiler.temperatures({ top: 56, bottom: 44 })
      boiler.mode('boost')
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
    })

    test('old temperatures and maxSafe stop it', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 56, bottom: 40 })
      boiler.mode('boost')
      jest.advanceTimersByTime(11 * MIN)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })

      const hot = startAt(DAY, { config: { ...CONFIG, maxSafe: 58 } })
      hot.temperatures({ top: 56, bottom: 40 })
      hot.mode('boost')
      hot.temperatures({ top: 58, bottom: 41 })
      expect(hot.relay()).toMatchObject({ state: false, reason: 'safety_shutoff_overheated' })
      expect(hot.modeStatus().mode).toBe('automatic')
    })
  })

  describe('boost refusals (#2074)', () => {
    test.each([
      ['the bottom at the target', { top: 61, bottom: 60 }, 'bottom_at_target'],
      ['the bottom over the target', { top: 58, bottom: 62.4 }, 'bottom_at_target'],
      ['the top at the guard', { top: 70, bottom: 40 }, 'top_at_limit'],
      ['the top over the guard', { top: 72.5, bottom: 40 }, 'top_at_limit'],
      ['both at their limits', { top: 71, bottom: 61 }, 'top_at_limit']
    ])('is refused with %s', (_, temperatures, reason) => {
      const boiler = startAt(DAY)
      boiler.temperatures(temperatures)
      boiler.mode('boost')
      expect(boiler.persistedCache.controlMode).toBe('automatic')
      expect(boiler.modeStatus()).toMatchObject({
        mode: 'automatic',
        lastCommand: {
          mode: 'boost',
          result: 'refused',
          reason,
          top: temperatures.top,
          bottom: temperatures.bottom,
          limit: 70,
          bottomTarget: 60
        }
      })
    })

    test('is applied with the top at 51.5 °C and the bottom at 50.5 °C (refused before #2074)', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 51.5, bottom: 50.5 })
      boiler.mode('boost')
      expect(boiler.modeStatus()).toMatchObject({
        mode: 'boost',
        lastCommand: { mode: 'boost', result: 'applied', reason: 'ok', top: 51.5, bottom: 50.5, limit: 70, bottomTarget: 60 }
      })
    })

    test('the log line names the bottom target and the top guard', () => {
      const log = jest.spyOn(console, 'log').mockImplementation(() => {})
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 61, bottom: 60.5 })
      boiler.mode('boost')
      expect(log).toHaveBeenCalledWith(
        '[boiler] boost refused (bottom_at_target): bottom 60.5°C (target 60°C), top 61°C (guard 70°C)'
      )
      log.mockRestore()
    })
  })

  describe('manual_on heats until the bottom is at 55 °C (#2074)', () => {
    test('heats while the bottom is under 55 °C, also with the top over 55 °C; starts again under 52 °C', () => {
      const boiler = startAt(DAY, { controlMode: 'manual_on' })
      boiler.temperatures({ top: 58, bottom: 43 })
      expect(boiler.relay().state).toBe(true)
      expect(boiler.relay().reason).toMatch(/^manual_on \(/)
      boiler.temperatures({ top: 62, bottom: 54.9 })
      expect(boiler.relay().state).toBe(true)
      boiler.temperatures({ top: 62, bottom: 55 })
      expect(boiler.relay().state).toBe(false)
      expect(boiler.relay().reason).toMatch(/^manual_on_limit_reached/)
      boiler.temperatures({ top: 58, bottom: 52 })
      expect(boiler.relay().state).toBe(false)
      boiler.temperatures({ top: 58, bottom: 51.9 })
      expect(boiler.relay().state).toBe(true)
      expect(boiler.modeStatus().mode).toBe('manual_on')
    })

    test('stops at a top of 70 °C while the bottom is under 55 °C; starts again under 67 °C', () => {
      const boiler = startAt(DAY, { controlMode: 'manual_on' })
      boiler.temperatures({ top: 69.9, bottom: 45 })
      expect(boiler.relay().state).toBe(true)
      boiler.temperatures({ top: 70, bottom: 45 })
      expect(boiler.relay().state).toBe(false)
      expect(boiler.relay().reason).toMatch(/^manual_on_limit_reached/)
      boiler.temperatures({ top: 67, bottom: 45 })
      expect(boiler.relay().state).toBe(false)
      boiler.temperatures({ top: 66.9, bottom: 45 })
      expect(boiler.relay().state).toBe(true)
    })

    test('a manual_on command with the top at 71 °C is applied with reason top_at_limit and the 70 °C guard', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 71, bottom: 40 })
      boiler.mode('manual_on')
      expect(boiler.relay().state).toBe(false)
      expect(boiler.modeStatus().lastCommand).toMatchObject({
        mode: 'manual_on', result: 'applied', reason: 'top_at_limit', top: 71, bottom: 40, limit: 70, bottomTarget: 55
      })
    })

    test('a manual_on command with the top at 60 °C and a cold bottom heats', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 60, bottom: 40 })
      boiler.mode('manual_on')
      expect(boiler.relay().state).toBe(true)
      expect(boiler.modeStatus().lastCommand).toMatchObject({ mode: 'manual_on', result: 'applied', reason: 'ok' })
    })

    test('maxSafe stops it', () => {
      const boiler = startAt(DAY, { controlMode: 'manual_on', config: { ...CONFIG, maxSafe: 58 } })
      boiler.temperatures({ top: 58, bottom: 40 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'safety_shutoff_overheated' })
    })

    test.each([55, 57.3])('with the bottom at %s °C it is applied with reason bottom_at_target and bottomTarget 55', (value) => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 58, bottom: value })
      boiler.mode('manual_on')
      expect(boiler.persistedCache.controlMode).toBe('manual_on')
      expect(boiler.relay().state).toBe(false)
      expect(boiler.modeStatus().lastCommand).toMatchObject({
        mode: 'manual_on', result: 'applied', reason: 'bottom_at_target', top: 58, bottom: value, limit: 70, bottomTarget: 55
      })
    })
  })
})
