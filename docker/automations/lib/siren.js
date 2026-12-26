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
 *   the time;
 * - somebody else sends an `alarm` command, `true` or `false`: it sounds again
 *   for the rest of the time (#2006). Only silence() ends a sound early;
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

// How often a sound starts again at once after a command of somebody else. After
// that it starts again at most once in REPLAY_GAP_MS. Near the end it does not
// wait, because that would lose the rest of the sound. So two senders that answer
// each other send only a few messages and stop at the end of the sound, and a
// safety sound is never given up before its time.
const MAX_QUICK_REPLAYS = 3
const REPLAY_GAP_MS = 10 * 1000
// The own settings come back before the own `alarm`, so they show how slow the
// broker is now. An `alarm` that comes back this much later than the last own
// message did counts as one of somebody else: a sound too many is better than a
// safety sound that somebody else replaced.
const ECHO_SPREAD_MS = 1000
// No own message comes back later than this after it was sent
const ECHO_MAX_MS = 60 * 1000
// The same for a message that the broker connection still holds
const UNSENT_ECHO_MAX_MS = 10 * 60 * 1000

// command topic -> bot name -> its siren
const sirensByTopic = new Map()

// command topic -> the messages that the bots here sent and that may still come
// back: { id, text, sentAt, expiresAt, sender, onArrived }. sentAt is null until the
// publish settles. Commands carry no sender (#1713), so this is how a bot knows
// which ones are from somebody else.
const sentByTopic = new Map()
let lastSentId = 0

/**
 * @param {object} options
 * @param {string} options.name bot name
 * @param {object} options.mqtt
 * @param {string} options.commandTopic
 * @param {string} [options.stateTopic] without it nothing is known about the siren
 * @param {number} [options.priority]
 * @param {number} [options.settingGapMs] wait after each setting
 * @param {function(): boolean} [options.isEnabled] the bot may send
 * @param {function(?number, object=)} [options.onSoundUntil] when the sound that was just
 *   sent will end, or null when it was stopped. The second argument is the
 *   sound as given to play(). Keep both for resume().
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
  if (!sentByTopic.has(commandTopic)) sentByTopic.set(commandTopic, [])
  const sentMessages = sentByTopic.get(commandTopic)
  // The last of sentMessages that this siren saw come back
  let seenId = lastSentId
  // How long it took to come back
  let echoMs = 0

  // The last `alarm` the siren reported
  let reportedAlarm
  // Somebody else sent `alarm: true`, and nothing ended or replaced that sound yet
  let otherMaySound = false
  // The sound from play() until it is over:
  //   sound, callbacks  as given to play()
  //   alarmSent         `alarm: true` was sent at least once
  //   replacedSound     a sound that this one replaces may still play
  //   alarmAt           when it was last sent; null during the settings
  //   commandAt         the same, but set before the message is sent
  //   arrived           call it when the last `alarm: true` surely reached the
  //                     broker; more calls do nothing
  //   settings          the settings sent so far, only until `alarm: true`:
  //                     key -> { value, landed, overridden, repeats }
  //   failed            the last `alarm: true` was not sent
  //   endAt             when the sound should end; null before the first alarm
  //   latestEnd         after a restart: it ends then at the latest, on the clock of
  //                     performance.now(), which nobody sets; else null
  //   confirmed         the siren reported `alarm: true` since the last one was sent
  //   everConfirmed     the same, since play()
  //   reportedSounded   onSounded was called
  //   reportedHeard     onHeard was called
  //   extended          the end was moved once, because the siren started late
  //   otherSounds       somebody else sent `alarm: true` before the siren reported
  //                     the own one, maybe also before play(). So a report that it
  //                     sounds proves nothing until the own `alarm: true` was sent
  //                     once more
  //   fromBefore        it is from before a restart, and its settings are not known
  //   resumed           it is from before a restart, and the siren did not report
  //                     it since then
  //   replaced          somebody else sent an `alarm` after the own one
  //   replays           how often it started again because of that
  //   lastReplayAt      when it did so last
  //   replayWaits       it will do so when REPLAY_GAP_MS is over
  //   stoppedByOther    do not start it again: somebody else sent `alarm: false`
  //                     in its last seconds, or its settings are not known
  //   turnedOff         somebody else sent `alarm: false`, and it does not start again
  let current = null
  let stepTimer = null
  let confirmTimer = null
  let replayTimer = null
  let endTimer = null
  let blockedTimer = null
  let stopTimer = null

  // Never awaited by the steps: while the broker is away, a publish settles
  // only after the reconnect, and the next message must not wait for that.
  const send = async (payload, what, onArrived) => {
    const now = Date.now()
    const message = { id: ++lastSentId, text: JSON.stringify(payload), sentAt: null, expiresAt: now + UNSENT_ECHO_MAX_MS, sender: name, onArrived }
    // Not replaced by a new array: the other bots hold this one
    sentMessages.splice(0, sentMessages.length, ...sentMessages.filter(({ expiresAt }) => now <= expiresAt), message)
    try {
      await mqtt.publish(commandTopic, payload)
      message.sentAt = Date.now()
      message.expiresAt = message.sentAt + ECHO_MAX_MS
      return true
    } catch (error) {
      message.expiresAt = -Infinity
      onError(what, error)
      return false
    }
  }

  // Whether a command is from one of the bots here. They come back in the order in
  // which they were sent, so the ones before it are not expected any more. Each
  // message counts once: a second one with the same text is from somebody else.
  const isOwnMessage = (payload) => {
    const now = Date.now()
    const text = JSON.stringify(payload)
    const age = ({ sentAt }) => sentAt == null ? 0 : now - sentAt
    const message = sentMessages.find((sent) => sent.id > seenId && sent.text === text && now <= sent.expiresAt &&
      (payload?.alarm === undefined || age(sent) <= echoMs + ECHO_SPREAD_MS))
    if (!message) return false
    seenId = message.id
    echoMs = age(message)
    if (message.sender === name) message.onArrived?.()
    return true
  }

  const finish = () => {
    for (const timer of [stepTimer, confirmTimer, replayTimer, endTimer, blockedTimer]) clearTimeout(timer)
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

  // The time until the wanted end. endAt is on the clock of the day, which may be
  // wrong after a restart and may be set right during the sound. So endAt stays
  // as it is, and latestEnd limits the time.
  const msLeft = ({ endAt, latestEnd }) =>
    Math.min(endAt - Date.now(), latestEnd == null ? Infinity : latestEnd - performance.now())
  const isOver = (run) => run.endAt != null && msLeft(run) <= 0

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
    }, msLeft(run) + END_TOLERANCE_MS)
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
      if ((run.confirmed && !run.failed && !run.replaced) || run.stoppedByOther || isOver(run)) return
      if (dropWhenDisabled()) return
      // Not known what the siren did while the service was down
      if (run.resumed) sendSettings()
      else publishAlarm(run, true)
    }, CONFIRM_MS)
  }

  const heard = (run) => {
    if (run.reportedHeard) return
    run.reportedHeard = true
    run.callbacks.onHeard?.()
  }

  // The time the siren is told to sound. The end is not known until the first
  // `alarm: true` was sent.
  const remainingSec = (run) => run.endAt == null ? run.sound.durationSec : Math.ceil(msLeft(run) / 1000)

  const settingsOf = (sound, durationSec) => [['volume', sound.volume], ['melody', sound.melody], ['duration', durationSec]]

  const publishAlarm = async (run, again) => {
    // Checked here and not only in play(): the settings took some seconds. Not
    // when the first message still waits for the broker: it will sound anyway.
    if ((!again || run.failed) && !run.reportedSounded && run.callbacks.isAllowed?.() === false) return drop()
    // Set before the message is sent: a publish may never settle
    run.commandAt = Date.now()
    // Other senders may have changed the settings since the alarm that was not
    // sent, or that still waits. Not awaited and without gaps, so the alarm is
    // not late.
    if (again && (run.failed || run.replaced || run.otherSounds)) {
      // A report about these settings must not look like an early stop
      run.alarmAt = run.commandAt
      // All settings go out here, also after a command of somebody else
      run.replaced = false
      run.failed = false
      // A sound that the siren never reported gets its whole time again, once
      const duration = run.everConfirmed || run.extended ? remainingSec(run) : run.sound.durationSec
      for (const [key, value] of settingsOf(run.sound, duration)) send({ [key]: value }, `alarm setting ${key} again`)
    }
    if (!again) confirmLater(run)
    else run.otherSounds = false
    // The publish may settle late or never. The command that comes back, or a
    // report of the siren, shows sooner that this message arrived.
    let done = false
    const arrived = run.arrived = () => {
      if (done || run !== current) return
      done = true
      run.failed = false
      if (!run.reportedSounded) {
        run.reportedSounded = true
        run.callbacks.onSounded?.()
      }
      if (run.stoppedByOther) return
      // When the siren stopped early while this message waited, new settings are
      // on their way. A report about them must not start them a second time.
      if (run.settings == null) run.alarmAt = Date.now()
      // After the second message the siren maybe starts only now, so it gets the
      // whole time. Only once, or a siren that never reports and a sender that
      // answers every sound would move the end again and again.
      if (run.endAt == null) setEnd(run)
      else if (again && !run.everConfirmed && !run.extended) {
        run.extended = true
        setEnd(run)
      }
      onSoundUntil?.(run.endAt, run.sound)
      // Maybe the siren never reports, so it counts as heard now. The same after
      // the second new sound: a sender that answers each sound may leave no time
      // for a report, and a wall button must still stop the alert.
      if (again || run.replays >= 2) heard(run)
      // Somebody else's command came while this message was on its way
      if (run.replaced) replay(run)
    }
    if (await send({ alarm: true }, 'alarm', arrived)) return arrived()
    if (run !== current || done) return
    run.failed = true
    if (run.stoppedByOther) return
    if (again && !run.reportedSounded) return drop()
    // The bot already counts this sound, so it will not try again. Tried here
    // until it is sent or its time is over.
    if (again && run.settings == null && !run.replayWaits) confirmLater(run)
    if (run.settings == null) run.alarmAt = Date.now()
    if (run.endAt == null) setEnd(run)
  }

  const sendAlarm = () => {
    const run = current
    const settings = run.settings
    run.settings = null
    // A repeat after an early stop: its time may be over by now
    if (run.alarmSent && (run.stoppedByOther || isOver(run))) return
    // The own message did not come back, or a repeat of it failed, so the
    // other value may still be on the siren. Not awaited, like every setting.
    for (const [key, { value, overridden }] of settings) {
      if (overridden) send({ [key]: value }, `alarm setting ${key} again`)
    }
    // Only one such timer: a repeat must not leave the first one behind
    if (!run.alarmSent) endTimer = setTimeout(finish, run.sound.durationSec * 1000 + UNSENT_MAX_MS)
    run.alarmSent = true
    run.confirmed = false
    publishAlarm(run, false)
  }

  const isAlmostOver = (run) => run.endAt != null && msLeft(run) <= END_TOLERANCE_MS

  // Somebody else's `alarm` replaced or stopped the sound, so it sounds again
  // for the rest of its time. It does not wait for a report of the siren.
  const replay = (run) => {
    run.replaced = true
    if (!run.reportedSounded) {
      // The second try sends all settings again
      if (run.failed) return
      // The broker is there, so the own message is not waiting for it. Its
      // publish may never settle, so this does not wait for that.
      run.arrived()
    }
    // It already starts again, for example after an early stop
    if (run !== current || run.replayWaits || run.settings) return
    const go = () => {
      run.replayWaits = false
      if (isAlmostOver(run) || dropWhenDisabled()) return
      run.replays += 1
      run.lastReplayAt = Date.now()
      sendSettings()
    }
    // It would send only the alarm, with the settings of somebody else
    clearTimeout(confirmTimer)
    const goAt = run.replays < MAX_QUICK_REPLAYS ? 0 : run.lastReplayAt + REPLAY_GAP_MS
    const waitMs = goAt - Date.now()
    // The settings take some seconds too, so after such a wait almost nothing of
    // the sound would be left
    const isTooLate = waitMs >= msLeft(run) - 2 * END_TOLERANCE_MS
    if (waitMs <= 0 || isTooLate) return go()
    run.replayWaits = true
    replayTimer = setTimeout(go, waitMs)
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
    // It does not start again, so the settings of others stay on the siren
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
    run.resumed = false
    run.replaced = false
    run.settings = new Map()
    const settings = settingsOf(run.sound, remainingSec(run))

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
    arrived: () => {},
    settings: null,
    failed: false,
    endAt: null,
    latestEnd: null,
    confirmed: false,
    everConfirmed: false,
    extended: false,
    otherSounds: otherMaySound,
    resumed: false,
    fromBefore: false,
    replaced: false,
    replays: 0,
    lastReplayAt: null,
    replayWaits: false,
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
    if (payload.alarm === false) otherMaySound = false
    // With another melody it may be a late report about the sound before. While
    // the own `alarm: true` is still to come, it is the sound of somebody else,
    // maybe already with the own melody.
    const mayBeOther = current?.settings || current?.replaced || current?.otherSounds
    if (payload.alarm === true && current?.alarmSent && !mayBeOther && (payload.melody ?? current.sound.melody) === current.sound.melody) {
      current.confirmed = true
      current.everConfirmed = true
      otherMaySound = false
      current.arrived()
      heard(current)
    }
    if (payload.alarm !== false || current?.alarmAt == null) return
    const now = Date.now()
    // Maybe still the state from before the command. If not, confirmTimer
    // sends the alarm again.
    if (!current.confirmed && now - current.alarmAt < CONFIRM_MS) return
    if (isAlmostOver(current) || current.stoppedByOther || current.replayWaits) return
    clearTimeout(confirmTimer)
    sendSettings()
  }

  // An `alarm` of somebody else during a sound, `true` or `false`, does not end
  // it: the sound starts again (#2006). People stop an alert with the bot's own
  // stop, which calls silence().
  // One that comes before an own `alarm: true` needs no answer, because the own
  // one follows in a moment.
  const onCommand = (payload, isOwn = isOwnMessage(payload)) => {
    checkSettings(payload)
    if (payload?.alarm === true) clearTimeout(stopTimer)
    if (payload?.alarm === false) otherMaySound = false
    if (payload?.alarm === true && !isOwn) {
      otherMaySound = true
      if (current && !current.everConfirmed) current.otherSounds = true
    }
    if (isOwn || !current?.alarmSent || typeof payload?.alarm !== 'boolean') return
    if (!current.fromBefore) {
      if (current.settings) return
      if (!isAlmostOver(current)) return replay(current)
    }
    // Too late to sound again, or not known how
    current.stoppedByOther = current.fromBefore || !payload.alarm
    current.turnedOff = !payload.alarm
    // A restart must not bring back a sound that somebody turned off
    if (!payload.alarm) onSoundUntil?.(null)
  }

  const self = {
    priority,

    // True from play() until the sound is over and the siren is quiet
    isActive: () => current != null,

    // True from play() until the wanted end of the sound
    isSounding: () => current != null && !isOver(current),

    // The same, but false after somebody else turned the siren off and the sound
    // does not start again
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
     * a lower priority may replace or stop it. It sounds again like any other
     * sound when somebody else replaces or stops it, or it stops early. It does
     * so too when the siren does not report within 5 s that it sounds, because
     * somebody else may have stopped it during the restart. Without `sound` it
     * cannot, because its settings are not known. With `sound` it never lasts
     * longer than the sound's own length, also when the clock is wrong.
     * @param {?number} endAt the last value of onSoundUntil
     * @param {?object} [sound] its last second value
     */
    resume: (endAt, sound) => {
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
        ...newRun(sound ?? {}, {}, false),
        alarmSent: true,
        // No command is on its way, so each report counts at once
        alarmAt: 0,
        commandAt: 0,
        reportedSounded: true,
        everConfirmed: true,
        otherSounds: false,
        resumed: true,
        fromBefore: !sound,
        stoppedByOther: !sound
      }
      // The clock may be wrong, for example after a power cut, and then endAt is
      // too far away
      if (sound?.durationSec > 0) current.latestEnd = performance.now() + sound.durationSec * 1000
      setEnd(current, endAt)
      if (sound) confirmLater(current)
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
          // false here. The bots never send to this topic.
          mqtt.subscribe(`${commandTopic}/alarm`, (alarm) => onCommand({ alarm }, false)),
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
