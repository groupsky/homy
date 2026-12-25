/**
 * Door Alarm Bot
 *
 * Monitors a door sensor and triggers escalating alarms when the door is left open.
 * Supports configurable escalation steps with different delays, durations, and volumes.
 * Includes state persistence for timer restoration after service restarts.
 */

const createSiren = require('../lib/siren')

module.exports = (name, config) => {
  const {
    doorSensor,
    alarmDevice,
    escalationSteps,
    melody = 10,
    verbose = false
  } = config

  // Configuration validation
  if (!doorSensor?.statusTopic) {
    throw new Error(`[${name}] doorSensor.statusTopic is required`)
  }
  if (!alarmDevice?.commandTopic) {
    throw new Error(`[${name}] alarmDevice.commandTopic is required`)
  }
  if (!escalationSteps || !Array.isArray(escalationSteps) || escalationSteps.length === 0) {
    throw new Error(`[${name}] escalationSteps must be a non-empty array`)
  }

  // Validate each escalation step
  escalationSteps.forEach((step, index) => {
    if (typeof step.delayMs !== 'number' || step.delayMs < 0) {
      throw new Error(`[${name}] escalationSteps[${index}].delayMs must be a positive number`)
    }
    if (typeof step.durationSec !== 'number' || step.durationSec < 0) {
      throw new Error(`[${name}] escalationSteps[${index}].durationSec must be a positive number`)
    }
    if (!['low', 'medium', 'high'].includes(step.volume)) {
      throw new Error(`[${name}] escalationSteps[${index}].volume must be 'low', 'medium', or 'high'`)
    }
  })

  const log = (...args) => {
    if (verbose) {
      console.log(`[${name}]`, ...args)
    }
  }

  return {
    persistedCache: {
      version: 1,
      default: {
        doorState: null,  // null = unknown, true = open, false = closed
        doorOpenTime: null,  // Timestamp when door opened
        pendingAlarms: []  // Array of {stepIndex, scheduledTime, triggered}
      },
      migrate: ({ version, defaultState, state }) => {
        return state
      }
    },

    start: async ({ mqtt, persistedCache, isEnabled }) => {
      let timers = []
      let doorState = persistedCache.doorState
      // lib/siren.js knows the sounds since the start. A sound from before a
      // restart comes from the steps that had already sounded, so a door close
      // stops it too, and nothing else (#1770).
      const soundBeforeRestartUntil = Math.max(0, ...(persistedCache.pendingAlarms || [])
        .filter(a => a.triggered && escalationSteps[a.stepIndex])
        .map(a => (a.soundedAt ?? a.scheduledTime) + escalationSteps[a.stepIndex].durationSec * 1000))

      const siren = createSiren({
        name,
        mqtt,
        isEnabled,
        ...alarmDevice,
        onError: (what, error) => log(`failed to publish ${what}:`, error.message)
      })
      siren.listen()

      const soundStep = (index) => {
        const { volume, durationSec } = escalationSteps[index]
        log(`triggering alarm - step ${index + 1}:`, escalationSteps[index])
        siren.play({ melody, volume, durationSec }, {
          // A step replaces the ones before it, so none of them is due after
          // a restart
          onSounded: () => persistedCache.pendingAlarms.forEach((alarm) => {
            if (alarm.stepIndex > index) return
            alarm.triggered = true
            if (alarm.stepIndex === index) alarm.soundedAt = Date.now()
          }),
          // The siren now plays a safety sound. A door close must not stop it,
          // also after a restart.
          onReplaced: () => persistedCache.pendingAlarms.forEach((alarm) => { alarm.soundedAt = 0 })
        })
      }

      // Defensive: an "open" without an open-time is an inconsistent persisted
      // state that the normal open/close paths never produce. Treat it as
      // unknown so the next live reading is handled as a fresh transition
      // instead of being silently deduplicated (which would never re-arm).
      if (doorState === true && persistedCache.doorOpenTime == null) {
        doorState = null
      }

      const clearAllTimers = () => {
        timers.forEach(timer => clearTimeout(timer))
        timers = []
      }

      const scheduleAlarms = () => {
        clearAllTimers()

        const now = Date.now()
        persistedCache.doorOpenTime = now
        persistedCache.pendingAlarms = []

        escalationSteps.forEach((step, index) => {
          const scheduledTime = now + step.delayMs

          persistedCache.pendingAlarms.push({
            stepIndex: index,
            scheduledTime,
            triggered: false
          })

          const timer = setTimeout(() => soundStep(index), step.delayMs)

          timers.push(timer)
        })
      }

      const cancelAlarms = async () => {
        clearAllTimers()
        persistedCache.doorOpenTime = null
        persistedCache.pendingAlarms = []
        // The siren is shared with the safety-siren bot (#1770). This stops
        // only this bot's own sound, so a door closing never silences a
        // safety alert.
        await siren.silence(Date.now() < soundBeforeRestartUntil)
      }

      // Re-arm escalation timers from persisted state, relative to the
      // original door-open time. When steps have already passed, the last of them
      // sounds immediately. Invoked ONLY after a live sensor reading confirms the
      // door is still open (see restart confirmation in the handler below).
      const restorePendingAlarms = () => {
        const elapsed = Date.now() - persistedCache.doorOpenTime
        log(`resuming escalation, door has been open for ${elapsed/60000} minutes`)

        let expired = -1
        persistedCache.pendingAlarms.forEach(({ stepIndex, scheduledTime, triggered }) => {
          if (triggered || !escalationSteps[stepIndex]) return
          const remaining = scheduledTime - Date.now()
          if (remaining > 0) {
            log(`restoring alarm step ${stepIndex + 1} with ${remaining/1000}s remaining`)
            timers.push(setTimeout(() => soundStep(stepIndex), remaining))
          } else {
            expired = Math.max(expired, stepIndex)
          }
        })
        // The siren plays one sound at a time, so only the last one is heard
        if (expired >= 0) {
          log(`alarm step ${expired + 1} expired during downtime, triggering immediately`)
          soundStep(expired)
        }
      }

      // If the service restarted while the door was recorded as open, do NOT
      // act on that persisted state yet. A transient glitch or a stuck sensor
      // can set doorState=true before a restart, so the persisted "open" may be
      // false. Wait for the first live sensor reading to confirm the door is
      // still open before resuming the escalation. This prevents the siren from
      // sounding on a stale/false "open" after a restart.
      let awaitingRestartConfirmation =
        persistedCache.doorState === true && persistedCache.doorOpenTime != null

      if (awaitingRestartConfirmation) {
        const elapsed = Date.now() - persistedCache.doorOpenTime
        log(`door recorded open before restart (${elapsed/60000} min); waiting for a live reading to confirm before resuming alarms`)
      }

      await mqtt.subscribe(doorSensor.statusTopic, async (payload) => {
        // Payload validation
        if (!payload) {
          log('received null/undefined payload, ignoring')
          return
        }

        if (typeof payload.state !== 'boolean') {
          log('received invalid payload (state not boolean):', payload)
          return
        }

        const newDoorState = payload.state

        // First valid reading after a restart that happened while the door was
        // open: confirm the live state before resuming any escalation. This is
        // the guard that stops a stale/false persisted "open" from triggering
        // the siren on startup.
        if (awaitingRestartConfirmation) {
          awaitingRestartConfirmation = false
          if (newDoorState) {
            log('restart confirmation: door still open, resuming escalation')
            doorState = true
            persistedCache.doorState = true
            restorePendingAlarms()
          } else {
            log('restart confirmation: door is closed, discarding stale open state')
            doorState = false
            persistedCache.doorState = false
            persistedCache.doorOpenTime = null
            persistedCache.pendingAlarms = []
          }
          return
        }

        // Handle duplicate messages - only process state changes
        if (newDoorState === doorState) {
          log(`received duplicate door ${newDoorState ? 'open' : 'closed'} message, ignoring`)
          return
        }

        // Update state
        doorState = newDoorState
        persistedCache.doorState = newDoorState

        // React to new state
        if (newDoorState) {
          // Door is now open (from closed or initial null state)
          log('door opened, scheduling alarms')
          scheduleAlarms()
        } else {
          // Door is now closed (from open or initial null state)
          log('door closed, cancelling alarms and stopping alarm')
          await cancelAlarms()
        }
      })
    }
  }
}
