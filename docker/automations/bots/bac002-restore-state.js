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
 *   unit off while one is open. The reading right after a contact closes may
 *   still show the contact bot's "off", so its "on" is not stored, and its
 *   "off" only when "off" counts (next point).
 * - An "off" is not stored at once after a bot wrote "off", or after the start
 *   of this bot (a write without `_bot` is a person's, and counts at once):
 *   the contact bot's "on" can be lost, and it then sends it again for some
 *   minutes (#2121). A contact that was open too short for the contact bot to
 *   write does not count. So "off" counts only after a reading said "on" (not
 *   one from before the contacts report, just after the start), or
 *   after `offSettleMs` of readings with closed contacts and `onQuietMs`
 *   without an "on" write: late readings make the contact bot's
 *   tries take longer, so only the end of its writes shows that it has given up.
 *   After the start, the contact bot tries at once when it has an "on" to send.
 *   So "off" also counts after `confirmMs` of readings with closed contacts
 *   and no "on" or bot "off" write since the start.
 * - A retained message on the write topic is an old command and is ignored.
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
 *   are not stored, with one exception: after a reading gap with a right
 *   clock, when the unit has read "on" after an "on" write, later power changes
 *   with closed contacts are a person's and are stored. A field that still
 *   differs after the last write is logged and not written again; later readings are stored as usual.
 * - Known limit: a value the unit itself changes between rounds looks like a
 *   person's change, so it is kept.
 *   A value that a person sends from Home Assistant while the write-back
 *   waits replaces the stored one (power only with every contact closed). After the clock
 *   showed a restart, readings do not change the stored power until the rounds
 *   end. A manual "off" also cancels the effect of an earlier "on" command.
 * - No write without stored state, or when it was last seen more than
 *   `maxStateAgeMs` before the restart. No power write unless every contact is
 *   fresh and closed, and the power was stored within
 *   `maxStateAgeMs` before the restart.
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

  start: async ({ mqtt, persistedCache }) => {
    const writeTopic = `${topicPrefix}/write`
    const alert = telegramAlert({ url: telegramWebhookUrl, httpPost })
    // A power loss restarts every thermostat; one message lists them all.
    const restored = sharedBatch('bac002-restore-state:restored', {
      send: (lines) => alert('bac002-restore-state', `🔁 Thermostats restarted. Put back:\n${lines.join('\n')}`)
    })

    const contactOpen = switches.map(() => null)
    const contacts = watchInputAge({ inputs: switches.map((_, index) => index), maxAgeMs: maxInputAgeMs })
    const contactsClosed = () => contacts.isFresh() && contactOpen.every((open) => open === false)

    const startedAt = Date.now()
    let lastReadingAt = null
    let clockWasWrong = false
    let closedBefore = false
    // Whether an "off" reading is a wish and not a contact bot's "off" that is
    // still to be undone
    let offCounts = false
    // A bot wrote a power since the start, so the contact bot may have tries left
    let botMayRetry = false
    // Start of the readings with closed contacts without a gap. By the clock,
    // not by _tz, as the contact bot counts its tries.
    let closedSince = null
    let lastArrivedAt = null
    let onWriteAt = -Infinity
    // Time of an "off" write that no reading has shown yet
    let offWriteAt = null
    let restartAt = null
    let restoreAfter = null
    // While a write-back waits: the unit showed "on" after an "on" write
    let onTaken = false
    // The power the unit showed at the latest reading followed since then
    let followed = null
    // The clock proved that the unit restarted. Kept for the whole write-back,
    // because bac002-sync-clock sets the clock right before the unit has loaded
    // its settings.
    let clockReset = false
    // The value the unit showed for each field at the latest write, and the
    // number of writes for this restart
    let written = null
    let writeCount = 0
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

    const setPower = (power, at) => {
      // A later "off" replaces an earlier "on" command
      if (power === 'off' && persistedCache.wanted.power === 'on') onWriteAt = -Infinity
      persistedCache.wanted.power = power
      persistedCache.powerSeenAt = at
    }

    // Anyone can write here, so the payload may be anything
    mqtt.subscribe(writeTopic, (payload) => {
      const power = payload?.power
      if (power === 'off') {
        offWriteAt = Date.now()
        // A bot's "off" is not a person's wish. An "on" reading from before it
        // may have arrived first. A write without `_bot` is a person's, from
        // Home Assistant.
        offCounts = !payload._bot
        if (payload._bot) {
          onTaken = false
          botMayRetry = true
        }
      }
      if (power === 'on') {
        offWriteAt = null
        onWriteAt = Date.now()
        botMayRetry = true
      }
      if (payload?._bot) return
      // A person's "off" replaces an earlier "on" command
      if (power === 'off') onWriteAt = -Infinity
      // While a write-back waits, readings are not stored, and the write-back
      // must not undo what a person sends from Home Assistant
      if (restoreAfter == null) return
      for (const field of FIELDS) {
        if (!valid(field, payload?.[field])) continue
        if (field !== 'power') persistedCache.wanted[field] = payload[field]
        else if (contactsClosed()) setPower(power, Date.now())
      }
    }, { ignoreRetained: true }) // an old command; the unit's reader ignores it too

    const updateOffCounts = ({ power, _tz }, closed) => {
      // An "on" from just after an "off" write may be older than its effect. So
      // may one from just after the start, while the contacts have not reported.
      const onIsCurrent = (offWriteAt == null || _tz - offWriteAt >= confirmMs) &&
        (contacts.isFresh() || _tz - startedAt >= confirmMs)
      const contactBotDone = closed && Date.now() - closedSince >= offSettleMs && Date.now() - onWriteAt >= onQuietMs
      // After the start the contact bot tries at once when it has an "on" to
      // send. Without a bot write in `confirmMs`, it has none.
      const noTries = closed && !botMayRetry && Date.now() - closedSince >= confirmMs
      if ((power === 'on' && onIsCurrent) || contactBotDone || noTries) offCounts = true
    }

    const store = (payload, powerIsWanted) => {
      for (const field of FIELDS) {
        if (!valid(field, payload[field])) continue
        if (field === 'power' && !(powerIsWanted && (payload.power === 'on' || offCounts))) continue
        if (field === 'power' && payload.power === 'off' && persistedCache.wanted.power === 'on') onWriteAt = -Infinity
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

    // While a write-back waits. After a reading gap with a right clock, the
    // unit may not have restarted. If it then takes an "on" write, a later
    // change of the power is a person's: keep it. Without the "on" write an
    // "off" may be the unit loading its panel values, so it is not stored.
    // Only a change of the power counts, so an "on" that stays does not replace
    // a stored "off". A reading with an open contact is not followed.
    const followPerson = ({ power, _tz }, clockTrusted, closed) => {
      if (!clockTrusted) {
        onTaken = false
      } else if (!closed || !valid('power', power)) {
        return
      } else if (onTaken) {
        if (power !== followed) setPower(power, _tz)
        followed = power
      } else if (power === 'on' && offWriteAt == null && Date.now() - onWriteAt < onQuietMs) {
        onTaken = true
        followed = power
      }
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
      const write = {}
      for (const field of FIELDS) {
        if (wanted[field] == null || same(field, wanted[field], payload[field])) continue
        if (changed.includes(field)) continue
        if (field === 'power' && restartAt - persistedCache.powerSeenAt > maxStateAgeMs) {
          console.log(`[${name}] not writing power ${wanted.power}: the stored value is from ${new Date(persistedCache.powerSeenAt).toISOString()}`)
          continue
        }
        if (field === 'power' && !contactsClosed()) {
          console.log(`[${name}] not writing power ${wanted.power}: a contact is open or has no fresh data`)
          continue
        }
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
        endRounds()
        return
      }
      writeCount++
      console.log(`[${name}] writing back after the restart${again ? `, again (write ${writeCount})` : ''}`, write)
      mqtt.publish(writeTopic, write)
      restored(`${name}: ${Object.entries(write).map(([field, value]) => `${field} ${value}`).join(', ')}${again ? ' (again)' : ''}`)
      // Check after another reload time that the unit took it
      written = Object.fromEntries(FIELDS.map((field) => [field, changed.includes(field) ? null : payload[field]]))
      restoreAfter = payload._tz + reloadMs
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
      // The first reading after a close may still show the contact bot's "off".
      // `offCounts` is false after that write, so such an "off" is not stored,
      // and a person's "off" with no bot write before it counts at once.
      const powerIsWanted = closed && (closedBefore || payload.power === 'off')
      closedBefore = closed
      if (!closed || gap > silenceMs || pause) closedSince = null
      if (closed) closedSince ??= Date.now()
      if (payload.power === 'off') offWriteAt = null

      // Also while a write-back waits, for the first reading after a close and
      // with an open contact: their "on" is as good as a later one. A contact
      // bot's "off" after it resets this.
      updateOffCounts(payload, closed)

      // A longer gap may hide a person's change at the panel, so a write-back
      // still waiting from before it is dropped.
      if (gap > maxSilenceMs && restoreAfter != null) {
        console.log(`[${name}] no reading for ${Math.round(gap / 1000)} s, dropping the waiting write-back`)
        restoreAfter = null
        endRounds()
      }
      if (signal) {
        console.log(`[${name}] restart seen (${signal}), writing back the wanted state in ${reloadMs / 1000} s`)
        // A restart while a write-back waits starts it over; the age check
        // stays with the first one.
        if (restoreAfter == null) {
          restartAt = at
          clockReset = false
        }
        endRounds()
        restoreAfter = at + reloadMs
        onTaken = false
      }
      if (restoreAfter != null) {
        if (wrong) clockReset = true
        followPerson(payload, !wrong && !clockReset, closed)
        if (at >= restoreAfter) restore(payload)
        return
      }
      store(payload, powerIsWanted)
    })
  }
})
