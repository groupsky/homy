// Hot water used today, an estimate from the boiler tank model (#2034).
//
// There is no water meter, so the counter uses an energy balance. At each
// step (one a minute):
//
//   heat out = element energy - change of the stored heat - standing loss
//
// The stored heat comes from the two tank sensors on the gradual profile of
// lib/boiler-tank.js (lib/boiler-plan.js storedKwh). Heat that left the tank
// becomes litres of water at bathTempC, the water a shower mixer makes:
//
//   litres = heat out / (1.163 Wh per litre per K x (bathTempC - cold))
//
// Against noise and sensor lag:
// - A step counts as a draw only when the stored heat itself fell by more
//   than the standing loss plus minStepKwh. Then the whole heat out of the
//   step is counted, the element's part too. So heat the element gave but
//   the sensors do not show yet is never a draw.
// - Heat that shows up with no source (the sensors catching up with the
//   element, a reading that comes back up after a dip) is kept as a credit
//   of at most maxCreditKwh, which the next draw step pays back first. A
//   small positive rest that is no draw is dropped, so slow drift never
//   adds up to a draw.
//
// A draw is a run of draw steps; steps up to joinMinutes apart are one
// draw. Draws of listMinLitres or more are listed, at most maxDraws, the
// newest last. The count starts again at local midnight. It is kept in
// memory only: after a restart it starts again at the start.
//
// How the controller feeds it: docker/automations/docs/boiler-controller.md.

const plan = require('./boiler-plan')
const tank = require('./boiler-tank')

const KWH_PER_L_K = 1.163 / 1000
const MIN = 60 * 1000

const DEFAULTS = {
  standbyW: 40, // the tank's standing loss
  minStepKwh: 0.04, // a draw step: the stored heat fell this much more than the loss
  maxCreditKwh: 0.2, // unexplained heat kept to pay back later draw steps
  joinMinutes: 3, // draw steps this close are one draw
  listMinLitres: 10, // the draws listed in drawsToday
  maxDraws: 20,
  maxStepMs: 5 * MIN // a longer step is not counted (the timer stopped)
}

// The moment of the last local midnight at or before `ms` on `clock`
// (plan.localClock). On the days the clock changes, the wall-clock minutes
// since midnight are an hour off the real time, so one hour more or less is
// tried too.
const localMidnight = (clock, ms) => {
  const { date, minutes } = clock(ms)
  const guess = ms - minutes * MIN - (ms % MIN)
  for (const shift of [0, 60, -60]) {
    const at = guess + shift * MIN
    const local = clock(at)
    if (local.date === date && local.minutes === 0) return at
  }
  return guess
}

const iso = (ms) => new Date(ms).toISOString()

const createUsageCounter = (options) => {
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) }
  const model = o.model || tank.DEFAULT_TANK
  const clock = plan.localClock(o.timeZone)

  let date = clock(o.startAt).date
  let since = o.startAt
  let usedLitres = 0
  let draws = [] // closed draws of listMinLitres or more
  let open = null // the draw going on: { start, end, litres }
  let last = null // the last counted step: { at, stored }
  let credit = 0 // kWh, never above 0

  const closeDraw = () => {
    if (open && open.litres >= o.listMinLitres) draws = [...draws, open].slice(-o.maxDraws)
    open = null
  }

  // A new local day: the count starts again at its midnight.
  const rollover = (at) => {
    const today = clock(at).date
    if (today === date) return
    date = today
    since = localMidnight(clock, at)
    usedLitres = 0
    draws = []
    open = null
  }

  const forget = () => {
    last = null
    credit = 0
    closeDraw()
  }

  // One step. top, bottom, cold: °C, null when old or missing. elementKwh:
  // the energy the element gave since the last step. A step with a missing
  // number only forgets the last one: the time in between is not counted.
  const step = ({ at, top, bottom, cold, elementKwh }) => {
    rollover(at)
    if (![at, top, bottom, cold].every(Number.isFinite) || !(o.bathTempC > cold)) return forget()
    const stored = plan.storedKwh(top, bottom, cold, model)
    const previous = last
    last = { at, stored }
    if (!previous || at <= previous.at || at - previous.at > o.maxStepMs || !Number.isFinite(elementKwh) || elementKwh < 0) {
      credit = 0
      closeDraw()
      return
    }
    const lossKwh = o.standbyW / 1000 * (at - previous.at) / 3600000 // kW x hours
    const fell = previous.stored - stored - lossKwh // stored heat lost to more than the loss
    const balance = credit + elementKwh + fell
    if (credit + fell >= o.minStepKwh) {
      const litres = balance / (KWH_PER_L_K * (o.bathTempC - cold))
      usedLitres += litres
      if (open && previous.at - open.end <= o.joinMinutes * MIN) {
        open.end = at
        open.litres += litres
      } else {
        closeDraw()
        open = { start: previous.at, end: at, litres }
      }
      credit = 0
      return
    }
    credit = Math.max(Math.min(balance, 0), -o.maxCreditKwh)
    if (open && at - open.end > o.joinMinutes * MIN) closeDraw()
  }

  // The status fields. fresh: the readings are recent; without them there
  // is no number for today.
  const status = (at, fresh) => {
    rollover(at)
    const listed = open && open.litres >= o.listMinLitres ? [...draws, open].slice(-o.maxDraws) : draws
    return {
      usedTodayLitres: fresh ? Math.round(usedLitres) : null,
      usedSince: iso(since),
      drawsToday: listed.map(({ start, end, litres }) => ({
        start: iso(start),
        minutes: Math.round((end - start) / MIN),
        litres: Math.round(litres)
      }))
    }
  }

  return { step, status }
}

module.exports = { DEFAULTS, localMidnight, createUsageCounter }
