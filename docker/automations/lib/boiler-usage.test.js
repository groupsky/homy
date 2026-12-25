const { describe, test, expect } = require('@jest/globals')
const path = require('path')
const tank = require('./boiler-tank')
const plan = require('./boiler-plan')
const { createUsageCounter } = require('./boiler-usage')

const CONFIG = require(path.resolve(__dirname, '../../../config/automations/boiler-controller-config.js'))
  .bots.boilerController

const MIN = 60 * 1000
const MODEL = CONFIG.tankModel
const COLD = 14.6
// Midday in winter, local time
const MIDDAY = Date.parse('2026-11-02T12:00:00+02:00')

const counterAt = (startAt, extra = {}) => createUsageCounter({
  startAt,
  timeZone: 'Europe/Sofia',
  bathTempC: CONFIG.bathTempC,
  model: MODEL,
  ...CONFIG.hotWaterUse,
  ...extra
})

// The sensor readings of a layered tank: the layer at each sensor height,
// rounded to 0.1 °C like the real sensors.
const round01 = (x) => Math.round(x * 10) / 10
const sensors = (T) => {
  const dz = MODEL.heightMm / MODEL.layers
  return {
    bottom: round01(T[Math.floor(MODEL.bottomSensorMm / dz)]),
    top: round01(T[Math.floor(MODEL.topSensorMm / dz)])
  }
}

// One step a minute with the given readings
const feed = (counter, from, readings, extra = {}) => {
  readings.forEach((r, i) => counter.step({ at: from + i * MIN, cold: COLD, elementKwh: 0, ...r, ...extra }))
  return from + readings.length * MIN
}

// Readings of an idle tank that loses `watts` from a profile of top/bottom
// over `minutes`: both sensors fall at the same rate.
const idle = (top, bottom, watts, minutes) => {
  const kwhPerK = plan.storedKwh(top + 1, bottom + 1, COLD, MODEL) - plan.storedKwh(top, bottom, COLD, MODEL)
  const kPerMin = watts / 1000 / 60 / kwhPerK
  return Array.from({ length: minutes }, (_, i) => ({
    top: round01(top - kPerMin * i),
    bottom: round01(bottom - kPerMin * i)
  }))
}

describe('boiler hot water used today (#2034)', () => {
  // A layered tank gives baths of about 65 L of 40 °C water at 4 L a
  // minute of tank water, with `quiet` minutes after each. Returns the
  // counter's total after each bath and the litres of 40 °C water the tap
  // really got (counted on the layered tank; the counter sees only the
  // sensors).
  const baths = (bottom, top, count, quiet = 30) => {
    const T = tank.gradualProfile(bottom, top, COLD, MODEL)
    const counter = counterAt(MIDDAY - MIN)
    let at = MIDDAY
    const read = () => { counter.step({ at, cold: COLD, elementKwh: 0, ...sensors(T) }); at += MIN }
    read()
    let tapLitres = 0
    const totals = []
    for (let b = 0; b < count; b++) {
      for (let litres = 0; litres < 65 && T[MODEL.outletLayer] > CONFIG.bathTempC;) {
        const tap = 4 * (T[MODEL.outletLayer] - COLD) / (CONFIG.bathTempC - COLD)
        litres += tap
        tapLitres += tap
        tank.draw(T, 4, COLD, MODEL)
        read()
      }
      for (let m = 0; m < quiet; m++) read()
      totals.push({ tapLitres, status: counter.status(at, true) })
    }
    return totals
  }

  test('a known draw gives its litres of 40 °C water within 10 %', () => {
    const [{ tapLitres, status: s }] = baths(40, 55, 1)
    expect(tapLitres).toBeGreaterThan(60)
    expect(tapLitres).toBeLessThan(75)
    expect(s.usedTodayLitres).toBeGreaterThan(tapLitres * 0.9)
    expect(s.usedTodayLitres).toBeLessThan(tapLitres * 1.1)
    expect(s.drawsToday).toHaveLength(1)
    expect(s.drawsToday[0].start).toBe(new Date(MIDDAY).toISOString())
    expect(s.drawsToday[0].minutes).toBeGreaterThanOrEqual(9)
    expect(s.drawsToday[0].minutes).toBeLessThanOrEqual(13)
    expect(s.drawsToday[0].litres).toBe(s.usedTodayLitres)
  })

  test('from a fully hot tank the day total catches up within 10 % once the cold water reaches the bottom sensor', () => {
    // The first bath leaves the cold water under the bottom sensor, so it
    // shows only in part; the next ones push it up past the sensor.
    const totals = baths(55, 55, 3)
    expect(totals[0].status.usedTodayLitres).toBeLessThan(totals[0].tapLitres)
    const { tapLitres, status: s } = totals.at(-1)
    expect(s.usedTodayLitres).toBeGreaterThan(tapLitres * 0.9)
    expect(s.usedTodayLitres).toBeLessThan(tapLitres * 1.1)
  })

  test('the standing loss of an idle tank alone gives no draw', () => {
    const counter = counterAt(MIDDAY - MIN)
    feed(counter, MIDDAY, idle(55, 45, CONFIG.hotWaterUse.standbyW, 10 * 60))
    const s = counter.status(MIDDAY + 10 * 60 * MIN, true)
    expect(s.usedTodayLitres).toBe(0)
    expect(s.drawsToday).toEqual([])
  })

  test('a standing loss higher than the model\'s adds up to no draw either', () => {
    const counter = counterAt(MIDDAY - MIN)
    feed(counter, MIDDAY, idle(55, 45, 2 * CONFIG.hotWaterUse.standbyW, 10 * 60))
    const s = counter.status(MIDDAY + 10 * 60 * MIN, true)
    expect(s.usedTodayLitres).toBe(0)
    expect(s.drawsToday).toEqual([])
  })

  test('small sensor noise is no draw', () => {
    const counter = counterAt(MIDDAY - MIN)
    const readings = Array.from({ length: 120 }, (_, i) => ({
      top: 55 + (i % 3 === 0 ? -0.2 : 0),
      bottom: 45 + (i % 4 === 1 ? -0.2 : 0)
    }))
    feed(counter, MIDDAY, readings)
    expect(counter.status(MIDDAY + 120 * MIN, true).usedTodayLitres).toBe(0)
  })

  test('the element heating with no draw is no draw, also when the sensors lag', () => {
    // The element gives 0.04 kWh a minute; the sensors see it only 5 minutes later.
    const counter = counterAt(MIDDAY - MIN)
    const kwhPerK = plan.storedKwh(51, 31, COLD, MODEL) - plan.storedKwh(50, 30, COLD, MODEL)
    const rise = (kwh) => kwh / kwhPerK
    for (let m = 0; m < 60; m++) {
      const seen = Math.max(0, m - 5) * 0.04
      counter.step({ at: MIDDAY + m * MIN, cold: COLD, elementKwh: m === 0 ? 0 : 0.04, top: round01(50 + rise(seen)), bottom: round01(30 + rise(seen)) })
    }
    const s = counter.status(MIDDAY + 60 * MIN, true)
    expect(s.usedTodayLitres).toBe(0)
    expect(s.drawsToday).toEqual([])
  })

  test('a draw after the element heated with lagging sensors is counted in full', () => {
    // 30 minutes of heating at 0.04 kWh a minute that the sensors show 5
    // minutes late, then 20 quiet minutes, then a draw of 1 kWh.
    const kwhPerK = plan.storedKwh(51, 41, COLD, MODEL) - plan.storedKwh(50, 40, COLD, MODEL)
    const counter = counterAt(MIDDAY - MIN)
    let at = MIDDAY
    const step = (elementKwh, kwh) => {
      const k = kwh / kwhPerK
      counter.step({ at, cold: COLD, elementKwh, top: round01(55 + k), bottom: round01(45 + k) })
      at += MIN
    }
    step(0, 0)
    for (let m = 1; m <= 30; m++) step(0.04, Math.max(0, m - 5) * 0.04)
    for (let m = 31; m <= 50; m++) step(0, Math.min(30, m - 5) * 0.04)
    for (let m = 1; m <= 10; m++) step(0, 1.2 - m * 0.1)
    for (let m = 0; m < 10; m++) step(0, 0.2)
    const expected = 1 / (1.163 / 1000 * (CONFIG.bathTempC - COLD))
    const s = counter.status(at, true)
    expect(s.usedTodayLitres).toBeGreaterThan(expected * 0.9)
    expect(s.usedTodayLitres).toBeLessThan(expected * 1.1)
    expect(s.drawsToday).toHaveLength(1)
  })

  test('a draw while the element heats is counted with the element\'s heat', () => {
    // The stored heat falls by 0.1 kWh a minute while the element gives
    // 0.04 kWh: 0.14 kWh a minute left the tank.
    const counter = counterAt(MIDDAY - MIN)
    const kwhPerK = plan.storedKwh(51, 41, COLD, MODEL) - plan.storedKwh(50, 40, COLD, MODEL)
    for (let m = 0; m <= 15; m++) {
      const fall = m * 0.1 / kwhPerK
      counter.step({ at: MIDDAY + m * MIN, cold: COLD, elementKwh: m === 0 ? 0 : 0.04, top: 55 - fall, bottom: 45 - fall })
    }
    const expected = 15 * 0.14 / (1.163 / 1000 * (CONFIG.bathTempC - COLD))
    const s = counter.status(MIDDAY + 15 * MIN, true)
    expect(s.usedTodayLitres).toBeGreaterThan(expected * 0.95)
    expect(s.usedTodayLitres).toBeLessThan(expected * 1.05)
  })

  test('a steady draw that only slows the element\'s heating is counted', () => {
    // The element gives 0.04 kWh a minute and both sensors still fall
    // 0.1 °C a minute for 20 minutes.
    const kwhPerK = plan.storedKwh(51, 41, COLD, MODEL) - plan.storedKwh(50, 40, COLD, MODEL)
    const counter = counterAt(MIDDAY - MIN)
    for (let m = 0; m <= 20; m++) {
      counter.step({ at: MIDDAY + m * MIN, cold: COLD, elementKwh: m === 0 ? 0 : 0.04, top: round01(55 - m * 0.1), bottom: round01(45 - m * 0.1) })
    }
    const expected = 20 * (0.04 + 0.1 * kwhPerK) / (1.163 / 1000 * (CONFIG.bathTempC - COLD))
    const s = counter.status(MIDDAY + 20 * MIN, true)
    expect(s.usedTodayLitres).toBeGreaterThan(expected * 0.8)
    expect(s.usedTodayLitres).toBeLessThan(expected * 1.05)
  })

  test('a new month of the cold water table at midnight is no draw', () => {
    const start = Date.parse('2026-02-28T23:50:00+02:00')
    const counter = counterAt(start - 60 * MIN)
    for (let m = 0; m < 20; m++) {
      const at = start + m * MIN
      counter.step({ at, cold: tank.coldWaterAt(CONFIG.coldWaterByMonth, at, 'Europe/Sofia'), elementKwh: 0, top: 55, bottom: 45 })
    }
    const s = counter.status(start + 20 * MIN, true)
    expect(s.usedTodayLitres).toBe(0)
    expect(s.drawsToday).toEqual([])
  })

  test('a reading made long after the same reading of the last step is not counted', () => {
    // The top keeps coming; the bottom comes back after 12 minutes, colder
    const counter = counterAt(MIDDAY - MIN)
    counter.step({ at: MIDDAY, readAt: [MIDDAY, MIDDAY - 11 * MIN], cold: COLD, elementKwh: 0, top: 55, bottom: 45 })
    counter.step({ at: MIDDAY + MIN, readAt: [MIDDAY + MIN, MIDDAY + MIN], cold: COLD, elementKwh: 0, top: 55, bottom: 40 })
    expect(counter.status(MIDDAY + MIN, true).usedTodayLitres).toBe(0)
  })

  test('heat the element gave that the sensors never show, beyond the lag, is a draw', () => {
    // An hour of 0.05 kWh a minute from the element; the stored heat rises
    // by only 0.18 kWh over the hour.
    const kwhPerK = plan.storedKwh(51, 41, COLD, MODEL) - plan.storedKwh(50, 40, COLD, MODEL)
    const counter = counterAt(MIDDAY - MIN)
    for (let m = 0; m <= 60; m++) {
      const k = m * 0.003 / kwhPerK
      counter.step({ at: MIDDAY + m * MIN, cold: COLD, elementKwh: m === 0 ? 0 : 0.05, top: 50 + k, bottom: 40 + k })
    }
    const balance = 60 * 0.05 - 0.18 - 60 * CONFIG.hotWaterUse.standbyW / 1000 / 60
    const litresOfKwh = (kwh) => kwh / (1.163 / 1000 * (CONFIG.bathTempC - COLD))
    const s = counter.status(MIDDAY + 60 * MIN, true)
    // All of it but the lag the sensors may hide
    expect(s.usedTodayLitres).toBeGreaterThan(litresOfKwh(balance - CONFIG.hotWaterUse.maxLagKwh) * 0.95)
    expect(s.usedTodayLitres).toBeLessThan(litresOfKwh(balance) * 1.05)
  })

  test('readings made before the count started are no baseline', () => {
    // A restart: the retained readings are from before the start
    const counter = counterAt(MIDDAY)
    counter.step({ at: MIDDAY, readAt: [MIDDAY - 2 * MIN, MIDDAY - 2 * MIN], cold: COLD, elementKwh: 0, top: 55, bottom: 45 })
    counter.step({ at: MIDDAY + MIN, readAt: [MIDDAY + MIN, MIDDAY + MIN], cold: COLD, elementKwh: 0, top: 54, bottom: 40 })
    expect(counter.status(MIDDAY + MIN, true).usedTodayLitres).toBe(0)
  })

  test('a draw just before midnight stays in the old day', () => {
    const start = Date.parse('2026-11-02T23:58:00+02:00')
    const counter = counterAt(MIDDAY)
    const kwhPerK = plan.storedKwh(51, 41, COLD, MODEL) - plan.storedKwh(50, 40, COLD, MODEL)
    // 0.4 kWh a minute from 23:58 to 00:01
    for (let m = 0; m <= 3; m++) {
      const k = m * 0.4 / kwhPerK
      counter.step({ at: start + m * MIN, cold: COLD, elementKwh: 0, top: 55 - k, bottom: 45 - k })
    }
    const s = counter.status(start + 3 * MIN, true)
    expect(s.usedSince).toBe(new Date('2026-11-03T00:00:00+02:00').toISOString())
    for (const d of s.drawsToday) expect(Date.parse(d.start)).toBeGreaterThanOrEqual(Date.parse(s.usedSince))
  })

  test('stale or missing readings give null and no new draw', () => {
    const counter = counterAt(MIDDAY - MIN)
    let at = feed(counter, MIDDAY, [{ top: 55, bottom: 45 }, { top: 55, bottom: 45 }])
    // The readings stop; the counter gets steps without numbers
    at = feed(counter, at, Array.from({ length: 30 }, () => ({ top: null, bottom: null })))
    expect(counter.status(at, false).usedTodayLitres).toBeNull()
    // They come back much colder: the gap is not counted as a draw
    at = feed(counter, at, [{ top: 50, bottom: 20 }, { top: 50, bottom: 20 }])
    const s = counter.status(at, true)
    expect(s.usedTodayLitres).toBe(0)
    expect(s.drawsToday).toEqual([])
  })

  test.each([['missing', undefined], ['not under the bath temperature', CONFIG.bathTempC]])('a cold water value that is %s gives null, not 0', (_, cold) => {
    const counter = counterAt(MIDDAY - MIN)
    let at = feed(counter, MIDDAY, [{ top: 55, bottom: 45 }, { top: 54, bottom: 40 }], { cold })
    expect(counter.status(at, true).usedTodayLitres).toBeNull()
    at = feed(counter, at, [{ top: 54, bottom: 40 }, { top: 54, bottom: 40 }])
    expect(counter.status(at, true).usedTodayLitres).toBe(0)
  })

  test('a step long after the last one is not counted', () => {
    const counter = counterAt(MIDDAY - MIN)
    counter.step({ at: MIDDAY, cold: COLD, elementKwh: 0, top: 55, bottom: 45 })
    counter.step({ at: MIDDAY + 30 * MIN, cold: COLD, elementKwh: 0, top: 50, bottom: 20 })
    expect(counter.status(MIDDAY + 30 * MIN, true).usedTodayLitres).toBe(0)
  })

  test('the count starts again at local midnight', () => {
    const evening = Date.parse('2026-11-02T23:40:00+02:00')
    const counter = counterAt(MIDDAY)
    const kwhPerK = plan.storedKwh(51, 41, COLD, MODEL) - plan.storedKwh(50, 40, COLD, MODEL)
    let at = evening
    for (let m = 0; m <= 10; m++, at += MIN) {
      const fall = m * 0.1 / kwhPerK
      counter.step({ at, cold: COLD, elementKwh: 0, top: 55 - fall, bottom: 45 - fall })
    }
    const before = counter.status(at - MIN, true)
    expect(before.usedTodayLitres).toBeGreaterThan(20)
    expect(before.drawsToday).toHaveLength(1)
    expect(before.usedSince).toBe(new Date(MIDDAY).toISOString())
    // Quiet until after midnight
    const last = { top: 55 - 1 / kwhPerK, bottom: 45 - 1 / kwhPerK }
    at = feed(counter, at, Array.from({ length: 15 }, () => last))
    const after = counter.status(at, true)
    expect(after.usedTodayLitres).toBe(0)
    expect(after.drawsToday).toEqual([])
    expect(after.usedSince).toBe(new Date('2026-11-03T00:00:00+02:00').toISOString())
  })

  test('local midnight on the days the clock changes', () => {
    // After the change to summer time and after the change back
    const spring = counterAt(Date.parse('2026-03-28T12:00:00+02:00'))
    expect(spring.status(Date.parse('2026-03-29T05:00:00+03:00'), true).usedSince)
      .toBe(new Date('2026-03-29T00:00:00+02:00').toISOString())
    const autumn = counterAt(Date.parse('2026-10-24T12:00:00+03:00'))
    expect(autumn.status(Date.parse('2026-10-25T05:00:00+02:00'), true).usedSince)
      .toBe(new Date('2026-10-25T00:00:00+03:00').toISOString())
  })

  test('a start in the middle of the day sets usedSince to the start', () => {
    const counter = counterAt(MIDDAY)
    const s = counter.status(MIDDAY + MIN, true)
    expect(s.usedSince).toBe(new Date(MIDDAY).toISOString())
    expect(s.usedTodayLitres).toBe(0)
    expect(s.drawsToday).toEqual([])
  })

  test('at most 20 larger draws, the newest last; small draws only count in the total', () => {
    const counter = counterAt(MIDDAY - MIN)
    const kwhPerK = plan.storedKwh(51, 41, COLD, MODEL) - plan.storedKwh(50, 40, COLD, MODEL)
    let at = MIDDAY
    let fall = 0
    const step = (elementKwh = 0) => { counter.step({ at, cold: COLD, elementKwh, top: 60 - fall, bottom: 50 - fall }); at += MIN }
    step()
    // 25 draws of 0.5 kWh (about 17 L of 40 °C), then one small one
    const starts = []
    for (let d = 0; d < 25; d++) {
      starts.push(new Date(at - MIN).toISOString())
      for (let m = 0; m < 5; m++) { fall += 0.1 / kwhPerK; step() }
      // The element puts the heat back, and the sensors show it at once
      for (let m = 0; m < 10; m++) { fall -= 0.05 / kwhPerK; step(0.05) }
    }
    fall += 0.1 / kwhPerK
    step()
    for (let m = 0; m < 10; m++) step()
    const s = counter.status(at, true)
    expect(s.drawsToday).toHaveLength(20)
    expect(s.drawsToday.map(d => d.start)).toEqual(starts.slice(-20))
    expect(s.drawsToday.at(-1).minutes).toBe(5)
    // The 5 oldest draws and the small one are only in the total
    const listed = s.drawsToday.reduce((sum, d) => sum + d.litres, 0)
    expect(s.usedTodayLitres).toBeGreaterThan(listed + 5 * 10)
  })
})
