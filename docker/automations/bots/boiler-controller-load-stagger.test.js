const { describe, test, expect, jest, afterEach } = require('@jest/globals')
const path = require('path')

// The committed bot config, so these tests check the live topics and limits.
// A few tests use the fixed day top-up of #1911, which runs when the evening
// plan (#1985) is off; they keep the values it had.
const CONFIG = {
  ...require(path.resolve(__dirname, '../../../config/automations/boiler-controller-config.js')).bots.boilerController,
  eveningPlan: undefined,
  dayTopUp: { minutesBeforeHold: 90, target: 55 },
  nightBoostTarget: 55
}

const MIN = 60 * 1000

// Local wall-clock times with their offset: +02:00 is winter, +03:00 summer.
// Winter night zone starts at 22:00 (T), summer at 23:00. The test runner runs
// in UTC (jest.global-setup.js).
const WINTER_T = '2026-11-02T22:00:00+02:00'
// Well inside the night zone and outside the hold, so only the load gates act.
const AFTER_HOLD = '2026-11-03T01:00:00+02:00'

// contactorAtStart: the retained contactor status at the start, or null for
// none. echo: the relay reader reports each command back. persisted: more of
// the state kept over a restart.
const startAt = (localIso, {
  config = CONFIG,
  controlMode = 'automatic',
  contactorAtStart = false,
  echo = true,
  persisted = {}
} = {}) => {
  jest.useFakeTimers({ now: new Date(localIso) })
  const subscriptions = new Map()
  const published = []
  const mqtt = {
    subscribe: (topic, callback) => { subscriptions.set(topic, callback) },
    publish: (topic, payload) => {
      published.push({ topic, payload })
      // The relay reader reports each command back as the contactor state, as
      // on the bus (#1912).
      if (echo && topic === config.boilerRelayTopic && config.contactorStatusTopic) {
        const echoTo = subscriptions.get(config.contactorStatusTopic)
        if (typeof echoTo === 'function') echoTo({ state: payload.state })
      }
    }
  }
  const httpPost = async () => ({ ok: true })
  const persistedCache = {
    controlMode,
    manualOverrideExpires: controlMode === 'automatic' ? null : Date.now() + 24 * 60 * MIN,
    ...persisted
  }
  require('./boiler-controller')('boiler', { ...config, httpPost }).start({ mqtt, persistedCache })
  // The contactor status is retained, so it comes at once after the start.
  if (config.contactorStatusTopic && contactorAtStart !== null) {
    const retained = subscriptions.get(config.contactorStatusTopic)
    if (typeof retained === 'function') retained({ state: contactorAtStart })
  }
  const deliver = (topic, payload) => {
    const callback = subscriptions.get(topic)
    if (typeof callback !== 'function') throw new Error(`no subscription for ${topic}`)
    callback(payload)
  }
  const stamp = () => new Date().toISOString()
  const boiler = {
    temperatures: ({ top, bottom = 35 }) => {
      deliver(config.temperatureBottomTopic, { state: bottom, _tz: Date.now() })
      deliver(config.temperatureTopTopic, { state: top, _tz: Date.now() })
    },
    // A main meter reading: `ac` is phase A's current (A), `total_p` the house power (W).
    phaseA: (ac, _tz = Date.now(), totalP = 1000) => deliver(config.mainMeterTopic, { ac, total_p: totalP, _tz }),
    deliverTo: deliver,
    // Advances the clock in 1 s steps, sending the readings a meter would send
    // and a fresh temperature every 30 s (the sensors report regularly).
    run: (ms, { main, total, top, bottom = 35 } = {}) => {
      for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
        jest.setSystemTime(Date.now() + 1000)
        if (main != null) boiler.phaseA(main, Date.now(), total)
        if (top != null && elapsed % 30000 === 0) boiler.temperatures({ top, bottom })
      }
    },
    at: (localIso) => jest.setSystemTime(new Date(localIso)),
    relay: () => published.filter(m => m.topic === config.boilerRelayTopic).at(-1).payload,
    status: () => published.filter(m => m.topic === config.automationStatusTopic).at(-1).payload,
    relayCount: () => published.filter(m => m.topic === config.boilerRelayTopic).length,
    // A contactor change made by someone else (the reader reports it).
    contactor: (state) => deliver(config.contactorStatusTopic, { state }),
    mode: (payload) => deliver(config.controlModeTopic, payload),
    modeStatus: () => published.filter(m => m.topic === config.controlModeStatusTopic).at(-1).payload,
    persistedCache,
    stamp
  }
  return boiler
}

// Top under comfortMin (47) and above the floor (40) and emergencyMin (30).
const COLD_ENOUGH_TO_HEAT = 45

describe('boiler-controller load stagger', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  test('the committed config sets the topic and the limits', () => {
    expect(CONFIG.mainMeterTopic).toBe('/modbus/main/main/reading')
    expect(CONFIG).toMatchObject({
      phaseLimitA: 32,
      elementCurrentA: 12.5,
      phaseMeanMs: 5 * MIN,
      maxLoadInputAgeMs: 10 * MIN
    })
  })

  test('the dishwasher and the house power settings are gone', () => {
    for (const key of ['dishwasherTopic', 'dishwasherOnW', 'dishwasherHoldMs', 'mainPowerTopic', 'mainPowerCapW', 'mainPowerMeanMs']) {
      expect(CONFIG).not.toHaveProperty(key)
    }
  })

  test('a running dishwasher does not hold back a start', () => {
    // The old dishwasher topic is not read at all.
    const boiler = startAt(AFTER_HOLD, { config: { ...CONFIG, dishwasherTopic: '/modbus/secondary/dishwasher/reading' } })
    expect(() => boiler.deliverTo('/modbus/secondary/dishwasher/reading', { p: 1200 })).toThrow(/no subscription/)
    boiler.run(5 * MIN, { main: 5, top: COLD_ENOUGH_TO_HEAT })
    expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
  })

  describe('phase A gate', () => {
    test('no start while the 5-minute mean + 12.5 A is at or over 32 A; start when it falls under', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.run(5 * MIN, { main: 25, top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
      // The mean falls under 19.5 A once enough of the window holds lower
      // readings: after about 110 s of 10 A.
      boiler.run(1 * MIN, { main: 10, top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
      boiler.run(1 * MIN, { main: 10, top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
    })

    test('a mean exactly at the limit (19.5 + 12.5 = 32 A) waits', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.run(5 * MIN, { main: 19.5, top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
      expect(boiler.status().load).toEqual({ phaseAMeanA: 19.5, capIgnored: false })
    })

    test('a mean just under the limit does not block', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.run(5 * MIN, { main: 19.4, top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
    })

    test('the 6 kW house cap is gone: high house power with phase A low does not block', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.run(5 * MIN, { main: 8, total: 9000, top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
    })

    test('a short spike does not block while the mean stays under the limit', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.run(4 * MIN, { main: 8, top: COLD_ENOUGH_TO_HEAT })
      boiler.run(30 * 1000, { main: 30, top: COLD_ENOUGH_TO_HEAT })
      boiler.run(10 * 1000, { main: 8, top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
    })

    test('the mean uses only the last 5 minutes', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.run(2 * MIN, { main: 30 })
      boiler.run(5 * MIN, { main: 5, top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true })
    })

    test('a short silence keeps the gate; a long silence ignores it', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.run(5 * MIN, { main: 25 })
      boiler.run(6 * MIN, {})
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
      boiler.run(4 * MIN + 2000, {})
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
      expect(boiler.status().load).toMatchObject({ capIgnored: true })
    })

    test('a _tz in the future counts as now, so the reading still ages out', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.phaseA(30, Date.now() + 60 * MIN)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay().reason).toBe('load_wait_phase_a')
      boiler.run(10 * MIN + 2000, { top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true })
    })

    test('an old phase reading (over 10 minutes) never blocks', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.phaseA(30, Date.now() - 11 * MIN)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
      expect(boiler.status().load).toMatchObject({ capIgnored: true })
    })

    test('no phase reading at all never blocks', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
      expect(boiler.status().load).toEqual({ phaseAMeanA: null, capIgnored: true })
    })

    test('a reading without a numeric ac is ignored', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.phaseA(undefined)
      boiler.phaseA('30')
      boiler.phaseA(NaN)
      boiler.deliverTo(CONFIG.mainMeterTopic, null)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true })
      expect(boiler.status().load).toEqual({ phaseAMeanA: null, capIgnored: true })
    })
  })

  describe('a running element', () => {
    test('is not stopped when phase A is high', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true })
      boiler.run(6 * MIN, { main: 31, top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
    })
  })

  describe('which rules are gated', () => {
    test('the bottom-cold start waits', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.run(5 * MIN, { main: 25 })
      boiler.temperatures({ top: 58, bottom: 25 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
    })

    test('the floor heating inside the night hold waits', () => {
      const boiler = startAt('2026-11-02T21:30:00+02:00')
      boiler.phaseA(25)
      boiler.temperatures({ top: 38 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
    })

    test('the top-cold emergency is never gated', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.run(5 * MIN, { main: 31 })
      boiler.temperatures({ top: 25 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'emergency_heating_top_cold' })
    })

    test('the overheat shut-off is never gated', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.phaseA(31)
      boiler.temperatures({ top: 90 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'safety_shutoff_overheated' })
    })

    test('manual on is not gated', () => {
      const boiler = startAt(AFTER_HOLD, { controlMode: 'manual_on' })
      boiler.phaseA(31)
      boiler.temperatures({ top: 50 })
      expect(boiler.relay()).toMatchObject({ state: true })
      expect(boiler.relay().reason).toMatch(/^manual_on/)
    })

    test('boost is not gated', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.phaseA(31)
      boiler.temperatures({ top: 50 })
      boiler.mode('boost')
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
    })

    test('manual off and vacation mode are not changed', () => {
      const off = startAt(AFTER_HOLD, { controlMode: 'manual_off' })
      off.phaseA(31)
      off.temperatures({ top: 45 })
      expect(off.relay().state).toBe(false)
      expect(off.relay().reason).toMatch(/^manual_off/)

      const boiler = startAt(AFTER_HOLD, { controlMode: 'vacation_3d' })
      boiler.phaseA(31)
      boiler.temperatures({ top: 25 })
      expect(boiler.relay().reason).toMatch(/^vacation_3d/)
      expect(boiler.relay().state).toBe(false)
    })
  })

  describe('re-evaluation', () => {
    test('a gate that opens starts the element on the reading that opens it', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.phaseA(30, Date.now() - 5 * MIN)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay().reason).toBe('load_wait_phase_a')
      // No new temperature arrives: only meter readings and the clock move.
      for (let i = 0; i < 5 * 60 + 2; i++) {
        jest.setSystemTime(Date.now() + 1000)
        boiler.phaseA(5)
      }
      expect(boiler.relay()).toMatchObject({ state: true })
    })

    test('readings that do not change the gate state publish nothing', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.phaseA(25)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      const count = boiler.relayCount()
      for (let i = 0; i < 60; i++) {
        jest.setSystemTime(Date.now() + 1000)
        boiler.phaseA(26)
      }
      expect(boiler.relayCount()).toBe(count)
    })
  })

  describe('start offset (T + 15 min)', () => {
    const heating = { state: true, reason: 'comfort_heating_insufficient' }
    const decide = (localIso) => {
      const boiler = startAt(localIso)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      return boiler.relay()
    }

    test('winter: no start before 22:15, start at 22:15', () => {
      expect(decide('2026-11-02T22:14:59+02:00')).toMatchObject({ state: false, reason: 'night_tariff_hold' })
      expect(decide('2026-11-02T22:15:00+02:00')).toMatchObject(heating)
    })

    test('summer: no start before 23:15, start at 23:15', () => {
      expect(decide('2026-07-15T23:14:59+03:00')).toMatchObject({ state: false, reason: 'night_tariff_hold' })
      expect(decide('2026-07-15T23:15:00+03:00')).toMatchObject(heating)
    })
  })

  describe('status', () => {
    test('publishes phaseAMeanA and capIgnored with the existing fields unchanged', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.phaseA(20.04)
      boiler.phaseA(21)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.status()).toMatchObject({
        heaterState: false,
        reason: 'load_wait_phase_a',
        controlMode: 'automatic',
        solarCirculation: false,
        temperatures: { top: COLD_ENOUGH_TO_HEAT, bottom: 35 }
      })
      expect(boiler.status().load).toEqual({ phaseAMeanA: 20.5, capIgnored: false })
    })
  })

  // The wait is only shown; when the gate opens does not depend on it.
  describe('how long a start waits (#2071)', () => {
    const waiting = { main: 25, top: COLD_ENOUGH_TO_HEAT }
    // Minutes of waiting, with a tick a minute
    const wait = (boiler, minutes) => {
      for (let i = 0; i < minutes; i++) {
        jest.setSystemTime(Date.now() + MIN)
        boiler.phaseA(25)
        boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      }
    }

    test('null when nothing waits; set at the first load_wait_phase_a decision', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.temperatures({ top: 56 })
      expect(boiler.status().loadWaitSince).toBeNull()
      boiler.run(5 * MIN, { main: 25, top: 56 })
      expect(boiler.status().loadWaitSince).toBeNull()
      const since = Date.now()
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.status()).toMatchObject({ reason: 'load_wait_phase_a', loadWaitSince: since })
    })

    test('stays the same while the wait goes on', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.phaseA(25)
      const since = Date.now()
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      wait(boiler, 60)
      boiler.phaseA(25)
      // The next heartbeat carries it
      for (let i = 0; i < 15; i++) {
        jest.advanceTimersByTime(MIN)
        boiler.phaseA(25)
        boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      }
      expect(boiler.status()).toMatchObject({ heartbeat: true, reason: 'load_wait_phase_a', loadWaitSince: since })
    })

    test('null again when the element starts; the next wait has its own time', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.run(5 * MIN, waiting)
      expect(boiler.status().loadWaitSince).not.toBeNull()
      boiler.run(5 * MIN, { main: 5, top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.status()).toMatchObject({ heaterState: true, loadWaitSince: null })
      boiler.temperatures({ top: 56 })
      boiler.run(5 * MIN, { main: 25, top: 56 })
      const since = Date.now()
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.status().loadWaitSince).toBe(since)
    })

    test('null again when no rule wants heat any more', () => {
      const boiler = startAt(AFTER_HOLD)
      boiler.phaseA(25)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.status().loadWaitSince).not.toBeNull()
      boiler.temperatures({ top: 56 })
      expect(boiler.status()).toMatchObject({ heaterState: false, loadWaitSince: null })
    })

    test('one log line after 120 minutes, once for each wait', () => {
      const boiler = startAt(AFTER_HOLD)
      const log = jest.spyOn(console, 'log').mockImplementation(() => {})
      const lines = () => log.mock.calls.filter(([line]) => String(line).includes('waited more than 120 min')).length
      try {
        boiler.phaseA(25)
        boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
        wait(boiler, 120)
        expect(lines()).toBe(0)
        wait(boiler, 1)
        expect(lines()).toBe(1)
        wait(boiler, 200)
        expect(lines()).toBe(1)
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })

        // A second wait
        boiler.temperatures({ top: 56 })
        wait(boiler, 121)
        expect(lines()).toBe(1)
        wait(boiler, 1)
        expect(lines()).toBe(2)
      } finally {
        log.mockRestore()
      }
    })
  })

  describe('without the topic', () => {
    test('the gate is off', () => {
      const { mainMeterTopic, ...rest } = CONFIG
      const boiler = startAt(AFTER_HOLD, { config: rest })
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
      expect(boiler.status().load).toEqual({ phaseAMeanA: null, capIgnored: true })
    })
  })
})

// Contactor feedback (#1912): on 2026-11-05 a contactor ON from Home Assistant
// was stopped 23 min later by the old dishwasher gate, because the controller took
// its own last command as the state of the element.
describe('boiler-controller contactor feedback (#1912)', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  // Winter day, outside every window and the hold.
  const DAY = '2026-11-05T14:00:00+02:00'
  // In the hold (21:00-22:15 in winter).
  const IN_HOLD = '2026-11-05T21:30:00+02:00'
  // In the day top-up (19:30-21:00 in winter), target 55 °C.
  const IN_TOP_UP = '2026-11-05T20:00:00+02:00'
  // In the hysteresis band (47-50 °C): the controller keeps the element as it is.
  const IN_BAND = 48

  test('the committed config reads the contactor status and sets the limits', () => {
    expect(CONFIG.contactorStatusTopic).toBe('homy/features/relay/service_boiler_contactor/status')
    expect(CONFIG).toMatchObject({
      externalOnMaxMs: 120 * MIN,
      externalOffHoldMs: 30 * MIN,
      boostDurationMs: 120 * MIN
    })
  })

  describe('outside ON', () => {
    test('the 2026-11-05 case: kept while phase A is high, with its own reason', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: IN_BAND })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'hysteresis_zone_maintain_false' })

      boiler.contactor(true)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'external_on' })
      expect(boiler.status()).toMatchObject({ heaterState: true, contactorState: true, reason: 'external_on' })

      boiler.phaseA(30)
      boiler.temperatures({ top: 46.9 })
      boiler.run(20 * MIN, { main: 30, top: 46.9 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'external_on' })
    })

    test('ends when the top reaches 50 °C (comfortMin + hysteresis)', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: IN_BAND })
      boiler.contactor(true)
      boiler.temperatures({ top: 49.9 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'external_on' })
      boiler.temperatures({ top: 50 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'temperature_sufficient' })
    })

    test('in the day top-up it heats on to 55 °C', () => {
      const boiler = startAt(IN_TOP_UP)
      boiler.temperatures({ top: 55 })
      boiler.temperatures({ top: 53 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'day_top_up_reached' })
      boiler.contactor(true)
      boiler.temperatures({ top: 54.9 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'external_on' })
      boiler.temperatures({ top: 55 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'day_top_up_reached' })
    })

    test('is kept during the night hold, where the controller itself would not start', () => {
      const own = startAt(IN_HOLD)
      own.temperatures({ top: 45 })
      expect(own.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })

      const boiler = startAt(IN_HOLD)
      boiler.temperatures({ top: 45 })
      boiler.contactor(true)
      boiler.run(10 * MIN, { top: 45 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'external_on' })
    })

    test('lasts at most 2 h; then the usual rules decide for a running element', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: IN_BAND })
      boiler.contactor(true)
      boiler.run(120 * MIN - 1000, { top: IN_BAND })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'external_on' })
      boiler.run(2000, { top: IN_BAND })
      boiler.temperatures({ top: IN_BAND })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'hysteresis_zone_maintain_true' })
    })

    test('the overheat shut-off stops it', () => {
      const boiler = startAt(DAY, { config: { ...CONFIG, maxSafe: 52, hotWaterLimit: 60 } })
      boiler.temperatures({ top: IN_BAND })
      boiler.contactor(true)
      boiler.temperatures({ top: 52 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'safety_shutoff_overheated' })
    })

    test('hotWaterLimit stops it when that is below the stop target', () => {
      const boiler = startAt(DAY, { config: { ...CONFIG, hotWaterLimit: 49 } })
      boiler.temperatures({ top: 48 })
      boiler.contactor(true)
      boiler.temperatures({ top: 49 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'hot_water_limit' })
    })

    test('old temperatures stop it', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: IN_BAND })
      boiler.contactor(true)
      jest.advanceTimersByTime(31 * MIN)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
    })

    test('a mode command ends it', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: IN_BAND })
      boiler.contactor(true)
      boiler.mode('manual_off')
      expect(boiler.relay().state).toBe(false)
      expect(boiler.relay().reason).toMatch(/^manual_off/)
    })
  })

  describe('outside OFF', () => {
    test('no restart for 30 min, then the usual rules', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })

      boiler.contactor(false)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'external_off' })
      expect(boiler.status()).toMatchObject({ heaterState: false, contactorState: false })
      boiler.run(30 * MIN - 1000, { top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'external_off' })
      boiler.run(31 * 1000, { top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
    })

    test('a mode command ends it', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      boiler.contactor(false)
      boiler.mode('boost')
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
    })
  })

  describe('the gates and a running element', () => {
    test('a running element is never stopped by the phase A gate', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: IN_BAND })
      boiler.contactor(true)
      // The outside ON runs out after 2 h; the element is still on.
      boiler.run(121 * MIN, { top: IN_BAND })
      boiler.phaseA(30)
      boiler.temperatures({ top: 46.9 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
    })
  })

  describe('own commands', () => {
    test('a command that comes back is not an outside change', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      boiler.temperatures({ top: 50 })
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
      expect(boiler.status().reason).not.toMatch(/^external/)
    })

    test('a late reading of a quick ON then OFF is not an outside ON', () => {
      const boiler = startAt(DAY, { echo: false })
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true })
      boiler.mode('manual_off')
      expect(boiler.relay().state).toBe(false)
      // The reader reports the ON after the OFF was sent, then the OFF.
      boiler.contactor(true)
      expect(boiler.relay().state).toBe(false)
      expect(boiler.relay().reason).toMatch(/^manual_off/)
      boiler.contactor(false)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay().reason).toMatch(/^manual_off/)
    })

    test('two commands between two polls: a later outside ON still counts', () => {
      const boiler = startAt(DAY, { echo: false })
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      boiler.mode('manual_off')
      // The poll only saw OFF; then the reader keeps reporting OFF.
      boiler.run(11 * 1000)
      boiler.contactor(false)
      boiler.contactor(true)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'external_on' })
    })

    test('a reading still at the old state does not count; a lost command is sent again after 60 s', () => {
      const boiler = startAt(DAY, { echo: false })
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay()).toMatchObject({ state: true })
      const sent = boiler.relayCount()
      // The reader still reports the old state: not an outside OFF.
      boiler.contactor(false)
      boiler.run(59 * 1000, { top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relayCount()).toBe(sent)
      boiler.run(31 * 1000, { top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relayCount()).toBe(sent + 1)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
      // The command arrives: it is ours, so no outside ON.
      boiler.contactor(true)
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relay().reason).toBe('comfort_heating_insufficient')
    })
  })

  describe('restart', () => {
    test('no command before the contactor state is known', () => {
      const boiler = startAt(DAY, { contactorAtStart: null })
      boiler.temperatures({ top: IN_BAND })
      expect(boiler.relayCount()).toBe(0)
      boiler.contactor(true)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'hysteresis_zone_maintain_true' })
    })

    test('a running element is kept running, as the controller own', () => {
      const boiler = startAt(DAY, { contactorAtStart: true })
      boiler.temperatures({ top: IN_BAND })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'hysteresis_zone_maintain_true' })
      boiler.temperatures({ top: 50 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'temperature_sufficient' })
    })

    test('an outside ON from before the restart is kept, with its first time', () => {
      const boiler = startAt(IN_HOLD, { contactorAtStart: true, persisted: { externalOnSince: Date.parse(IN_HOLD) - 90 * MIN } })
      boiler.temperatures({ top: 45 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'external_on' })
      boiler.run(30 * MIN + 1000, { top: 45 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
    })

    test('an outside ON is stored for a restart and cleared when it ends', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: IN_BAND })
      boiler.contactor(true)
      expect(boiler.persistedCache.externalOnSince).toBe(Date.now())
      boiler.temperatures({ top: 50 })
      expect(boiler.persistedCache.externalOnSince).toBeNull()
    })

    test('without a contactor status for 60 s it decides on its own', () => {
      const boiler = startAt(DAY, { contactorAtStart: null })
      boiler.temperatures({ top: COLD_ENOUGH_TO_HEAT })
      expect(boiler.relayCount()).toBe(0)
      jest.advanceTimersByTime(60 * 1000)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
    })
  })

  describe('boost mode', () => {
    test('starts at once in the night hold with phase A high, and goes back to automatic when the bottom is at 60 °C (#2074)', () => {
      const boiler = startAt(IN_HOLD)
      boiler.phaseA(30)
      boiler.temperatures({ top: 50 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })

      boiler.mode({ mode: 'boost', _src: 'ha' })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
      expect(boiler.modeStatus()).toMatchObject({ mode: 'boost', manualOverrideExpires: Date.now() + 120 * MIN })

      boiler.temperatures({ top: 58, bottom: 59.9 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
      boiler.temperatures({ top: 58, bottom: 60 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
      expect(boiler.modeStatus()).toMatchObject({ mode: 'automatic', manualOverrideExpires: null })
    })

    test('ends after 2 h; a second press starts the 2 h again', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 50 })
      boiler.mode('boost')
      boiler.run(60 * MIN, { top: 50 })
      boiler.mode('boost')
      boiler.run(119 * MIN, { top: 50 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
      boiler.run(61 * 1000, { top: 50 })
      expect(boiler.modeStatus().mode).toBe('automatic')
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'temperature_sufficient' })
    })

    test('old temperatures and maxSafe stop it', () => {
      const boiler = startAt(DAY)
      boiler.temperatures({ top: 50 })
      boiler.mode('boost')
      jest.advanceTimersByTime(31 * MIN)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })

      const hot = startAt(DAY, { config: { ...CONFIG, maxSafe: 52, hotWaterLimit: 60 } })
      hot.temperatures({ top: 50 })
      hot.mode('boost')
      hot.temperatures({ top: 52 })
      expect(hot.relay()).toMatchObject({ state: false, reason: 'safety_shutoff_overheated' })
      expect(hot.modeStatus().mode).toBe('automatic')
    })
  })

  describe('manual_on mode', () => {
    test('stops at 55 °C at the bottom and starts again under 52 °C; the mode stays (#2074)', () => {
      const boiler = startAt(DAY, { controlMode: 'manual_on' })
      boiler.temperatures({ top: 58, bottom: 50 })
      expect(boiler.relay().state).toBe(true)
      expect(boiler.relay().reason).toMatch(/^manual_on \(/)
      boiler.temperatures({ top: 58, bottom: 55 })
      expect(boiler.relay().state).toBe(false)
      expect(boiler.relay().reason).toMatch(/^manual_on_limit_reached/)
      boiler.temperatures({ top: 58, bottom: 52 })
      expect(boiler.relay().state).toBe(false)
      boiler.temperatures({ top: 58, bottom: 51.9 })
      expect(boiler.relay().state).toBe(true)
      expect(boiler.relay().reason).toMatch(/^manual_on \(/)
      expect(boiler.modeStatus().mode).toBe('manual_on')
    })

    test('maxSafe stops it', () => {
      const boiler = startAt(DAY, { controlMode: 'manual_on', config: { ...CONFIG, maxSafe: 52, hotWaterLimit: 60 } })
      boiler.temperatures({ top: 52 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'safety_shutoff_overheated' })
      expect(boiler.modeStatus().mode).toBe('manual_on')
    })
  })
})
