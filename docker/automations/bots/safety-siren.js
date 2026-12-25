/**
 * Safety Siren Bot (#1770)
 *
 * Sounds the hall siren for life-safety alerts. Each alert watches one
 * numeric feature topic and fires when the value stays above its limit for
 * `confirmMs`, with fresh readings. It never sounds for "no data": a missing,
 * stale, null or non-numeric reading never starts or keeps an alert.
 *
 * Stop: a hall wall button (only while a siren alert or test is active, so
 * the buttons keep working for the lights), the Home Assistant stop button,
 * the alert clearing, or the maintenance mute. The mute is a Home Assistant
 * switch that turns itself off after `mute.maxMs`.
 *
 * Siren alive check: a Telegram message when the siren has sent nothing for
 * `aliveMaxAgeMs`, by its zigbee2mqtt `last_seen` (a state sent again after a
 * zigbee2mqtt restart carries the old `last_seen`, so it is no sign of life).
 *
 * lib/siren.js sends the commands, one key per message (#2100), as plain JSON
 * (no `_bot`/`_tz`, #1713).
 * See docs/safety-siren.md.
 */
const { watchInputAge } = require('../lib/input-age')
const createSiren = require('../lib/siren')
const telegramAlert = require('../lib/telegram-alert')

const VOLUMES = ['low', 'medium', 'high']
const CHECK_INTERVAL_MS = 10 * 1000

module.exports = (name, config) => {
  const {
    siren,
    alerts,
    stopButtonTopics = [],
    stopTopic,
    test,
    mute,
    day = { fromHour: 7, toHour: 23, timeZone: 'Europe/Sofia' },
    aliveMaxAgeMs = 3 * 60 * 60 * 1000,
    telegramUrl,
    httpPost,
    verbose = false
  } = config

  if (!siren?.commandTopic) throw new Error(`[${name}] siren.commandTopic is required`)
  if (!siren?.stateTopic) throw new Error(`[${name}] siren.stateTopic is required`)
  if (!Array.isArray(alerts)) throw new Error(`[${name}] alerts must be an array`)
  const checkSound = (where, { melody, volume, durationSec }) => {
    if (!Number.isInteger(melody)) throw new Error(`[${name}] ${where}.melody must be a whole number`)
    if (!VOLUMES.includes(volume)) throw new Error(`[${name}] ${where}.volume must be 'low', 'medium' or 'high'`)
    if (!(durationSec > 0)) throw new Error(`[${name}] ${where}.durationSec must be a positive number`)
  }
  alerts.forEach((alert, i) => {
    const where = `alerts[${i}]`
    if (!alert.name || !alert.topic) throw new Error(`[${name}] ${where}.name and .topic are required`)
    if (typeof alert.above !== 'number') throw new Error(`[${name}] ${where}.above must be a number`)
    if (!(alert.confirmMs > 0) || !(alert.maxAgeMs > 0)) throw new Error(`[${name}] ${where}.confirmMs and .maxAgeMs must be positive`)
    checkSound(where, alert)
  })
  if (test) checkSound('test', test)

  const log = (...args) => { if (verbose) console.log(`[${name}]`, ...args) }

  const localHour = new Intl.DateTimeFormat('en-GB', { timeZone: day.timeZone, hour: 'numeric', hourCycle: 'h23' })
  const isDay = (ms) => {
    const hour = Number(localHour.format(ms))
    return hour >= day.fromHour && hour < day.toHour
  }

  return {
    persistedCache: {
      version: 1,
      // For a restart during a sound: when it ends, and its settings
      default: { muteUntil: null, soundUntil: null, sound: null },
      migrate: ({ state }) => state
    },

    start: async ({ mqtt, persistedCache, isEnabled }) => {
      const sendTelegram = telegramAlert({ url: telegramUrl, httpPost, isEnabled })

      // Per alert: since when the value is above (or at or below) the limit,
      // the last good reading, and the current episode (confirmed to cleared).
      const watch = alerts.map((alert) => ({ alert, aboveSince: null, belowSince: null, lastReadingAt: null, episode: null }))
      // The alert or test that sounded last
      let lastSound = null

      // A failed publish is logged and never thrown: the service runs with
      // --unhandled-rejections=strict, and one bot must not stop the others.
      const publish = async (topic, ...args) => {
        try {
          await mqtt.publish(topic, ...args)
        } catch (error) {
          console.error(`[${name}] failed to publish to ${topic}:`, error.message)
        }
      }
      // The front-door bot shares the siren; a safety sound goes first.
      const output = createSiren({
        name,
        mqtt,
        isEnabled,
        ...siren,
        priority: 1,
        onSoundUntil: (endAt, sound) => {
          persistedCache.soundUntil = endAt
          persistedCache.sound = sound
            ? { melody: sound.melody, volume: sound.volume, durationSec: sound.durationSec }
            : null
        },
        onError: (what, error) => console.error(`[${name}] failed to publish ${what}:`, error.message)
      })

      output.resume(persistedCache.soundUntil, persistedCache.sound)

      // Subscribed before the siren helper, so that a retained state is not missed
      const alive = watchInputAge({
        inputs: ['siren'],
        maxAgeMs: aliveMaxAgeMs,
        onChange: (stale) => sendTelegram(name, stale
          ? `🔕 The hall siren has sent nothing for ${Math.round(aliveMaxAgeMs / 3600000)} h. Safety alerts may not sound. Check zigbee2mqtt and the siren.`
          : '🔔 The hall siren is back and sends again.')
      })
      // zigbee2mqtt sends last_seen as ISO text or as epoch ms, by its setting.
      await mqtt.subscribe(siren.stateTopic, (payload) => {
        const raw = payload?.last_seen
        const lastSeen = typeof raw === 'number' ? raw : Date.parse(raw)
        alive.seen('siren', Number.isFinite(lastSeen) ? lastSeen : undefined)
      })

      output.listen()

      const sound = (what, callbacks) => {
        lastSound = what
        output.play(what, callbacks)
      }
      const isSounding = (what) => lastSound === what && output.isSounding()
      // Its alert is not known any more, but a stop must still work
      const soundFromBeforeRestartPlays = () => isSounding(null)

      // The sound of another alert, or one from before a restart
      const otherAlertPlays = (alert) => output.isPlaying() && !isSounding(test) && !isSounding(alert)

      const isMuted = () => persistedCache.muteUntil != null && Date.now() < persistedCache.muteUntil
      const publishMute = () => publish(mute.statusTopic, { state: isMuted() }, { retain: true })

      const clear = async (w, why) => {
        if (!w.episode) return
        log(`${w.alert.label || w.alert.name} cleared (${why})`)
        w.episode = null
        // Not the sound of another alert
        if (lastSound === w.alert) await output.silence()
      }

      // A sound that never reached the siren is not one of the alert's sounds
      const takeBack = (e) => {
        if (!e.starting) return
        e.starting = false
        e.times -= 1
        e.nextAt = Date.now()
      }

      // Called on every reading and every CHECK_INTERVAL_MS. It starts no
      // episode: only a reading does (see the subscription below).
      const evaluate = async (w) => {
        const now = Date.now()
        const { alert } = w
        if (w.lastReadingAt == null || now - w.lastReadingAt > alert.maxAgeMs) {
          w.aboveSince = null
          w.belowSince = null
          await clear(w, 'no fresh reading')
          return
        }
        const e = w.episode
        if (!e || e.stopped || isMuted() || w.belowSince != null) return
        if (e.times >= (alert.times ?? 1) || now < e.nextAt) return
        if (alert.dayOnly && !isDay(now)) return
        // One alert never replaces another: it could cut a sound and then not
        // sound itself, or drop one that has not started. It waits until that
        // sound is over. Only the test is replaced.
        if (otherAlertPlays(alert)) return
        e.times += 1
        const waitMs = (alert.durationSec + (alert.pauseSec ?? 60)) * 1000
        e.nextAt = now + waitMs
        e.starting = true
        log(`${alert.label || alert.name}: sounding (${e.times}/${alert.times ?? 1})`)
        sound(alert, {
          // The day may end, or the value fall, while the settings are sent
          isAllowed: () => (!alert.dayOnly || isDay(Date.now())) && w.belowSince == null &&
            Date.now() - w.lastReadingAt <= alert.maxAgeMs,
          onSounded: () => {
            e.starting = false
            e.nextAt = Date.now() + waitMs
          },
          onHeard: () => { e.heard = true },
          onNotSounded: () => takeBack(e)
        })
      }

      // An episode is "in its sound cycle" during a sound and the pause after
      // it, until the next sound is due, and while that sound waits for another
      // alert's sound to end. Not before its first sound, not while
      // muted, and not while a repeat waits for the day: then a light press must
      // not stop it.
      const inCycle = (w) => {
        const e = w.episode
        if (!e || e.stopped || !e.heard || isMuted()) return false
        const now = Date.now()
        if (isSounding(w.alert) || now < e.nextAt) return true
        return otherAlertPlays(w.alert) && (!w.alert.dayOnly || isDay(now))
      }

      // A wall button stops only what is sounding or in its sound cycle, so a
      // light press never stops a quiet alert (night, mute). The Home
      // Assistant button is a deliberate stop and also stops quiet alerts.
      const stop = async (why, { onlySounding }) => {
        const otherActive = isSounding(test) || soundFromBeforeRestartPlays()
        const active = watch.filter((w) => w.episode && !w.episode.stopped && (!onlySounding || inCycle(w)))
        if (active.length === 0 && !otherActive) return
        log(`stopped by ${why}`)
        active.forEach((w) => { w.episode.stopped = true })
        // Not an alert that nobody has heard yet
        if (otherActive || active.some((w) => w.alert === lastSound)) await output.silence()
      }

      for (const w of watch) {
        await mqtt.subscribe(w.alert.topic, async (payload) => {
          const value = payload?.state
          if (typeof value !== 'number' || !Number.isFinite(value)) return
          const now = Date.now()
          // A gap longer than maxAgeMs means the value was not seen to hold.
          if (w.lastReadingAt == null || now - w.lastReadingAt > w.alert.maxAgeMs) {
            w.aboveSince = null
            w.belowSince = null
          }
          w.lastReadingAt = now
          if (value > w.alert.above) {
            w.aboveSince ??= now
            w.belowSince = null
            // Confirmed only by a reading that is still above the limit once
            // confirmMs has passed, never by the clock alone.
            if (!w.episode && now - w.aboveSince >= w.alert.confirmMs) {
              log(`${w.alert.label || w.alert.name} confirmed`)
              w.episode = { times: 0, nextAt: now, stopped: false }
            }
          } else {
            w.aboveSince = null
            w.belowSince ??= now
            // Cleared the same way: at or below the limit for confirmMs, so a
            // value near the limit does not start a new episode again and again.
            if (now - w.belowSince >= w.alert.confirmMs) await clear(w, `value ${value}`)
          }
          await evaluate(w)
        })
      }

      // A press is a change from false to true. The first message of each
      // button is its retained state, not a press.
      const buttonState = new Map()
      for (const topic of stopButtonTopics) {
        await mqtt.subscribe(topic, async (payload) => {
          if (typeof payload?.state !== 'boolean') return
          const before = buttonState.get(topic)
          buttonState.set(topic, payload.state)
          if (before === false && payload.state === true) await stop(topic, { onlySounding: true })
        })
      }

      if (stopTopic) {
        await mqtt.subscribe(stopTopic, async (payload) => { if (payload) await stop('Home Assistant', { onlySounding: false }) })
      }

      if (test) {
        await mqtt.subscribe(test.topic, async (payload) => {
          if (!payload) return
          // The shorter test must not replace an alert that sounds
          if (output.isSounding() && !isSounding(test)) return
          log('test sound')
          sound(test)
        })
      }

      if (mute) {
        let muteTimer = null
        const armMuteEnd = () => {
          clearTimeout(muteTimer)
          if (!isMuted()) return
          muteTimer = setTimeout(async () => {
            persistedCache.muteUntil = null
            log('mute ended')
            await publishMute()
            await Promise.all(watch.map(evaluate))
          }, persistedCache.muteUntil - Date.now())
        }
        await mqtt.subscribe(mute.commandTopic, async (payload) => {
          if (typeof payload?.state !== 'boolean') return
          persistedCache.muteUntil = payload.state ? Date.now() + mute.maxMs : null
          log(payload.state ? 'muted' : 'mute off')
          armMuteEnd()
          // First, so that it never waits for the status message
          const silenced = payload.state ? output.silence() : null
          if (payload.state) {
            // A sound that the mute drops before it starts does not count
            for (const { episode } of watch) if (episode) takeBack(episode)
          }
          await publishMute()
          await silenced
          if (!payload.state) await Promise.all(watch.map(evaluate))
        })
        if (persistedCache.muteUntil != null && !isMuted()) persistedCache.muteUntil = null
        armMuteEnd()
        await publishMute()
      }

      setInterval(() => { watch.forEach(evaluate) }, CHECK_INTERVAL_MS).unref?.()
    }
  }
}
