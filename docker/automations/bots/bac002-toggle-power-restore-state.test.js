const { afterEach, beforeEach, describe, expect, it, jest } = require('@jest/globals')

// bac002-toggle-power and bac002-restore-state on the same thermostat, contact
// and broker (#2121). The restore bot must not take the contact bot's "off" for
// the wanted power while the contact bot still tries to switch the room on.

const BAC = '/modbus/test/thermostat'
const READING = `${BAC}/reading`
const WRITE = `${BAC}/write`
const CONTACT = '/modbus/test/contacts/reading'
const weekDays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const START = new Date(2026, 9, 14, 15, 0, 0).getTime()
const SECOND = 1000
const MINUTE = 60 * SECOND

describe('bac002-toggle-power with bac002-restore-state on one thermostat', () => {
  let subscribers
  let writes
  let unit
  let windowOpen
  let clock
  // Tells whether the unit gets a write
  let takesWrite
  let restoreCache
  let toggleCache
  let restoreBot
  // index.js gives a bot that is switched off no messages
  let restoreOff

  // A broker that hands every message to every subscriber, at once
  const mqtt = {
    subscribe: (topic, callback) => { (subscribers[topic] ??= []).push(callback) },
    publish: (topic, payload) => { for (const callback of subscribers[topic] ?? []) callback(payload) }
  }

  // `ms` with one message a second from the contacts, and one from the
  // thermostat unless `silent`
  // index.js marks every write of a bot; one without the mark is a person's
  const botMqtt = (name) => ({
    subscribe: (topic, callback) => mqtt.subscribe(topic, (payload) => {
      if (name !== 'restore' || !restoreOff) callback(payload)
    }),
    publish: (topic, payload) => mqtt.publish(topic, { ...payload, _bot: { name } })
  })

  const run = (ms, { silent = false } = {}) => {
    for (const end = clock + ms; clock < end; clock += SECOND) {
      jest.setSystemTime(clock)
      mqtt.publish(CONTACT, { open: windowOpen, _tz: clock })
      if (silent) continue
      const time = new Date(clock)
      mqtt.publish(READING, {
        weekDay: weekDays[time.getDay()],
        hours: time.getHours(),
        minutes: time.getMinutes(),
        currentTemp: 20,
        lock: 'unlock',
        ...unit,
        _tz: clock
      })
    }
  }
  const powerWrites = () => writes.map(({ power }) => power)

  const startBots = (order = ['toggle', 'restore']) => {
    subscribers = {}
    mqtt.subscribe(WRITE, (message) => {
      const { _bot, ...payload } = message ?? {}
      writes.push(payload)
      if (takesWrite(payload)) unit = { ...unit, ...payload }
    })
    const config = {
      bacTopic: BAC,
      switches: [{ topic: CONTACT, isOpen: ({ open }) => open }],
      httpPost: jest.fn().mockResolvedValue({ ok: true })
    }
    const start = {
      toggle: () => {
        const bot = require('./bac002-toggle-power')('toggle', config)
        toggleCache ??= structuredClone(bot.persistedCache.default)
        bot.start({ mqtt: botMqtt('toggle'), persistedCache: toggleCache, isEnabled: () => true })
      },
      restore: () => {
        const bot = restoreBot = require('./bac002-restore-state')('restore', config)
        restoreCache ??= structuredClone(bot.persistedCache.default)
        bot.start({ mqtt: botMqtt('restore'), persistedCache: restoreCache })
      }
    }
    for (const name of order) start[name]()
  }

  // The window is open for a minute, so the contact bot switches the room off
  const openWindow = () => {
    windowOpen = true
    run(MINUTE)
    windowOpen = false
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: START })
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
    writes = []
    clock = START
    windowOpen = false
    restoreOff = false
    takesWrite = () => true
    unit = { power: 'on', mode: 'heating', fanSetting: 'auto', targetTemp: 21.5 }
    restoreCache = undefined
    toggleCache = undefined
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  describe.each([[['toggle', 'restore']], [['restore', 'toggle']]])('started in the order %j', (order) => {
    beforeEach(() => {
      startBots(order)
      run(MINUTE)
    })

    it('keeps the room on when the first "on" was lost and the readings stop for 23 s', () => {
      openWindow()
      expect(unit.power).toBe('off')

      let lost = 0
      takesWrite = ({ power }) => !(power === 'on' && lost++ === 0)
      run(7 * SECOND)
      expect(unit.power).toBe('off')
      run(23 * SECOND, { silent: true })
      run(5 * MINUTE)

      expect(unit.power).toBe('on')
      expect(powerWrites()).toEqual(['off', 'on', 'on'])
    })

    it('does not store "off" while the contact bot still tries', () => {
      openWindow()
      takesWrite = ({ power }) => power !== 'on'
      run(4 * MINUTE)
      expect(restoreCache.wanted.power).toBe('on')
    })

    it('does not take an "on" reading from before the "off" for the room being on again', () => {
      // The "off" shows only 3 s after it was sent, and the window is closed by then
      windowOpen = true
      takesWrite = () => false
      while (!writes.length) run(SECOND)
      windowOpen = false
      run(3 * SECOND)
      unit.power = 'off'
      run(MINUTE)

      expect(restoreCache.wanted.power).toBe('on')
    })

    it('puts "off" back after a restart when a person had switched the room off before the window was open', () => {
      unit.power = 'off'
      run(MINUTE)
      openWindow()
      run(MINUTE)

      // The unit restarts and loads "on" from its panel
      run(30 * SECOND, { silent: true })
      unit.power = 'on'
      run(2 * MINUTE)

      expect(unit.power).toBe('off')
      expect(powerWrites()).toEqual(['off'])
    })

    it('stores a manual "off" at once after the room reported "on" with a closed window', () => {
      openWindow()
      run(5 * SECOND)
      expect(unit.power).toBe('on')

      unit.power = 'off'
      run(SECOND)
      expect(restoreCache.wanted.power).toBe('off')
    })

    it('stores "off" some minutes after the contact bot gave up', () => {
      openWindow()
      takesWrite = ({ power }) => power !== 'on'
      run(5 * MINUTE + 5 * SECOND)
      expect(powerWrites().filter((power) => power === 'on')).toHaveLength(10)
      expect(toggleCache.wasOn).toBe(false)
      expect(restoreCache.wanted.power).toBe('on')

      run(3 * MINUTE)
      expect(restoreCache.wanted.power).toBe('off')
    })

    it('starts the wait again when the readings stop, because the contact bot goes on with its tries after it', () => {
      openWindow()
      takesWrite = ({ power }) => power !== 'on'
      run(MINUTE)
      run(9 * MINUTE, { silent: true })
      run(MINUTE)
      expect(restoreCache.wanted.power).toBe('on')
    })

    it('keeps "on" when both bots start again while the contact bot still tries', () => {
      openWindow()
      takesWrite = ({ power }) => power !== 'on'
      run(MINUTE)

      startBots(order)
      run(MINUTE)
      expect(restoreCache.wanted.power).toBe('on')
      expect(toggleCache.wasOn).toBe(true)
    })

    it('does not store "off" while late readings make the tries of the contact bot take longer', () => {
      openWindow()
      let tries = 0
      // Only the last try gets through
      takesWrite = ({ power }) => power !== 'on' || ++tries === 10

      // Readings made every 9 s, delivered three together every 27 s
      let pending = []
      for (const start = clock; unit.power === 'off' && clock < start + 15 * MINUTE; clock += SECOND) {
        jest.setSystemTime(clock)
        mqtt.publish(CONTACT, { open: false, _tz: clock })
        if ((clock - start) % (9 * SECOND) === 0) pending.push({ ...unit, _tz: clock })
        if ((clock - start) % (27 * SECOND) !== 0) continue
        for (const reading of pending.splice(0)) mqtt.publish(READING, reading)
      }
      expect(tries).toBe(10)
      expect(restoreCache.wanted.power).toBe('on')

      run(23 * SECOND, { silent: true })
      run(2 * MINUTE)
      expect(unit.power).toBe('on')
    })

    it('takes the first "on" reading after a door closed, so a manual "off" after it is stored', () => {
      windowOpen = true
      run(16 * SECOND)
      windowOpen = false
      run(SECOND)

      unit.power = 'off'
      run(SECOND)
      expect(restoreCache.wanted.power).toBe('off')
    })

    it('does not switch a room on from a stored "on" older than 24 h while it reads "off"', () => {
      restoreCache.seenAt = clock - 25 * 60 * MINUTE
      restoreCache.powerSeenAt = restoreCache.seenAt
      unit.power = 'off'
      startBots(order)
      run(MINUTE)
      run(23 * SECOND, { silent: true })
      run(2 * MINUTE)

      expect(unit.power).toBe('off')
      expect(powerWrites()).toEqual([])
    })

    it('keeps the 24 h limit for a state stored before the power had its own time', () => {
      restoreCache.seenAt = clock - 25 * 60 * MINUTE
      delete restoreCache.powerSeenAt
      unit.power = 'off'
      startBots(order)
      run(MINUTE)
      run(23 * SECOND, { silent: true })
      run(2 * MINUTE)

      expect(unit.power).toBe('off')
    })

    it('does not trust an "on" reading that arrives before the contact bot\'s "off" write does', () => {
      openWindow()
      takesWrite = ({ power }) => power !== 'on'
      // The restore bot gets a queued "on" reading first, then the write
      mqtt.publish(CONTACT, { open: false, _tz: clock })
      mqtt.publish(READING, { power: 'on', mode: 'heating', fanSetting: 'auto', targetTemp: 21.5, _tz: clock })
      mqtt.publish(WRITE, { power: 'off', _bot: 'toggle' })
      run(MINUTE)

      expect(restoreCache.wanted.power).toBe('on')
    })

    it('starts the wait again when the readings arrive with long pauses', () => {
      openWindow()
      takesWrite = ({ power }) => power !== 'on'
      // Readings made every 8 s, delivered after 29 s and 99 s in turn, so the
      // tries of the contact bot are 128 s apart
      let pending = []
      for (const start = clock; clock < start + 12 * MINUTE; clock += SECOND) {
        jest.setSystemTime(clock)
        mqtt.publish(CONTACT, { open: false, _tz: clock })
        if ((clock - start) % (8 * SECOND) === 0) pending.push({ ...unit, _tz: clock })
        if (![0, 29].includes(((clock - start) / SECOND) % 128)) continue
        for (const reading of pending.splice(0)) mqtt.publish(READING, reading)
      }

      expect(restoreCache.wanted.power).toBe('on')
    })

    it('takes an "on" reading while a write-back after a restart waits', () => {
      windowOpen = true
      run(MINUTE)
      windowOpen = false
      run(23 * SECOND, { silent: true })
      run(31 * SECOND)
      expect(unit.power).toBe('on')

      unit.power = 'off'
      run(SECOND)
      expect(restoreCache.wanted.power).toBe('off')
    })

    it('does not make a stored "off" younger with the contact bot\'s "off"', () => {
      restoreCache.wanted.power = 'off'
      restoreCache.powerSeenAt = clock - 25 * 60 * MINUTE
      const storedAt = restoreCache.powerSeenAt
      windowOpen = true
      run(5 * MINUTE)

      expect(unit.power).toBe('off')
      expect(restoreCache.powerSeenAt).toBe(storedAt)
    })

    it('stores a manual "off" at once after a stop in the contact data with a closed window', () => {
      // No contact data for longer than maxInputAgeMs
      for (const end = clock + 11 * MINUTE; clock < end; clock += SECOND) {
        jest.setSystemTime(clock)
        mqtt.publish(READING, { ...unit, _tz: clock })
      }
      mqtt.publish(CONTACT, { open: false, _tz: clock })
      unit.power = 'off'
      run(2 * SECOND)

      expect(restoreCache.wanted.power).toBe('off')
    })

    it.each([null, 'off', {}, { power: 'bogus' }])('ignores the write payload %j', (payload) => {
      windowOpen = true
      takesWrite = () => false
      while (!writes.length) run(SECOND)
      windowOpen = false
      takesWrite = (write) => write?.power === undefined
      expect(() => mqtt.publish(WRITE, payload)).not.toThrow()

      // The unit still shows "on" from before the "off"
      run(3 * SECOND)
      unit.power = 'off'
      run(MINUTE)
      expect(restoreCache.wanted.power).toBe('on')
    })

    // #2169: power that the restore bot may not write while a contact is open
    describe('a restart of the unit with an open window', () => {
      // A silent unit for 20 s, then it shows the power it loaded. The window
      // opens `opensAfter` ms after the first reading, or before it.
      const restartAndOpen = (loaded, opensAfter = 5 * SECOND) => {
        if (opensAfter < 0) windowOpen = true
        run(20 * SECOND, { silent: true })
        unit.power = loaded
        if (opensAfter >= 0) run(opensAfter)
        windowOpen = true
        run(2 * MINUTE)
      }
      const closeWindow = (ms = 2 * MINUTE) => {
        windowOpen = false
        run(ms)
      }
      // A write by Home Assistant has no `_bot`
      const personWrites = (power) => mqtt.publish(WRITE, { power })
      const settleOff = () => {
        unit.power = 'off'
        run(MINUTE)
        expect(restoreCache.wanted.power).toBe('off')
      }
      const restartService = () => {
        restoreCache = JSON.parse(JSON.stringify(restoreCache))
        toggleCache = JSON.parse(JSON.stringify(toggleCache))
        startBots(order)
      }

      it('switches the room on after the close when the window opened in the 30 s after the restart', () => {
        restartAndOpen('off')
        expect(unit.power).toBe('off')
        expect(powerWrites()).toEqual([])

        closeWindow()
        expect(unit.power).toBe('on')
        expect(powerWrites()).toEqual(['on'])
        run(10 * MINUTE)
        expect(unit.power).toBe('on')
        expect(restoreCache.wanted.power).toBe('on')
        expect(restoreCache.heldPower).toBeUndefined()
      })

      it('sends the waiting "on" again when it is lost, and stores "off" when it never helps', () => {
        restartAndOpen('off')
        let lost = 0
        takesWrite = ({ power }) => !(power === 'on' && lost++ === 0)
        closeWindow()
        expect(unit.power).toBe('on')
        expect(powerWrites()).toEqual(['on', 'on'])

        restartAndOpen('off')
        takesWrite = ({ power }) => power !== 'on'
        writes = []
        closeWindow(7 * MINUTE)
        expect(powerWrites()).toEqual(['on', 'on', 'on', 'on'])
        expect(restoreCache.wanted.power).toBe('on')
        run(2 * MINUTE)
        expect(restoreCache.wanted.power).toBe('off')
        run(10 * MINUTE)
        expect(powerWrites()).toHaveLength(4)
      })

      it('leaves the "on" to the contact bot when that one has it to undo', () => {
        // The window is open long before the restart: the contact bot sent "off"
        windowOpen = true
        run(MINUTE)
        restartAndOpen('off', -1)
        writes = []
        closeWindow()
        expect(unit.power).toBe('on')
        expect(powerWrites()).toEqual(['on'])
      })

      it('leaves the room off when a person writes "off" while the window is open', () => {
        restartAndOpen('off')
        personWrites('off')
        closeWindow(15 * MINUTE)
        expect(unit.power).toBe('off')
        expect(powerWrites()).toEqual(['off'])
        expect(restoreCache.wanted.power).toBe('off')
      })

      it('leaves the room off when a person writes "off" while the write-back still checks its other values', () => {
        run(20 * SECOND, { silent: true })
        unit = { ...unit, power: 'off', targetTemp: 18 }
        run(5 * SECOND)
        windowOpen = true
        // The write-back of the set point is out, its check comes 30 s later
        run(30 * SECOND)
        expect(writes).toEqual([{ targetTemp: 21.5 }])
        personWrites('off')
        windowOpen = false
        run(5 * MINUTE)
        expect(unit.power).toBe('off')
      })

      it.each(['panel', 'write'])('leaves the room as a person switches it (%s) just after the waiting power was written', (how) => {
        const personSwitches = (power) => {
          if (how === 'write') personWrites(power)
          else unit.power = power
        }
        restartAndOpen('off')
        closeWindow(10 * SECOND)
        expect(unit.power).toBe('on')
        personSwitches('off')
        run(10 * MINUTE)
        expect(unit.power).toBe('off')
        expect(restoreCache.wanted.power).toBe('off')

        restartAndOpen('on')
        closeWindow(10 * SECOND)
        expect(unit.power).toBe('off')
        personSwitches('on')
        run(10 * MINUTE)
        expect(unit.power).toBe('on')
      })

      it('leaves the room as a person switches it at the panel while the window is open', () => {
        restartAndOpen('off')
        // The contact bot switches it off again, and on after the close
        unit.power = 'on'
        run(MINUTE)
        expect(unit.power).toBe('off')
        closeWindow()
        expect(unit.power).toBe('on')
      })

      it.each([
        ['opens after the restart', 5 * SECOND],
        ['was open before it', -1]
      ])('puts a wanted "off" back when the unit loads "on" and the window %s', (_, opensAfter) => {
        settleOff()
        restartAndOpen('on', opensAfter)
        // The contact bot switched off what the unit loaded
        expect(unit.power).toBe('off')

        closeWindow(3 * MINUTE)
        expect(unit.power).toBe('off')
        run(15 * MINUTE)
        expect(unit.power).toBe('off')
        expect(restoreCache.wanted.power).toBe('off')
        expect(restoreCache.heldPower).toBeUndefined()
      })

      it('puts a wanted "off" back when the window closes just before the write-back', () => {
        settleOff()
        windowOpen = true
        run(20 * SECOND, { silent: true })
        unit.power = 'on'
        // The write-back comes with the reading 30 s after the first one
        run(30 * SECOND)
        expect(unit.power).toBe('off')
        windowOpen = false
        run(3 * MINUTE)
        expect(unit.power).toBe('off')
        run(15 * MINUTE)
        expect(unit.power).toBe('off')
        expect(restoreCache.heldPower).toBeUndefined()
      })

      it('puts a wanted "off" back when the first "on" of the contact bot after the close is lost', () => {
        settleOff()
        restartAndOpen('on')
        let lost = 0
        takesWrite = ({ power }) => !(power === 'on' && lost++ === 0)
        closeWindow(5 * MINUTE)
        expect(lost).toBe(2)
        expect(unit.power).toBe('off')
      })

      it.each(['panel', 'write'])('leaves the room on when a person switches it on (%s) while a wanted "off" waits', (how) => {
        settleOff()
        restartAndOpen('on')
        if (how === 'write') personWrites('on')
        else unit.power = 'on'
        run(MINUTE)
        expect(unit.power).toBe('off')
        closeWindow(15 * MINUTE)
        expect(unit.power).toBe('on')
        expect(restoreCache.wanted.power).toBe('on')
      })

      it('goes on over a restart of the service while the window is open', () => {
        restartAndOpen('off')
        restartService()
        run(5 * MINUTE)
        closeWindow()
        expect(unit.power).toBe('on')
      })

      it('decides again after a second restart of the unit', () => {
        restartAndOpen('off')
        run(20 * SECOND, { silent: true })
        run(MINUTE)
        closeWindow()
        expect(unit.power).toBe('on')

        restartAndOpen('off')
        // This time the window closes before the write-back
        run(20 * SECOND, { silent: true })
        run(5 * SECOND)
        writes = []
        closeWindow()
        expect(unit.power).toBe('on')
        expect(powerWrites()).toEqual(['on'])
      })

      it('waits also while the contact data is old, and gives up when the stored power is older than 24 h', () => {
        restartAndOpen('off')
        // No contact data for 15 min
        for (const end = clock + 15 * MINUTE; clock < end; clock += SECOND) {
          jest.setSystemTime(clock)
          mqtt.publish(READING, { ...unit, _tz: clock })
        }
        expect(powerWrites()).toEqual([])
        expect(restoreCache.heldPower).toBeDefined()

        restoreCache.powerSeenAt = clock - 24 * 60 * MINUTE - SECOND
        run(MINUTE)
        expect(restoreCache.heldPower).toBeUndefined()
        closeWindow()
        expect(unit.power).toBe('off')
        expect(powerWrites()).toEqual([])
      })

      it.each(['panel', 'write'])('knows a person\'s switch (%s) from before the restart, made with an open window', (how) => {
        const personSwitches = (power) => {
          if (how === 'write') personWrites(power)
          else unit.power = power
        }
        windowOpen = true
        run(5 * SECOND)
        personSwitches('off')
        run(5 * SECOND)
        restartAndOpen('off', -1)
        closeWindow(10 * MINUTE)
        expect(unit.power).toBe('off')
        expect(restoreCache.wanted.power).toBe('off')

        // The contact bot switches the person's "on" off again
        windowOpen = true
        run(MINUTE)
        personSwitches('on')
        run(MINUTE)
        expect(unit.power).toBe('off')
        restartAndOpen('off', -1)
        closeWindow(10 * MINUTE)
        expect(unit.power).toBe('on')
      })

      it('leaves the room off when a person writes "off" before the write-back, or before a second restart', () => {
        windowOpen = true
        run(20 * SECOND, { silent: true })
        unit.power = 'off'
        run(10 * SECOND)
        personWrites('off')
        run(MINUTE)
        run(20 * SECOND, { silent: true })
        run(2 * MINUTE)
        closeWindow(10 * MINUTE)
        expect(unit.power).toBe('off')
      })

      it('puts a wanted "off" back when the contact bot has not seen its own "off" work before the close', () => {
        settleOff()
        let lost = 0
        takesWrite = ({ power }) => !(power === 'off' && lost++ === 0)
        // The window closes with the first "off" of the contact bot, which is lost
        run(20 * SECOND, { silent: true })
        unit.power = 'on'
        windowOpen = true
        while (!lost) run(SECOND)
        closeWindow(3 * MINUTE)
        expect(unit.power).toBe('off')
        run(15 * MINUTE)
        expect(unit.power).toBe('off')
        expect(restoreCache.wanted.power).toBe('off')
        expect(restoreCache.heldPower).toBeUndefined()
      })

      it('keeps waiting when the service restarts, or the readings stop, just after a second restart', () => {
        restartAndOpen('off')
        run(20 * SECOND, { silent: true })
        run(5 * SECOND)
        restartService()
        run(MINUTE)
        closeWindow()
        expect(unit.power).toBe('on')

        restartAndOpen('off')
        run(20 * SECOND, { silent: true })
        run(5 * SECOND)
        run(3 * MINUTE, { silent: true })
        run(MINUTE)
        closeWindow()
        expect(unit.power).toBe('on')
      })

      it('writes a person\'s "on" after the close when that "on" was lost', () => {
        settleOff()
        restartAndOpen('off')
        takesWrite = () => false
        personWrites('on')
        takesWrite = () => true
        run(MINUTE)
        expect(unit.power).toBe('off')
        closeWindow()
        expect(unit.power).toBe('on')
      })

      it('puts a wanted "off" back when the "on" of the contact bot shows only after a long stop in the readings', () => {
        settleOff()
        restartAndOpen('on')
        windowOpen = false
        run(SECOND)
        expect(powerWrites().at(-1)).toBe('on')
        // As a unit that took the "on", with readings that stop before it shows
        run(3 * MINUTE, { silent: true })
        run(2 * MINUTE)
        expect(unit.power).toBe('off')
      })

      it('knows a person\'s "on" at the panel after a lost "on" of the contact bot', () => {
        settleOff()
        restartAndOpen('on')
        takesWrite = ({ power }) => power !== 'on'
        closeWindow(5 * SECOND)
        windowOpen = true
        takesWrite = () => true
        run(80 * SECOND)
        unit.power = 'on'
        run(MINUTE)
        closeWindow(10 * MINUTE)
        expect(unit.power).toBe('on')
      })

      it('keeps a set point that a person changed with the close of the window', () => {
        restartAndOpen('off')
        windowOpen = false
        run(SECOND)
        unit.targetTemp = 24
        run(5 * MINUTE)
        expect(unit).toMatchObject({ power: 'on', targetTemp: 24 })
      })

      it('writes a wanted "off" 4 times at most when the room does not take it', () => {
        settleOff()
        restartAndOpen('on')
        takesWrite = ({ power }) => power !== 'off'
        writes = []
        closeWindow(20 * MINUTE)
        expect(powerWrites()).toEqual(['on', 'off', 'off', 'off', 'off'])
        expect(restoreCache.wanted.power).toBe('on')
      })

      it.each([
        ['while it waits', 2 * MINUTE],
        ['while a write-back checks its other values', 35 * SECOND]
      ])('forgets the waiting power when the bot is switched off %s', (_, after) => {
        run(20 * SECOND, { silent: true })
        unit = { ...unit, power: 'off', targetTemp: 18 }
        run(5 * SECOND)
        windowOpen = true
        run(after)
        expect(restoreCache.heldPower).toBe(true)
        restoreBot.onDisable()
        run(MINUTE)
        closeWindow()
        expect(unit.power).toBe('off')
      })

      it('does not take the time it was switched off for a restart of the unit', () => {
        run(20 * SECOND, { silent: true })
        unit = { ...unit, power: 'off', targetTemp: 18 }
        run(5 * SECOND)
        windowOpen = true
        run(2 * MINUTE)
        expect(restoreCache.heldPower).toBe(true)
        restoreBot.onDisable()
        restoreOff = true
        run(30 * SECOND)
        // The bot does not see this person's "off"
        mqtt.publish(WRITE, { power: 'off' })
        run(30 * SECOND)
        restoreOff = false
        run(MINUTE)
        expect(restoreCache.heldPower).toBeUndefined()
        closeWindow()
        expect(unit.power).toBe('off')
      })
    })
  })
})
