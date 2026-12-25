const { watchInputAge, DEFAULT_MAX_INPUT_AGE_MS } = require('../lib/input-age')
const telegramAlert = require('../lib/telegram-alert')
const { sharedBatch } = require('../lib/group-alerts')

module.exports = (name, {
  bacTopic: topicPrefix,
  switches,
  openDelayMs = 30 * 1000,
  maxInputAgeMs = DEFAULT_MAX_INPUT_AGE_MS,
  // How long a power write gets to show in the readings
  confirmMs = 30 * 1000,
  maxOnTries = 10,
  telegramWebhookUrl,
  httpPost
}) => ({
  persistedCache: {
    version: 1,
    default: {
      switchStates: new Array(switches.length).fill(false),
      wasOn: false
    }
  },

  start: async ({ mqtt, persistedCache, isEnabled }) => {
    const readingTopic = `${topicPrefix}/reading`
    const writeTopic = `${topicPrefix}/write`
    const alert = telegramAlert({ url: telegramWebhookUrl, httpPost })
    const minutes = Math.round(maxInputAgeMs / 60000)
    // All thermostat bots read the same contact reader, so one outage is one
    // message that lists the rooms, not one message per room. The batch sends
    // with the first bot's bridge settings; all bots use the defaults.
    const staleRooms = sharedBatch('bac002-toggle-power:stale', {
      send: (names) => alert('bac002-toggle-power', `⚠️ No contact data for ${minutes} min: ${names.join(', ')}. These thermostats are not switched until it returns.`)
    })
    const backRooms = sharedBatch('bac002-toggle-power:back', {
      send: (names) => alert('bac002-toggle-power', `✅ Contact data is back: ${names.join(', ')}. These thermostats are switched again.`)
    })

    // A contact reader that stops leaves its last state here. Acting on it
    // could keep a room off that nobody can turn on (#1743), so the bot only
    // switches while every contact reported within maxInputAgeMs.
    const contacts = watchInputAge({
      inputs: switches.map((_, index) => index),
      maxAgeMs: maxInputAgeMs,
      onChange: (stale) => {
        // A disabled bot gets no input, so it would report it as missing.
        if (isEnabled && !isEnabled()) return
        (stale ? staleRooms : backRooms)(name)
      }
    })

    // When the mains dips, the contact modules read every contact open for
    // about 10 s (#1797). So a room is switched off only when a contact has
    // been open without a break for openDelayMs. openSince is the time of the
    // first open reading after a closed one (null while closed). It is kept in
    // memory only: after a restart the count starts at the first open
    // reading, which can only make an off come later.
    const openSince = switches.map(() => null)

    switches.forEach(({topic, isOpen}, index) => {
      mqtt.subscribe(topic, (payload) => {
        const open = isOpen(payload)
        persistedCache.switchStates[index] = open
        if (!open) {
          openSince[index] = null
        } else if (openSince[index] == null) {
          openSince[index] = typeof payload._tz === 'number' ? payload._tz : Date.now()
        }
        contacts.seen(index, payload._tz)
      })
    })

    // A write that times out on the bus is lost: the reader service does not
    // repeat it (#2094). So wasOn is kept until a reading reports the room on,
    // and "on" is sent again every confirmMs, maxOnTries times at most, so a
    // person who switches the room off by hand is not fought for ever. The
    // tries are kept in memory only: a restart starts the count again.
    let onTries = 0
    // By the clock, not by _tz: late readings that arrive together must not use
    // up the tries.
    let onSentAt = -Infinity
    let offSentAt = -Infinity
    const startedAt = Date.now()

    mqtt.subscribe(readingTopic, (payload) => {
      const now = typeof payload._tz === 'number' ? payload._tz : Date.now()

      // The room took the "on". This needs no contact data: a manual "off"
      // after it must be left alone also when the contacts are old.
      if (payload.power === 'on' && onTries > 0) {
        persistedCache.wasOn = false
        onTries = 0
      }

      if (!contacts.isFresh()) {
        // After a restart the tries are forgotten and the contacts take minutes
        // to report. A room that reads on confirmMs after the start, or after
        // this bot's "off", is on. If a window is open, the bot switches it off
        // and sets wasOn again when the contacts are back.
        if (payload.power === 'on' && now - Math.max(startedAt, offSentAt) >= confirmMs) persistedCache.wasOn = false
        return
      }

      const openLongEnough = openSince.some(since => since != null && now - since >= openDelayMs)
      const allClosed = persistedCache.switchStates.every(open => !open)

      if (openLongEnough) {
        // The next close starts with all its tries
        onTries = 0
        if (payload.power === 'on') {
          mqtt.publish(writeTopic, { power: 'off' })
          persistedCache.wasOn = true
          offSentAt = Date.now()
        }
        return
      }

      if (!persistedCache.wasOn) return

      if (payload.power === 'on') {
        // No "on" was sent, so the reading may be from before this bot's
        // "off" took effect. One made confirmMs after it shows that the "off"
        // was lost.
        if (allClosed && now - offSentAt >= confirmMs) persistedCache.wasOn = false
      } else if (payload.power === 'off' && allClosed && Date.now() - onSentAt >= confirmMs) {
        if (onTries >= maxOnTries) {
          persistedCache.wasOn = false
          onTries = 0
          console.error(`[${name}] still off after ${maxOnTries} tries to switch it on, not trying again`)
          alert('bac002-toggle-power', `⚠️ ${name}: the thermostat is still off after ${maxOnTries} tries to switch it on when the windows and doors closed. The bot stopped trying. Switch it on by hand if the room needs it.`)
          return
        }
        onTries++
        onSentAt = Date.now()
        mqtt.publish(writeTopic, { power: 'on' })
      }
    })
  }
})
