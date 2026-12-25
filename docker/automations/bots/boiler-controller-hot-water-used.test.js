const { describe, test, expect, jest, afterEach } = require('@jest/globals')
const path = require('path')
const plan = require('../lib/boiler-plan')

// The committed bot config, so these tests check the live values.
const CONFIG = require(path.resolve(__dirname, '../../../config/automations/boiler-controller-config.js'))
  .bots.boilerController

const MIN = 60 * 1000
// Midday in winter: outside the night tariff hold. Cold water in November: 14.6 °C.
const MIDDAY = '2026-11-02T12:00:00+02:00'
const COLD = 14.6
const kwhPerK = plan.storedKwh(56, 51, COLD, CONFIG.tankModel) - plan.storedKwh(55, 50, COLD, CONFIG.tankModel)
const litresOf = (kwh) => kwh / (1.163 / 1000 * (CONFIG.bathTempC - COLD))

const startAt = (localIso) => {
  jest.useFakeTimers({ now: new Date(localIso) })
  const subscriptions = new Map()
  const published = []
  const mqtt = {
    subscribe: (topic, callback) => { subscriptions.set(topic, callback) },
    publish: (topic, payload) => {
      published.push({ topic, payload })
      // The relay reader reports each command back as the contactor state.
      if (topic === CONFIG.boilerRelayTopic) {
        const echoTo = subscriptions.get(CONFIG.contactorStatusTopic)
        if (typeof echoTo === 'function') echoTo({ state: payload.state })
      }
    }
  }
  require('./boiler-controller')('boilerController', {
    ...CONFIG,
    verbose: false,
    httpPost: jest.fn().mockResolvedValue({ ok: true })
  }).start({
    mqtt,
    persistedCache: { controlMode: 'automatic', manualOverrideExpires: null }
  })
  const deliver = (topic, payload) => {
    const callback = subscriptions.get(topic)
    if (typeof callback !== 'function') throw new Error(`no subscription for ${topic}`)
    callback(payload)
  }
  deliver(CONFIG.contactorStatusTopic, { state: false })
  let lastTemps = null
  const temperatures = ({ top, bottom }) => {
    lastTemps = { top, bottom }
    deliver(CONFIG.temperatureBottomTopic, { state: bottom })
    deliver(CONFIG.temperatureTopTopic, { state: top })
  }
  return {
    temperatures,
    deliver,
    // One reading a minute for `minutes`, from `at(m)`
    minutes: (minutes, at) => {
      for (let m = 0; m < minutes; m++) {
        temperatures(at(m))
        jest.advanceTimersByTime(MIN)
      }
    },
    // No readings for `ms`
    silence: (ms) => {
      lastTemps = null
      jest.advanceTimersByTime(ms)
    },
    // The next heartbeat's full status; the last readings go on each minute
    status: () => {
      let left = 15 * MIN - (Date.now() - Date.parse(localIso)) % (15 * MIN)
      for (; left > 0; left -= MIN) {
        if (lastTemps) temperatures(lastTemps)
        jest.advanceTimersByTime(Math.min(MIN, left))
      }
      return published.filter(m => m.topic === CONFIG.automationStatusTopic).at(-1).payload
    },
    relayCount: () => published.filter(m => m.topic === CONFIG.boilerRelayTopic).length
  }
}

describe('boiler-controller hot water used today (#2034)', () => {
  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  test('a start in the middle of the day: usedSince is the start, nothing used yet', () => {
    const c = startAt(MIDDAY)
    c.minutes(5, () => ({ top: 55, bottom: 50 }))
    const s = c.status()
    expect(s.usedTodayLitres).toBe(0)
    expect(s.usedSince).toBe(new Date(MIDDAY).toISOString())
    expect(s.drawsToday).toEqual([])
  })

  test('a draw shows in the status; the counter sends no relay command of its own', () => {
    const c = startAt(MIDDAY)
    c.minutes(5, () => ({ top: 55, bottom: 50 }))
    const relays = c.relayCount()
    // 10 minutes in which the stored heat falls 0.1 kWh a minute
    c.minutes(10, (m) => ({ top: 55 - (m + 1) * 0.1 / kwhPerK, bottom: 50 - (m + 1) * 0.1 / kwhPerK }))
    const after = { top: 55 - 1 / kwhPerK, bottom: 50 - 1 / kwhPerK }
    c.minutes(10, () => after)
    const s = c.status()
    const expected = litresOf(1)
    expect(s.usedTodayLitres).toBeGreaterThan(expected * 0.9)
    expect(s.usedTodayLitres).toBeLessThan(expected * 1.1)
    expect(s.drawsToday).toHaveLength(1)
    expect(s.drawsToday[0].litres).toBe(s.usedTodayLitres)
    // The tank is still over the rules' starts: no rule had a reason to switch
    expect(c.relayCount()).toBe(relays)
  })

  test('the element energy of the boiler meter counts in the balance', () => {
    const c = startAt(MIDDAY)
    let tot = 100
    const meter = () => c.deliver(CONFIG.hotWaterUse.boilerMeterTopic, { tot, p: 2600 })
    meter()
    c.minutes(5, () => ({ top: 55, bottom: 50 }))
    // The stored heat falls 0.1 kWh a minute while the element gives 0.04 kWh
    for (let m = 1; m <= 10; m++) {
      tot += 0.04
      meter()
      c.temperatures({ top: 55 - m * 0.1 / kwhPerK, bottom: 50 - m * 0.1 / kwhPerK })
      jest.advanceTimersByTime(MIN)
    }
    const s = c.status()
    const expected = litresOf(10 * 0.14)
    expect(s.usedTodayLitres).toBeGreaterThan(expected * 0.9)
    expect(s.usedTodayLitres).toBeLessThan(expected * 1.1)
  })

  // Without a fresh meter reading the element's energy comes from the model.
  // The tank is cold enough that the controller keeps the element on.
  test.each([
    ['no meter reading', () => {}],
    ['a meter reading older than 5 minutes', (c) => {
      c.deliver(CONFIG.hotWaterUse.boilerMeterTopic, { tot: 100, p: 2600 })
      jest.advanceTimersByTime(6 * MIN)
    }]
  ])('%s: the element energy of the model counts in the balance', (_, before) => {
    const c = startAt(MIDDAY)
    before(c)
    const start = { top: 36, bottom: 24 }
    c.minutes(5, () => start)
    // The stored heat falls 0.1 kWh a minute while the element heats
    const at = (m) => ({ top: start.top - m * 0.1 / kwhPerK, bottom: start.bottom - m * 0.1 / kwhPerK })
    c.minutes(10, (m) => at(m + 1))
    const s = c.status()
    expect(s.heaterState).toBe(true)
    // Under 30 °C at the element: 2.6 kW
    const [{ kw }] = CONFIG.elementPowerByTempKw
    const expected = litresOf(10 * (0.1 + kw / 60))
    expect(s.usedTodayLitres).toBeGreaterThan(expected * 0.9)
    expect(s.usedTodayLitres).toBeLessThan(expected * 1.1)
  })

  test('an idle tank with its standing loss uses no water', () => {
    const c = startAt(MIDDAY)
    const kPerMin = CONFIG.hotWaterUse.standbyW / 1000 / 60 / kwhPerK
    c.minutes(180, (m) => ({ top: Math.round((55 - kPerMin * m) * 10) / 10, bottom: Math.round((50 - kPerMin * m) * 10) / 10 }))
    const s = c.status()
    expect(s.usedTodayLitres).toBe(0)
    expect(s.drawsToday).toEqual([])
  })

  test('stale readings give null; the gap is not counted when they come back', () => {
    const c = startAt(MIDDAY)
    c.minutes(5, () => ({ top: 55, bottom: 50 }))
    // No readings for longer than maxInputAgeMs
    c.silence(40 * MIN)
    const stale = c.status()
    expect(stale.usedTodayLitres).toBeNull()
    expect(stale.usedSince).toBe(new Date(MIDDAY).toISOString())
    c.minutes(5, () => ({ top: 50, bottom: 30 }))
    const back = c.status()
    expect(back.usedTodayLitres).toBe(0)
    expect(back.drawsToday).toEqual([])
  })

  test('readings back after a gap with a stale step are not counted', () => {
    const c = startAt(MIDDAY)
    c.minutes(5, () => ({ top: 55, bottom: 50 }))
    c.silence(10.5 * MIN)
    c.minutes(10, () => ({ top: 50, bottom: 30 }))
    const s = c.status()
    expect(s.usedTodayLitres).toBe(0)
    expect(s.drawsToday).toEqual([])
  })

  test('the settle time after the solar pump counts from its stop', () => {
    const c = startAt(MIDDAY)
    c.minutes(5, () => ({ top: 55, bottom: 50 }))
    c.deliver(CONFIG.solarCirculationTopic, { state: true })
    c.minutes(5, () => ({ top: 55, bottom: 60 }))
    // The pump stops just before a step, then the coil cools 1 °C a minute
    jest.advanceTimersByTime(MIN - 1000)
    c.deliver(CONFIG.solarCirculationTopic, { state: false })
    jest.advanceTimersByTime(1000)
    c.minutes(CONFIG.hotWaterUse.solarSettleMinutes, (m) => ({ top: 55, bottom: 60 - (m + 1) }))
    c.minutes(20, () => ({ top: 55, bottom: 50 }))
    expect(c.status().usedTodayLitres).toBe(0)
  })

  test('a reading made in the settle time is no baseline after it', () => {
    const c = startAt(MIDDAY)
    c.minutes(5, () => ({ top: 55, bottom: 50 }))
    c.deliver(CONFIG.solarCirculationTopic, { state: true })
    c.minutes(3, () => ({ top: 55, bottom: 60 }))
    c.deliver(CONFIG.solarCirculationTopic, { state: false })
    // The last reading in the settle time is still warm from the coil; the
    // next one, a few minutes after the settle time, is cooler
    c.minutes(CONFIG.hotWaterUse.solarSettleMinutes - 2, () => ({ top: 55, bottom: 54 }))
    jest.advanceTimersByTime(4 * MIN)
    c.minutes(20, () => ({ top: 55, bottom: 50 }))
    expect(c.status().usedTodayLitres).toBe(0)
  })

  test('the Home Assistant templates read the new fields with get(), so an older status gives none', () => {
    const discovery = require(path.resolve(__dirname, '../../../config/automations/ha_discovery.js')).bots
    const sensor = discovery.boilerHotWaterUsedTodayHaDiscovery.input.params.payload
    expect(sensor.value_template).toContain("value_json.get('usedTodayLitres')")
    expect(sensor.json_attributes_template).toContain('value_json.get("drawsToday", [])')
  })

  test('nothing is counted while the solar pump runs and a little after', () => {
    const c = startAt(MIDDAY)
    c.minutes(5, () => ({ top: 55, bottom: 50 }))
    c.deliver(CONFIG.solarCirculationTopic, { state: true })
    c.minutes(5, () => ({ top: 55, bottom: 60 }))
    c.deliver(CONFIG.solarCirculationTopic, { state: false })
    // The bottom sensor leaves the coil's heat
    c.minutes(CONFIG.hotWaterUse.solarSettleMinutes - 1, () => ({ top: 55, bottom: 50 }))
    c.minutes(20, () => ({ top: 55, bottom: 50 }))
    expect(c.status().usedTodayLitres).toBe(0)
  })

  test('the count starts again at local midnight', () => {
    const c = startAt('2026-11-02T23:20:00+02:00')
    c.minutes(5, () => ({ top: 55, bottom: 50 }))
    c.minutes(10, (m) => ({ top: 55 - (m + 1) * 0.1 / kwhPerK, bottom: 50 - (m + 1) * 0.1 / kwhPerK }))
    const after = { top: 55 - 1 / kwhPerK, bottom: 50 - 1 / kwhPerK }
    c.minutes(5, () => after)
    const before = c.status() // 23:50
    expect(before.usedTodayLitres).toBeGreaterThan(20)
    c.minutes(20, () => after)
    const s = c.status() // 00:20
    expect(s.usedTodayLitres).toBe(0)
    expect(s.drawsToday).toEqual([])
    expect(s.usedSince).toBe(new Date('2026-11-03T00:00:00+02:00').toISOString())
  })

  test('the Home Assistant sensor shows the litres', () => {
    const discovery = require(path.resolve(__dirname, '../../../config/automations/ha_discovery.js')).bots
    const sensor = Object.values(discovery)
      .map(bot => bot?.input?.params?.payload)
      .find(payload => payload?.unique_id === 'homy_boiler_hot_water_used_today')
    expect(sensor).toBeDefined()
    expect(sensor.state_topic).toBe(CONFIG.automationStatusTopic)
    expect(sensor.unit_of_measurement).toBe('L')
    expect(sensor.value_template).toContain('usedTodayLitres')
  })
})
