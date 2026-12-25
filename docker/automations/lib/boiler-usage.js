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
//   the sensors do not show yet is no draw, up to maxLagKwh (see below).
// - Heat that shows up with no source (the sensors catching up with the
//   element, a reading that comes back up after a dip) is kept as a credit
//   of at most maxCreditKwh, which the next draw step pays back first. A
//   small positive rest that is no draw is dropped, so slow drift never
//   adds up to a draw.
// - While the element heats, a draw can only slow the stored heat's rise
//   or fall. A step then also counts when the stored heat fell at all, it
//   fell by minStepKwh more than the loss over heatingWindowMinutes, and
//   the heat out of the step is minStepKwh or more.
// - The element's heat that the sensors do not show yet (a positive rest
//   while it heats) is kept as lag, at most maxLagKwh, for lagMinutes after
//   the element last gave energy. When the sensors show it later (the
//   stored heat rises with no element energy), the lag takes that rise
//   first, so it does not become a credit against the next draw. Unseen
//   element heat beyond maxLagKwh left the tank: it counts as a draw.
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
  maxLagKwh: 1, // element heat the sensors can be late to show; more is a draw
  lagMinutes: 20, // the lag is forgotten this long after the element's last energy
  heatingWindowMinutes: 5, // while heating, a draw needs the stored heat to fall over this window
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
  let last = null // the last step with numbers: { at, readAt, top, bottom }
  let credit = 0 // kWh, never above 0
  let lag = 0 // kWh, never below 0
  let lagAt = null // the last step with element energy
  let coldKnown = true // the last step had a cold water value under bathTempC
  let recent = [] // the counted steps of the last heatingWindowMinutes: { at, readAt, top, bottom }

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
    // The minute over midnight is not counted, so no draw of the old day
    // goes into the new one.
    last = null
    recent = []
    credit = 0
    lag = 0
  }

  const addDraw = (start, end, litres) => {
    usedLitres += litres
    if (open && start - open.end <= o.joinMinutes * MIN) {
      open.end = end
      open.litres += litres
    } else {
      closeDraw()
      open = { start, end, litres }
    }
  }

  const forget = () => {
    last = null
    recent = []
    credit = 0
    lag = 0
    closeDraw()
  }

  // One step. top, bottom, cold: °C, null when old or missing. elementKwh:
  // the energy the element gave since the last step. A step with a missing
  // number only forgets the last one: the time in between is not counted.
  // readAt: when each reading was made, [top, bottom] (default `at`). A
  // step with a reading more than maxStepMs newer than the same reading of
  // the last step is not counted either: the change happened in a gap.
  const step = ({ at, readAt = [at, at], top, bottom, cold, elementKwh }) => {
    rollover(at)
    coldKnown = Number.isFinite(cold) && o.bathTempC > cold
    if (![at, ...readAt, top, bottom, cold].every(Number.isFinite) || !coldKnown) return forget()
    // Every stored heat of the step uses this step's cold water, so a new
    // month of the cold water table is no change of the stored heat.
    const storedOf = (r) => plan.storedKwh(r.top, r.bottom, cold, model)
    const stored = storedOf({ top, bottom })
    const previous = last
    last = { at, readAt, top, bottom }
    // Readings made before the count started, or long before the step, are
    // no baseline: what changed since then may be from before usedSince.
    if (Math.min(...readAt) < since || at - Math.min(...readAt) > o.maxStepMs) {
      last = null
      credit = 0
      lag = 0
      recent = []
      closeDraw()
      return
    }
    if (!previous || at <= previous.at || at - previous.at > o.maxStepMs ||
      readAt.some((t, i) => t - previous.readAt[i] > o.maxStepMs) ||
      !Number.isFinite(elementKwh) || elementKwh < 0) {
      credit = 0
      lag = 0
      recent = []
      closeDraw()
      recent.push(last)
      return
    }
    recent = [...recent.filter((r) => at - r.at <= o.heatingWindowMinutes * MIN), last]
    if (elementKwh > 0) lagAt = at
    if (lagAt === null || at - lagAt > o.lagMinutes * MIN) lag = 0
    const lossKwh = o.standbyW / 1000 * (at - previous.at) / 3600000 // kW x hours
    const fell = storedOf(previous) - stored - lossKwh // stored heat lost to more than the loss
    const balance = credit + elementKwh + fell
    // While the element heats, a draw may only slow the rise or the fall of
    // the stored heat: then the stored heat must have fallen over the
    // window too, so that noise and lag are no draw.
    const first = recent[0]
    const windowFell = storedOf(first) - stored - o.standbyW / 1000 * (at - first.at) / 3600000
    const heatingDraw = elementKwh > 0 && fell > 0 && windowFell >= o.minStepKwh && balance >= o.minStepKwh
    // Heat out that the sensors do not show, beyond what sensor lag can
    // hide (maxLagKwh), left the tank: a draw while the stored heat rises.
    const overflow = balance > 0 ? Math.max(0, lag + Math.min(balance, elementKwh) - o.maxLagKwh) : 0
    const isDraw = credit + fell >= o.minStepKwh || heatingDraw
    if (!isDraw && overflow > 0) {
      lag = o.maxLagKwh
      credit = 0
      addDraw(previous.at, at, overflow / (KWH_PER_L_K * (o.bathTempC - cold)))
      return
    }
    if (isDraw) {
      addDraw(previous.at, at, balance / (KWH_PER_L_K * (o.bathTempC - cold)))
      credit = 0
      return
    }
    if (balance > 0) {
      lag = Math.min(lag + Math.min(balance, elementKwh), o.maxLagKwh)
      credit = 0
    } else {
      const shown = Math.min(lag, -balance)
      lag -= shown
      credit = Math.max(balance + shown, -o.maxCreditKwh)
    }
    if (open && at - open.end > o.joinMinutes * MIN) closeDraw()
  }

  // The status fields. fresh: the readings are recent. Without them, or
  // without a cold water value, there is no number for today.
  const status = (at, fresh) => {
    rollover(at)
    const listed = open && open.litres >= o.listMinLitres ? [...draws, open].slice(-o.maxDraws) : draws
    return {
      usedTodayLitres: fresh && coldKnown ? Math.round(usedLitres) : null,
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
