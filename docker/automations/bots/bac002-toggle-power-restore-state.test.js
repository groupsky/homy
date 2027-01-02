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

  // A broker that hands every message to every subscriber, at once
  const mqtt = {
    subscribe: (topic, callback, { ignoreRetained = false } = {}) => {
      (subscribers[topic] ??= []).push((payload, retained) => {
        if (!(ignoreRetained && retained)) callback(payload)
      })
    },
    publish: (topic, payload, { retain = false } = {}) => {
      for (const callback of subscribers[topic] ?? []) callback(payload, retain)
    }
  }

  // `ms` with one message a second from the contacts, and one from the
  // thermostat unless `silent`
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

  // index.js marks each write of a bot with `_bot`
  const asBot = (name) => ({ ...mqtt, publish: (topic, payload) => mqtt.publish(topic, { ...payload, _bot: { name } }) })

  const startBots = (order = ['toggle', 'restore']) => {
    subscribers = {}
    mqtt.subscribe(WRITE, (payload) => {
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
        bot.start({ mqtt: asBot('toggle'), persistedCache: toggleCache, isEnabled: () => true })
      },
      restore: () => {
        const bot = require('./bac002-restore-state')('restore', config)
        restoreCache ??= structuredClone(bot.persistedCache.default)
        bot.start({ mqtt: asBot('restore'), persistedCache: restoreCache })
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

    it('keeps a manual "off" made while the write-back waits, after a retry switched the room on', () => {
      openWindow()
      let lost = 0
      takesWrite = ({ power }) => !(power === 'on' && lost++ === 0)
      run(7 * SECOND)
      run(23 * SECOND, { silent: true })
      run(10 * SECOND)
      expect(unit.power).toBe('on')

      unit.power = 'off'
      run(5 * MINUTE)

      expect(unit.power).toBe('off')
      expect(restoreCache.wanted.power).toBe('off')
      expect(powerWrites()).toEqual(['off', 'on', 'on'])
    })

    it('keeps a manual "off" made just after a door was open too short to switch the room off', () => {
      windowOpen = true
      run(16 * SECOND)
      windowOpen = false
      unit.power = 'off'
      run(5 * SECOND)
      expect(restoreCache.wanted.power).toBe('off')

      run(23 * SECOND, { silent: true })
      run(2 * MINUTE)

      expect(unit.power).toBe('off')
      expect(powerWrites()).toEqual([])
    })

    // A window was open, the first "on" was lost and the readings stopped. The
    // retry at the first reading after the stop got through.
    const retryDuringWriteBackWait = () => {
      openWindow()
      let lost = 0
      takesWrite = ({ power }) => !(power === 'on' && lost++ === 0)
      run(7 * SECOND)
      run(23 * SECOND, { silent: true })
    }

    it('keeps a manual "off" when the reading that ends the stop already says "on"', () => {
      openWindow()
      takesWrite = () => false
      run(5 * SECOND)
      // The unit takes the "on", but its readings show it only after the stop
      unit.power = 'on'
      run(24 * SECOND, { silent: true })
      run(SECOND)
      unit.power = 'off'
      takesWrite = () => true
      run(5 * MINUTE)

      expect(unit.power).toBe('off')
      expect(restoreCache.wanted.power).toBe('off')
    })

    it('keeps the last manual change made while the write-back waits', () => {
      retryDuringWriteBackWait()
      run(11 * SECOND)
      unit.power = 'off'
      run(8 * SECOND)
      unit.power = 'on'
      run(2 * MINUTE)

      expect(unit.power).toBe('on')
      expect(restoreCache.wanted.power).toBe('on')
    })

    it('does not take the "off" of a bot for a manual one while the write-back waits', () => {
      retryDuringWriteBackWait()
      run(5 * SECOND)
      mqtt.publish(WRITE, { power: 'off', _bot: { name: 'toggle' } })
      run(SECOND)

      expect(restoreCache.wanted.power).toBe('on')
    })

    it('keeps a manual "off" after a door opened before the room reported "on"', () => {
      openWindow()
      // The contact bot sends "on", and the door opens before the next reading
      run(SECOND)
      windowOpen = true
      run(16 * SECOND)
      windowOpen = false
      unit.power = 'off'
      run(5 * SECOND)

      expect(restoreCache.wanted.power).toBe('off')
    })

    it('keeps a manual "off" sent by Home Assistant just after the bots start', () => {
      startBots(order)
      // A write without `_bot` is a person's. No reading said "on" before it.
      mqtt.publish(WRITE, { power: 'off' })
      run(2 * SECOND)

      expect(restoreCache.wanted.power).toBe('off')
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

    it('does not take an earlier "on" command again after a manual "off" replaced it', () => {
      mqtt.publish(WRITE, { power: 'on' })
      run(2 * SECOND)
      unit.power = 'off'
      run(2 * SECOND)
      openWindow()

      // The unit restarts and loads "on" from its panel
      run(23 * SECOND, { silent: true })
      unit.power = 'on'
      run(2 * MINUTE)

      expect(restoreCache.wanted.power).toBe('off')
      expect(unit.power).toBe('off')
    })

    it('remembers a reset clock for the whole write-back, also after the clock is set right', () => {
      openWindow()
      takesWrite = () => false
      run(5 * SECOND)
      takesWrite = () => true
      // The first reading after the restart shows the reset clock
      jest.setSystemTime(clock)
      mqtt.publish(CONTACT, { open: false, _tz: clock })
      mqtt.publish(READING, { ...unit, power: 'on', weekDay: 'mon', hours: 0, minutes: 0, _tz: clock })
      clock += SECOND
      mqtt.publish(WRITE, { power: 'on', _bot: { name: 'toggle' } })
      run(2 * SECOND)
      // The unit loads its panel values
      unit.power = 'off'
      run(2 * MINUTE)

      expect(restoreCache.wanted.power).toBe('on')
      expect(unit.power).toBe('on')
    })

    it('does not take an "on" reading from before the contacts report after a new start', () => {
      openWindow()
      takesWrite = ({ power }) => power !== 'on'
      run(MINUTE)

      startBots(order)
      // A late "on" reading arrives before any contact data
      mqtt.publish(READING, { ...unit, power: 'on', _tz: clock - SECOND })
      run(MINUTE)

      expect(restoreCache.wanted.power).toBe('on')
    })

    it.each(['off', 'on'])('keeps "%s" sent by Home Assistant while the write-back waits', (power) => {
      unit.power = power === 'off' ? 'on' : 'off'
      run(MINUTE)
      run(23 * SECOND, { silent: true })
      run(5 * SECOND)
      mqtt.publish(WRITE, { power })
      run(2 * MINUTE)

      expect(unit.power).toBe(power)
      expect(restoreCache.wanted.power).toBe(power)
    })

    it('keeps the mode of a "heat" command sent by Home Assistant while the write-back waits', () => {
      unit = { ...unit, mode: 'cooling', power: 'off' }
      run(9 * MINUTE)
      run(23 * SECOND, { silent: true })
      run(5 * SECOND)
      mqtt.publish(WRITE, { power: 'on', mode: 'heating' })
      run(2 * MINUTE)

      expect(unit).toMatchObject({ power: 'on', mode: 'heating' })
      expect(restoreCache.wanted).toMatchObject({ power: 'on', mode: 'heating' })
    })

    it('keeps a manual "off" after a short door opening during the write-back wait', () => {
      retryDuringWriteBackWait()
      run(5 * SECOND)
      windowOpen = true
      run(5 * SECOND)
      windowOpen = false
      unit.power = 'off'
      run(2 * MINUTE)

      expect(unit.power).toBe('off')
      expect(restoreCache.wanted.power).toBe('off')
    })

    it('keeps a stored manual "off" when the contact bot switches a restarted unit off and on', () => {
      unit.power = 'off'
      run(MINUTE)
      // The unit restarts and loads "on", while a window is open
      run(23 * SECOND, { silent: true })
      unit.power = 'on'
      windowOpen = true
      run(20 * SECOND)
      mqtt.publish(WRITE, { power: 'off', _bot: { name: 'toggle' } })
      windowOpen = false
      mqtt.publish(WRITE, { power: 'on', _bot: { name: 'toggle' } })
      run(2 * MINUTE)

      expect(restoreCache.wanted.power).toBe('off')
      expect(unit.power).toBe('off')
    })

    it('does not take an "on" command again after Home Assistant sent "off"', () => {
      unit.power = 'off'
      run(MINUTE)
      takesWrite = () => false
      mqtt.publish(WRITE, { power: 'on' })
      mqtt.publish(WRITE, { power: 'off' })
      takesWrite = () => true
      run(2 * SECOND)

      run(23 * SECOND, { silent: true })
      unit.power = 'on'
      run(2 * MINUTE)

      expect(restoreCache.wanted.power).toBe('off')
      expect(unit.power).toBe('off')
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
      unit.power = 'off'
      run(5 * MINUTE)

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

    it('keeps a manual "off" made while the service was down', () => {
      restoreCache.seenAt = clock - 60 * MINUTE
      restoreCache.powerSeenAt = restoreCache.seenAt
      unit.power = 'off'
      startBots(order)
      run(MINUTE)
      run(23 * SECOND, { silent: true })
      run(2 * MINUTE)

      expect(restoreCache.wanted.power).toBe('off')
      expect(unit.power).toBe('off')
      expect(powerWrites()).toEqual([])
    })

    it('does not store the "off" while the contact bot tries again after a start', () => {
      openWindow()
      takesWrite = ({ power }) => power !== 'on'
      run(5 * SECOND)
      startBots(order)
      run(2 * MINUTE)

      expect(restoreCache.wanted.power).toBe('on')
    })

    it('keeps a manual "off" seen by the first reading after a door closed', () => {
      windowOpen = true
      run(16 * SECOND)
      windowOpen = false
      unit.power = 'off'
      run(SECOND)
      run(23 * SECOND, { silent: true })
      run(2 * MINUTE)

      expect(unit.power).toBe('off')
      expect(powerWrites()).toEqual([])
    })

    it('ignores a retained command that arrives while the write-back waits', () => {
      run(23 * SECOND, { silent: true })
      run(5 * SECOND)
      mqtt.publish(WRITE, { power: 'off', targetTemp: 18 }, { retain: true })
      run(2 * MINUTE)

      expect(restoreCache.wanted).toMatchObject({ power: 'on', targetTemp: 21.5 })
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
  })
})
