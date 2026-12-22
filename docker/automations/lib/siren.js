/**
 * Sounds a Zigbee siren (NEO NAS-AB02B0) that several bots share.
 *
 * Only the first key of a command seems to reach the siren (#2100). So each
 * sound is four messages: volume, melody, duration, and then `alarm: true`
 * alone. Other senders leave their settings on the siren, so all settings are
 * sent before every sound.
 *
 * A sound never depends on an answer from the siren. After each setting the
 * helper waits `settingGapMs`, and up to `settingMaxMs` when the siren has not
 * reported the value, and then goes on. So `alarm: true` is sent at most
 * 2 x settingMaxMs + settingGapMs after play().
 *
 * While a sound should play:
 * - the siren reports that it stopped early: it sounds again for the rest of
 *   the time, unless somebody else sent `alarm: false`;
 * - the siren does not report that it sounds: `alarm: true` is sent once more;
 * - the siren goes on after the end: `alarm: false` is sent.
 * When the siren still sounds after an `alarm: false`, that is sent once more.
 *
 * Bots on the same command topic run in one process and know of each other
 * here. A sound of a bot with a higher priority replaces a lower one at once.
 * Any other sound waits until the one that plays is over, and never stops it.
 */

// The siren answers about 3 s after a command, so a report that comes sooner
// after `alarm: true` may still show the state before it.
const CONFIRM_MS = 5 * 1000
// How long the siren may go on after the wanted time before it is stopped, and
// how much of a sound may be missing at its end.
const END_TOLERANCE_MS = 3 * 1000
const RETRY_BLOCKED_MS = 1000
// How much longer than its sound a command may wait for the broker. After that
// the sound counts as over, so it does not hold back other sounds for ever.
const UNSENT_MAX_MS = 60 * 1000

// command topic -> bot name -> its siren
const sirensByTopic = new Map()

/**
 * @param {object} options
 * @param {string} options.name bot name
 * @param {object} options.mqtt
 * @param {string} options.commandTopic
 * @param {string} [options.stateTopic] without it nothing is known about the siren
 * @param {number} [options.priority]
 * @param {number} [options.settingGapMs] shortest wait after each setting
 * @param {number} [options.settingMaxMs] longest wait for a setting to be reported
 * @param {function(): boolean} [options.isEnabled] the bot may send
 * @param {function(string, Error)} options.onError a message was not sent
 */
module.exports = ({
  name,
  mqtt,
  commandTopic,
  stateTopic,
  priority = 0,
  settingGapMs = 1000,
  settingMaxMs = 2000,
  isEnabled = () => true,
  onError
}) => {
  if (!sirensByTopic.has(commandTopic)) sirensByTopic.set(commandTopic, new Map())
  const sirens = sirensByTopic.get(commandTopic)

  // The last values the siren reported
  const reported = {}
  // The sound from play() until it is over:
  //   sound, onSounded, onReplaced  as given to play()
  //   alarmSent         `alarm: true` was sent at least once
  //   replacedSound     a sound that this one replaces may still play
  //   alarmAt           when it was last sent; null during the settings
  //   endAt             when the sound should end; null before the first alarm
  //   confirmed         the siren reported `alarm: true` since the last one was sent
  //   everConfirmed     the same, since play()
  //   reportedSounded   onSounded was called
  //   stoppedByOther    somebody else sent `alarm: false`
  let current = null
  let stepTimer = null
  let confirmTimer = null
  let endTimer = null
  let blockedTimer = null
  let stopTimer = null

  // Never awaited by the steps: while the broker is away, a publish settles
  // only after the reconnect, and the next message must not wait for that.
  const send = async (payload, what) => {
    try {
      await mqtt.publish(commandTopic, payload)
      return true
    } catch (error) {
      onError(what, error)
      return false
    }
  }

  const finish = () => {
    for (const timer of [stepTimer, confirmTimer, endTimer, blockedTimer]) clearTimeout(timer)
    current = null
  }

  const others = () => [...sirens.values()].filter((other) => other !== self)
  const isBlocked = () => others().some((other) => other.priority >= priority && other.isActive())

  const sendStop = async () => {
    let failed = false
    clearTimeout(stopTimer)
    stopTimer = setTimeout(() => {
      if (!(failed || reported.alarm === true) || current || others().some((other) => other.isActive())) return
      send({ alarm: false }, 'alarm stop')
    }, CONFIRM_MS)
    failed = !await send({ alarm: false }, 'alarm stop')
  }

  const after = (ms, fn) => {
    if (ms > 0) stepTimer = setTimeout(fn, ms)
    else fn()
  }

  // The time of a sound counts from when its command was sent and not from the
  // call: while the broker is away the command waits for the reconnect, and an
  // `alarm: false` that waits behind it would silence it at once.
  const setEnd = (run) => {
    run.endAt = Date.now() + run.sound.durationSec * 1000
    clearTimeout(endTimer)
    endTimer = setTimeout(() => {
      const quiet = run.confirmed && reported.alarm === false
      finish()
      if (!quiet) sendStop()
    }, run.sound.durationSec * 1000 + END_TOLERANCE_MS)
  }

  // A bot that is disabled in the middle of the messages must not go on with
  // the rest of them when it is enabled again.
  const dropWhenDisabled = () => {
    if (isEnabled()) return false
    finish()
    return true
  }

  const confirmLater = (run) => {
    clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => {
      if (run.confirmed || run.stoppedByOther || (run.endAt != null && Date.now() >= run.endAt)) return
      if (!dropWhenDisabled()) publishAlarm(run, true)
    }, CONFIRM_MS)
  }

  const publishAlarm = async (run, again) => {
    // Set before the message is sent: a publish may never settle
    if (!again) confirmLater(run)
    const sent = await send({ alarm: true }, 'alarm')
    if (run !== current) return
    if (sent && !run.reportedSounded) {
      run.reportedSounded = true
      run.onSounded?.()
    }
    if (run.stoppedByOther) return
    run.alarmAt = Date.now()
    // After the second message the siren maybe starts only now, so it gets the
    // whole time
    if (run.endAt == null || (again && !run.everConfirmed)) setEnd(run)
  }

  const sendAlarm = () => {
    const run = current
    // A repeat after an early stop: its time may be over by now
    if (run.alarmSent && (run.stoppedByOther || Date.now() >= run.endAt)) return
    run.alarmSent = true
    run.confirmed = false
    if (run.endAt == null) endTimer = setTimeout(finish, run.sound.durationSec * 1000 + UNSENT_MAX_MS)
    publishAlarm(run, false)
  }

  const sendSettings = () => {
    const run = current
    run.alarmAt = null
    const { volume, melody, durationSec } = run.sound
    const duration = run.endAt == null ? durationSec : Math.ceil((run.endAt - Date.now()) / 1000)
    const settings = [['volume', volume], ['melody', melody], ['duration', duration]]

    const next = () => {
      if (dropWhenDisabled()) return
      if (settings.length === 0) return sendAlarm()
      const [key, value] = settings.shift()
      send({ [key]: value }, `alarm setting ${key}`)
      after(settingGapMs, () => {
        // The siren never reports its duration, so there is no wait for it
        if (key === 'duration' || reported[key] === value) return next()
        after(settingMaxMs - settingGapMs, next)
      })
    }
    next()
  }

  const start = (sound, { onSounded, onReplaced } = {}) => {
    let replacedSound = current != null && (current.alarmSent || current.replacedSound)
    finish()
    if (isBlocked()) {
      blockedTimer = setTimeout(() => start(sound, { onSounded, onReplaced }), RETRY_BLOCKED_MS)
      return
    }
    for (const other of others()) {
      if (other.giveWay()) replacedSound = true
    }
    current = {
      sound,
      onSounded,
      onReplaced,
      replacedSound,
      alarmSent: false,
      alarmAt: null,
      endAt: null,
      confirmed: false,
      everConfirmed: false,
      reportedSounded: false,
      stoppedByOther: false
    }
    sendSettings()
  }

  const onState = (payload) => {
    if (payload == null || typeof payload !== 'object') return
    for (const key of ['volume', 'melody', 'alarm']) {
      if (payload[key] !== undefined) reported[key] = payload[key]
    }
    // With another melody it may be a late report about the sound before
    if (payload.alarm === true && current?.alarmSent && (payload.melody ?? current.sound.melody) === current.sound.melody) {
      current.confirmed = true
      current.everConfirmed = true
    }
    if (payload.alarm !== false || current?.alarmAt == null) return
    const now = Date.now()
    // Maybe still the state from before the command. If not, confirmTimer
    // sends the alarm again.
    if (!current.confirmed && now - current.alarmAt < CONFIRM_MS) return
    if (now >= current.endAt - END_TOLERANCE_MS || current.stoppedByOther) return
    clearTimeout(confirmTimer)
    sendSettings()
  }

  // This helper sends `alarm: false` only when its sound is over, so one that
  // comes during a sound is from somebody else, for example a person who turns
  // the siren off in Home Assistant. That sound is not started again.
  // One that comes before the first `alarm: true` is ignored: it is meant for
  // another sound, and must not drop this one.
  const onCommand = (payload) => {
    if (payload?.alarm === true) clearTimeout(stopTimer)
    if (!current?.alarmSent || typeof payload?.alarm !== 'boolean') return
    current.stoppedByOther = !payload.alarm
  }

  const self = {
    priority,

    // True from play() until the sound is over and the siren is quiet
    isActive: () => current != null,

    // True from play() until the wanted end of the sound
    isSounding: () => current != null && (current.endAt == null || Date.now() < current.endAt),

    /**
     * Sounds the siren. It replaces a sound of this bot that still plays.
     * @param {{melody: number, volume: string, durationSec: number}} sound
     * @param {object} [callbacks]
     * @param {function()} [callbacks.onSounded] called once when `alarm: true` was sent
     * @param {function()} [callbacks.onReplaced] a higher bot replaced this sound while it played
     */
    play: (sound, callbacks) => start(sound, callbacks),

    /**
     * Drops a sound that has not started, and stops one that plays. Sends
     * nothing when this bot has no sound, so it never cuts another sound.
     * @param {boolean} [ownSoundPlays] the bot knows that its sound from before
     *   a restart still plays
     */
    silence: async (ownSoundPlays = false) => {
      const stop = current?.alarmSent || current?.replacedSound || (ownSoundPlays && !isBlocked())
      finish()
      if (stop) await sendStop()
    },

    // A bot with a higher priority takes the siren. A sound that has not
    // started is tried again when that one is over; one that plays is lost.
    // Returns whether a sound of this bot may still play.
    giveWay: () => {
      if (!current) return false
      const { sound, onSounded, onReplaced, alarmSent, replacedSound } = current
      finish()
      if (!alarmSent) blockedTimer = setTimeout(() => start(sound, { onSounded, onReplaced }), RETRY_BLOCKED_MS)
      else onReplaced?.()
      return alarmSent || replacedSound
    },

    // Not awaited by the bots: a sound does not need the reports.
    listen: async () => {
      try {
        await Promise.all([
          mqtt.subscribe(commandTopic, onCommand),
          // The siren's own switch in Home Assistant sends a plain true or
          // false here
          mqtt.subscribe(`${commandTopic}/alarm`, (alarm) => onCommand({ alarm })),
          stateTopic && mqtt.subscribe(stateTopic, onState)
        ])
      } catch (error) {
        onError('siren subscription', error)
      }
    }
  }

  // After a restart of a bot its new siren takes the place of the old one
  sirens.set(name, self)
  return self
}
