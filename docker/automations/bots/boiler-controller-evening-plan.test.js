const { describe, test, expect, jest, afterEach } = require('@jest/globals')
const path = require('path')
const boilerPlan = require('../lib/boiler-plan')

// The committed bot config, so these tests check the live plan values (#1985).
const CONFIG = require(path.resolve(__dirname, '../../../config/automations/boiler-controller-config.js'))
  .bots.boilerController
const PLAN = CONFIG.eveningPlan

const MIN = 60 * 1000
const HOUR = 60 * MIN

// Local wall-clock times with their offset: +02:00 is winter time in Sofia.
// 2031-11-24 is a Monday (winter table: 2.4 baths), 2031-11-29 a Saturday
// (1.5 baths). Cold water in November: 14.6 °C. The winter night zone is
// 22:00-06:00; the hold 21:00-22:15.
const MONDAY = '2031-11-24'
const SATURDAY = '2031-11-29'
const at = (date, hhmm) => `${date}T${hhmm}:00+02:00`

// contactor: the retained contactor status at the start, or null for none
const startAt = (localIso, { config = CONFIG, persisted = {}, contactor = false } = {}) => {
  jest.useFakeTimers({ now: new Date(localIso) })
  const subscriptions = new Map()
  const published = []
  let relayState = contactor === true
  let switches = 0
  let temps = null
  const mqtt = {
    subscribe: (topic, callback) => { subscriptions.set(topic, callback) },
    publish: (topic, payload, options) => {
      published.push({ topic, payload, options })
      // The relay reader reports each command back as the contactor state.
      if (topic === config.boilerRelayTopic) {
        if (payload.state !== relayState) switches++
        relayState = payload.state
        const echoTo = subscriptions.get(config.contactorStatusTopic)
        if (typeof echoTo === 'function') echoTo({ state: payload.state })
      }
    }
  }
  const persistedCache = { controlMode: 'automatic', manualOverrideExpires: null, ...persisted }
  require('./boiler-controller')('boilerController', {
    ...config,
    verbose: false,
    httpPost: jest.fn().mockResolvedValue({ ok: true })
  }).start({ mqtt, persistedCache })
  const deliver = (topic, payload) => {
    const callback = subscriptions.get(topic)
    if (typeof callback !== 'function') throw new Error(`no subscription for ${topic}`)
    callback(payload)
  }
  if (contactor !== null) deliver(config.contactorStatusTopic, { state: contactor })
  const boiler = {
    persistedCache,
    temperatures: ({ top, bottom }) => {
      temps = { top, bottom }
      deliver(config.temperatureBottomTopic, { state: bottom })
      deliver(config.temperatureTopTopic, { state: top })
    },
    bottom: (value) => deliver(config.temperatureBottomTopic, { state: value }),
    top: (value) => deliver(config.temperatureTopTopic, { state: value }),
    meter: (tot) => deliver(PLAN.boilerMeterTopic, { tot, _tz: Date.now() }),
    override: (value) => deliver(PLAN.overrideSetTopic, value),
    // Moves the clock on in steps of one minute; the readings stay fresh.
    // each(minute) may return new temperatures.
    run: (ms, each) => {
      for (let t = 0; t < ms; t += MIN) {
        jest.advanceTimersByTime(MIN)
        const next = each ? each(t + MIN) : null
        boiler.temperatures(next || temps)
      }
    },
    switches: () => switches,
    offCommands: () => published.filter(m => m.topic === config.boilerRelayTopic && !m.payload.state).length,
    relay: () => published.filter(m => m.topic === config.boilerRelayTopic).at(-1)?.payload,
    status: () => published.filter(m => m.topic === config.automationStatusTopic).at(-1).payload,
    overrideStatus: () => published.filter(m => m.topic === PLAN.overrideStatusTopic).at(-1),
    // Phase A current (A) from the main meter; the gate holds a start at 19.5 A or more
    phaseA: (ac) => deliver(config.mainMeterTopic, { ac, total_p: 1000, _tz: Date.now() }),
    // The status now, without waiting for a change or a heartbeat: the
    // override topic answers with a status, so the same value is sent again.
    statusNow: () => {
      boiler.override(persistedCache.eveningOverride ? persistedCache.eveningOverride.baths : '')
      return boiler.status()
    }
  }
  boiler.deliver = deliver
  return boiler
}

// Four Mondays before MONDAY with these baths
const mondays = (values) => Object.fromEntries(['2031-10-27', '2031-11-03', '2031-11-10', '2031-11-17']
  .map((date, i) => [date, values[i]]))

describe('boiler-controller evening plan (#1985)', () => {
  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  test('one cold-bottom start in an hour of noise, then off at 33 °C', () => {
    const boiler = startAt(at(MONDAY, '12:00'))
    boiler.run(HOUR, elapsed => ({ top: 55, bottom: elapsed % (2 * MIN) ? 29.9 : 30.1 }))
    expect(boiler.switches()).toBe(1)
    boiler.temperatures({ top: 55, bottom: 32.9 })
    expect(boiler.relay()).toMatchObject({ state: true, reason: 'emergency_heating_bottom_cold' })
    boiler.temperatures({ top: 55, bottom: 33 })
    expect(boiler.relay().state).toBe(false)
  })

  test('solar takes over once during an hour of noise in the day window', () => {
    const boiler = startAt(at(MONDAY, '18:30'))
    boiler.override(6)
    boiler.temperatures({ top: 50, bottom: 35 })
    boiler.deliver(CONFIG.solarCirculationTopic, true)
    boiler.deliver(CONFIG.solarTemperatureTopic, 54.9)
    expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
    const before = boiler.switches()
    boiler.run(HOUR, elapsed => {
      boiler.deliver(CONFIG.solarTemperatureTopic, elapsed % (2 * MIN) ? 55.1 : 54.9)
    })
    expect(boiler.switches() - before).toBe(1)
    boiler.deliver(CONFIG.solarTemperatureTopic, 52)
    expect(boiler.relay()).toMatchObject({ state: false, reason: 'solar_priority_available' })
    boiler.deliver(CONFIG.solarTemperatureTopic, 51.9)
    expect(boiler.relay().state).toBe(true)
  })

  test.each([
    [{ automaticTopStop: 51 }, 'top_at_limit'],
    [{ maxSafe: 51 }, 'safety_shutoff_overheated']
  ])('%j overrides both bands immediately', (limits, reason) => {
    const boiler = startAt(at(MONDAY, '19:20'), { config: { ...CONFIG, ...limits } })
    boiler.override(6)
    boiler.temperatures({ top: 50, bottom: 29.9 })
    boiler.temperatures({ top: 50, bottom: 31 })
    expect(boiler.relay().state).toBe(true)
    boiler.top(51)
    expect(boiler.relay()).toMatchObject({ state: false, reason })

    boiler.temperatures({ top: 50, bottom: 35 })
    boiler.deliver(CONFIG.solarCirculationTopic, true)
    boiler.deliver(CONFIG.solarTemperatureTopic, 54)
    expect(boiler.relay().state).toBe(true)
    boiler.top(51)
    expect(boiler.relay()).toMatchObject({ state: false, reason })
  })

  test('the committed config sets the plan values', () => {
    expect(PLAN).toMatchObject({
      marginBaths: 1,
      eveningStart: '19:30',
      nightLimit: 55,
      dayLimit: 55,
      measureFrom: '18:00',
      standbyW: 40,
      sameWeekdays: 4,
      boilerMeterTopic: '/modbus/secondary/boiler/reading'
    })
    expect(PLAN.nightLimit).toBeLessThanOrEqual(CONFIG.hotWaterLimit)
    expect(PLAN.dayLimit).toBeLessThanOrEqual(CONFIG.hotWaterLimit)
    // The fixed windows of #1911 are replaced by the plan
    expect(CONFIG.dayTopUp).toBeUndefined()
    expect(CONFIG.nightBoostTarget).toBeUndefined()
  })

  describe('the evening use is measured and kept', () => {
    test('a recorded evening: 55/50 °C at 18:00, 40/20 °C at 24:00, 6.5 kWh on the meter', () => {
      const boiler = startAt(at(MONDAY, '17:55'))
      boiler.temperatures({ top: 55, bottom: 50 })
      boiler.meter(1000)
      // 18:00 to 23:50: the meter counts 6.5 kWh; the tank cools to 40/20
      boiler.run(6 * HOUR + 10 * MIN, (t) => {
        const minutesAfter1800 = t / MIN - 5
        if (minutesAfter1800 > 0 && minutesAfter1800 % 5 === 0) boiler.meter(1000 + Math.min(6.5, 6.5 * minutesAfter1800 / 350))
        return minutesAfter1800 >= 300 ? { top: 40, bottom: 20 } : null
      })
      const expected = boilerPlan.eveningBaths({
        start: { top: 55, bottom: 50 },
        end: { top: 40, bottom: 20 },
        elementKwh: 6.5,
        hours: 6,
        standbyW: 40,
        cold: 14.6,
        bathLitres: 65,
        bathTempC: 40
      })
      expect(expected).toBeGreaterThan(4)
      const stored = boiler.persistedCache.eveningBaths[MONDAY]
      expect(stored).toBeCloseTo(expected, 1)
      expect(boiler.statusNow().plan.lastEvening).toMatchObject({ date: MONDAY, baths: stored, elementKwh: 6.5, energySource: 'meter' })
    })

    test('without the meter: the element energy comes from the model', () => {
      const boiler = startAt(at(MONDAY, '17:55'))
      boiler.temperatures({ top: 50, bottom: 50 })
      boiler.run(6 * HOUR + 10 * MIN, (t) => t > 3 * HOUR ? { top: 40, bottom: 20 } : null)
      const last = boiler.statusNow().plan.lastEvening
      expect(last).toMatchObject({ date: MONDAY, energySource: 'model' })
      expect(boiler.persistedCache.eveningBaths[MONDAY]).toBe(last.baths)
    })

    test('a start after 18:05 (a restart) measures nothing that evening', () => {
      const boiler = startAt(at(MONDAY, '19:00'))
      boiler.temperatures({ top: 55, bottom: 50 })
      boiler.run(5 * HOUR + 10 * MIN)
      expect(boiler.persistedCache.eveningBaths?.[MONDAY]).toBeUndefined()
    })

    test('old readings at midnight: the evening is not stored', () => {
      const boiler = startAt(at(MONDAY, '17:55'))
      boiler.temperatures({ top: 55, bottom: 50 })
      boiler.run(5 * HOUR)
      // The readings stop at 22:55
      jest.advanceTimersByTime(HOUR + 15 * MIN)
      expect(boiler.persistedCache.eveningBaths?.[MONDAY]).toBeUndefined()
    })

    test('the history is kept across a restart and old evenings are dropped', () => {
      // Ten old Saturdays: only the newest sameWeekdays + 2 are kept
      const saturdays = Object.fromEntries(Array.from({ length: 10 }, (_, i) => {
        const day = new Date(Date.UTC(2031, 7, 2) - i * 7 * 24 * HOUR)
        return [day.toISOString().slice(0, 10), 2]
      }))
      const boiler = startAt(at(MONDAY, '17:55'), { persisted: { eveningBaths: { ...mondays([3, 3, 4, 4]), ...saturdays } } })
      boiler.temperatures({ top: 55, bottom: 50 })
      boiler.run(6 * HOUR + 10 * MIN)
      const kept = Object.keys(boiler.persistedCache.eveningBaths).sort()
      const keptSaturdays = Object.keys(saturdays).sort().slice(-6)
      expect(kept).toEqual([...keptSaturdays, '2031-10-27', '2031-11-03', '2031-11-10', '2031-11-17', MONDAY].sort())
    })
  })

  describe('the need', () => {
    test('the mean of the last 4 same weekdays', () => {
      const boiler = startAt(at(MONDAY, '12:00'), { persisted: { eveningBaths: mondays([3, 3.5, 4, 3.5]) } })
      boiler.temperatures({ top: 55, bottom: 40 })
      const plan = boiler.statusNow().plan
      expect(plan).toMatchObject({ date: MONDAY, need: 3.5, needSource: 'history', marginBaths: 1, targetBaths: 4.5 })
    })

    test('until 4 are stored: the season table', () => {
      const three = mondays([3, 3.5, 4, 3.5])
      delete three['2031-10-27']
      const boiler = startAt(at(MONDAY, '12:00'), { persisted: { eveningBaths: three } })
      boiler.temperatures({ top: 55, bottom: 40 })
      expect(boiler.statusNow().plan).toMatchObject({ need: 2.4, needSource: 'season', targetBaths: 3.4 })
    })

    test('a broken history: the season table, never no heating', () => {
      const boiler = startAt(at(MONDAY, '03:00'), { persisted: { eveningBaths: 'broken' } })
      boiler.temperatures({ top: 50, bottom: 30 })
      expect(boiler.statusNow().plan).toMatchObject({ need: 2.4, needSource: 'season' })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_night' })
    })

    test('a broken season table too: the plan fills the tank', () => {
      const config = { ...CONFIG, eveningPlan: { ...PLAN, bathsBySeason: null } }
      const boiler = startAt(at(MONDAY, '03:00'), { config })
      boiler.temperatures({ top: 50, bottom: 30 })
      const plan = boiler.statusNow().plan
      expect(plan).toMatchObject({ need: null, needSource: 'none' })
      expect(plan.targetBaths).toBe(plan.capacityBaths)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_night' })
    })
  })

  describe('heating covers only the shortfall', () => {
    test('a full tank: no heating at night or in the day', () => {
      // Saturday: need 1.5 + 1 = 2.5 baths; 54/52 °C holds more
      const night = startAt(at(SATURDAY, '03:00'))
      night.temperatures({ top: 54, bottom: 52 })
      const plan = night.statusNow().plan
      expect(plan.bathsReady).toBeGreaterThan(plan.targetBaths)
      expect(plan).toMatchObject({ shortfallBaths: 0, nextStart: null })
      expect(night.relay()).toMatchObject({ state: false, reason: 'plan_night_met' })
      jest.clearAllTimers()

      const day = startAt(at(SATURDAY, '12:00'))
      day.temperatures({ top: 54, bottom: 52 })
      day.run(8 * HOUR)
      expect(day.relay()?.state ?? false).toBe(false)
    })

    test('nothing missing in a window: the comfort band still runs to 50 °C, no flapping at 47 °C', () => {
      const boiler = startAt(at(SATURDAY, '03:00'))
      boiler.override(0) // nobody at home: the target is the 1-bath margin
      boiler.temperatures({ top: 46.9, bottom: 45 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
      boiler.temperatures({ top: 47, bottom: 45 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'hysteresis_zone_maintain_true' })
      boiler.temperatures({ top: 50, bottom: 46 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'plan_night_met' })
      boiler.temperatures({ top: 48, bottom: 46 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'hysteresis_zone_maintain_false' })
    })

    test('a half tank: heats at night price', () => {
      const boiler = startAt(at(MONDAY, '03:00'))
      boiler.temperatures({ top: 50, bottom: 30 })
      expect(boiler.statusNow().plan.shortfallBaths).toBeGreaterThan(1)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_night' })
      // The top reaches the night limit: stop
      boiler.temperatures({ top: 55, bottom: 54 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'plan_night_reached' })
    })

    test('the night stops when nothing is missing, even under the night limit', () => {
      const boiler = startAt(at(SATURDAY, '03:00'))
      boiler.temperatures({ top: 50, bottom: 30 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_night' })
      boiler.temperatures({ top: 50, bottom: 50 })
      expect(boiler.statusNow().plan.shortfallBaths).toBe(0)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'plan_night_met' })
    })

    test('a half tank in the day: starts late enough to finish by 19:30', () => {
      const boiler = startAt(at(MONDAY, '12:00'))
      boiler.temperatures({ top: 50, bottom: 30 })
      const plan = boiler.statusNow().plan
      expect(plan.shortfallBaths).toBeGreaterThan(1)
      expect(plan.heatMinutes).toBeGreaterThan(30)
      // Start = 19:30 - the model's minutes - the 15 min margin
      const start = new Date(at(MONDAY, '19:30')).getTime() - (plan.heatMinutes + PLAN.startMarginMinutes) * MIN
      expect(plan.nextStart).toBe(start)
      expect(start).toBeGreaterThan(Date.now())
      // Not before the start
      boiler.run(start - Date.now() - MIN)
      expect(boiler.relay()?.state ?? false).toBe(false)
      boiler.run(MIN)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
      // The window stays open while it heats, also when the model moves the start
      boiler.temperatures({ top: 50, bottom: 38 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
    })

    test('an empty tank in the day: an earlier start than a half tank', () => {
      const half = startAt(at(MONDAY, '12:00'))
      half.temperatures({ top: 50, bottom: 40 })
      const halfStart = half.statusNow().plan.nextStart
      jest.clearAllTimers()

      const empty = startAt(at(MONDAY, '12:00'))
      // Over emergencyMin (30 °C), so only the plan acts
      empty.temperatures({ top: 48, bottom: 31 })
      const plan = empty.statusNow().plan
      expect(plan.nextStart).toBeLessThan(halfStart)
      expect(empty.relay()?.state ?? false).toBe(false)
      empty.run(plan.nextStart - Date.now())
      expect(empty.relay()).toMatchObject({ state: true, reason: 'plan_day' })
    })

    test('more than the tank holds: the rest is heated during the baths', () => {
      const boiler = startAt(at(MONDAY, '12:00'))
      boiler.override(6)
      boiler.temperatures({ top: 55, bottom: 52 })
      const plan = boiler.statusNow().plan
      expect(plan.targetBaths).toBe(7)
      expect(plan.shortfallBaths).toBeGreaterThan(2)
      // Little more fits before the evening: the window opens just before 19:30
      expect(plan.nextStart).toBeLessThanOrEqual(new Date(at(MONDAY, '19:30')).getTime())
      expect(plan.nextStart).toBeGreaterThanOrEqual(new Date(at(MONDAY, '19:00')).getTime())
      boiler.run(7 * HOUR + 30 * MIN - MIN)
      expect(boiler.relay()?.state ?? false).toBe(false)
      // 19:35: a bath cools the top under the limit (too slowly for the draw
      // rule); the plan starts the element
      boiler.run(5 * MIN, () => ({ top: 51, bottom: 51 }))
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
    })

    test('the night hold still holds the plan, and a draw in it still starts the element (#1976)', () => {
      const boiler = startAt(at(MONDAY, '21:20'))
      boiler.temperatures({ top: 48, bottom: 45 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
      // The plan's next start is the end of the hold, 22:15
      expect(boiler.statusNow().plan.nextStart).toBe(new Date(at(MONDAY, '22:15')).getTime())
      // A draw: the bottom falls 3 K within 10 min
      boiler.temperatures({ top: 48, bottom: 41 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'draw_heating' })
    })
  })

  describe('"Бани довечера" overrides the need for one evening', () => {
    test('the value replaces the need, is retained for Home Assistant and clears itself at midnight', () => {
      const boiler = startAt(at(MONDAY, '12:00'), { persisted: { eveningBaths: mondays([3, 3, 3, 3]) } })
      boiler.temperatures({ top: 55, bottom: 40 })
      boiler.override('5')
      expect(boiler.overrideStatus()).toMatchObject({ payload: { value: 5, date: MONDAY }, options: { retain: true } })
      expect(boiler.status().plan).toMatchObject({ need: 5, needSource: 'override', override: 5, targetBaths: 6 })
      expect(boiler.persistedCache.eveningOverride).toEqual({ date: MONDAY, baths: 5 })

      // Midnight: it clears, and the next evening uses its own need again
      boiler.run(12 * HOUR + 2 * MIN)
      expect(boiler.persistedCache.eveningOverride).toBeNull()
      expect(boiler.overrideStatus()).toMatchObject({ payload: { value: null }, options: { retain: true } })
      expect(boiler.statusNow().plan).toMatchObject({ date: '2031-11-25', needSource: 'season', override: null })
    })

    test('a value kept over a restart: still in force the same day, cleared on a later day', () => {
      const same = startAt(at(MONDAY, '15:00'), { persisted: { eveningOverride: { date: MONDAY, baths: 4 } } })
      same.temperatures({ top: 55, bottom: 40 })
      expect(same.overrideStatus().payload).toEqual({ value: 4, date: MONDAY })
      expect(same.statusNow().plan).toMatchObject({ need: 4, needSource: 'override' })
      jest.clearAllTimers()

      const later = startAt(at('2031-11-25', '09:00'), { persisted: { eveningOverride: { date: MONDAY, baths: 4 } } })
      expect(later.persistedCache.eveningOverride).toBeNull()
      expect(later.overrideStatus().payload).toEqual({ value: null, date: null })
    })

    test('the Home Assistant number writes and reads the topics of the plan', () => {
      const discovery = require(path.resolve(__dirname, '../../../config/automations/ha_discovery.js')).bots
      const number = discovery.boilerEveningBathsHaDiscovery.input.params.payload
      expect(number).toMatchObject({
        name: 'Бани довечера',
        command_topic: PLAN.overrideSetTopic,
        state_topic: PLAN.overrideStatusTopic,
        min: 0,
        max: PLAN.overrideMaxBaths
      })
      expect(number.device.identifiers).toBe('boiler_eldom_200l')
      // What Home Assistant sends for 3.5
      const boiler = startAt(at(MONDAY, '12:00'))
      boiler.temperatures({ top: 55, bottom: 40 })
      boiler.override(JSON.parse(number.command_template.replace('{{ value }}', '3.5')))
      expect(boiler.status().plan).toMatchObject({ need: 3.5, needSource: 'override' })
    })

    test('a bad value is refused and the need stays', () => {
      const boiler = startAt(at(MONDAY, '12:00'))
      boiler.temperatures({ top: 55, bottom: 40 })
      boiler.override('many')
      boiler.override(-1)
      boiler.override({ value: 99 })
      expect(boiler.persistedCache.eveningOverride ?? null).toBeNull()
      expect(boiler.statusNow().plan).toMatchObject({ need: 2.4, needSource: 'season' })
      boiler.override({ value: 0 }) // nobody at home tonight
      expect(boiler.status().plan).toMatchObject({ need: 0, needSource: 'override' })
    })
  })

  describe('every plan start is still blocked by the safety gates', () => {
    // In the day window with a big shortfall: the plan wants to heat
    const inWindow = (config = CONFIG) => {
      const boiler = startAt(at(MONDAY, '19:20'), { config })
      boiler.override(6)
      return boiler
    }

    test('the plan heats here when nothing blocks it', () => {
      const boiler = inWindow()
      boiler.temperatures({ top: 50, bottom: 30 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
    })

    test('maxSafe', () => {
      const boiler = inWindow({ ...CONFIG, maxSafe: 52, hotWaterLimit: 60 })
      boiler.temperatures({ top: 52, bottom: 30 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'safety_shutoff_overheated' })
    })

    test('the top limit: a plan limit above hotWaterLimit is capped', () => {
      const config = { ...CONFIG, eveningPlan: { ...PLAN, dayLimit: 70, nightLimit: 70 } }
      const day = inWindow(config)
      day.temperatures({ top: 55, bottom: 30 })
      expect(day.relay()).toMatchObject({ state: false, reason: 'plan_day_reached' })
      jest.clearAllTimers()
      const night = startAt(at(MONDAY, '03:00'), { config })
      night.temperatures({ top: 55, bottom: 30 })
      expect(night.relay()).toMatchObject({ state: false, reason: 'plan_night_reached' })
    })

    test('old readings', () => {
      const boiler = inWindow()
      boiler.temperatures({ top: 50, bottom: 30 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
      // No reading for over 10 min: the element stops, the plan has no number
      jest.advanceTimersByTime(11 * MIN)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
      expect(boiler.status().plan.need).toBeNull()
    })

    test('the phase A gate', () => {
      const boiler = inWindow()
      boiler.phaseA(25)
      boiler.temperatures({ top: 50, bottom: 30 })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
    })
  })

  describe('review fixes', () => {
    test('a plan start is not stopped when the next reading moves the planned start a little later', () => {
      const boiler = startAt(at(MONDAY, '15:00'))
      boiler.override(6)
      boiler.temperatures({ top: 50, bottom: 30 })
      const first = boiler.statusNow().plan.nextStart
      expect(first).toBeGreaterThan(Date.now())
      // Up to the planned start: the element starts on the plan
      boiler.run(first - Date.now(), () => null)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
      // The bottom warms a little: less to heat, so the plan would start later
      boiler.run(2 * MIN, () => ({ top: 50, bottom: 33 }))
      expect(boiler.statusNow().plan.shortfallBaths).toBeGreaterThan(0)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
    })

    test('no plan run without the bottom reading (a start with only the top)', () => {
      const boiler = startAt(at(MONDAY, '03:00'))
      boiler.top(54)
      expect(boiler.relay()?.reason).not.toBe('plan_night')
      expect(boiler.relay()?.state ?? false).toBe(false)
      boiler.temperatures({ top: 54, bottom: 52 })
      expect(boiler.relay()?.reason).not.toBe('plan_night')
    })

    test('the shortfall leaves out the baths already taken this evening', () => {
      const boiler = startAt(at(MONDAY, '17:55'))
      boiler.override(1.5) // target 2.5 baths
      boiler.temperatures({ top: 55, bottom: 50 })
      // Some baths later, no heating: the tank is partly used
      boiler.run(2 * HOUR, (t) => t > 90 * MIN ? { top: 52, bottom: 20 } : null)
      const plan = boiler.statusNow().plan
      const used = boilerPlan.eveningBaths({
        start: { top: 55, bottom: 50 },
        end: { top: 52, bottom: 20 },
        elementKwh: 0,
        hours: 2,
        standbyW: 40,
        cold: 14.6,
        bathLitres: 65,
        bathTempC: 40
      })
      expect(used).toBeGreaterThan(1)
      const expected = Math.max(0, 2.5 - used - plan.bathsReady)
      expect(plan.shortfallBaths).toBeCloseTo(expected, 0)
      expect(plan.shortfallBaths).toBeLessThan(2.5 - plan.bathsReady - 0.5)
    })

    test('a plan run stops when the target is met, though the comfort band is not over', () => {
      const boiler = startAt(at(SATURDAY, '03:00'))
      boiler.temperatures({ top: 50, bottom: 30 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_night' })
      // Inside the comfort band (47-50 °C), but the plan target is met
      boiler.top(49)
      expect(boiler.relay()).toMatchObject({ state: true })
      boiler.temperatures({ top: 49, bottom: 49 })
      expect(boiler.statusNow().plan.shortfallBaths).toBe(0)
      expect(boiler.relay().state).toBe(false)
    })

    test('a restart in the evening keeps the measurement', () => {
      const first = startAt(at(MONDAY, '17:55'))
      first.temperatures({ top: 55, bottom: 50 })
      first.meter(1000)
      first.run(2 * HOUR, (t) => t > 60 * MIN ? { top: 50, bottom: 35 } : null)
      const saved = JSON.parse(JSON.stringify(first.persistedCache))
      expect(saved.eveningRun).toMatchObject({ date: MONDAY, start: { top: 55, bottom: 50 }, meterStart: 1000 })
      jest.clearAllTimers()

      // The bot starts again at 20:00 and finishes the evening at midnight
      const second = startAt(at(MONDAY, '20:00'), { persisted: saved })
      second.temperatures({ top: 50, bottom: 35 })
      second.meter(1002)
      second.run(4 * HOUR + 10 * MIN, (t) => {
        if (t % (5 * MIN) === 0) second.meter(1002 + Math.min(2, t / (2 * HOUR)))
        return t >= 3 * HOUR ? { top: 40, bottom: 20 } : null
      })
      const expected = boilerPlan.eveningBaths({
        start: { top: 55, bottom: 50 },
        end: { top: 40, bottom: 20 },
        elementKwh: 4,
        hours: 6,
        standbyW: 40,
        cold: 14.6,
        bathLitres: 65,
        bathTempC: 40
      })
      expect(second.persistedCache.eveningBaths[MONDAY]).toBeCloseTo(expected, 1)
      expect(second.persistedCache.eveningRun).toBeNull()
    })

    test('the last 4 same weekdays within the kept history count, even 63 days back', () => {
      const history = Object.fromEntries(['2031-09-22', '2031-09-29', '2031-10-06', '2031-10-13']
        .map((date, i) => [date, [4, 4, 4, 4][i]]))
      const boiler = startAt(at(MONDAY, '12:00'), { persisted: { eveningBaths: history } })
      boiler.temperatures({ top: 55, bottom: 40 })
      expect(boiler.statusNow().plan).toMatchObject({ need: 4, needSource: 'history' })
    })

    test('manual_on through old readings with no meter: the evening is not stored', () => {
      const boiler = startAt(at(MONDAY, '17:55'))
      boiler.temperatures({ top: 40, bottom: 30 })
      boiler.deliver(CONFIG.controlModeTopic, 'manual_on')
      expect(boiler.relay()).toMatchObject({ state: true })
      boiler.run(2 * HOUR)
      // The readings stop for an hour, the element keeps running
      jest.advanceTimersByTime(HOUR)
      boiler.run(3 * HOUR + 10 * MIN, (t) => t > 3 * HOUR ? { top: 50, bottom: 45 } : null)
      expect(boiler.persistedCache.eveningBaths?.[MONDAY]).toBeUndefined()
    })

    test('at the top limit the plan reports no next start', () => {
      const boiler = startAt(at(MONDAY, '03:00'))
      boiler.override(8)
      boiler.temperatures({ top: 55, bottom: 30 })
      const plan = boiler.statusNow().plan
      expect(plan.shortfallBaths).toBeGreaterThan(0)
      expect(plan.nextStart).toBeNull()
    })

    test('the last 4 same weekdays count with no age cutoff (the oldest one 77 days back)', () => {
      const history = Object.fromEntries(['2031-09-08', '2031-10-06', '2031-10-13', '2031-11-03'].map((date) => [date, 4]))
      const boiler = startAt(at(MONDAY, '12:00'), { persisted: { eveningBaths: history } })
      boiler.temperatures({ top: 55, bottom: 40 })
      expect(boiler.statusNow().plan).toMatchObject({ need: 4, needSource: 'history' })
    })

    test('a plan_night run stops when the night window closes', () => {
      const boiler = startAt(at(SATURDAY, '05:00'))
      boiler.temperatures({ top: 48, bottom: 30 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_night' })
      boiler.run(65 * MIN, () => ({ top: 48.5, bottom: 30 }))
      expect(boiler.relay()).toMatchObject({ state: false })
    })

    test('a comfort run is not stopped by the plan below the comfort target', () => {
      const boiler = startAt(at(SATURDAY, '03:00'))
      boiler.override(0)
      boiler.temperatures({ top: 46.9, bottom: 47 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
      boiler.temperatures({ top: 47.5, bottom: 47.5 })
      expect(boiler.statusNow().plan.shortfallBaths).toBe(0)
      expect(boiler.relay().state).toBe(true)
    })

    test('the day window is not latched while the load gate holds the start back', () => {
      const boiler = startAt(at(MONDAY, '15:00'))
      boiler.override(6)
      boiler.phaseA(25)
      boiler.temperatures({ top: 50, bottom: 30 })
      const first = boiler.statusNow().plan.nextStart
      expect(first).toBeGreaterThan(Date.now())
      // Held back past the planned start
      boiler.run(first - Date.now() + 10 * MIN, () => { boiler.phaseA(25); return null })
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
      // A lower need moves the planned start later; the gate clears
      boiler.override(2)
      boiler.phaseA(5)
      boiler.run(MIN, () => { boiler.phaseA(5); return null })
      const later = boiler.statusNow().plan.nextStart
      expect(later).toBeGreaterThan(Date.now())
      expect(boiler.relay().state).toBe(false)
    })

    test('no next start while the restart hysteresis at the top limit blocks it', () => {
      const boiler = startAt(at(MONDAY, '03:00'))
      boiler.override(8)
      boiler.temperatures({ top: 55, bottom: 30 })
      boiler.temperatures({ top: 53, bottom: 30 })
      expect(boiler.relay().state).toBe(false)
      const plan = boiler.statusNow().plan
      expect(plan.shortfallBaths).toBeGreaterThan(0)
      expect(plan.nextStart).toBeNull()
    })

    test('a restart just before midnight with a continuous meter keeps the evening', () => {
      const first = startAt(at(MONDAY, '17:55'))
      first.temperatures({ top: 55, bottom: 50 })
      first.meter(1000)
      first.run(5 * HOUR + 57 * MIN)
      const saved = JSON.parse(JSON.stringify(first.persistedCache))
      jest.clearAllTimers()
      // Last tick 23:52, back at 23:59
      const second = startAt(at(MONDAY, '23:59'), { persisted: saved })
      second.temperatures({ top: 40, bottom: 20 })
      second.meter(1003)
      second.run(3 * MIN, () => { second.meter(1003); return null })
      expect(second.persistedCache.eveningBaths[MONDAY]).toBeGreaterThan(0)
    })

    test('midnight adds the energy since the last tick before it closes the evening (no meter)', () => {
      // The element runs the last N minutes of the evening
      const kwh = (minutes) => {
        const boiler = startAt(at(MONDAY, '17:55'))
        boiler.temperatures({ top: 50, bottom: 45 })
        boiler.run((365 - minutes) * MIN)
        boiler.deliver(CONFIG.controlModeTopic, 'manual_on')
        boiler.run(minutes * MIN + 2 * MIN)
        const last = boiler.statusNow().plan.lastEvening
        jest.clearAllTimers()
        return last?.elementKwh
      }
      // The element runs for the last minute before midnight: its energy counts
      expect(kwh(1)).toBeGreaterThan(kwh(0))
      expect(kwh(2)).toBeGreaterThan(kwh(1))
    })

    test('an override cleared at midnight while the bot is disabled is published when it is enabled again', () => {
      jest.useFakeTimers({ now: new Date(at(MONDAY, '20:00')) })
      let enabled = true
      const published = []
      const subscriptions = new Map()
      const persistedCache = { controlMode: 'automatic', manualOverrideExpires: null }
      require('./boiler-controller')('boilerController', { ...CONFIG, verbose: false })
        .start({
          mqtt: {
            subscribe: (topic, callback) => { subscriptions.set(topic, callback) },
            publish: (topic, payload, options) => { if (enabled) published.push({ topic, payload, options }) }
          },
          persistedCache,
          isEnabled: () => enabled
        })
      subscriptions.get(PLAN.overrideSetTopic)(3)
      expect(published.filter(m => m.topic === PLAN.overrideStatusTopic).at(-1).payload).toMatchObject({ value: 3 })
      enabled = false
      jest.advanceTimersByTime(5 * HOUR)
      expect(persistedCache.eveningOverride).toBeNull()
      enabled = true
      jest.advanceTimersByTime(2 * MIN)
      expect(published.filter(m => m.topic === PLAN.overrideStatusTopic).at(-1).payload).toEqual({ value: null, date: null })
    })
  })

  describe('a restart during a plan run (#2072)', () => {
    // A running plan run, and its saved state as the state file has it
    const planRunAt = (localIso, temperatures, override) => {
      const boiler = startAt(localIso)
      if (override !== undefined) boiler.override(override)
      boiler.temperatures(temperatures)
      expect(boiler.relay()).toMatchObject({ state: true, reason: expect.stringMatching(/^plan_/) })
      jest.advanceTimersByTime(MIN)
      const saved = JSON.parse(JSON.stringify(boiler.persistedCache))
      jest.clearAllTimers()
      return saved
    }

    test('the element stops when nothing is missing, inside the comfort band', () => {
      const persisted = planRunAt(at(SATURDAY, '03:00'), { top: 49, bottom: 30 })
      expect(persisted.planRun).toEqual({ window: 'plan_night', date: SATURDAY })
      const boiler = startAt(at(SATURDAY, '03:05'), { persisted, contactor: true })
      boiler.temperatures({ top: 49, bottom: 31 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_night' })
      boiler.temperatures({ top: 49, bottom: 49 })
      expect(boiler.relay()).toMatchObject({ state: false })
      expect(boiler.persistedCache.planRun).toBeNull()
      expect(boiler.switches()).toBe(1)
    })

    test('a comfort run stays a comfort run', () => {
      const first = startAt(at(SATURDAY, '03:00'))
      first.override(0)
      first.temperatures({ top: 46.9, bottom: 47 })
      expect(first.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
      const persisted = JSON.parse(JSON.stringify(first.persistedCache))
      expect(persisted.planRun ?? null).toBeNull()
      jest.clearAllTimers()
      const boiler = startAt(at(SATURDAY, '03:05'), { persisted, contactor: true })
      boiler.temperatures({ top: 47.5, bottom: 47.5 })
      expect(boiler.relay().state).toBe(true)
    })

    test.each([
      ['night', '03:00', '03:05'],
      ['day', '19:20', '19:25']
    ])('%s: the restart never switches the element, in any order of the first messages', (_, before, after) => {
      const persisted = planRunAt(at(MONDAY, before), { top: 50, bottom: 30 }, 6)
      const contactor = (b) => b.deliver(CONFIG.contactorStatusTopic, { state: true })
      const top = (b) => b.top(50)
      const bottom = (b) => b.bottom(30)
      for (const order of [
        [contactor, top, bottom], [contactor, bottom, top], [top, contactor, bottom],
        [top, bottom, contactor], [bottom, contactor, top], [bottom, top, contactor]
      ]) {
        const boiler = startAt(at(MONDAY, after), { persisted: structuredClone(persisted), contactor: null })
        for (const send of order) {
          send(boiler)
          jest.advanceTimersByTime(MIN / 6)
        }
        expect(boiler.offCommands()).toBe(0)
        expect(boiler.persistedCache.planRun).not.toBeNull()
        jest.clearAllTimers()
      }
    })

    test('day: the window stays open though the plan would now start later', () => {
      const persisted = planRunAt(at(MONDAY, '19:20'), { top: 50, bottom: 30 }, 6)
      persisted.eveningOverride = { date: MONDAY, baths: 2 }
      const boiler = startAt(at(MONDAY, '15:00'), { persisted, contactor: true })
      boiler.temperatures({ top: 50, bottom: 33 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
    })

    test('the contactor status is late: the saved run is not cleared before it comes', () => {
      const persisted = planRunAt(at(SATURDAY, '03:00'), { top: 49, bottom: 30 })
      const boiler = startAt(at(SATURDAY, '03:05'), { persisted, contactor: null })
      boiler.temperatures({ top: 49, bottom: 31 })
      jest.advanceTimersByTime(30 * 1000)
      expect(boiler.persistedCache.planRun).toEqual({ window: 'plan_night', date: SATURDAY })
      boiler.deliver(CONFIG.contactorStatusTopic, { state: true })
      boiler.temperatures({ top: 49, bottom: 49 })
      expect(boiler.relay()).toMatchObject({ state: false })
    })

    test('a restart as the night window closes: no OFF before the bottom reading is here', () => {
      const persisted = planRunAt(at(MONDAY, '05:58'), { top: 49, bottom: 30.5 })
      const boiler = startAt(at(MONDAY, '06:00'), { persisted, contactor: true })
      boiler.top(49)
      expect(boiler.offCommands()).toBe(0)
      boiler.bottom(29.9)
      expect(boiler.offCommands()).toBe(0)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'emergency_heating_bottom_cold' })
    })

    test('the window closed and the readings are here: the element stops', () => {
      const persisted = planRunAt(at(MONDAY, '05:58'), { top: 49, bottom: 35 })
      const boiler = startAt(at(MONDAY, '06:00'), { persisted, contactor: true })
      boiler.temperatures({ top: 49, bottom: 35 })
      expect(boiler.relay().state).toBe(false)
    })

    test('the boiler meter comes after the temperatures: no OFF and ON', () => {
      const persisted = planRunAt(at(MONDAY, '20:30'), { top: 49, bottom: 35 }, 3.5)
      // The model's energy is too high: with it nothing would be missing
      persisted.eveningRun = {
        date: MONDAY, startAt: Date.parse(at(MONDAY, '18:00')), start: { top: 50, bottom: 40 }, cold: 14.6,
        meterStart: 1000, estKwh: 9, lastAt: Date.parse(at(MONDAY, '20:30')), broken: null, unmeasured: null
      }
      const start = () => {
        const boiler = startAt(at(MONDAY, '20:31'), { persisted: structuredClone(persisted), contactor: true })
        boiler.temperatures({ top: 49, bottom: 35 })
        return boiler
      }
      const boiler = start()
      boiler.meter(1001)
      boiler.temperatures({ top: 49, bottom: 35 })
      expect(boiler.offCommands()).toBe(0)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
      jest.clearAllTimers()
      // No meter: the plan decides without it after 2 min
      const without = start()
      without.run(3 * MIN)
      expect(without.relay().state).toBe(false)
    })

    test('the top at the limit ends the saved run at once', () => {
      const first = startAt(at(MONDAY, '16:45'))
      first.override(8)
      first.temperatures({ top: 50, bottom: 38 })
      first.run(3 * HOUR)
      expect(first.relay()).toMatchObject({ state: true, reason: 'plan_day' })
      first.top(55)
      expect(first.relay().state).toBe(false)
      expect(first.persistedCache.planRun).toBeNull()
    })

    test('the element was switched off while the bot was down: the day window is not kept open', () => {
      const persisted = planRunAt(at(MONDAY, '19:20'), { top: 50, bottom: 30 }, 6)
      persisted.eveningOverride = { date: MONDAY, baths: 2 }
      const boiler = startAt(at(MONDAY, '15:00'), { persisted, contactor: false })
      boiler.temperatures({ top: 50, bottom: 33 })
      expect(boiler.switches()).toBe(0)
    })

    test('an OFF by a mode ends the saved run too', () => {
      const boiler = startAt(at(MONDAY, '03:00'))
      boiler.temperatures({ top: 49, bottom: 30 })
      expect(boiler.persistedCache.planRun).not.toBeNull()
      boiler.deliver(CONFIG.controlModeTopic, 'manual_off')
      expect(boiler.relay().state).toBe(false)
      expect(boiler.persistedCache.planRun).toBeNull()
    })

    test('switching the bot off ends the saved run', () => {
      const bot = require('./boiler-controller')('boilerController', { ...CONFIG, verbose: false })
      jest.useFakeTimers({ now: new Date(at(MONDAY, '03:00')) })
      const persistedCache = { controlMode: 'automatic', planRun: { window: 'plan_night', date: MONDAY } }
      bot.start({ mqtt: { subscribe: () => {}, publish: () => {} }, persistedCache })
      expect(persistedCache.planRun).toEqual({ window: 'plan_night', date: MONDAY })
      bot.onDisable()
      expect(persistedCache.planRun).toBeNull()
    })

    test('the element is off after the restart: the saved run is over', () => {
      const persisted = planRunAt(at(SATURDAY, '03:00'), { top: 49, bottom: 30 })
      const boiler = startAt(at(SATURDAY, '12:00'), { persisted, contactor: false })
      boiler.temperatures({ top: 52, bottom: 50 })
      expect(boiler.persistedCache.planRun).toBeNull()
      expect(boiler.switches()).toBe(0)
    })

    test('no readings after the restart: the element stops after 10 min', () => {
      const persisted = planRunAt(at(SATURDAY, '03:00'), { top: 49, bottom: 30 })
      const boiler = startAt(at(SATURDAY, '03:05'), { persisted, contactor: true })
      boiler.top(49)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_night' })
      jest.advanceTimersByTime(11 * MIN)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
    })

    // Only the bottom reading is missing; a fresh top comes every 10 s
    const topOnly = (boiler, ms) => {
      const from = Date.now()
      while (boiler.relay()?.state !== false && Date.now() - from < ms) {
        jest.advanceTimersByTime(10 * 1000)
        boiler.top(49)
      }
      return Date.now() - from
    }

    test.each([
      ['in the window', '03:05'],
      ['after the window closed', '06:00']
    ])('the bottom reading never comes after the restart (%s): the element stops after 10 min', (_, after) => {
      const persisted = planRunAt(at(SATURDAY, '03:00'), { top: 49, bottom: 30 })
      const boiler = startAt(at(SATURDAY, after), { persisted, contactor: true })
      boiler.top(49)
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_night' })
      const ms = topOnly(boiler, HOUR)
      expect(ms).toBeGreaterThanOrEqual(10 * MIN)
      expect(ms).toBeLessThanOrEqual(10 * MIN + 30 * 1000)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
      // It stays off while only the top comes
      for (let i = 0; i < 60; i++) {
        jest.advanceTimersByTime(MIN)
        boiler.top(49)
      }
      expect(boiler.relay().state).toBe(false)
      expect(boiler.switches()).toBe(1)
    })

    test.each([
      ['the window closes before the reading is old: it stops with the window', '05:55', 5, null],
      ['the reading gets old before the window closes: it stops after 10 min', '05:45', 10, 'input_stale'],
      ['long before the window closes: it stops after 10 min', '03:00', 10, 'input_stale']
    ])('the bottom reading stops during a run, %s', (_, from, minutes, reason) => {
      const boiler = startAt(at(MONDAY, from))
      boiler.temperatures({ top: 49, bottom: 35 })
      expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_night' })
      const ms = topOnly(boiler, HOUR)
      expect(ms).toBeGreaterThanOrEqual(minutes * MIN)
      expect(ms).toBeLessThanOrEqual(minutes * MIN + 30 * 1000)
      expect(boiler.relay().state).toBe(false)
      if (reason) expect(boiler.relay().reason).toBe(reason)
      expect(boiler.persistedCache.planRun).toBeNull()
    })

    test('the bottom reading stops in a run that goes on from before a restart: the element stops after 10 min', () => {
      const persisted = planRunAt(at(SATURDAY, '03:00'), { top: 49, bottom: 30 })
      const boiler = startAt(at(SATURDAY, '03:05'), { persisted, contactor: true })
      boiler.temperatures({ top: 49, bottom: 30 })
      const ms = topOnly(boiler, HOUR)
      expect(ms).toBeLessThanOrEqual(10 * MIN + 30 * 1000)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
    })

    test('one bottom reading has a time in the future and no more come: the element stops after 10 min', () => {
      const boiler = startAt(at(SATURDAY, '03:00'))
      boiler.temperatures({ top: 49, bottom: 30 })
      boiler.deliver(CONFIG.temperatureBottomTopic, { state: 30, _tz: Date.now() + HOUR })
      expect(boiler.relay().state).toBe(true)
      expect(topOnly(boiler, HOUR)).toBeLessThanOrEqual(10 * MIN + 30 * 1000)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
    })

    test("the day run of an earlier date does not open today's window", () => {
      const persisted = planRunAt(at(MONDAY, '19:20'), { top: 50, bottom: 30 }, 6)
      expect(persisted.planRun).toEqual({ window: 'plan_day', date: MONDAY })
      // With the meter in the evening's measurement the bot waits for it for 2 min
      persisted.eveningRun = {
        date: MONDAY, startAt: Date.parse(at(MONDAY, '18:00')), start: { top: 50, bottom: 40 }, cold: 14.6,
        meterStart: 1000, estKwh: 1, lastAt: Date.parse(at(MONDAY, '19:20')), broken: null, unmeasured: null
      }
      const boiler = startAt(at('2031-11-25', '08:00'), { persisted, contactor: null })
      boiler.top(51)
      boiler.bottom(40)
      boiler.deliver(CONFIG.contactorStatusTopic, { state: true })
      boiler.temperatures({ top: 51, bottom: 40 })
      boiler.run(5 * MIN)
      expect(boiler.relay().state).toBe(false)
      expect(boiler.persistedCache.planRun).toBeNull()
    })

    // Another rule started the run and the plan goes on with it, so it is no plan run
    test.each([
      ['night, a cold bottom', '00:30', { top: 52, bottom: 25 }, { top: 52, bottom: 34 }],
      ['night, a cold top', '00:30', { top: 46, bottom: 34 }, { top: 51, bottom: 34 }],
      ['day, a cold top', '19:20', { top: 46, bottom: 30.5 }, { top: 51, bottom: 34 }]
    ])('%s started the run: the restart never switches the element, in any order', (_, from, cold, now) => {
      const first = startAt(at(MONDAY, from))
      first.override(6)
      first.temperatures(cold)
      first.temperatures(now)
      expect(first.relay()).toMatchObject({ state: true })
      expect(first.status().reason).toMatch(/^plan_/)
      expect(first.persistedCache.planRun).toBeNull()
      const persisted = JSON.parse(JSON.stringify(first.persistedCache))
      const time = Date.now()
      jest.clearAllTimers()
      const send = {
        contactor: (b) => b.deliver(CONFIG.contactorStatusTopic, { state: true }),
        top: (b) => b.top(now.top),
        bottom: (b) => b.bottom(now.bottom)
      }
      for (const order of [
        ['contactor', 'top', 'bottom'], ['contactor', 'bottom', 'top'], ['top', 'contactor', 'bottom'],
        ['top', 'bottom', 'contactor'], ['bottom', 'contactor', 'top'], ['bottom', 'top', 'contactor']
      ]) {
        const boiler = startAt(new Date(time + MIN).toISOString(), { persisted: structuredClone(persisted), contactor: null })
        for (const what of order) {
          send[what](boiler)
          jest.advanceTimersByTime(MIN / 6)
        }
        expect(`${order}: ${boiler.offCommands()} OFF`).toBe(`${order}: 0 OFF`)
        jest.clearAllTimers()
      }
    })

    test('the bottom never comes and another rule started the run: the element stops after 10 min', () => {
      const boiler = startAt(at(MONDAY, '12:00'), { contactor: true })
      boiler.top(49)
      expect(topOnly(boiler, HOUR)).toBeLessThanOrEqual(10 * MIN + 30 * 1000)
      expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
    })

    test('the day run of an earlier date in the night window: no OFF and ON', () => {
      const persisted = planRunAt(at(MONDAY, '19:20'), { top: 50, bottom: 30 }, 6)
      const boiler = startAt(at('2031-11-25', '00:05'), { persisted, contactor: true })
      boiler.top(51)
      boiler.bottom(35)
      expect(boiler.offCommands()).toBe(0)
    })

    test('the top is at the plan limit and the bottom is not here yet: the element stops at once', () => {
      const persisted = planRunAt(at(SATURDAY, '03:00'), { top: 49, bottom: 30 })
      const boiler = startAt(at(SATURDAY, '03:05'), { persisted, contactor: true })
      boiler.top(56)
      expect(boiler.relay().state).toBe(false)
    })

    test.each([5, 'plan_day', [], {}, { window: 'other', date: MONDAY }, { window: 'plan_night', date: '2031-02-30' }])(
      'a broken saved run %j is dropped', (planRun) => {
        const boiler = startAt(at(MONDAY, '12:00'), { persisted: { planRun }, contactor: true })
        expect(boiler.persistedCache.planRun).toBeNull()
        boiler.temperatures({ top: 52, bottom: 45 })
        expect(boiler.relay().state).toBe(false)
      })

    test('the saved state of the version before gets the new key', () => {
      const { version, default: defaultState, migrate } = require('./boiler-controller')('boilerController', CONFIG).persistedCache
      expect(version).toBe(2)
      const old = { controlMode: 'automatic', eveningBaths: { [MONDAY]: 2 }, eveningOverride: null, eveningRun: null }
      expect(migrate({ version, defaultState, state: old })).toEqual({ ...old, planRun: null, dayOpenDate: null, bottomRun: false, draw: null })
    })
  })

  describe('a restart keeps the open day window and a cold-bottom run (#2152)', () => {
    // Every order of the given names
    const orders = (names) => names.length < 2
      ? [names]
      : names.flatMap((name, i) => orders(names.filter((_, j) => j !== i)).map(rest => [name, ...rest]))
    // The state file of a running bot, which is then stopped
    const savedStateOf = (boiler) => {
      const saved = JSON.parse(JSON.stringify(boiler.persistedCache))
      jest.clearAllTimers()
      return saved
    }
    // The first messages after a restart, 10 s apart, in the given order
    const sendInOrder = (boiler, order, { top, bottom }) => {
      const send = {
        contactor: () => boiler.deliver(CONFIG.contactorStatusTopic, { state: true }),
        top: () => boiler.top(top),
        bottom: () => boiler.bottom(bottom)
      }
      for (const what of order) {
        send[what]()
        jest.advanceTimersByTime(10 * 1000)
      }
    }
    const FIRST_MESSAGES = orders(['contactor', 'top', 'bottom'])

    describe('the day window that opened during a comfort run', () => {
      // 18:15: the comfort rule starts the element at 46 °C. The plan goes on with it.
      const comfortRunInWindow = () => {
        const boiler = startAt(at(MONDAY, '18:15'))
        boiler.override(1)
        boiler.temperatures({ top: 46, bottom: 30.5 })
        expect(boiler.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
        boiler.run(41 * MIN, elapsed => ({
          top: 46 + 4.2 * elapsed / (41 * MIN), bottom: 30.5 + 6.5 * elapsed / (41 * MIN)
        }))
        expect(boiler.status()).toMatchObject({ heaterState: true, reason: 'plan_day' })
        expect(boiler.persistedCache.planRun).toBeNull()
        return boiler
      }

      test('without a restart the plan goes on', () => {
        const boiler = comfortRunInWindow()
        boiler.run(5 * MIN, () => ({ top: 50.2, bottom: 37 }))
        expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
        expect(boiler.switches()).toBe(1)
      })

      test.each(FIRST_MESSAGES)('a restart sends no OFF: %s, %s, %s', (...order) => {
        const persisted = savedStateOf(comfortRunInWindow())
        const boiler = startAt(at(MONDAY, '18:57'), { persisted, contactor: null })
        sendInOrder(boiler, order, { top: 50.2, bottom: 37 })
        boiler.temperatures({ top: 50.2, bottom: 37 })
        boiler.run(5 * MIN)
        expect(boiler.offCommands()).toBe(0)
        expect(boiler.relay()).toMatchObject({ state: true, reason: 'plan_day' })
        // It still ends when nothing is missing
        boiler.temperatures({ top: 52, bottom: 50 })
        expect(boiler.relay().state).toBe(false)
      })

      test('the element is off after the restart: the window is not kept open', () => {
        const persisted = savedStateOf(comfortRunInWindow())
        expect(persisted.dayOpenDate).toBe(MONDAY)
        const boiler = startAt(at(MONDAY, '18:57'), { persisted, contactor: false })
        boiler.temperatures({ top: 50.2, bottom: 37 })
        expect(boiler.persistedCache.dayOpenDate).toBeNull()
        expect(boiler.switches()).toBe(0)
      })

      test('a restart in manual_off: a later run does not get the window from before', () => {
        const first = comfortRunInWindow()
        first.deliver(CONFIG.controlModeTopic, 'manual_off')
        const boiler = startAt(at(MONDAY, '18:57'), { persisted: savedStateOf(first), contactor: false })
        boiler.temperatures({ top: 50.2, bottom: 37 })
        boiler.deliver(CONFIG.controlModeTopic, 'manual_on')
        expect(boiler.relay().state).toBe(true)
        boiler.deliver(CONFIG.controlModeTopic, 'automatic')
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'temperature_sufficient' })
      })

      test('a restart in manual_on with the element off: a later run does not get the window from before', () => {
        const persisted = savedStateOf(comfortRunInWindow())
        Object.assign(persisted, { controlMode: 'manual_on', manualOverrideExpires: Date.now() + HOUR })
        const boiler = startAt(at(MONDAY, '18:57'), { persisted, contactor: false })
        boiler.temperatures({ top: 50.2, bottom: 37 })
        expect(boiler.relay().state).toBe(true)
        boiler.deliver(CONFIG.controlModeTopic, 'automatic')
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'temperature_sufficient' })
      })

      test.each(FIRST_MESSAGES)('the window from before ends with the run: %s, %s, %s', (...order) => {
        const persisted = savedStateOf(comfortRunInWindow())
        const boiler = startAt(at(MONDAY, '18:55'), { persisted, contactor: null })
        sendInOrder(boiler, order, { top: 52, bottom: 45 })
        expect(boiler.relay().state).toBe(false)
        expect(boiler.persistedCache.dayOpenDate).toBeNull()
        // Hot water is missing again, but the planned start is not reached
        boiler.temperatures({ top: 50.2, bottom: 37 })
        expect(boiler.relay().state).toBe(false)
      })

      test('the planned start is reached during a cold-bottom run from before: the window stays open after it', () => {
        const persisted = savedStateOf(comfortRunInWindow())
        persisted.bottomRun = true
        const boiler = startAt(at(MONDAY, '19:10'), { persisted, contactor: true })
        boiler.temperatures({ top: 50.2, bottom: 32 })
        expect(boiler.relay()).toMatchObject({ state: true, reason: 'emergency_heating_bottom_cold' })
        // Now nothing is missing, so the plan alone has no start
        boiler.override(0)
        boiler.temperatures({ top: 55, bottom: 33 })
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'plan_day_reached' })
        expect(boiler.persistedCache.dayOpenDate).toBe(MONDAY)
      })

      test('a window from before is not a new one: no start near the limit after the run', () => {
        const persisted = savedStateOf(comfortRunInWindow())
        persisted.bottomRun = true
        const boiler = startAt(at(MONDAY, '19:10'), { persisted, contactor: true })
        boiler.override(6)
        boiler.temperatures({ top: 54.5, bottom: 32 })
        // Solar takes over as the cold-bottom run ends
        boiler.deliver(CONFIG.solarTemperatureTopic, { state: 61 })
        boiler.deliver(CONFIG.solarCirculationTopic, { state: true })
        boiler.temperatures({ top: 54.5, bottom: 33 })
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'solar_priority_available' })
        boiler.deliver(CONFIG.solarCirculationTopic, { state: false })
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'plan_day_reached' })
      })

      test('the window of an earlier date is not kept open', () => {
        const persisted = savedStateOf(comfortRunInWindow())
        const boiler = startAt(at('2031-11-25', '15:00'), { persisted, contactor: true })
        boiler.temperatures({ top: 50.2, bottom: 45 })
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'temperature_sufficient' })
      })

      test('the night hold still ends the run after a restart', () => {
        const persisted = savedStateOf(comfortRunInWindow())
        const boiler = startAt(at(MONDAY, '21:01'), { persisted, contactor: true })
        boiler.temperatures({ top: 50.2, bottom: 37 })
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
      })

      test.each([5, {}, [], '2031-02-30'])('a broken saved date %j is dropped', (dayOpenDate) => {
        const boiler = startAt(at(MONDAY, '15:00'), { persisted: { dayOpenDate }, contactor: true })
        expect(boiler.persistedCache.dayOpenDate).toBeNull()
      })
    })

    describe('a cold-bottom run', () => {
      const EXAMPLES = [
        ['in the night hold', '21:30', 48],
        ['with the top over the plan limit', '12:00', 57]
      ]
      const coldBottomRunAt = (hhmm, top) => {
        const boiler = startAt(at(MONDAY, hhmm))
        boiler.override(0)
        boiler.temperatures({ top, bottom: 28 })
        expect(boiler.relay()).toMatchObject({ state: true, reason: 'emergency_heating_bottom_cold' })
        return savedStateOf(boiler)
      }
      const restart = (persisted, contactor = true) =>
        startAt(new Date(Date.now() + MIN).toISOString(), { persisted, contactor })

      test.each(EXAMPLES.flatMap(example => FIRST_MESSAGES.map(order => [...example, order])))(
        '%s (%s, top %d °C): a restart sends no OFF, order %j', (_, hhmm, top, order) => {
          const boiler = restart(coldBottomRunAt(hhmm, top), null)
          sendInOrder(boiler, order, { top, bottom: 28 })
          expect(boiler.offCommands()).toBe(0)
          expect(boiler.relay()).toMatchObject({ state: true, reason: 'emergency_heating_bottom_cold' })
          // The run goes on to 33 °C, as without the restart
          boiler.bottom(32.9)
          expect(boiler.offCommands()).toBe(0)
          boiler.bottom(33)
          expect(boiler.relay().state).toBe(false)
          expect(boiler.persistedCache.bottomRun).toBe(false)
        })

      test.each(EXAMPLES)('%s: the first bottom reading is warm: the element stops', (_, hhmm, top) => {
        const boiler = restart(coldBottomRunAt(hhmm, top))
        boiler.top(top)
        expect(boiler.offCommands()).toBe(0)
        boiler.bottom(35)
        expect(boiler.relay().state).toBe(false)
      })

      test.each(EXAMPLES)('%s: the bottom reading never comes: the element stops after 10 min', (_, hhmm, top) => {
        const boiler = restart(coldBottomRunAt(hhmm, top))
        const from = Date.now()
        while (boiler.relay()?.state !== false && Date.now() - from < HOUR) {
          boiler.top(top)
          jest.advanceTimersByTime(10 * 1000)
        }
        expect(Date.now() - from).toBeGreaterThanOrEqual(10 * MIN)
        expect(Date.now() - from).toBeLessThanOrEqual(10 * MIN + 30 * 1000)
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
        expect(boiler.switches()).toBe(1)
      })

      test('the top limit of the automatic rules still stops it before the bottom reading', () => {
        const boiler = restart(coldBottomRunAt('12:00', 57))
        boiler.top(CONFIG.automaticTopStop)
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'top_at_limit' })
      })

      test('a run of another rule does not wait in the night hold', () => {
        const first = startAt(at(MONDAY, '20:58'))
        first.temperatures({ top: 46, bottom: 35 })
        expect(first.relay()).toMatchObject({ state: true, reason: 'comfort_heating_insufficient' })
        const boiler = startAt(at(MONDAY, '21:01'), { persisted: savedStateOf(first), contactor: true })
        boiler.top(46)
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
      })

      test('the element is off after the restart: no start without a bottom reading', () => {
        const boiler = restart(coldBottomRunAt('12:00', 57), false)
        boiler.top(57)
        expect(boiler.persistedCache.bottomRun).toBe(false)
        expect(boiler.switches()).toBe(0)
      })
    })

    test('switching the bot off drops both', () => {
      const bot = require('./boiler-controller')('boilerController', { ...CONFIG, verbose: false })
      jest.useFakeTimers({ now: new Date(at(MONDAY, '18:57')) })
      const persistedCache = { controlMode: 'automatic', dayOpenDate: MONDAY, bottomRun: true }
      bot.start({ mqtt: { subscribe: () => {}, publish: () => {} }, persistedCache })
      expect(persistedCache).toMatchObject({ dayOpenDate: MONDAY, bottomRun: true })
      bot.onDisable()
      expect(persistedCache).toMatchObject({ dayOpenDate: null, bottomRun: false })
    })
  })

  describe('a restart keeps a boost and a draw run (#2173)', () => {
    const orders = (names) => names.length < 2
      ? [names]
      : names.flatMap((name, i) => orders(names.filter((_, j) => j !== i)).map(rest => [name, ...rest]))
    // The time of the stop, as clearAllTimers sets the fake clock back
    let stoppedAt
    const savedStateOf = (boiler) => {
      stoppedAt = Date.now()
      const saved = JSON.parse(JSON.stringify(boiler.persistedCache))
      jest.clearAllTimers()
      return saved
    }
    // The first messages after a restart, 10 s apart, in the given order
    const sendInOrder = (boiler, order, { top, bottom, mode }) => {
      const send = {
        contactor: () => boiler.deliver(CONFIG.contactorStatusTopic, { state: true }),
        top: () => boiler.top(top),
        bottom: () => boiler.bottom(bottom),
        mode: () => boiler.deliver(CONFIG.controlModeTopic, mode)
      }
      for (const what of order) {
        send[what]()
        jest.advanceTimersByTime(10 * 1000)
      }
    }
    const later = (ms) => new Date(stoppedAt + ms).toISOString()

    describe('boost', () => {
      // In the night hold, where the automatic rules would not heat
      const savedBoost = () => {
        const boiler = startAt(at(MONDAY, '21:20'))
        boiler.temperatures({ top: 52, bottom: 40 })
        boiler.deliver(CONFIG.controlModeTopic, 'boost')
        expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
        return savedStateOf(boiler)
      }
      const restart = (contactor = true) => {
        const persisted = savedBoost()
        return startAt(later(MIN), { persisted, contactor })
      }

      test.each([
        ...orders(['contactor', 'top', 'bottom']),
        ...orders(['contactor', 'top', 'bottom', 'mode'])
      ].map(order => [order]))('a restart sends no OFF, order %j', (order) => {
        const boiler = restart(null)
        sendInOrder(boiler, order, { top: 52, bottom: 40, mode: 'boost' })
        boiler.temperatures({ top: 52, bottom: 40 })
        boiler.run(5 * MIN)
        expect(boiler.offCommands()).toBe(0)
        expect(boiler.status()).toMatchObject({ heaterState: true, reason: 'manual_boost', controlMode: 'boost' })
        // It still ends at its limit
        boiler.bottom(CONFIG.boostBottomTarget ?? 60)
        expect(boiler.relay().state).toBe(false)
        expect(boiler.status().controlMode).toBe('automatic')
      })

      test('no command at all goes out before both readings are here', () => {
        const boiler = restart()
        jest.advanceTimersByTime(MIN)
        boiler.bottom(40)
        jest.advanceTimersByTime(MIN)
        expect(boiler.relay()).toBeUndefined()
        expect(boiler.status()).toMatchObject({ heaterState: true, decision: true, reason: 'manual_boost' })
      })

      test('an element that was off gets no ON before both readings', () => {
        const boiler = restart(false)
        boiler.top(52)
        jest.advanceTimersByTime(MIN)
        expect(boiler.switches()).toBe(0)
        expect(boiler.status()).toMatchObject({ heaterState: false, reason: 'input_missing' })
        boiler.bottom(40)
        expect(boiler.relay()).toMatchObject({ state: true, reason: 'manual_boost' })
      })

      test.each([['top', 70], ['top', 85], ['bottom', 60]])('the first reading is at a limit (%s %d °C): the element stops at once', (input, value) => {
        const boiler = restart()
        boiler[input](value)
        expect(boiler.relay()).toMatchObject({ state: false })
        expect(boiler.switches()).toBe(1)
      })

      test.each([['top', 52], ['bottom', 40], [null, null]])('only the %s comes: the element stops after 10 min', (input, value) => {
        const boiler = restart()
        const from = Date.now()
        while (boiler.relay()?.state !== false && Date.now() - from < HOUR) {
          if (input) boiler[input](value)
          jest.advanceTimersByTime(10 * 1000)
        }
        expect(Date.now() - from).toBeGreaterThanOrEqual(10 * MIN)
        expect(Date.now() - from).toBeLessThanOrEqual(10 * MIN + 30 * 1000)
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
      })

      test('a boost that ran out during the stop is not kept on', () => {
        const persisted = savedBoost()
        const boiler = startAt(at('2031-11-25', '15:00'), { persisted, contactor: true })
        boiler.temperatures({ top: 52, bottom: 40 })
        expect(boiler.status().controlMode).toBe('automatic')
        expect(boiler.relay()).toMatchObject({ state: false })
      })
    })

    describe('a draw run', () => {
      // A fall of the bottom starts the element: [name, time, top, bottom]
      const EXAMPLES = [
        ['in the night hold', '21:20', 48, 40],
        ['in the night zone with nothing missing', '23:00', 52, 48],
        ['in the open day window', '19:20', 52, 45],
        ['in the middle of the day', '12:00', 48, 45]
      ]
      const savedDraw = (hhmm, top, bottom) => {
        const boiler = startAt(at(MONDAY, hhmm))
        boiler.override(hhmm === '19:20' ? 6 : 0)
        // The day window opens and the element is off: solar heats
        boiler.deliver(CONFIG.solarTemperatureTopic, { state: 70 })
        boiler.deliver(CONFIG.solarCirculationTopic, { state: true })
        boiler.temperatures({ top, bottom: bottom + 4 })
        jest.advanceTimersByTime(MIN)
        boiler.bottom(bottom)
        boiler.deliver(CONFIG.solarCirculationTopic, { state: false })
        expect(boiler.relay()).toMatchObject({ state: true, reason: 'draw_heating' })
        jest.advanceTimersByTime(MIN)
        return savedStateOf(boiler)
      }
      const TARGET = { '21:20': 50, '23:00': 55, '19:20': 55, '12:00': 50 }

      test.each(EXAMPLES.flatMap(example => orders(['contactor', 'top', 'bottom']).map(order => [...example, order])))(
        '%s (%s, top %d, bottom %d): the run goes on to its target, order %j', (_, hhmm, top, bottom, order) => {
          const persisted = savedDraw(hhmm, top, bottom)
          const boiler = startAt(later(MIN), { persisted, contactor: null })
          sendInOrder(boiler, order, { top, bottom })
          boiler.run(5 * MIN, () => ({ top, bottom }))
          expect(boiler.offCommands()).toBe(0)
          expect(boiler.status()).toMatchObject({ heaterState: true, reason: 'draw_heating' })
          boiler.temperatures({ top: TARGET[hhmm] - 0.1, bottom })
          expect(boiler.offCommands()).toBe(0)
          boiler.temperatures({ top: TARGET[hhmm], bottom })
          expect(boiler.persistedCache.draw).toBeNull()
        })

      test('a run of over 30 min is kept: the draw is as old as the last run of the bot', () => {
        const first = startAt(at(MONDAY, '12:00'))
        first.override(0)
        first.temperatures({ top: 46.5, bottom: 49 })
        first.temperatures({ top: 48, bottom: 45 })
        first.run(50 * MIN)
        expect(first.status()).toMatchObject({ heaterState: true, reason: 'draw_heating' })
        const persisted = savedStateOf(first)
        const boiler = startAt(later(5 * MIN), { persisted, contactor: true })
        boiler.temperatures({ top: 48, bottom: 45 })
        expect(boiler.status()).toMatchObject({ heaterState: true, reason: 'draw_heating' })
      })

      test.each([[29, true], [32, false]])('a stop of %d min: the draw is kept: %s', (stopMin, kept) => {
        const persisted = savedDraw('21:20', 48, 40)
        const boiler = startAt(later(stopMin * MIN), { persisted, contactor: true })
        boiler.temperatures({ top: 48, bottom: 40 })
        expect(boiler.status().heaterState).toBe(kept)
        expect(boiler.persistedCache.draw !== null).toBe(kept)
      })

      describe('the element is off after the restart: the draw does not start it', () => {
        test.each(orders(['contactor', 'top', 'bottom']).map(order => [order]))('order %j', (order) => {
          const persisted = savedDraw('21:20', 48, 40)
          const boiler = startAt(later(MIN), { persisted, contactor: null })
          const send = { contactor: () => boiler.deliver(CONFIG.contactorStatusTopic, { state: false }), top: () => boiler.top(48), bottom: () => boiler.bottom(40) }
          for (const what of order) {
            send[what]()
            jest.advanceTimersByTime(10 * 1000)
          }
          expect(boiler.switches()).toBe(0)
          expect(boiler.persistedCache.draw).toBeNull()
          // A new draw starts it as usual
          boiler.bottom(36.9)
          expect(boiler.relay()).toMatchObject({ state: true, reason: 'draw_heating' })
        })

        test('someone switched it off before the restart', () => {
          const first = startAt(later(0), { persisted: savedDraw('21:20', 48, 40), contactor: true })
          first.temperatures({ top: 48, bottom: 40 })
          jest.advanceTimersByTime(2 * MIN)
          first.deliver(CONFIG.contactorStatusTopic, { state: false })
          expect(first.status()).toMatchObject({ reason: 'external_off' })
          const persisted = savedStateOf(first)
          const boiler = startAt(later(3 * MIN), { persisted, contactor: false })
          boiler.temperatures({ top: 48, bottom: 40 })
          expect(boiler.switches()).toBe(0)
        })

        test('the load gate held it back before the restart', () => {
          const first = startAt(at(MONDAY, '21:20'), { persisted: {} })
          first.phaseA(30)
          first.temperatures({ top: 48, bottom: 44 })
          first.bottom(40)
          expect(first.relay()).toMatchObject({ state: false, reason: 'load_wait_phase_a' })
          const persisted = savedStateOf(first)
          const boiler = startAt(later(MIN), { persisted, contactor: false })
          boiler.temperatures({ top: 48, bottom: 40 })
          expect(boiler.switches()).toBe(0)
        })

        test('the contactor state never comes', () => {
          const persisted = savedDraw('21:20', 48, 40)
          const boiler = startAt(later(MIN), { persisted, contactor: null })
          boiler.temperatures({ top: 48, bottom: 40 })
          jest.advanceTimersByTime(2 * MIN)
          expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
        })
      })

      test.each(['manual_off', 'manual_on', 'vacation_3d', 'boost'])('%s forgets it, also over a restart', (mode) => {
        const persisted = savedDraw('21:20', 48, 40)
        const first = startAt(later(MIN), { persisted, contactor: true })
        first.temperatures({ top: 48, bottom: 40 })
        first.deliver(CONFIG.controlModeTopic, mode)
        expect(first.persistedCache.draw).toBeNull()
      })

      test('a manual mode that arrives after the first readings forgets it', () => {
        const persisted = savedDraw('21:20', 48, 40)
        const boiler = startAt(later(MIN), { persisted, contactor: null })
        sendInOrder(boiler, ['contactor', 'top', 'bottom', 'mode'], { top: 48, bottom: 40, mode: 'manual_off' })
        expect(boiler.relay()).toMatchObject({ state: false })
        boiler.deliver(CONFIG.controlModeTopic, 'automatic')
        expect(boiler.status()).toMatchObject({ heaterState: false, reason: 'night_tariff_hold' })
      })

      test('a reading that never comes stops it after 10 min', () => {
        const persisted = savedDraw('21:20', 48, 40)
        const boiler = startAt(later(MIN), { persisted, contactor: true })
        const from = Date.now()
        while (boiler.relay()?.state !== false && Date.now() - from < HOUR) {
          boiler.top(48)
          jest.advanceTimersByTime(10 * 1000)
        }
        expect(Date.now() - from).toBeLessThanOrEqual(10 * MIN + 30 * 1000)
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'input_stale' })
      })

      test.each([5, 'x', [], {}, { seenAt: 'x', aliveAt: 1 }, { seenAt: 8e15, aliveAt: 8e15 }])('a broken saved draw %j is dropped', (draw) => {
        const boiler = startAt(at(MONDAY, '21:20'), { persisted: { draw }, contactor: true })
        boiler.temperatures({ top: 48, bottom: 40 })
        expect(boiler.persistedCache.draw).toBeNull()
        expect(boiler.relay()).toMatchObject({ state: false, reason: 'night_tariff_hold' })
      })

      test('switching the bot off drops it', () => {
        jest.useFakeTimers({ now: new Date(at(MONDAY, '21:20')) })
        const bot = require('./boiler-controller')('boilerController', { ...CONFIG, verbose: false })
        const draw = { seenAt: Date.now() - MIN, aliveAt: Date.now() - MIN }
        const persistedCache = { controlMode: 'automatic', draw }
        bot.start({ mqtt: { subscribe: () => {}, publish: () => {} }, persistedCache })
        expect(persistedCache.draw).toMatchObject({ seenAt: draw.seenAt })
        bot.onDisable()
        expect(persistedCache.draw).toBeNull()
      })
    })
  })

  test('a restore after two midnights stores nothing (#2072)', () => {
    const first = startAt(at(MONDAY, '17:55'))
    first.temperatures({ top: 55, bottom: 50 })
    first.meter(1000)
    first.run(2 * HOUR)
    const saved = JSON.parse(JSON.stringify(first.persistedCache))
    jest.clearAllTimers()
    const restore = (date) => {
      const boiler = startAt(at(date, '00:00'), { persisted: structuredClone(saved) })
      boiler.temperatures({ top: 40, bottom: 20 })
      boiler.meter(1003)
      boiler.run(3 * MIN, () => { boiler.meter(1003); return null })
      expect(boiler.persistedCache.eveningRun).toBeNull()
      jest.clearAllTimers()
      return boiler.persistedCache.eveningBaths?.[MONDAY]
    }
    expect(restore('2031-11-25')).toBeGreaterThan(0)
    expect(restore('2031-11-26')).toBeUndefined()
  })

  describe('messages on the override topic (#2072)', () => {
    test.each([[{}], [{ baths: 3 }], [[]]])('%j is refused with a log line and the override stays', (payload) => {
      const boiler = startAt(at(MONDAY, '12:00'))
      boiler.override(4)
      const log = jest.spyOn(console, 'log').mockImplementation(() => {})
      boiler.override(payload)
      expect(log).toHaveBeenCalledWith(expect.stringContaining('evening baths refused'))
      log.mockRestore()
      expect(boiler.persistedCache.eveningOverride).toEqual({ date: MONDAY, baths: 4 })
      expect(boiler.overrideStatus().payload).toEqual({ value: 4, date: MONDAY })
    })

    test.each([[''], ['None'], [null], [{ value: null }], [{ value: '' }]])('%j clears the override', (payload) => {
      const boiler = startAt(at(MONDAY, '12:00'))
      boiler.override(4)
      boiler.override(payload)
      expect(boiler.persistedCache.eveningOverride).toBeNull()
      expect(boiler.overrideStatus().payload).toEqual({ value: null, date: null })
    })
  })
})
