const { watchInputAge, DEFAULT_MAX_INPUT_AGE_MS } = require('../lib/input-age')
const telegramAlert = require('../lib/telegram-alert')
const { sharedBatch } = require('../lib/group-alerts')

const weekDays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
// The values the driver accepts for each field the bot keeps
const VALUES = {
  power: ['off', 'on'],
  mode: ['cooling', 'heating', 'ventilation'],
  fanSetting: ['auto', 'high', 'mid', 'low'],
}
const FIELDS = ['power', 'mode', 'fanSetting', 'targetTemp']
// seenAt is saved to disk; once a minute is enough for a limit of hours
const SEEN_AT_STEP_MS = 60 * 1000

const valid = (field, value) => field === 'targetTemp'
  ? typeof value === 'number' && value >= 5 && value <= 35
  : VALUES[field].includes(value)
const same = (field, a, b) => field === 'targetTemp' ? Math.abs(a - b) < 0.05 : a === b

// A restarted unit starts its clock at Monday 00:00; one that restarts by
// itself may lose only the week day. bac002-sync-clock sets the clock right
// within a second, so this shows in the first reading only. The unit's clock
// may be a minute off, so near midnight its week day is not checked (null:
// unknown), and on a Monday 00:xx counts only from 01:02.
const clockWrong = ({ weekDay, hours, _tz }) => {
  if (weekDay == null) return null
  const time = new Date(_tz)
  const minuteOfDay = time.getHours() * 60 + time.getMinutes()
  if (minuteOfDay < 2 || minuteOfDay >= 24 * 60 - 2) return null
  if (weekDay !== weekDays[time.getDay()]) return true
  return weekDay === 'mon' && hours === 0 && minuteOfDay >= 62
}

// Minutes since Monday 00:00 on the unit's clock: its uptime, if it restarted
const unitMinutes = ({ weekDay, hours, minutes }) =>
  ((weekDays.indexOf(weekDay) + 6) % 7) * 24 * 60 + hours * 60 + minutes

// A reset clock counts from 00:00; one that kept running shows the time of day
const timeOfDayWrong = ({ hours, minutes, _tz }) => {
  const time = new Date(_tz)
  const diff = Math.abs(hours * 60 + minutes - (time.getHours() * 60 + time.getMinutes()))
  return Math.min(diff, 24 * 60 - diff) > 2
}

/**
 * Writes a BAC002 thermostat's wanted settings back after the unit restarts
 * (#1796). At a restart the unit loads the values last set on its own panel;
 * values written over Modbus, from Home Assistant or bots, are lost.
 *
 * - Wanted state: power, mode, fan and set point from every normal reading, so
 *   both Home Assistant and panel changes count. Power is stored only while
 *   every contact is fresh and closed, because bac002-toggle-power switches the
 *   unit off while one is open, and the reading right after a contact closes
 *   may still show the contact bot's "off".
 * - An "off" is not stored at once after a contact was open, or after the start
 *   of this bot: the contact bot's "on" can be lost, and it then sends it again
 *   for some minutes (#2121). So "off" counts only after a reading with closed
 *   contacts said "on", or after `offSettleMs` of readings with closed contacts
 *   and `onQuietMs` without an "on" write: late readings make the contact bot's
 *   tries take longer, so only the end of its writes shows that it has given up.
 * - Restart: no reading for `silenceMs` up to `maxSilenceMs`, or the unit's
 *   clock goes wrong. A longer gap is the reader, the broker or this bot being
 *   down, when a person may have used the panel; a power loss that long resets
 *   the unit's clock, which the clock check sees.
 * - The unit reloads its saved values for about 24 s, so readings in the next
 *   `reloadMs` are not stored. The first reading after that gets one write with
 *   only the values that differ.
 * - Right after a power-on or a mode change, the unit can drop the fields that
 *   come next in the same write (the driver writes power, mode, then set
 *   point). So the bot checks again `reloadMs` after each write and writes the
 *   fields that still differ, in rounds, at most one write per field in
 *   `FIELDS`. A later round writes only a field that still shows the value it
 *   had at the write before; a new value is a person's change and is kept,
 *   in the later rounds too.
 *   A round with nothing to write ends the rounds. Until they end, readings
 *   are not stored. A field that still differs after the last write is logged
 *   and not written again; later readings are stored as usual.
 * - A person's switch counts at once, also while a contact is open (#2169): a
 *   power write without `_bot`, or a change in the readings that no bot's write
 *   and no restart explains. At the panel in the `reloadMs` after a restart, a
 *   change looks like the values that the unit loads.
 * - Power that cannot be written because a contact is open or has no fresh data
 *   waits (`persistedCache.heldPower`), because no other bot knows that the room
 *   should be on. At the second reading with every contact closed it is written
 *   like after a restart, in rounds (or in the next round, when a write-back
 *   still checks its other values). The second, so that an "on" of the contact
 *   bot comes first: that bot then repeats it until the room takes it.
 * - A wanted "off" waits also in a room that is off: the contact bot may have
 *   switched off the "on" that the unit loaded, and switches it on after the
 *   close. So the "off" is kept until that bot has given up its tries.
 * - The wait ends when the stored power gets older than `maxStateAgeMs` and when
 *   this bot is switched off. It goes on over a restart of the service.
 * - Known limit: a value the unit itself changes between rounds looks like a
 *   person's change, so it is kept.
 * - No write without stored state, or when it was last seen more than
 *   `maxStateAgeMs` before the restart. No power write unless every contact is
 *   fresh and closed, and the power was stored within `maxStateAgeMs` before it.
 *
 * Not covered: a short mains dip that changes a setting without any of these
 * signals looks like a panel change, so the bot stores the new value.
 */
module.exports = (name, {
  bacTopic: topicPrefix,
  switches = [],
  silenceMs = 15 * 1000,
  maxSilenceMs = 2 * 60 * 1000,
  reloadMs = 30 * 1000,
  maxStateAgeMs = 24 * 60 * 60 * 1000,
  // Longer than all tries of bac002-toggle-power: 10 tries, one at the first
  // reading 30 s after the last one. Readings come at most silenceMs apart, or
  // the time starts again.
  offSettleMs = 8 * 60 * 1000,
  // Longer than the time between two tries of bac002-toggle-power, also when
  // the readings arrive late
  onQuietMs = 2 * 60 * 1000,
  // How long an "off" write gets to show in the readings, as confirmMs of
  // bac002-toggle-power
  confirmMs = 30 * 1000,
  maxInputAgeMs = DEFAULT_MAX_INPUT_AGE_MS,
  telegramWebhookUrl,
  httpPost
}) => ({
  persistedCache: {
    version: 1,
    default: {
      wanted: {},
      seenAt: null
    }
  },

  async start ({ mqtt, persistedCache }) {
    // A switched-off bot sees no person's change, so nothing may wait
    this.onDisable = () => {
      restoreAfter = null
      shownPower = null
      // The silence while the bot is off is not a restart of the unit
      lastReadingAt = null
      // The contacts may have opened meanwhile
      closedSince = null
      endRounds()
      delete persistedCache.heldPower
    }
    const writeTopic = `${topicPrefix}/write`
    const alert = telegramAlert({ url: telegramWebhookUrl, httpPost })
    // A power loss restarts every thermostat; one message lists them all.
    const restored = sharedBatch('bac002-restore-state:restored', {
      send: (lines) => alert('bac002-restore-state', `🔁 Thermostats restarted. Put back:\n${lines.join('\n')}`)
    })

    const contactOpen = switches.map(() => null)
    const contacts = watchInputAge({ inputs: switches.map((_, index) => index), maxAgeMs: maxInputAgeMs })
    const contactsClosed = () => contacts.isFresh() && contactOpen.every((open) => open === false)

    let lastReadingAt = null
    let clockWasWrong = false
    let closedBefore = false
    // Whether an "off" reading is a wish and not a contact bot's "off" that is
    // still to be undone
    let offCounts = false
    // Start of the readings with closed contacts without a gap. By the clock,
    // not by _tz, as the contact bot counts its tries.
    let closedSince = null
    let lastArrivedAt = null
    let onWriteAt = -Infinity
    // Time of an "off" write that no reading has shown yet
    let offWriteAt = null
    let restartAt = null
    let restoreAfter = null
    // The value the unit showed for each field at the latest write, and the
    // number of writes for this restart
    let written = null
    let writeCount = 0
    // The power in the latest reading
    let shownPower = null
    // When a bot wrote this power, until a reading shows it, or shows
    // `confirmMs` later that the write was lost
    const botWroteAt = { on: null, off: null }
    const endRounds = () => {
      written = null
      writeCount = 0
    }

    switches.forEach(({ topic, isOpen }, index) => {
      mqtt.subscribe(topic, (payload) => {
        contactOpen[index] = isOpen(payload)
        contacts.seen(index, payload._tz)
      })
    })

    // A state stored without a power time is as old as the whole state
    if (persistedCache.powerSeenAt == null) persistedCache.powerSeenAt = persistedCache.seenAt

    // Anyone can write here, so the payload may be anything
    mqtt.subscribe(writeTopic, (payload) => {
      const power = payload?.power
      if (power === 'off') {
        offWriteAt = Date.now()
        // A bot's "off" is not a person's wish. An "on" reading from before it
        // may have arrived first.
        if (payload._bot) offCounts = false
      }
      if (power === 'on') {
        offWriteAt = null
        onWriteAt = Date.now()
      }
      if (power === 'on' || power === 'off') {
        if (payload._bot) botWroteAt[power] = Date.now()
        else wantedByPerson(power, Date.now())
        // The contact bot repeats its "on" until the room takes it
        if (payload._bot && power === 'on' && persistedCache.wanted.power === 'on') endHeldPower('a bot wrote it')
      }
    })

    const wantedByPerson = (power, at) => {
      persistedCache.wanted.power = power
      persistedCache.powerSeenAt = at
    }

    // `heldPower`: the wanted power waits for closed contacts. In the saved
    // state, so it outlives a restart of the service; not in the cache's default,
    // as a new default would discard the saved state.
    const holdPower = () => {
      if (!persistedCache.heldPower) console.log(`[${name}] power ${persistedCache.wanted.power} waits until every contact is closed`)
      persistedCache.heldPower = true
    }
    const endHeldPower = (reason) => {
      if (!persistedCache.heldPower) return
      console.log(`[${name}] power ${persistedCache.wanted.power} does not wait any longer: ${reason}`)
      delete persistedCache.heldPower
    }

    // `reloading`: the unit may show the values it loads at a restart
    const powerShown = ({ power, _tz }, reloading) => {
      if (!valid('power', power)) return
      const byBot = botWroteAt[power] != null
      if (shownPower != null && power !== shownPower && !byBot && !reloading) wantedByPerson(power, _tz)
      shownPower = power
      botWroteAt[power] = null
      const other = power === 'on' ? 'off' : 'on'
      if (botWroteAt[other] != null && _tz - botWroteAt[other] >= confirmMs) botWroteAt[other] = null
    }

    const contactBotDone = () => Date.now() - closedSince >= offSettleMs && Date.now() - onWriteAt >= onQuietMs

    // Called for normal readings with closed contacts only
    const updateOffCounts = ({ power, _tz }) => {
      // An "on" from just after an "off" write may be older than its effect
      const onIsCurrent = offWriteAt == null || _tz - offWriteAt >= confirmMs
      if ((power === 'on' && onIsCurrent) || contactBotDone()) offCounts = true
    }

    const store = (payload, powerIsWanted) => {
      for (const field of FIELDS) {
        if (!valid(field, payload[field])) continue
        if (field === 'power' && !(powerIsWanted && (payload.power === 'on' || offCounts))) continue
        persistedCache.wanted[field] = payload[field]
        // The stored power has its own age: an "off" that is not stored does
        // not keep an old "on" young. Not in the cache's default: a new default
        // would discard the saved state.
        if (field === 'power' && (persistedCache.powerSeenAt == null || payload._tz - persistedCache.powerSeenAt >= SEEN_AT_STEP_MS)) {
          persistedCache.powerSeenAt = payload._tz
        }
      }
      if (persistedCache.seenAt == null || payload._tz - persistedCache.seenAt >= SEEN_AT_STEP_MS) {
        persistedCache.seenAt = payload._tz
      }
    }

    // One round: writes, and plans the check that the unit took it
    const writeBack = (write, payload, changed = []) => {
      const again = writeCount > 0
      writeCount++
      if (write.power === 'on') delete persistedCache.heldPower
      console.log(`[${name}] writing back after the restart${again ? `, again (write ${writeCount})` : ''}`, write)
      mqtt.publish(writeTopic, write)
      restored(`${name}: ${Object.entries(write).map(([field, value]) => `${field} ${value}`).join(', ')}${again ? ' (again)' : ''}`)
      written = Object.fromEntries(FIELDS.map((field) => [field, changed.includes(field) ? null : payload[field]]))
      restoreAfter = payload._tz + reloadMs
    }

    const restore = (payload) => {
      restoreAfter = null
      const { wanted, seenAt } = persistedCache
      if (seenAt == null || restartAt - seenAt > maxStateAgeMs) {
        console.log(`[${name}] not writing back: the stored state is ${seenAt == null ? 'missing' : `from ${new Date(seenAt).toISOString()}`}`)
        endRounds()
        return
      }
      const again = writeCount > 0
      // In a later round, a new value is a person's change: write only the
      // fields that still show the value they had at the write before. Such a
      // field stays kept in the rounds after, too (null in `written`).
      const changed = again ? FIELDS.filter((field) => written[field] == null || !same(field, written[field], payload[field])) : []
      const powerIsYoung = restartAt - persistedCache.powerSeenAt <= maxStateAgeMs
      if (powerIsYoung && wanted.power === 'on' && payload.power === 'off' && !contactsClosed()) holdPower()
      // Also when the contacts closed a moment ago
      if (powerIsYoung && wanted.power === 'off' && !(contactsClosed() && offCounts)) holdPower()
      const write = {}
      for (const field of FIELDS) {
        if (wanted[field] == null || same(field, wanted[field], payload[field])) continue
        if (changed.includes(field)) continue
        if (field === 'power' && !powerIsYoung) {
          console.log(`[${name}] not writing power ${wanted.power}: the stored value is from ${new Date(persistedCache.powerSeenAt).toISOString()}`)
          continue
        }
        if (field === 'power' && !contactsClosed()) continue
        write[field] = wanted[field]
      }
      if (Object.keys(write).length === 0) {
        console.log(`[${name}] nothing to write back after the restart`)
        endRounds()
        return
      }
      if (writeCount >= FIELDS.length) {
        const differs = Object.fromEntries(Object.keys(write).map((field) => [field, payload[field]]))
        console.log(`[${name}] still differs after ${writeCount} writes, not writing again`, differs)
        if (write.power === 'off') endHeldPower('the room does not take it')
        endRounds()
        return
      }
      writeBack(write, payload, changed)
    }

    // The contacts are closed for the second reading: write the waiting power.
    // True when it did.
    const releaseHeldPower = (payload) => {
      const { wanted: { power } } = persistedCache
      if (!valid('power', payload.power)) return false
      if (power === 'on' ? payload.power === 'on' : contactBotDone()) {
        endHeldPower(payload.power === power ? 'the room has it' : 'the room does not take it')
        return false
      }
      if (payload.power === power) return false
      // The other values of this reading are as good as in any other one
      store(payload, false)
      restartAt = payload._tz
      writeBack({ power }, payload)
      return true
    }

    mqtt.subscribe(`${topicPrefix}/reading`, (payload) => {
      const at = payload._tz
      const gap = lastReadingAt == null ? 0 : at - lastReadingAt
      const wrong = clockWrong(payload)
      // A unit whose clock is still wrong from a restart shows no clock change
      // when it restarts again in a reader outage; its clock then shows less
      // time since Monday 00:00 than the outage lasted.
      const restartedInGap = gap > maxSilenceMs && timeOfDayWrong(payload) &&
        (unitMinutes(payload) + 2) * 60 * 1000 < gap
      const signal = gap > silenceMs && gap <= maxSilenceMs ? `no reading for ${Math.round(gap / 1000)} s`
        : wrong && (!clockWasWrong || restartedInGap) ? `clock at ${payload.weekDay} ${payload.hours}:${String(payload.minutes).padStart(2, '0')}`
          : null
      lastReadingAt = at
      // By the clock: the contact bot sends a try only when a reading arrives, so
      // a long pause in the deliveries puts its tries further than onQuietMs apart
      const pause = lastArrivedAt != null && Date.now() - lastArrivedAt > onQuietMs / 2
      lastArrivedAt = Date.now()
      if (wrong != null) clockWasWrong = wrong
      const closed = contactsClosed()
      const powerIsWanted = closed && closedBefore
      closedBefore = closed
      // Only a contact seen open can bring a contact bot's "off"; it does not
      // switch on old contact data
      if (contactOpen.some((open) => open === true)) offCounts = false
      if (!closed || gap > silenceMs || pause) closedSince = null
      if (closed) closedSince ??= Date.now()
      if (payload.power === 'off') offWriteAt = null

      // Also while a write-back waits, and for the first reading after a close:
      // their "on" is as good as a later one
      if (closed) updateOffCounts(payload)

      // A longer gap may hide a person's change at the panel, so a write-back
      // still waiting from before it is dropped.
      if (gap > maxSilenceMs && restoreAfter != null) {
        console.log(`[${name}] no reading for ${Math.round(gap / 1000)} s, dropping the waiting write-back`)
        restoreAfter = null
        endRounds()
      }
      powerShown(payload, signal != null || (restoreAfter != null && writeCount === 0))
      if (persistedCache.heldPower && at - persistedCache.powerSeenAt > maxStateAgeMs) endHeldPower('the stored value is too old')
      if (signal) {
        console.log(`[${name}] restart seen (${signal}), writing back the wanted state in ${reloadMs / 1000} s`)
        // A restart while a write-back waits starts it over; the age check
        // stays with the first one.
        if (restoreAfter == null) restartAt = at
        endRounds()
        restoreAfter = at + reloadMs
        return
      }
      if (restoreAfter != null) {
        if (at >= restoreAfter) restore(payload)
        return
      }
      if (powerIsWanted && persistedCache.heldPower && releaseHeldPower(payload)) return
      store(payload, powerIsWanted && !persistedCache.heldPower)
    })
  }
})
