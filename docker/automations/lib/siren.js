/**
 * Sounds a Zigbee siren (NEO NAS-AB02B0) that several bots share.
 *
 * Only the first key of a command seems to reach the siren (#2100). So each
 * sound is four messages: volume, melody, duration, and then `alarm: true`
 * alone. Other senders leave their settings on the siren, so all settings are
 * sent before every sound.
 *
 * A sound never waits for an answer from the siren. After each setting the
 * helper waits `settingGapMs` and then goes on, so `alarm: true` is sent
 * 3 x settingGapMs after play().
 *
 * When a setting of another sender lands after the own one and before the
 * `alarm: true`, the own one is sent again at once. When the own one was not
 * seen after another value, it is sent once more right before `alarm: true`.
 * The time of `alarm: true` does not change. An `alarm: true` that was not sent
 * is tried again, with all settings right before it.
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
// zigbee2mqtt may send `last_seen` without the milliseconds
const LAST_SEEN_STEP_MS = 1000
// How much longer than its sound a command may wait for the broker. After that
// the sound counts as over, so it does not hold back other sounds for ever.
const UNSENT_MAX_MS = 60 * 1000

// How often one setting is sent again in one run of the settings. Without a
// limit, two senders that both do this would never stop.
const MAX_SETTING_REPEATS = 3

// command topic -> bot name -> its siren
const sirensByTopic = new Map()

/**
 * @param {object} options
 * @param {string} options.name bot name
 * @param {object} options.mqtt
 * @param {string} options.commandTopic
 * @param {string} [options.stateTopic] without it nothing is known about the siren
 * @param {number} [options.priority]
 * @param {number} [options.settingGapMs] wait after each setting
 * @param {function(): boolean} [options.isEnabled] the bot may send
 * @param {function(?number)} [options.onSoundUntil] when the sound that was just
 *   sent will end, or null when it was stopped. Keep it for resume().
 * @param {function(string, Error)} options.onError a message was not sent
 */
module.exports = ({
  name,
  mqtt,
  commandTopic,
  stateTopic,
  priority = 0,
  settingGapMs = 1000,
  isEnabled = () => true,
  onSoundUntil,
  onError
}) => {
  if (!sirensByTopic.has(commandTopic)) sirensByTopic.set(commandTopic, new Map())
  const sirens = sirensByTopic.get(commandTopic)

  // The last `alarm` the siren reported
  let reportedAlarm
  // The sound from play() until it is over:
  //   sound, callbacks  as given to play()
  //   alarmSent         `alarm: true` was sent at least once
  //   replacedSound     a sound that this one replaces may still play
  //   alarmAt           when it was last sent; null during the settings
  //   commandAt         the same, but set before the message is sent
  //   settings          the settings sent so far, only until `alarm: true`:
  //                     key -> { value, landed, overridden, repeats }
  //   failed            the last `alarm: true` was not sent
  //   endAt             when the sound should end; null before the first alarm
  //   confirmed         the siren reported `alarm: true` since the last one was sent
  //   everConfirmed     the same, since play()
  //   reportedSounded   onSounded was called
  //   reportedHeard     onHeard was called
  //   stoppedByOther    do not start it again: somebody else sent `alarm: false`,
  //                     or it is from before a restart
  //   turnedOff         somebody else sent `alarm: false`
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

  // Ends a sound that cannot be sent now. The bot hears of it when the siren got
  // no `alarm: true`, so that it can try again.
  const drop = () => {
    const { callbacks, reportedSounded, replacedSound } = current
    finish()
    // Nobody else ends the sound that this one was replacing
    if (!reportedSounded && replacedSound) sendStop()
    if (!reportedSounded) callbacks.onNotSounded?.()
  }

  const others = () => [...sirens.values()].filter((other) => other !== self)
  const isBlocked = () => others().some((other) => other.priority >= priority && other.isActive())

  const sendStop = async () => {
    let failed = false
    clearTimeout(stopTimer)
    stopTimer = setTimeout(() => {
      if (!(failed || reportedAlarm === true) || current || others().some((other) => other.isActive())) return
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
  const setEnd = (run, endAt = Date.now() + run.sound.durationSec * 1000) => {
    run.endAt = endAt
    clearTimeout(endTimer)
    endTimer = setTimeout(() => {
      const quiet = run.confirmed && reportedAlarm === false
      finish()
      onSoundUntil?.(null)
      if (!quiet) sendStop()
    }, endAt - Date.now() + END_TOLERANCE_MS)
  }

  // A bot that is disabled in the middle of the messages must not go on with
  // the rest of them when it is enabled again.
  const dropWhenDisabled = () => {
    if (isEnabled()) return false
    drop()
    return true
  }

  const confirmLater = (run) => {
    clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => {
      if ((run.confirmed && !run.failed) || run.stoppedByOther || (run.endAt != null && Date.now() >= run.endAt)) return
      if (!dropWhenDisabled()) publishAlarm(run, true)
    }, CONFIRM_MS)
  }

  const heard = (run) => {
    if (run.reportedHeard) return
    run.reportedHeard = true
    run.callbacks.onHeard?.()
  }

  // The time the siren is told to sound, when the end of the sound is known
  const remainingSec = (run) => Math.ceil((run.endAt - Date.now()) / 1000)

  const settingsOf = (sound, durationSec) => [['volume', sound.volume], ['melody', sound.melody], ['duration', durationSec]]

  const publishAlarm = async (run, again) => {
    // Checked here and not only in play(): the settings took some seconds. Not
    // when the first message still waits for the broker: it will sound anyway.
    if ((!again || run.failed) && !run.reportedSounded && run.callbacks.isAllowed?.() === false) return drop()
    // Set before the message is sent: a publish may never settle
    run.commandAt = Date.now()
    // Other senders may have changed the settings since the alarm that was not
    // sent. Not awaited and without gaps, so the alarm is not late.
    if (again && run.failed) {
      // A report about these settings must not look like an early stop
      run.alarmAt = run.commandAt
      // A sound that the siren never reported gets its whole time again
      const duration = run.everConfirmed ? remainingSec(run) : run.sound.durationSec
      for (const [key, value] of settingsOf(run.sound, duration)) send({ [key]: value }, `alarm setting ${key} again`)
    }
    if (!again) confirmLater(run)
    const sent = await send({ alarm: true }, 'alarm')
    if (run !== current) return
    run.failed = !sent
    if (sent && !run.reportedSounded) {
      run.reportedSounded = true
      run.callbacks.onSounded?.()
    }
    if (run.stoppedByOther) return
    if (again && !run.reportedSounded && !sent) return drop()
    // When the siren stopped early while this message waited, new settings are
    // on their way. A report about them must not start them a second time.
    if (run.settings == null) run.alarmAt = Date.now()
    // After the second message the siren maybe starts only now, so it gets the
    // whole time
    if (run.endAt == null || (again && !run.everConfirmed)) setEnd(run)
    if (sent) onSoundUntil?.(run.endAt)
    // Maybe the siren never reports, so it counts as heard now
    if (sent && again) heard(run)
  }

  const sendAlarm = () => {
    const run = current
    const settings = run.settings
    run.settings = null
    // A repeat after an early stop: its time may be over by now
    if (run.alarmSent && (run.stoppedByOther || Date.now() >= run.endAt)) return
    // The own message did not come back, or a repeat of it failed, so the
    // other value may still be on the siren. Not awaited, like every setting.
    for (const [key, { value, overridden }] of settings) {
      if (overridden) send({ [key]: value }, `alarm setting ${key} again`)
    }
    run.alarmSent = true
    run.confirmed = false
    if (run.endAt == null) endTimer = setTimeout(finish, run.sound.durationSec * 1000 + UNSENT_MAX_MS)
    publishAlarm(run, false)
  }

  // Every subscriber sees the commands in the order in which they reached the
  // broker. So another value counts only after the own message came back
  // (`landed`): one that comes sooner was there before it, for example the
  // setting of a sound that this one replaced. The own message may also never
  // come back, so another value is remembered (`overridden`) until it does.
  // The siren takes only the first key of a command, so an own value in a later
  // key does not put it back.
  // Nothing here touches the timer of the next step, so the alarm is never late.
  const checkSettings = (payload) => {
    // Somebody turned the sound off, so their settings stay on the siren
    if (current?.stoppedByOther) return
    for (const [key, setting] of current?.settings ?? []) {
      const value = payload?.[key]
      if (value === undefined) continue
      if (value === setting.value) {
        if (Object.keys(payload)[0] !== key) continue
        setting.landed = true
        setting.overridden = false
        continue
      }
      setting.overridden = true
      if (setting.landed && setting.repeats < MAX_SETTING_REPEATS) {
        setting.landed = false
        setting.repeats += 1
        send({ [key]: setting.value }, `alarm setting ${key} again`)
      }
    }
  }

  const sendSettings = () => {
    const run = current
    run.alarmAt = null
    run.settings = new Map()
    const settings = settingsOf(run.sound, run.endAt == null ? run.sound.durationSec : remainingSec(run))

    const next = () => {
      if (dropWhenDisabled()) return
      if (settings.length === 0) return sendAlarm()
      const [key, value] = settings.shift()
      // Set before the message is sent: it may come back at once
      run.settings.set(key, { value, landed: false, overridden: false, repeats: 0 })
      send({ [key]: value }, `alarm setting ${key}`)
      after(settingGapMs, next)
    }
    next()
  }

  const newRun = (sound, callbacks, replacedSound) => ({
    sound,
    callbacks,
    replacedSound,
    alarmSent: false,
    alarmAt: null,
    commandAt: null,
    settings: null,
    failed: false,
    endAt: null,
    confirmed: false,
    everConfirmed: false,
    reportedSounded: false,
    reportedHeard: false,
    stoppedByOther: false,
    turnedOff: false
  })

  const start = (sound, callbacks = {}) => {
    let replacedSound = current != null && (current.alarmSent || current.replacedSound)
    finish()
    if (isBlocked()) {
      blockedTimer = setTimeout(() => start(sound, callbacks), RETRY_BLOCKED_MS)
      return
    }
    for (const other of others()) {
      if (other.giveWay()) replacedSound = true
    }
    current = newRun(sound, callbacks, replacedSound)
    sendSettings()
  }

  const onState = (payload) => {
    if (payload == null || typeof payload !== 'object') return
    // An old state that comes late or again says nothing about this command
    const lastSeen = typeof payload.last_seen === 'number' ? payload.last_seen : Date.parse(payload.last_seen)
    const lastSeenEnd = lastSeen % LAST_SEEN_STEP_MS === 0 ? lastSeen + LAST_SEEN_STEP_MS : lastSeen
    if (current?.alarmSent && lastSeenEnd < current.commandAt) return
    if (payload.alarm !== undefined) reportedAlarm = payload.alarm
    // With another melody it may be a late report about the sound before
    if (payload.alarm === true && current?.alarmSent && (payload.melody ?? current.sound.melody) === current.sound.melody) {
      current.confirmed = true
      current.everConfirmed = true
      heard(current)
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
    checkSettings(payload)
    if (payload?.alarm === true) clearTimeout(stopTimer)
    if (!current?.alarmSent || typeof payload?.alarm !== 'boolean') return
    current.stoppedByOther = !payload.alarm
    current.turnedOff = !payload.alarm
    // A restart must not bring back a sound that somebody turned off
    onSoundUntil?.(payload.alarm ? current.endAt : null)
  }

  const self = {
    priority,

    // True from play() until the sound is over and the siren is quiet
    isActive: () => current != null,

    // True from play() until the wanted end of the sound
    isSounding: () => current != null && (current.endAt == null || Date.now() < current.endAt),

    // The same, but false after somebody else turned the siren off
    isPlaying: () => self.isSounding() && !current.turnedOff,

    /**
     * Sounds the siren. It replaces a sound of this bot that still plays.
     * @param {{melody: number, volume: string, durationSec: number}} sound
     * @param {object} [callbacks]
     * @param {function()} [callbacks.onSounded] called once when `alarm: true` was sent
     * @param {function()} [callbacks.onHeard] called once when the siren reported
     *   that it sounds, or got a second `alarm: true` because it did not
     * @param {function()} [callbacks.onNotSounded] the siren got no `alarm: true`:
     *   it could not be sent, or was not allowed any more
     * @param {function(): boolean} [callbacks.isAllowed] asked again right before
     *   the first `alarm: true`
     * @param {function()} [callbacks.onReplaced] a higher bot replaced this sound while it played
     */
    play: (sound, callbacks) => start(sound, callbacks),

    /**
     * After a restart: this bot's sound from before it still plays. No bot with
     * a lower priority may replace or stop it. It is not started again when it
     * stops early.
     * @param {?number} endAt the last value of onSoundUntil
     */
    resume: (endAt) => {
      if (endAt == null) return
      if (endAt <= Date.now()) {
        // It ended during the restart, and nobody checked that the siren stopped
        onSoundUntil?.(null)
        if (!others().some((other) => other.isActive())) sendStop()
        return
      }
      finish()
      for (const other of others()) other.giveWay()
      current = {
        ...newRun({}, {}, false),
        alarmSent: true,
        alarmAt: Date.now(),
        commandAt: 0,
        reportedSounded: true,
        stoppedByOther: true
      }
      setEnd(current, endAt)
    },

    /**
     * Drops a sound that has not started, and stops one that plays. Sends
     * nothing when this bot has no sound, so it never cuts another sound.
     * @param {boolean} [ownSoundPlays] the bot knows that its sound from before
     *   a restart still plays
     */
    silence: async (ownSoundPlays = false) => {
      const stop = current?.alarmSent || current?.replacedSound || (ownSoundPlays && !isBlocked())
      finish()
      if (!stop) return
      onSoundUntil?.(null)
      await sendStop()
    },

    // A bot with a higher priority takes the siren. A sound that has not
    // started is tried again when that one is over; one that plays is lost.
    // Returns whether a sound of this bot may still play.
    giveWay: () => {
      if (!current) return false
      const { sound, callbacks, alarmSent, replacedSound } = current
      finish()
      if (!alarmSent) blockedTimer = setTimeout(() => start(sound, callbacks), RETRY_BLOCKED_MS)
      else callbacks.onReplaced?.()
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
