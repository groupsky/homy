const { afterEach, beforeEach, describe, expect, it, jest } = require('@jest/globals')
const fakeSiren = require('../__fixtures__/fake-siren')
const createSiren = require('./siren')
const doorAlarm = require('../bots/door-alarm')
const safetySiren = require('../bots/safety-siren')

const STATE = 'z2m/house1/floor1-alarm'
const SET = 'z2m/house1/floor1-alarm/set'
const DOOR = 'homy/features/open/front_main_door_open/status'
const TANK = 'homy/features/sensor/temperature_boiler_high/status'
const TEST = 'homy/features/button/safety_siren_test/trigger'
const LEAK = 'homy/features/sensor/leak/status'
const HA_STOP = 'homy/features/button/safety_siren_stop/trigger'
const MUTE_SET = 'homy/features/switch/safety_siren_mute/set'
const WALL = 'homy/features/button/corridor1_kitchen_left/status'

const SOUND = { melody: 6, volume: 'high', durationSec: 60 }
const HEARD = { melody: 6, volume: 'high', duration: 60 }
const SEQUENCE = [{ volume: 'high' }, { melody: 6 }, { duration: 60 }, { alarm: true }]

describe('siren', () => {
  let fake
  let onError
  const seconds = (n) => jest.advanceTimersByTimeAsync(n * 1000)
  const payloads = () => fake.siren.sent.map(([, payload]) => payload)
  const alarms = () => fake.siren.sent.filter(([, payload]) => payload.alarm === true).map(([at]) => at / 1000)
  const use = (options) => { fake = fakeSiren(jest, { latencyMs: 300, ...options }) }
  const create = (options) => {
    const siren = createSiren({ name: 'a', mqtt: fake.mqtt, commandTopic: SET, stateTopic: STATE, onError, ...options })
    siren.listen()
    return siren
  }

  beforeEach(() => {
    jest.useFakeTimers()
    // 12:00 in Sofia
    jest.setSystemTime(Date.parse('2026-10-21T09:00:00Z'))
    onError = jest.fn()
    use()
  })

  // The old process is gone: its timers end, the clock goes on
  const endProcess = () => {
    const now = Date.now()
    jest.clearAllTimers()
    jest.setSystemTime(now)
  }

  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  describe('one sound', () => {
    it('sends one key per message, and the alarm last and alone', async () => {
      create().play(SOUND)
      await seconds(10)
      expect(payloads()).toEqual(SEQUENCE)
      expect(fake.siren.heard).toEqual([HEARD])
      expect(alarms()).toEqual([3])
    })

    it('leaves time between the messages', async () => {
      create().play(SOUND)
      await seconds(10)
      const times = fake.siren.sent.map(([at]) => at)
      times.slice(1).forEach((at, i) => expect(at - times[i]).toBeGreaterThanOrEqual(1000))
    })

    it.each([
      ['never reports', { silent: true }],
      ['reports at once', { latencyMs: 0 }],
      ['reports late', { latencyMs: 3000 }]
    ])('sends the alarm after 3 s to a siren that %s', async (_, options) => {
      use(options)
      create().play(SOUND)
      await seconds(3)
      expect(payloads()).toEqual(SEQUENCE)
      expect(alarms()).toEqual([3])
    })

    it('tells the bot when the alarm could not be sent twice, and only then', async () => {
      const onSounded = jest.fn()
      const onNotSounded = jest.fn()
      const online = fake.mqtt.publish.getMockImplementation()
      fake.mqtt.publish.mockRejectedValue(new Error('no'))
      const siren = create()
      siren.play(SOUND, { onSounded, onNotSounded })
      await seconds(7)
      expect(onNotSounded).not.toHaveBeenCalled()
      await seconds(2)
      expect(onNotSounded).toHaveBeenCalledTimes(1)
      expect(siren.isActive()).toBe(false)
      fake.mqtt.publish.mockImplementation(online)
      siren.play(SOUND, { onSounded, onNotSounded })
      await seconds(120)
      expect(onSounded).toHaveBeenCalledTimes(1)
      expect(onNotSounded).toHaveBeenCalledTimes(1)
    })

    it('sends the alarm when every setting fails', async () => {
      const error = new Error('no')
      for (let i = 0; i < 3; i++) fake.mqtt.publish.mockRejectedValueOnce(error)
      create().play(SOUND)
      await seconds(5)
      expect(payloads()).toEqual([{ alarm: true }])
      expect(onError).toHaveBeenCalledTimes(3)
    })

    it('does not wait for a broker that is away, and a late alarm is not silenced', async () => {
      const waiting = []
      const { publish } = fake.mqtt
      const online = publish.getMockImplementation()
      publish.mockImplementation((topic, payload) => new Promise((resolve) => {
        waiting.push(() => online(topic, payload).then(resolve))
      }))
      create().play(SOUND)
      await seconds(100)
      expect(waiting).toHaveLength(5) // with the second `alarm: true`
      publish.mockImplementation(online)
      for (const go of waiting) go()
      await seconds(59)
      expect(fake.siren.log).toEqual([HEARD, HEARD])
    })

    it('a publish that never settles does not hold back other sounds for ever', async () => {
      fake.mqtt.publish.mockImplementation(() => new Promise(() => {}))
      const siren = create()
      siren.play(SOUND)
      await seconds(100)
      expect(siren.isActive()).toBe(true)
      await seconds(30)
      expect(siren.isActive()).toBe(false)
    })

    it('sounds the whole time when the first alarm never settles and the siren stops early', async () => {
      use({ maxSec: 10 })
      const online = fake.mqtt.publish.getMockImplementation()
      let hang = true
      fake.mqtt.publish.mockImplementation((topic, payload) => {
        if (payload.alarm && hang) { hang = false; return new Promise(() => {}) }
        return online(topic, payload)
      })
      const onSounded = jest.fn()
      create().play(SOUND, { onSounded })
      await seconds(120)
      expect(onSounded).toHaveBeenCalledTimes(1)
      expect(fake.siren.heard.length).toBeGreaterThanOrEqual(4)
    })

    it('sends the alarm at most twice to a siren that never reports', async () => {
      use({ silent: true })
      create().play(SOUND)
      await seconds(60)
      expect(alarms()).toEqual([3, 8])
    })

    it('does not go on after the bot was disabled for a moment', async () => {
      let enabled = true
      create({ isEnabled: () => enabled }).play(SOUND)
      await seconds(1.5)
      enabled = false
      await seconds(3)
      enabled = true
      await seconds(60)
      expect(alarms()).toEqual([])
    })

    it('sets all settings again before the next sound', async () => {
      const siren = create()
      siren.play(SOUND)
      await seconds(70)
      siren.play(SOUND)
      await seconds(10)
      expect(payloads()).toEqual([...SEQUENCE, ...SEQUENCE])
    })
  })

  describe('a setting of another sender during the settings', () => {
    const other = async (at, payload) => {
      await seconds(at)
      fake.receive(payload)
    }

    it.each([
      ['volume', 0.005, { volume: 'low' }, { volume: 'high' }],
      ['melody', 1.005, { melody: 1 }, { melody: 6 }],
      ['duration', 2.005, { duration: 5 }, { duration: 60 }],
      ['volume, just before the alarm', 2.99, { volume: 'low' }, { volume: 'high' }]
    ])('%s: the own one is sent again at once, and the alarm is not later', async (_, at, foreign, own) => {
      create().play(SOUND)
      await other(at, foreign)
      expect(payloads().slice(-2)).toEqual([foreign, own])
      await seconds(10)
      expect(alarms()).toEqual([3])
      expect(payloads()).toHaveLength(SEQUENCE.length + 2)
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it('all settings of one message are sent again', async () => {
      create().play(SOUND)
      await other(2.5, { melody: 1, volume: 'low', duration: 5 })
      await seconds(10)
      expect(payloads().slice(4, 7)).toEqual([{ volume: 'high' }, { melody: 6 }, { duration: 60 }])
      expect(alarms()).toEqual([3])
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it('a setting that is sent later anyway, or has the same value, leads to no repeat', async () => {
      create().play(SOUND)
      await other(0.5, { melody: 1 })
      fake.receive({ volume: 'high' })
      await seconds(10)
      expect(payloads()).toHaveLength(SEQUENCE.length + 2)
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it('the alarm goes out in time when the repeat never settles or fails', async () => {
      create().play(SOUND)
      await seconds(0.5)
      fake.mqtt.publish.mockImplementationOnce(() => new Promise(() => {}))
      fake.receive({ volume: 'low' })
      await seconds(1)
      fake.mqtt.publish.mockRejectedValueOnce(new Error('no'))
      fake.receive({ melody: 1 })
      await seconds(1.5)
      expect(alarms()).toEqual([3])
      expect(onError).toHaveBeenCalledTimes(1)
    })

    it('a sender that answers every setting causes no endless loop and no late alarm', async () => {
      const siren = create()
      fake.mqtt.subscribe(SET, (payload) => { if (payload.volume === 'high') fake.receive({ volume: 'low' }) })
      siren.play(SOUND)
      await seconds(10)
      expect(payloads().filter(({ volume }) => volume === 'high').length).toBeLessThanOrEqual(5)
      expect(alarms()).toEqual([3])
    })

    it.each([
      ['volume', 0.5, { volume: 'low' }],
      ['duration', 2.5, { duration: 5 }]
    ])('the own %s does not come back: it is sent again right before the alarm', async (key, at, foreign) => {
      const online = fake.mqtt.publish.getMockImplementation()
      let lost = false
      fake.mqtt.publish.mockImplementation(async (topic, payload) => {
        if (lost || !(key in payload)) return online(topic, payload)
        lost = true
        fake.receive(payload, false)
      })
      create().play(SOUND)
      await other(at, foreign)
      await seconds(10)
      const [own] = SEQUENCE.filter((payload) => key in payload)
      expect(payloads().slice(-2)).toEqual([own, { alarm: true }])
      expect(alarms()).toEqual([3])
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it.each([
      ['nothing else follows', []],
      ['another setting follows', [{ volume: 'medium' }]]
    ])('the repeat fails and %s: the own one is sent again right before the alarm', async (_, later) => {
      create().play(SOUND)
      await seconds(0.5)
      fake.mqtt.publish.mockRejectedValueOnce(new Error('no'))
      fake.receive({ volume: 'low' })
      await seconds(0.5)
      for (const payload of later) fake.receive(payload)
      await seconds(10)
      expect(payloads().slice(-2)).toEqual([{ volume: 'high' }, { alarm: true }])
      expect(alarms()).toEqual([3])
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it('the own value in a later key of a message does not cancel the repeat', async () => {
      create().play(SOUND)
      await seconds(2.5)
      fake.mqtt.publish.mockRejectedValueOnce(new Error('no'))
      fake.receive({ duration: 5 })
      // The siren takes only the volume of this one
      fake.receive({ volume: 'high', duration: 60 })
      await seconds(10)
      expect(payloads().slice(-2)).toEqual([{ duration: 60 }, { alarm: true }])
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it('during the settings of a repeat after an early stop: the own one is sent again', async () => {
      use({ maxSec: 10 })
      create().play(SOUND)
      await other(13.5, { volume: 'low' })
      expect(payloads().at(-1)).toEqual({ volume: 'high' })
      await seconds(5)
      expect(fake.siren.heard.at(-1)).toMatchObject({ melody: 6, volume: 'high' })
    })

    it('a publish that settles during a repeat does not start the settings twice', async () => {
      use({ dropAlarms: 1, maxSec: 1 })
      const online = fake.mqtt.publish.getMockImplementation()
      let alarmCount = 0
      fake.mqtt.publish.mockImplementation(async (topic, payload) => {
        await online(topic, payload)
        // The second alarm reaches the siren, but its publish settles late
        if (payload.alarm === true && ++alarmCount === 2) await new Promise((resolve) => setTimeout(resolve, 1400))
      })
      create().play(SOUND)
      await seconds(14)
      expect(payloads().slice(5, 9).map((payload) => Object.keys(payload)[0])).toEqual(['volume', 'melody', 'duration', 'alarm'])
      expect(onError).not.toHaveBeenCalled()
    })

    it('after an alarm: false of somebody else, their settings are still corrected', async () => {
      use({ maxSec: 10 })
      create().play(SOUND)
      await other(13.5, { alarm: false })
      fake.receive({ volume: 'low' })
      await seconds(5)
      expect(fake.siren.heard).toHaveLength(2)
      expect(fake.siren.heard.at(-1)).toMatchObject({ melody: 6, volume: 'high' })
    })

    it('once the alarm is sent, or without a sound, nothing is sent', async () => {
      const siren = create()
      fake.receive({ volume: 'low' })
      siren.play(SOUND)
      await seconds(5)
      fake.receive({ volume: 'low' })
      await siren.silence()
      fake.receive({ volume: 'low' })
      await seconds(20)
      expect(payloads()).toHaveLength(SEQUENCE.length + 4)
    })

    it.each([0, 50, 1500])('the own messages lead to no repeat when they come back after %s ms', async (echoMs) => {
      use({ echoMs })
      const door = create({ name: 'door' })
      const safety = create({ name: 'safety', priority: 1 })
      door.play({ melody: 8, volume: 'low', durationSec: 10 })
      await seconds(2.01)
      safety.play(SOUND)
      await seconds(20)
      expect(payloads()).toEqual([{ volume: 'low' }, { melody: 8 }, { duration: 10 }, ...SEQUENCE])
      await door.silence()
      await safety.silence()
    })

    it("the other bot's setting that comes back after the own one was sent leads to no repeat", async () => {
      use({ echoMs: 50 })
      const door = create({ name: 'door' })
      const safety = create({ name: 'safety', priority: 1 })
      door.play({ melody: 8, volume: 'low', durationSec: 10 })
      await seconds(0.01)
      safety.play(SOUND)
      await seconds(20)
      expect(payloads()).toEqual([{ volume: 'low' }, ...SEQUENCE])
      await door.silence()
      await safety.silence()
    })

    it('one that landed before the own one, but is seen after it was sent, leads to no repeat', async () => {
      use({ echoMs: 50 })
      fake.receive({ volume: 'low' })
      create().play(SOUND)
      await seconds(10)
      expect(payloads()).toEqual([{ volume: 'low' }, ...SEQUENCE])
      expect(fake.siren.heard).toEqual([HEARD])
    })
  })

  describe('while it should play', () => {
    it('sounds again until the wanted time is over when the siren stops early', async () => {
      use({ maxSec: 10 })
      create().play(SOUND)
      await seconds(120)
      expect(alarms().length).toBeGreaterThanOrEqual(4)
      expect(alarms().at(-1)).toBeLessThan(63)
      fake.siren.heard.forEach((sound) => expect(sound).toMatchObject({ melody: 6, volume: 'high' }))
      expect(fake.siren.state.alarm).toBe(false)
    })

    it('sends the alarm once more when the siren does not report that it sounds', async () => {
      use({ dropAlarms: 1 })
      create().play(SOUND)
      await seconds(20)
      expect(alarms()).toEqual([3, 8])
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it('a siren that starts only with the second alarm gets the whole time', async () => {
      use({ dropAlarms: 1 })
      create().play(SOUND)
      await seconds(67)
      expect(fake.siren.log).toEqual([HEARD])
      expect(fake.siren.state.alarm).toBe(true)
      await seconds(10)
      expect(fake.siren.state.alarm).toBe(false)
    })

    it('a late report about the sound before does not count as its own', async () => {
      use({ silent: true, dropAlarms: 1 })
      create().play(SOUND)
      await seconds(5.1)
      await fake.deliver(STATE, { alarm: true, melody: 8, volume: 'medium' })
      await seconds(5)
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it.each([
      ['ISO text', (ms) => new Date(ms).toISOString()],
      ['a number', (ms) => ms]
    ])('an old report with the same melody does not count as its own (last_seen as %s)', async (_, format) => {
      use({ silent: true, dropAlarms: 1 })
      create().play(SOUND)
      const old = format(Date.now() + 2500) // 0.5 s before the alarm
      await seconds(3.1)
      await fake.deliver(STATE, { alarm: true, melody: 6, volume: 'high', last_seen: old })
      await seconds(7)
      expect(alarms()).toEqual([3, 8])
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it('a new report counts, also when last_seen has no milliseconds', async () => {
      use({ silent: true })
      create().play(SOUND)
      await seconds(3.9)
      await fake.deliver(STATE, { alarm: true, melody: 6, last_seen: new Date(Date.now()).toISOString().replace(/\.\d+/, '') })
      await seconds(20)
      expect(alarms()).toEqual([3])
    })

    it('an old report that it is off does not cancel the stop at the end', async () => {
      use({ neverStops: true })
      create().play(SOUND)
      const old = Date.now() - 60000
      await seconds(20)
      await fake.deliver(STATE, { alarm: false, last_seen: old })
      await seconds(60)
      expect(fake.siren.log).toEqual([HEARD, 'stop'])
    })

    it('says that it is heard when the siren reports it, or with the second alarm', async () => {
      const onHeard = jest.fn()
      create().play(SOUND, { onHeard })
      await seconds(3.2)
      expect(onHeard).not.toHaveBeenCalled()
      await seconds(0.2)
      expect(onHeard).toHaveBeenCalledTimes(1)
      use({ silent: true })
      create().play(SOUND, { onHeard })
      await seconds(7.9)
      expect(onHeard).toHaveBeenCalledTimes(1)
      await seconds(50)
      expect(onHeard).toHaveBeenCalledTimes(2)
    })

    it('stops a siren that goes on too long', async () => {
      use({ neverStops: true })
      create().play(SOUND)
      await seconds(62)
      expect(fake.siren.log).toEqual([HEARD])
      await seconds(10)
      expect(fake.siren.log).toEqual([HEARD, 'stop'])
    })

    it('a failed alarm is tried again with all settings, in time', async () => {
      const online = fake.mqtt.publish.getMockImplementation()
      let failed = false
      fake.mqtt.publish.mockImplementation(async (topic, payload) => {
        if (failed || !payload.alarm) return online(topic, payload)
        failed = true
        throw new Error('no')
      })
      create().play(SOUND)
      await seconds(5)
      fake.receive({ volume: 'low' })
      await seconds(5)
      expect(payloads().slice(-4)).toEqual(SEQUENCE)
      expect(alarms()).toEqual([8])
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it('a failed alarm of a repeat after an early stop is tried again with the time that is left', async () => {
      use({ maxSec: 10 })
      const online = fake.mqtt.publish.getMockImplementation()
      let count = 0
      fake.mqtt.publish.mockImplementation(async (topic, payload) => {
        if (!payload.alarm || ++count !== 2) return online(topic, payload)
        throw new Error('no')
      })
      create().play(SOUND)
      await seconds(17)
      fake.receive({ volume: 'low' })
      await seconds(5)
      const [volume, melody, { duration }, alarm] = payloads().slice(-4)
      expect([volume, melody, alarm]).toEqual([{ volume: 'high' }, { melody: 6 }, { alarm: true }])
      expect(duration).toBeGreaterThan(0)
      expect(duration).toBeLessThan(50)
      expect(fake.siren.heard.at(-1)).toMatchObject({ melody: 6, volume: 'high' })
    })

  })

  describe('a command of another sender while it should play', () => {
    const FOREIGN = [
      ['a sound', () => fake.receive({ alarm: true })],
      ['a sound with its settings', () => {
        fake.receive({ volume: 'low' })
        fake.receive({ melody: 1 })
        fake.receive({ duration: 5 })
        fake.receive({ alarm: true })
      }],
      ['a sound in one message', () => fake.receive({ alarm: true, melody: 1, volume: 'low', duration: 5 })],
      ['alarm: false', () => fake.receive({ alarm: false })],
      ['on with the switch in Home Assistant', () => fake.haSwitch(true)],
      ['off with the switch in Home Assistant', () => fake.haSwitch(false)]
    ]
    // Somebody who answers each `alarm: true` of the bot with `payload`
    const answerer = (payload) => {
      let own = 0
      fake.mqtt.subscribe(SET, (seen) => {
        if (seen.alarm !== true || own-- > 0) return
        if (payload.alarm) own = 1
        fake.receive(payload)
      })
    }
    const ownAlarms = () => fake.mqtt.publish.mock.calls.filter(([, { alarm }]) => alarm === true).length

    it.each(FOREIGN)('%s: it sounds again once, with its settings and the time that is left', async (_, act) => {
      create().play(SOUND)
      await seconds(20)
      const before = fake.mqtt.publish.mock.calls.length
      act()
      await seconds(3)
      expect(fake.mqtt.publish.mock.calls.slice(before).map(([, payload]) => payload))
        .toEqual([{ volume: 'high' }, { melody: 6 }, { duration: 43 }, { alarm: true }])
      expect(fake.siren.heard.at(-1)).toEqual({ ...HEARD, duration: 43 })
      await seconds(120)
      expect(ownAlarms()).toBe(2)
      expect(fake.siren.state.alarm).toBe(false)
    })

    it.each([0, 50, 1500, 4000])('the own commands that come back after %s ms lead to no new sound', async (echoMs) => {
      use({ echoMs })
      create().play(SOUND)
      await seconds(120)
      expect(ownAlarms()).toBe(1)
      use({ echoMs, dropAlarms: 1 })
      create().play(SOUND)
      await seconds(120)
      expect(ownAlarms()).toBe(2)
    })

    it.each([0, 50])('one that lands before the own alarm comes back leads to a new sound (%s ms)', async (echoMs) => {
      use({ echoMs, latencyMs: 300 })
      create().play(SOUND)
      await seconds(3.01)
      fake.receive({ alarm: true })
      await seconds(3.1)
      expect(ownAlarms()).toBe(2)
      // The siren never reported the own sound alone, so a report may be about
      // the other one, and the alarm goes out once more
      await seconds(120)
      expect(ownAlarms()).toBe(3)
    })

    it('one that lands before the publish of the alarm settles leads to a new sound', async () => {
      const online = fake.mqtt.publish.getMockImplementation()
      fake.mqtt.publish.mockImplementation(async (topic, payload) => {
        await online(topic, payload)
        if (payload.alarm) await new Promise((resolve) => setTimeout(resolve, 200))
      })
      create().play(SOUND)
      await seconds(3.1)
      fake.receive({ alarm: false })
      await seconds(10)
      expect(ownAlarms()).toBe(2)
      expect(fake.siren.state.alarm).toBe(true)
    })

    it('one that lands while the publish of the alarm never settles: the second alarm has all settings', async () => {
      const online = fake.mqtt.publish.getMockImplementation()
      let hang = true
      fake.mqtt.publish.mockImplementation((topic, payload) => {
        if (!payload.alarm || !hang) return online(topic, payload)
        hang = false
        return new Promise(() => {})
      })
      create().play(SOUND)
      await seconds(4)
      for (const payload of [{ volume: 'low' }, { melody: 1 }, { duration: 5 }, { alarm: false }]) fake.receive(payload)
      await seconds(5)
      expect(fake.siren.heard.at(-1)).toEqual(HEARD)
    })

    it.each([
      ['the first alarm settles late', 1, { alarm: true }],
      ['the first alarm settles late, after an alarm: false', 1, { alarm: false }],
      ['no alarm ever settles', Infinity, { alarm: true }],
      ['no alarm ever settles, after an alarm: false', Infinity, { alarm: false }]
    ])('%s: every duration is right, and the sound goes on', async (_, slow, foreign) => {
      const online = fake.mqtt.publish.getMockImplementation()
      fake.mqtt.publish.mockImplementation((topic, payload) => {
        const sent = online(topic, payload)
        return payload.alarm && slow-- > 0 ? new Promise(() => {}) : sent
      })
      const siren = create()
      siren.play(SOUND)
      await seconds(5)
      fake.receive(foreign)
      await seconds(15)
      expect(fake.siren.state.alarm).toBe(true)
      const durations = payloads().filter(({ duration }) => duration !== undefined).map(({ duration }) => duration)
      durations.forEach((duration) => expect(duration).toBeGreaterThan(0))
      durations.forEach((duration) => expect(duration).toBeLessThanOrEqual(60))
      await seconds(200)
      expect(siren.isActive()).toBe(false)
      const count = payloads().length
      await seconds(600)
      expect(payloads()).toHaveLength(count)
    })

    it.each([
      ['the siren reported it', {}, 10],
      ['the siren never reports', { silent: true }, 4],
      ['the alarm did not come back', { alarmEcho: false }, 10]
    ])('a stop after a first alarm that never settles is answered in time (%s)', async (_, { alarmEcho = true, ...options }, at) => {
      use(options)
      fake.mqtt.publish.mockImplementation((topic, payload) => {
        fake.receive(payload, alarmEcho || !payload.alarm)
        return payload.alarm ? new Promise(() => {}) : Promise.resolve()
      })
      const siren = create()
      siren.play(SOUND)
      await seconds(at)
      fake.receive({ alarm: false })
      await seconds(3.1)
      expect(fake.siren.state.alarm).toBe(true)
      const { duration, ...rest } = fake.siren.heard.at(-1)
      expect(rest).toEqual({ melody: 6, volume: 'high' })
      expect([63 - at, 64 - at]).toContain(duration)
      await seconds(120)
      expect(siren.isActive()).toBe(false)
      expect(fake.siren.state.alarm).toBe(false)
    })

    it('an early stop with alarms that never settle leaves no timer that ends the next sound', async () => {
      use({ maxSec: 10 })
      const online = fake.mqtt.publish.getMockImplementation()
      let hang = true
      fake.mqtt.publish.mockImplementation((topic, payload) => {
        const sent = online(topic, payload)
        return payload.alarm && hang ? new Promise(() => {}) : sent
      })
      const siren = create()
      siren.play(SOUND)
      await seconds(30)
      hang = false
      await siren.silence()
      await seconds(80)
      siren.play(SOUND)
      await seconds(50)
      expect(siren.isActive()).toBe(true)
    })

    it('an early stop and a late publish of the alarm do not start the settings twice', async () => {
      const online = fake.mqtt.publish.getMockImplementation()
      let slow = true
      fake.mqtt.publish.mockImplementation(async (topic, payload) => {
        await online(topic, payload)
        if (!payload.alarm || !slow) return
        slow = false
        await new Promise((resolve) => setTimeout(resolve, 7000))
      })
      create().play(SOUND)
      await seconds(9)
      fake.receive({ alarm: false })
      await seconds(20)
      const keys = payloads().slice(-4).map((payload) => Object.keys(payload)[0])
      expect(keys).toEqual(['volume', 'melody', 'duration', 'alarm'])
      expect(fake.siren.state.alarm).toBe(true)
    })

    it.each([1.5, 3, 4.5, 6])('a command that did not come back hides no command of another sender %s s later', async (after) => {
      const online = fake.mqtt.publish.getMockImplementation()
      fake.mqtt.publish.mockImplementation(async (topic, payload) => {
        if (payload.alarm) fake.receive(payload, false)
        else await online(topic, payload)
      })
      create().play(SOUND)
      await seconds(3 + after)
      fake.receive({ alarm: true })
      await seconds(4)
      expect(ownAlarms()).toBe(2)
    })

    it('a failed alarm and then one of another sender: the second try has all settings', async () => {
      const online = fake.mqtt.publish.getMockImplementation()
      let failed = false
      fake.mqtt.publish.mockImplementation(async (topic, payload) => {
        if (failed || !payload.alarm) return online(topic, payload)
        failed = true
        throw new Error('no')
      })
      create().play(SOUND)
      await seconds(5)
      FOREIGN[1][1]()
      await seconds(4)
      expect(fake.siren.heard.at(-1)).toEqual(HEARD)
      await seconds(120)
      expect(ownAlarms()).toBe(2)
    })

    it('a new sound whose alarm fails again and again is tried until it is sent, or its time is over', async () => {
      const online = fake.mqtt.publish.getMockImplementation()
      const siren = create()
      siren.play(SOUND)
      await seconds(20)
      let failures = 3
      fake.mqtt.publish.mockImplementation(async (topic, payload) => {
        if (payload.alarm && failures-- > 0) throw new Error('no')
        return online(topic, payload)
      })
      fake.receive({ alarm: false })
      await seconds(20)
      expect(fake.siren.heard.at(-1)).toMatchObject({ melody: 6, volume: 'high' })
      expect(fake.siren.state.alarm).toBe(true)
      failures = Infinity
      fake.receive({ alarm: false })
      await seconds(60)
      expect(siren.isActive()).toBe(false)
      const count = ownAlarms()
      await seconds(600)
      expect(ownAlarms()).toBe(count)
    })

    it('during the settings of the new sound it adds no second one', async () => {
      create().play(SOUND)
      await seconds(20)
      fake.receive({ alarm: false })
      await seconds(1.5)
      fake.receive({ alarm: true, volume: 'low' })
      await seconds(120)
      expect(ownAlarms()).toBe(2)
    })

    it('in the last 3 s, or after the sound, leads to no new sound', async () => {
      create().play(SOUND)
      await seconds(61)
      fake.receive({ alarm: false })
      await seconds(20)
      fake.receive({ alarm: true })
      await seconds(20)
      expect(ownAlarms()).toBe(1)
    })

    it('a setting alone does not start the sound again', async () => {
      create().play(SOUND)
      await seconds(20)
      fake.receive({ volume: 'low' })
      await seconds(120)
      expect(ownAlarms()).toBe(1)
    })

    it.each([0.5, 1.5, 2.9])('silence %s s after it means no new sound', async (at) => {
      const siren = create()
      siren.play(SOUND)
      await seconds(20)
      fake.receive({ alarm: true })
      await seconds(at)
      await siren.silence()
      await seconds(120)
      expect(ownAlarms()).toBe(1)
      expect(fake.siren.log.at(-1)).toBe('stop')
    })

    it.each([
      ['alarm: false', { alarm: false }, {}],
      ['alarm: true', { alarm: true }, {}],
      ['alarm: false, with a siren that never reports', { alarm: false }, { silent: true }],
      ['alarm: false, with slow messages', { alarm: false }, { echoMs: 200 }]
    ])('a sender that answers every sound with %s: few new sounds, and an end', async (_, payload, options) => {
      use(options)
      answerer(payload)
      const siren = create()
      siren.play(SOUND)
      await seconds(140)
      expect(ownAlarms()).toBeGreaterThan(4)
      expect(ownAlarms()).toBeLessThanOrEqual(20)
      expect(siren.isActive()).toBe(false)
      const count = ownAlarms()
      await seconds(600)
      expect(ownAlarms()).toBe(count)
    })

    it('after 3 quick answers it starts again at most once in 10 s', async () => {
      answerer({ alarm: false })
      create().play(SOUND)
      await seconds(140)
      const starts = fake.siren.sent.filter(([, { volume }]) => volume).map(([at]) => at / 1000)
      const gaps = starts.slice(1).map((at, i) => at - starts[i])
      expect(gaps.slice(0, 3).every((gap) => gap < 5)).toBe(true)
      expect(gaps.length).toBeGreaterThan(5)
      // Near the end of the sound, at 63 s, a wait would lose the rest of it
      const early = gaps.slice(3).filter((_, i) => starts[i + 4] < 47)
      expect(early.length).toBeGreaterThan(1)
      early.forEach((gap) => expect(gap).toBeGreaterThanOrEqual(10))
      expect(gaps.length).toBeLessThanOrEqual(12)
    })

    it.each([
      ['20, 35, 50 and 53.5 s', [20, 35, 50, 53.5]],
      ['5, 9, 13, 48 and 52 s', [5, 9, 13, 48, 52]],
      ['20, 35, 50, 53.5 and 57 s', [20, 35, 50, 53.5, 57]]
    ])('stops at %s: the end of the sound is not silent', async (_, stops) => {
      create().play(SOUND)
      let now = 0
      for (const at of stops) {
        await seconds(at - now)
        now = at
        fake.receive({ alarm: false })
      }
      await seconds(3.1)
      expect(fake.siren.state.alarm).toBe(true)
      expect(fake.siren.heard.at(-1).duration).toBe(Math.ceil(63 - now))
    })

    describe('during the wait of 10 s', () => {
      let enabled
      let siren
      beforeEach(async () => {
        enabled = true
        siren = create({ isEnabled: () => enabled })
        siren.play(SOUND)
        await seconds(5)
        for (let i = 0; i < 4; i++) {
          fake.receive({ alarm: false })
          await seconds(3.5)
        }
        expect(ownAlarms()).toBe(4) // the fourth answer waits
      })

      it('it does sound again after it', async () => {
        await seconds(8)
        expect(ownAlarms()).toBe(5)
      })

      it('silence means no new sound, and does not touch the next one', async () => {
        await siren.silence()
        siren.play({ ...SOUND, durationSec: 40 })
        await seconds(120)
        expect(ownAlarms()).toBe(5)
        expect(payloads().filter(({ volume }) => volume)).toHaveLength(5)
      })

      it('a bot that was disabled sends nothing more', async () => {
        const count = payloads().length
        enabled = false
        await seconds(120)
        expect(payloads()).toHaveLength(count)
      })
    })

    it.each([5500, 8000, 20000])('own commands that come back after %s ms lead to no new sound', async (echoMs) => {
      use({ echoMs })
      const siren = create()
      siren.play(SOUND)
      await seconds(140)
      expect(ownAlarms()).toBe(1)
      expect(siren.isActive()).toBe(false)
    })

    it('one that comes while the own commands are very late leads to one new sound', async () => {
      use({ echoMs: 8000 })
      create().play(SOUND)
      await seconds(20)
      fake.receive({ alarm: true })
      await seconds(140)
      expect(ownAlarms()).toBe(2)
    })

    it('own commands that come back late only from the alarm on lead to one new sound at most', async () => {
      const deliverLater = (payload) => setTimeout(() => fake.deliver(SET, payload), 3000)
      const online = fake.mqtt.publish.getMockImplementation()
      let late = false
      fake.mqtt.publish.mockImplementation(async (topic, payload) => {
        late ||= payload.alarm === true
        if (!late) return online(topic, payload)
        fake.receive(payload, false)
        deliverLater(payload)
      })
      create().play(SOUND)
      await seconds(140)
      expect(ownAlarms()).toBeLessThanOrEqual(2)
    })

    it('two senders with this same rule stop to answer each other', async () => {
      const first = create({ name: 'first' })
      // Like a second process: it does not know the messages of the first
      let second
      jest.isolateModules(() => {
        second = require('./siren')({ name: 'second', mqtt: fake.mqtt, commandTopic: SET, stateTopic: STATE, onError })
      })
      second.listen()
      first.play(SOUND)
      await seconds(5)
      second.play({ melody: 8, volume: 'low', durationSec: 60 })
      await seconds(140)
      expect(ownAlarms()).toBeGreaterThan(2)
      expect(ownAlarms()).toBeLessThanOrEqual(40)
      const count = ownAlarms()
      await seconds(600)
      expect(ownAlarms()).toBe(count)
      expect(fake.siren.state.alarm).toBe(false)
    })

    it('many commands do not keep it quiet for longer than about 13 s', async () => {
      create().play(SOUND)
      await seconds(5)
      for (let i = 0; i < 5; i++) {
        fake.receive({ alarm: false })
        await seconds(3.5)
      }
      await seconds(10)
      expect(fake.siren.state.alarm).toBe(true)
    })

    it.each([{ alarm: false }, { alarm: true }])('a sound from before a restart sounds again after %j, for the time that is left', async (foreign) => {
      let saved
      const onSoundUntil = (...args) => { saved = args }
      create({ onSoundUntil }).play(SOUND)
      await seconds(23)
      endProcess()
      const { siren: before } = fake
      use()
      const siren = create({ onSoundUntil })
      siren.resume(...JSON.parse(JSON.stringify(saved)))
      fake.deliver(STATE, { alarm: true, melody: 6 })
      await seconds(5)
      expect(payloads()).toEqual([])
      fake.receive(foreign)
      await seconds(3)
      expect(before.heard).toHaveLength(1)
      expect(fake.siren.heard.at(-1)).toEqual({ ...HEARD, duration: 35 })
      await seconds(120)
      expect(ownAlarms()).toBe(1)
      expect(saved[0]).toBeNull()
      expect(siren.isActive()).toBe(false)
    })

    it.each([
      ['the state from before the restart comes first', (siren) => { siren.deliver(STATE, { alarm: false }) }, 3.1],
      ['its report comes 2 s after the restart', (siren) => { setTimeout(() => siren.deliver(STATE, { alarm: false }), 2000) }, 5.1],
      ['the siren reports nothing', () => {}, 8.1]
    ])('a sound that was stopped while the service was down sounds again: %s', async (_, report, within) => {
      const siren = create()
      siren.resume(Date.now() + 40000, SOUND)
      report(fake)
      await seconds(within)
      expect(ownAlarms()).toBe(1)
      expect(fake.siren.heard.at(-1)).toMatchObject({ melody: 6, volume: 'high' })
      await seconds(120)
      expect(ownAlarms()).toBe(1)
      expect(siren.isActive()).toBe(false)
      expect(fake.siren.state.alarm).toBe(false)
    })

    describe('the clock is 1 hour early after a restart', () => {
      const HOUR_MS = 60 * 60 * 1000
      let saved
      const onSoundUntil = (...args) => { saved = args }
      // The sound has 40 s left
      const restart = async () => {
        create({ onSoundUntil }).play(SOUND)
        await seconds(23)
        endProcess()
        use()
        jest.setSystemTime(Date.now() - HOUR_MS)
        const siren = create({ onSoundUntil })
        siren.resume(...JSON.parse(JSON.stringify(saved)))
        return siren
      }
      const reports = () => fake.deliver(STATE, { alarm: true, melody: 6 })

      it.each([
        ['reports that it sounds', () => reports()],
        ['reports nothing', () => {}]
      ])('the siren %s: the sound ends after its own length', async (_, report) => {
        const siren = await restart()
        report()
        await seconds(59)
        expect(siren.isSounding()).toBe(true)
        await seconds(5)
        expect(siren.isActive()).toBe(false)
        expect(fake.siren.sent.at(-1)[1]).toEqual({ alarm: false })
        expect(saved[0]).toBeNull()
        for (const { duration } of fake.siren.heard) expect(duration).toBeLessThanOrEqual(60)
        await seconds(3600)
        expect(ownAlarms()).toBeLessThanOrEqual(1)
        expect(fake.siren.state.alarm).not.toBe(true)
      })

      it.each([
        [2, 'reports that it sounds', () => reports()],
        [2, 'reports nothing', () => {}],
        [7, 'reports nothing', () => {}],
        [10, 'reports nothing', () => {}]
      ])('the clock is set right %d s later, the siren %s: a stop works as long as it sounds', async (after, _, report) => {
        const siren = await restart()
        report()
        await seconds(after)
        jest.setSystemTime(Date.now() + HOUR_MS)
        await seconds(55 - after)
        expect(siren.isPlaying()).toBe(true)
        await siren.silence()
        expect(payloads().at(-1)).toEqual({ alarm: false })
        expect(siren.isActive()).toBe(false)
      })

      it('the clock is set right 2 s later: a siren that was stopped sounds again', async () => {
        const siren = await restart()
        await seconds(2)
        jest.setSystemTime(Date.now() + HOUR_MS)
        await seconds(6.1)
        expect(ownAlarms()).toBe(1)
        expect(fake.siren.heard.at(-1)).toEqual({ ...HEARD, duration: 55 })
        await seconds(60)
        expect(siren.isActive()).toBe(false)
      })
    })

    it('a siren that never reports and an alarm of somebody else every 6 s: the end moves only once', async () => {
      use({ silent: true })
      const ends = new Set()
      const siren = create({ onSoundUntil: (endAt) => { if (endAt != null) ends.add(endAt) } })
      const startedAt = Date.now()
      siren.play(SOUND)
      let activeSec = 0
      for (; siren.isActive() && activeSec < 600; activeSec++) {
        if (activeSec > 0 && activeSec % 6 === 0) fake.receive({ alarm: true })
        await seconds(1)
      }
      expect(ends.size).toBe(2)
      // 3 s for the settings, 60 s of sound that start again once within that
      // time, and 3 s of tolerance
      expect(activeSec).toBeLessThanOrEqual(126)
      expect(Math.max(...ends)).toBeLessThanOrEqual(startedAt + 123000)
    })

    it('a sound that the siren reports after a restart is left alone', async () => {
      const siren = create()
      siren.resume(Date.now() + 40000, SOUND)
      fake.deliver(STATE, { alarm: true, melody: 6 })
      await seconds(35)
      expect(payloads()).toEqual([])
    })

    it('a foreign sound after a restart with unknown settings keeps no broken sound', () => {
      const onSoundUntil = jest.fn()
      create({ onSoundUntil }).resume(Date.now() + 40000)
      fake.receive({ alarm: true })
      expect(onSoundUntil).not.toHaveBeenCalled()
    })

    it('a stop after a failed first alarm and a second one that never settles is answered', async () => {
      let count = 0
      fake.mqtt.publish.mockImplementation((topic, payload) => {
        if (payload.alarm && ++count === 1) return Promise.reject(new Error('no'))
        fake.receive(payload, !payload.alarm)
        return payload.alarm ? new Promise(() => {}) : Promise.resolve()
      })
      create().play(SOUND)
      await seconds(8.1)
      fake.receive({ alarm: false })
      await seconds(4)
      expect(fake.siren.state.alarm).toBe(true)
    })

    it('silence after a restart means no new sound', async () => {
      const siren = create()
      siren.resume(Date.now() + 40000, SOUND)
      fake.receive({ alarm: false })
      await seconds(1)
      await siren.silence()
      await seconds(120)
      expect(ownAlarms()).toBe(0)
    })

    it('a sound from before a restart without its settings is not started again, and sends no broken settings', async () => {
      const siren = create()
      siren.resume(Date.now() + 40000)
      fake.receive({ alarm: true })
      await seconds(6)
      await fake.deliver(STATE, { alarm: false })
      await seconds(60)
      expect(ownAlarms()).toBe(0)
      expect(payloads().filter((payload) => !('alarm' in payload))).toEqual([])
    })

    it('a new sound of the lower bot gives way to a safety sound', async () => {
      const door = create({ name: 'door' })
      const safety = create({ name: 'safety', priority: 1 })
      door.play({ melody: 8, volume: 'low', durationSec: 60 })
      await seconds(10)
      fake.receive({ alarm: false })
      await seconds(1)
      safety.play(SOUND)
      await seconds(3)
      expect(fake.siren.heard.at(-1)).toEqual(HEARD)
      await seconds(120)
      expect(fake.siren.heard).toHaveLength(2)
    })
  })

  describe('silence', () => {
    it.each([0, 0.5, 1.5, 2.9])('during the settings (after %s s) means no sound and no command', async (at) => {
      const siren = create()
      siren.play(SOUND)
      await seconds(at)
      await siren.silence()
      await seconds(120)
      expect(payloads().filter((payload) => 'alarm' in payload)).toEqual([])
      expect(siren.isActive()).toBe(false)
    })

    it('is not sent again when somebody else started a sound', async () => {
      const siren = create()
      siren.play(SOUND)
      await seconds(20)
      await siren.silence()
      await seconds(2)
      fake.haSwitch(true)
      await seconds(6)
      expect(fake.siren.state.alarm).toBe(true)
    })

    it('is sent once more when the publish failed', async () => {
      const siren = create()
      siren.play(SOUND)
      await seconds(20)
      fake.mqtt.publish.mockRejectedValueOnce(new Error('no'))
      await siren.silence()
      await seconds(6)
      expect(fake.siren.log).toEqual([HEARD, 'stop'])
    })

    it('is sent once more when the siren still sounds', async () => {
      use({ dropStops: 1 })
      const siren = create()
      siren.play(SOUND)
      await seconds(20)
      await siren.silence()
      await seconds(6)
      expect(fake.siren.log).toEqual([HEARD, 'stop'])
      await seconds(60)
      expect(payloads()).toHaveLength(6)
    })

    it('during the settings of a second sound stops the first', async () => {
      const siren = create()
      siren.play(SOUND)
      await seconds(20)
      siren.play(SOUND)
      await seconds(1)
      await siren.silence()
      await seconds(120)
      expect(fake.siren.log).toEqual([HEARD, 'stop'])
    })

    it('during the settings of a repeat after an early stop means no new sound', async () => {
      use({ maxSec: 10 })
      const siren = create()
      siren.play(SOUND)
      await seconds(14.5)
      await siren.silence()
      await seconds(120)
      expect(fake.siren.heard).toHaveLength(1)
    })
  })

  describe('two bots on one siren', () => {
    const LOW = { melody: 8, volume: 'low', durationSec: 10 }
    const LOW_HEARD = { melody: 8, volume: 'low', duration: 10 }
    let safety
    let door
    beforeEach(() => {
      safety = create({ name: 'safety', priority: 1 })
      door = create({ name: 'door' })
    })

    it('a safety sound is not touched by the other bot, which sounds after it', async () => {
      safety.play(SOUND)
      await seconds(1)
      door.play(LOW)
      await seconds(61)
      expect(payloads()).toEqual(SEQUENCE)
      await seconds(20)
      expect(fake.siren.log).toEqual([HEARD, LOW_HEARD])
    })

    it('a safety sound does not wait for the other bot', async () => {
      door.play(LOW)
      await seconds(1.5)
      safety.play(SOUND)
      await seconds(5)
      expect(fake.siren.heard).toEqual([HEARD])
      await seconds(80)
      expect(fake.siren.heard).toEqual([HEARD, LOW_HEARD])
    })

    it('silence of the other bot never stops a safety sound', async () => {
      door.play({ ...LOW, durationSec: 60 })
      await seconds(10)
      safety.play(SOUND)
      await seconds(10)
      await door.silence(true)
      await seconds(40)
      expect(fake.siren.log.at(-1)).toEqual(HEARD)
      expect(fake.siren.log).toHaveLength(2)
    })

    it('tells the other bot that its sound was replaced', async () => {
      const onReplaced = jest.fn()
      door.play({ ...LOW, durationSec: 60 }, { onReplaced })
      await seconds(10)
      expect(onReplaced).not.toHaveBeenCalled()
      safety.play(SOUND)
      expect(onReplaced).toHaveBeenCalledTimes(1)
    })

    it('after a restart the other bot does not replace or stop a safety sound that still plays', async () => {
      let soundUntil = null
      safety = create({ name: 'safety', priority: 1, onSoundUntil: (endAt) => { soundUntil = endAt } })
      safety.play(SOUND)
      await seconds(12)
      expect(soundUntil).toBe(Date.now() + 51000)

      door = create({ name: 'door' })
      door.play(LOW) // its bot is ready first
      await seconds(1)
      safety = create({ name: 'safety', priority: 1 })
      safety.resume(soundUntil)
      await door.silence(true)
      door.play(LOW)
      await seconds(49)
      expect(fake.siren.log).toEqual([HEARD])
      await seconds(20)
      expect(fake.siren.log).toEqual([HEARD, LOW_HEARD])
    })

    it('a stopped sound is not kept for a restart', async () => {
      const onSoundUntil = jest.fn()
      safety = create({ name: 'safety', priority: 1, onSoundUntil })
      safety.play(SOUND)
      await seconds(12)
      await safety.silence()
      expect(onSoundUntil).toHaveBeenLastCalledWith(null)
      safety.resume(null)
      safety.resume(Date.now() - 1)
      expect(safety.isActive()).toBe(false)
    })

    it('a sound that ended during a restart is stopped once', async () => {
      const onSoundUntil = jest.fn()
      use({ neverStops: true })
      fake.receive({ alarm: true })
      safety = create({ name: 'safety', priority: 1, onSoundUntil })
      safety.resume(Date.now() - 1000)
      await seconds(10)
      expect(fake.siren.log.at(-1)).toBe('stop')
      expect(onSoundUntil).toHaveBeenLastCalledWith(null)
      expect(safety.isActive()).toBe(false)
    })

    it('silence drops a sound that waits for a safety sound', async () => {
      safety.play(SOUND)
      door.play(LOW)
      await seconds(5)
      await door.silence()
      await seconds(120)
      expect(fake.siren.log).toEqual([HEARD])
    })
  })

  describe('in the bots', () => {
    const startSafety = async (persistedCache = { muteUntil: null, soundUntil: null }, isEnabled, moreAlerts = []) => {
      await safetySiren('safetySiren', {
        siren: { stateTopic: STATE, commandTopic: SET },
        alerts: [{
          name: 'tank_overheat', topic: TANK, above: 85, confirmMs: 20000, maxAgeMs: 60000, dayOnly: true, melody: 6, volume: 'high', durationSec: 60, times: 3, pauseSec: 60
        }, ...moreAlerts],
        stopButtonTopics: [WALL],
        stopTopic: HA_STOP,
        test: { topic: TEST, melody: 6, volume: 'high', durationSec: 30 },
        mute: { commandTopic: MUTE_SET, statusTopic: 'mute/status', maxMs: 7200000 },
        httpPost: jest.fn()
      }).start({ mqtt: fake.mqtt, persistedCache, isEnabled })
    }
    const pressWall = async () => {
      await fake.deliver(WALL, { state: false })
      await fake.deliver(WALL, { state: true })
    }
    const tank = async (state, count) => {
      for (let i = 0; i < count; i++) {
        await fake.deliver(TANK, { state })
        await seconds(1)
      }
    }

    it('an alert sends one key per message', async () => {
      await startSafety()
      await tank(90, 30)
      expect(payloads()).toEqual(SEQUENCE)
    })

    it('the test button sends one key per message', async () => {
      await startSafety()
      await fake.deliver(TEST, {})
      await seconds(5)
      expect(payloads()).toEqual([{ volume: 'high' }, { melody: 6 }, { duration: 30 }, { alarm: true }])
    })

    it('the test button does not cut an alert short', async () => {
      await startSafety()
      await tank(90, 30)
      await fake.deliver(TEST, {})
      await tank(90, 40)
      expect(payloads()).toEqual(SEQUENCE)
    })

    it.each([
      ['the stop button', () => fake.deliver(HA_STOP, {})],
      ['the mute', () => fake.deliver(MUTE_SET, { state: true })]
    ])('%s during the settings means no sound', async (_, act) => {
      await startSafety()
      await tank(90, 21)
      expect(payloads()).toEqual(SEQUENCE.slice(0, 2))
      await act()
      await tank(90, 60)
      expect(fake.siren.heard).toEqual([])
    })

    it('a light press before the first sound does not stop the alert', async () => {
      await startSafety()
      await tank(90, 21)
      expect(payloads()).toEqual(SEQUENCE.slice(0, 2))
      await pressWall()
      await tank(90, 600)
      expect(fake.siren.heard).toEqual([HEARD, HEARD, HEARD])
    })

    it('a light press before the siren sounds does not cancel the second try', async () => {
      use({ dropAlarms: 1 })
      await startSafety()
      await tank(90, 25)
      expect(alarms()).toHaveLength(1)
      await pressWall()
      await tank(90, 600)
      expect(fake.siren.heard).toEqual([HEARD, HEARD, HEARD])
    })

    it('a value that falls during the settings means no sound, until it is high again', async () => {
      await startSafety()
      await tank(90, 21)
      await tank(80, 10)
      expect(alarms()).toEqual([])
      await tank(90, 600)
      expect(fake.siren.heard).toEqual([HEARD, HEARD, HEARD])
    })

    it('a wall button during the settings of a repeat stops the alert', async () => {
      await startSafety()
      await tank(90, 30)
      while (payloads().length < 5) await tank(90, 1)
      await pressWall()
      await tank(90, 600)
      expect(fake.siren.heard).toEqual([HEARD])
    })

    it('alarms that could not be sent do not use up the sounds of the alert', async () => {
      await startSafety()
      const online = fake.mqtt.publish.getMockImplementation()
      const error = jest.spyOn(console, 'error').mockImplementation(() => {})
      fake.mqtt.publish.mockRejectedValue(new Error('no'))
      await tank(90, 600)
      fake.mqtt.publish.mockImplementation(online)
      await tank(90, 15)
      expect(fake.siren.heard).toHaveLength(1)
      await tank(90, 600)
      error.mockRestore()
      // The broker came back between the settings and the alarm: all settings
      // went with the second alarm, so the first sound has its whole time
      expect(fake.siren.heard).toEqual([HEARD, HEARD, HEARD])
    })

    it('an alert confirmed in the last second of the day waits for the morning', async () => {
      jest.setSystemTime(Date.parse('2026-10-21T19:59:38.500Z')) // 22:59:38 in Sofia
      await startSafety()
      await tank(90, 120)
      expect(payloads().length).toBeGreaterThan(0)
      expect(alarms()).toEqual([])
      jest.setSystemTime(Date.parse('2026-10-22T03:59:58Z')) // 06:59:58
      await tank(90, 600)
      expect(fake.siren.heard).toEqual([HEARD, HEARD, HEARD])
    })

    it.each([
      ['the stop button', () => fake.deliver(HA_STOP, {})],
      ['a wall button', pressWall]
    ])('%s stops a sound from before a restart', async (_, act) => {
      const persistedCache = { muteUntil: null, soundUntil: null }
      await startSafety(persistedCache)
      await tank(90, 30)
      const { siren } = fake
      use()
      fake.receive({ alarm: true })
      await startSafety(persistedCache)
      expect(siren.heard).toHaveLength(1)
      await act()
      expect(payloads().at(-1)).toEqual({ alarm: false })
    })

    it('a restart in a safety sound with the door open: the door alarm waits', async () => {
      const door = { doorState: true, doorOpenTime: Date.now() - 200000, pendingAlarms: [{ stepIndex: 0, scheduledTime: Date.now() - 140000, triggered: false }] }
      fake.receive({ melody: 6 })
      fake.receive({ duration: 60 })
      fake.receive({ alarm: true })
      await doorAlarm('frontDoorAlarm', {
        doorSensor: { statusTopic: DOOR },
        alarmDevice: { stateTopic: STATE, commandTopic: SET },
        escalationSteps: [{ delayMs: 60000, durationSec: 10, volume: 'low' }],
        melody: 8
      }).start({ mqtt: fake.mqtt, persistedCache: door })
      await startSafety({ muteUntil: null, soundUntil: Date.now() + 48000 })
      await fake.deliver(DOOR, { state: true })
      await seconds(47)
      expect(fake.siren.heard).toHaveLength(1)
      await seconds(20)
      expect(fake.siren.heard.at(-1)).toEqual({ melody: 8, volume: 'low', duration: 10 })
    })

    it('a mute during the settings does not use up a sound of the alert', async () => {
      await startSafety()
      await tank(90, 21)
      await fake.deliver(MUTE_SET, { state: true })
      await tank(90, 2)
      await fake.deliver(MUTE_SET, { state: false })
      await tank(90, 600)
      expect(fake.siren.heard).toEqual([HEARD, HEARD, HEARD])
    })

    it('stopping a test at night does not stop an alert that waits for the day', async () => {
      jest.setSystemTime(Date.parse('2026-10-21T19:59:00Z')) // 22:59 in Sofia
      await startSafety()
      await fake.deliver(WALL, { state: false })
      await tank(90, 200)
      expect(fake.siren.heard).toEqual([HEARD])
      await fake.deliver(TEST, {})
      await seconds(5)
      await fake.deliver(WALL, { state: true })
      jest.setSystemTime(Date.parse('2026-10-22T04:00:00Z')) // 07:00
      await tank(90, 30)
      expect(fake.siren.heard.filter(({ duration }) => duration === 60)).toHaveLength(2)
    })

    it('an alert that clears during the settings means no sound', async () => {
      use({ silent: true })
      await startSafety()
      // The last reading comes at 29 s. The mute ends at 88 s, so the settings
      // start, and at 90 s the alert clears because its reading is too old.
      await fake.deliver(MUTE_SET, { state: true })
      await tank(90, 30)
      await seconds(58)
      await fake.deliver(MUTE_SET, { state: false })
      await seconds(60)
      expect(payloads().length).toBeGreaterThan(0)
      expect(fake.siren.heard).toEqual([])
    })

    describe('a command of another sender during an alert sound', () => {
      const foreign = [
        ['a sound', () => ['volume', 'melody', 'alarm'].forEach((key) => fake.receive({ [key]: { volume: 'low', melody: 1, alarm: true }[key] }))],
        ['alarm: false', () => fake.receive({ alarm: false })],
        ['the switch in Home Assistant', () => fake.haSwitch(false)]
      ]
      const alerts = () => fake.siren.heard.filter(({ melody }) => melody === 6)

      it.each(foreign)('%s: the alert sounds again once, and its repeats stay the same', async (_, act) => {
        await startSafety()
        await tank(90, 40)
        act()
        await tank(90, 4)
        expect(alerts()).toEqual([HEARD, { ...HEARD, duration: expect.any(Number) }])
        await tank(90, 600)
        expect(alerts()).toHaveLength(4)
      })

      it('after the last repeat it sounds again too', async () => {
        await startSafety()
        while (alerts().length < 3) await tank(90, 1)
        await tank(90, 10)
        fake.receive({ alarm: false })
        await tank(90, 600)
        expect(alerts()).toHaveLength(4)
      })

      it.each([
        ['the stop button', () => fake.deliver(HA_STOP, {})],
        ['a wall button', pressWall],
        ['the mute', () => fake.deliver(MUTE_SET, { state: true })]
      ])('%s right after it: no new sound', async (_, act) => {
        await startSafety()
        await tank(90, 40)
        fake.receive({ alarm: true })
        await tank(90, 1)
        await act()
        await tank(90, 600)
        expect(alerts()).toHaveLength(2) // the own one and the foreign one
        expect(fake.siren.log.at(-1)).toBe('stop')
      })

      it.each([-2, 0.5, 1.5, 2.5])('the first alarm was lost, and another sound started %s s after its first setting: a light press does not cancel it', async (at) => {
        use({ latencyMs: 3000 })
        const online = fake.mqtt.publish.getMockImplementation()
        let lost = false
        fake.mqtt.publish.mockImplementation(async (topic, payload) => {
          if (lost || payload.alarm !== true) return online(topic, payload)
          lost = true
          fake.deliver(SET, payload)
        })
        await startSafety()
        await fake.deliver(WALL, { state: false })
        const foreign = () => {
          for (const payload of [{ melody: 1 }, { duration: 60 }, { alarm: true }]) fake.receive(payload)
        }
        setTimeout(foreign, (20 + at) * 1000)
        await tank(90, 20)
        // Presses until the second own alarm goes out, 8 s after the first setting
        for (let i = 0; i < 7; i++) {
          await tank(90, 1)
          await pressWall()
        }
        await tank(90, 600)
        expect(fake.siren.heard.filter((heard) => heard.melody === 6 && heard.volume === 'high').length).toBeGreaterThanOrEqual(3)
      })

      it.each([300, 1500, 3000])('the first alarm was lost: a light press does not cancel the new sound before it is heard (reports after %s ms)', async (latencyMs) => {
        use({ dropAlarms: 1, latencyMs })
        await startSafety()
        await fake.deliver(WALL, { state: false })
        await tank(90, 24)
        expect(payloads().at(-1)).toEqual({ alarm: true })
        for (const payload of [{ volume: 'low' }, { melody: 1 }, { duration: 60 }, { alarm: true }]) fake.receive(payload)
        // Presses until the siren can have answered the new alarm
        for (let i = 0; i < 6; i++) {
          await tank(90, 1)
          await pressWall()
        }
        await tank(90, 10)
        expect(alerts().length).toBeGreaterThan(0)
        expect(fake.siren.state.alarm).toBe(true)
        await tank(90, 600)
        expect(alerts().length).toBeGreaterThanOrEqual(3)
      })

      it.each([
        ['alarm: false', () => fake.receive({ alarm: false })],
        ['the switch in Home Assistant', () => fake.haSwitch(false)]
      ])('%s after a restart of the service: the alert sounds again for the time that is left', async (_, act) => {
        const persistedCache = { muteUntil: null, soundUntil: null, sound: null }
        await startSafety(persistedCache)
        await tank(90, 43)
        endProcess()
        const saved = JSON.parse(JSON.stringify(persistedCache))
        use()
        await startSafety(saved)
        act()
        await tank(90, 4)
        expect(alerts()).toEqual([{ ...HEARD, duration: expect.any(Number) }])
        expect(alerts()[0].duration).toBeGreaterThan(35)
        await fake.deliver(HA_STOP, {})
        expect(fake.siren.state.alarm).toBe(false)
        expect(saved.soundUntil).toBeNull()
      })

      it.each([[true, 0.5], [true, 1], [true, 2.5], [false, 1]])('a sender that answers each sound with alarm: %s after %s s: a wall button still stops the alert', async (alarm, after) => {
        use({ latencyMs: 3000 })
        fake.mqtt.subscribe(SET, (payload) => {
          if (payload.alarm === true && !payload.foreign) setTimeout(() => fake.receive({ alarm, foreign: true }), after * 1000)
        })
        await startSafety()
        await fake.deliver(WALL, { state: false })
        await tank(90, 40)
        await pressWall()
        const count = () => fake.mqtt.publish.mock.calls.filter(([, payload]) => payload.alarm === true).length
        const before = count()
        expect(before).toBeGreaterThan(2)
        await tank(90, 300)
        expect(count()).toBe(before)
      })

      it('the alert clears right after it: no new sound', async () => {
        await startSafety()
        await tank(90, 30)
        await tank(80, 19)
        fake.receive({ alarm: false })
        await tank(80, 600)
        expect(alerts()).toHaveLength(1)
      })
    })

    describe('a command of another sender during a door step', () => {
      const startDoor = async () => {
        await doorAlarm('frontDoorAlarm', {
          doorSensor: { statusTopic: DOOR },
          alarmDevice: { stateTopic: STATE, commandTopic: SET },
          escalationSteps: [{ delayMs: 60000, durationSec: 20, volume: 'medium' }, { delayMs: 120000, durationSec: 60, volume: 'high' }],
          melody: 8
        }).start({ mqtt: fake.mqtt, persistedCache: { doorState: false, doorOpenTime: null, pendingAlarms: [] } })
        await fake.deliver(DOOR, { state: true })
        await seconds(70)
      }
      const FIRST = { volume: 'medium', melody: 8, duration: 20 }

      it.each([
        ['a sound', () => { fake.receive({ melody: 1 }); fake.receive({ alarm: true }) }],
        ['alarm: false', () => fake.receive({ alarm: false })],
        ['the switch in Home Assistant', () => fake.haSwitch(false)]
      ])('%s: the step sounds again once, and the next step is on time', async (_, act) => {
        await startDoor()
        act()
        await seconds(49)
        expect(fake.siren.heard.filter(({ melody }) => melody === 8)).toEqual([FIRST, { ...FIRST, duration: 13 }])
        await seconds(120)
        expect(fake.siren.heard.at(-1)).toEqual({ volume: 'high', melody: 8, duration: 60 })
        expect(fake.siren.heard.filter(({ melody }) => melody === 8)).toHaveLength(3)
      })

      it('its own commands lead to no new sound', async () => {
        await startDoor()
        await seconds(120)
        expect(fake.siren.heard).toHaveLength(2)
      })

      it('the door closes right after it: no new sound', async () => {
        await startDoor()
        fake.receive({ alarm: false })
        await seconds(1)
        await fake.deliver(DOOR, { state: false })
        await seconds(200)
        expect(fake.siren.heard).toEqual([FIRST])
      })
    })

    describe('two alerts at the same time', () => {
      const LEAK_ALERT = {
        name: 'leak', topic: LEAK, above: 1, confirmMs: 20000, maxAgeMs: 60000, melody: 11, volume: 'medium', durationSec: 30, times: 1
      }
      const LEAK_HEARD = { melody: 11, volume: 'medium', duration: 30 }
      const start = (cache) => startSafety(cache, undefined, [LEAK_ALERT])
      // One reading a second of each alert; null: no reading
      const readings = async (tankValue, leakValue, count) => {
        for (let i = 0; i < count; i++) {
          if (tankValue != null) await fake.deliver(TANK, { state: tankValue })
          if (leakValue != null) await fake.deliver(LEAK, { state: leakValue })
          await seconds(1)
        }
      }

      it('one that falls below its limit before it sounds does not stop the other', async () => {
        await start()
        await readings(90, null, 15)
        // The leak is confirmed at 35 s, while the tank sounds, and falls 1 s later
        await readings(90, 2, 21)
        expect(fake.siren.log).toEqual([HEARD])
        await readings(90, 0, 40)
        expect(fake.siren.log).toEqual([HEARD])
        expect(payloads()).toEqual(SEQUENCE)
        await readings(90, 0, 600)
        expect(fake.siren.log).toEqual([HEARD, HEARD, HEARD])
      })

      it('one that is due while the other sounds comes after it, and no sound is lost', async () => {
        await start()
        await readings(90, null, 15)
        await readings(90, 2, 600)
        expect(fake.siren.log).toEqual([HEARD, LEAK_HEARD, HEARD, HEARD])
        // The first sound had its whole time
        expect(alarms()[1] - alarms()[0]).toBeGreaterThanOrEqual(60)
      })

      it('one that is due during the settings of the other comes after it, and no sound is lost', async () => {
        await start()
        await readings(null, 2, 2)
        await readings(90, 2, 20)
        // The leak sends its settings, and the tank is confirmed
        expect(alarms()).toEqual([])
        await readings(90, 2, 600)
        expect(fake.siren.log).toEqual([LEAK_HEARD, HEARD, HEARD, HEARD])
      })

      it('one waits for a sound that somebody turned off, because that one sounds again', async () => {
        await start()
        await readings(90, null, 25)
        fake.haSwitch(false)
        await readings(90, 2, 80)
        expect(fake.siren.log).toEqual([HEARD, 'stop', { ...HEARD, duration: 58 }, LEAK_HEARD])
      })

      it('one waits for a sound from before a restart', async () => {
        fake.receive({ melody: 6 })
        fake.receive({ volume: 'high' })
        fake.receive({ duration: 60 })
        fake.receive({ alarm: true })
        await start({ muteUntil: null, soundUntil: Date.now() + 60000 })
        await readings(null, 2, 58)
        expect(fake.siren.log).toEqual([HEARD])
        await readings(null, 2, 20)
        expect(fake.siren.log).toEqual([HEARD, LEAK_HEARD])
      })

      it('one does not wait for a sound from before a restart that somebody turned off', async () => {
        const persistedCache = { muteUntil: null, soundUntil: Date.now() + 60000 }
        await start(persistedCache)
        fake.haSwitch(false)
        expect(persistedCache.soundUntil).toBeNull()
        await readings(null, 2, 30)
        expect(fake.siren.log).toEqual([LEAK_HEARD])
      })

      it('a wall button also stops one that was heard and now waits for the other', async () => {
        await start()
        await readings(90, null, 120)
        // The leak sounds in the pause of the tank, until after the tank is due again
        await readings(90, 2, 27)
        expect(fake.siren.log).toEqual([HEARD, LEAK_HEARD])
        await pressWall()
        await readings(90, 2, 600)
        expect(fake.siren.log).toEqual([HEARD, LEAK_HEARD, 'stop'])
      })

      it('one replaces the test sound at once', async () => {
        await start()
        await readings(null, 2, 15)
        await fake.deliver(TEST, {})
        await readings(null, 2, 12)
        expect(fake.siren.log).toEqual([{ ...HEARD, duration: 30 }, LEAK_HEARD])
        await seconds(60) // until the sound is over
      })
    })

    it('an open door sends one key per message, and closing it during the settings means no sound', async () => {
      await doorAlarm('frontDoorAlarm', {
        doorSensor: { statusTopic: DOOR },
        alarmDevice: { stateTopic: STATE, commandTopic: SET },
        escalationSteps: [{ delayMs: 60000, durationSec: 10, volume: 'low' }, { delayMs: 120000, durationSec: 20, volume: 'medium' }],
        melody: 8
      }).start({ mqtt: fake.mqtt, persistedCache: { doorState: false, doorOpenTime: null, pendingAlarms: [] } })
      await fake.deliver(DOOR, { state: true })
      await seconds(70)
      expect(payloads()).toEqual([{ volume: 'low' }, { melody: 8 }, { duration: 10 }, { alarm: true }])
      await seconds(51)
      await fake.deliver(DOOR, { state: false })
      await seconds(120)
      expect(fake.siren.log).toEqual([{ volume: 'low', melody: 8, duration: 10 }])
    })
  })
})
