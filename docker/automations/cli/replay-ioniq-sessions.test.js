const { describe, expect, it } = require('@jest/globals')
const { parseLine, replay } = require('./replay-ioniq-sessions')

const BASE = 1700000000000
const car = (offset, group, fields) => JSON.stringify({
  topic: `ioniq/parsed/${group}`,
  payload: { ts: BASE + offset, _tz: BASE + offset, ...fields }
})
const meter = (offset, ap, act) => JSON.stringify({ device: 'charger', ap, act, _tz: BASE + offset })

describe('replay of stored ioniq readings', () => {
  it('derives the sessions again from raw lines, in any file order', async () => {
    const H = 3600000
    const lines = [
      // the meter file
      ...Array.from({ length: 12 }, (_, i) => meter(300000 + i * 600000, 1200, 50 + i * 0.2)),
      meter(2 * H + 300000, 0, 52.4),
      meter(2 * H + 430000, 0, 52.4),
      JSON.stringify({ device: 'boiler', ap: 3000, act: 9, _tz: BASE + 1000 }),
      // the car file
      car(0, 'bms/2101', { ignition: 1, speed_kph: 40, soc: 40, cum_out_kwh: 100, cum_in_kwh: 20 }),
      car(60000, 'bms/2101', { ignition: 1, speed_kph: 40, soc: 40, cum_out_kwh: 101, cum_in_kwh: 20 }),
      car(120000, 'bms/2101', { ignition: 0, speed_kph: 0, soc: 40, cum_out_kwh: 101, cum_in_kwh: 20 }),
      car(2 * H + 330000, 'bms/2101', { ignition: 1, speed_kph: 20, soc: 48, cum_out_kwh: 101, cum_in_kwh: 22 }),
      car(2 * H + 400000, 'bms/2101', { ignition: 1, speed_kph: 20, soc: 48, cum_out_kwh: 102, cum_in_kwh: 22 }),
      '{"topic":"ioniq/parsed/bms/2101","payl'
    ]
    const realNow = Date.now
    const published = await replay(lines.map(parseLine).filter(Boolean))

    expect(Date.now).toBe(realNow)
    // the charge waits for the meter, which settles before the last trip ends
    expect(published.map((p) => p.payload.kind)).toEqual(['trip', 'charge', 'trip'])
    const charge = published[1].payload
    expect(charge).toMatchObject({ bounds: 'meter', start_ts: BASE + 120000, duration_sec: 7200 })
    expect(charge.ac_energy_kwh).toBeCloseTo(2.4, 5)
  })
})
