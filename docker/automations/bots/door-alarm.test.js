const { afterEach, beforeEach, describe, expect, it, jest } = require('@jest/globals')
const fakeSiren = require('../__fixtures__/fake-siren')
const doorAlarm = require('./door-alarm')

describe('door-alarm bot', () => {
  let bot
  let mockMqtt
  let siren
  let persistedCache

  const defaultConfig = {
    doorSensor: {
      statusTopic: 'homy/features/open/front_main_door_open/status'
    },
    alarmDevice: {
      stateTopic: 'z2m/house1/floor1-alarm',
      commandTopic: 'z2m/house1/floor1-alarm/set',
      settingGapMs: 0,
      settingMaxMs: 0
    },
    escalationSteps: [
      { delayMs: 60000, durationSec: 10, volume: 'low' },
      { delayMs: 120000, durationSec: 20, volume: 'medium' },
      { delayMs: 180000, durationSec: 60, volume: 'high' }
    ],
    melody: 10
  }

  beforeEach(() => {
    jest.useFakeTimers()
    const fake = fakeSiren(jest)
    siren = fake.siren
    mockMqtt = {
      ...fake.mqtt,
      _triggerMessage: (topic, message) => fake.deliver(topic, message)
    }

    bot = doorAlarm('testDoorAlarm', defaultConfig)
    persistedCache = {
      doorState: null,
      doorOpenTime: null,
      pendingAlarms: []
    }
  })

  afterEach(() => {
    jest.clearAllTimers()
    jest.clearAllMocks()
    jest.useRealTimers()
  })

  describe('configuration validation', () => {
    it('should throw error if doorSensor.statusTopic is missing', () => {
      expect(() => {
        doorAlarm('test', { ...defaultConfig, doorSensor: {} })
      }).toThrow('doorSensor.statusTopic is required')
    })

    it('should throw error if alarmDevice.commandTopic is missing', () => {
      expect(() => {
        doorAlarm('test', { ...defaultConfig, alarmDevice: {} })
      }).toThrow('alarmDevice.commandTopic is required')
    })

    it('should throw error if escalationSteps is missing', () => {
      expect(() => {
        doorAlarm('test', { ...defaultConfig, escalationSteps: undefined })
      }).toThrow('escalationSteps must be a non-empty array')
    })

    it('should throw error if escalationSteps is empty array', () => {
      expect(() => {
        doorAlarm('test', { ...defaultConfig, escalationSteps: [] })
      }).toThrow('escalationSteps must be a non-empty array')
    })

    it('should throw error if escalationSteps is not an array', () => {
      expect(() => {
        doorAlarm('test', { ...defaultConfig, escalationSteps: 'invalid' })
      }).toThrow('escalationSteps must be a non-empty array')
    })

    it('should throw error if step.delayMs is invalid', () => {
      expect(() => {
        doorAlarm('test', {
          ...defaultConfig,
          escalationSteps: [{ delayMs: 'invalid', durationSec: 10, volume: 'low' }]
        })
      }).toThrow('delayMs must be a positive number')
    })

    it('should throw error if step.durationSec is invalid', () => {
      expect(() => {
        doorAlarm('test', {
          ...defaultConfig,
          escalationSteps: [{ delayMs: 60000, durationSec: 'invalid', volume: 'low' }]
        })
      }).toThrow('durationSec must be a positive number')
    })

    it('should throw error if step.volume is invalid', () => {
      expect(() => {
        doorAlarm('test', {
          ...defaultConfig,
          escalationSteps: [{ delayMs: 60000, durationSec: 10, volume: 'super-loud' }]
        })
      }).toThrow("volume must be 'low', 'medium', or 'high'")
    })
  })

  describe('initialization', () => {
    it('should subscribe to door sensor topic', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      expect(mockMqtt.subscribe).toHaveBeenCalledWith(
        'homy/features/open/front_main_door_open/status',
        expect.any(Function)
      )
    })

    it('should initialize persistent cache structure', () => {
      expect(bot.persistedCache.default).toEqual({
        doorState: null,
        doorOpenTime: null,
        pendingAlarms: []
      })
    })
  })

  describe('payload validation', () => {
    it('should handle null payload gracefully', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', null)
      await jest.advanceTimersByTimeAsync(180000)

      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should handle undefined payload gracefully', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', undefined)
      await jest.advanceTimersByTimeAsync(180000)

      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should handle missing state property', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', {})
      await jest.advanceTimersByTimeAsync(180000)

      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should handle non-boolean state value (string)', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: 'true' })
      await jest.advanceTimersByTimeAsync(180000)

      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should handle non-boolean state value (number)', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: 1 })
      await jest.advanceTimersByTimeAsync(180000)

      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })
  })

  describe('duplicate message handling', () => {
    it('should ignore duplicate door open messages', async () => {
      const verboseConfig = { ...defaultConfig, verbose: true }
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation()

      bot = doorAlarm('testDoorAlarm', verboseConfig)
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('[testDoorAlarm]'),
        expect.stringContaining('duplicate door open message')
      )

      await jest.advanceTimersByTimeAsync(60000)

      // Should only trigger alarm once despite multiple open messages
      expect(siren.log).toHaveLength(1)

      consoleSpy.mockRestore()
    })

    it('should ignore duplicate door closed messages', async () => {
      const verboseConfig = { ...defaultConfig, verbose: true }
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation()

      bot = doorAlarm('testDoorAlarm', verboseConfig)
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('[testDoorAlarm]'),
        expect.stringContaining('duplicate door closed message')
      )

      consoleSpy.mockRestore()
    })

    it('should not schedule duplicate timers for duplicate messages', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Send multiple open messages
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      await jest.advanceTimersByTimeAsync(180000)

      // Should only trigger 3 alarms (one set), not 9 (three sets)
      expect(siren.log).toHaveLength(3)
    })
  })

  describe('MQTT publish error handling', () => {
    it('should handle MQTT publish failures gracefully', async () => {
      const verboseConfig = { ...defaultConfig, verbose: true }
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation()

      mockMqtt.publish = jest.fn().mockRejectedValue(new Error('MQTT broker offline'))

      bot = doorAlarm('testDoorAlarm', verboseConfig)
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(60000)

      // Wait for promise rejection to be handled
      await Promise.resolve()

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('[testDoorAlarm]'),
        expect.stringContaining('failed to publish alarm'),
        expect.stringContaining('MQTT broker offline')
      )

      consoleSpy.mockRestore()
    })

    it('should continue escalation even if one alarm publish fails', async () => {
      // The four messages of the first step fail
      for (let i = 0; i < 4; i++) mockMqtt.publish.mockRejectedValueOnce(new Error('First alarm failed'))

      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(180000)

      // The first step sounds from its second `alarm: true`, the others as usual
      expect(siren.log.filter((entry) => entry !== 'stop')).toHaveLength(3)
    })
  })

  describe('door open detection', () => {
    it('should not trigger alarm immediately when door opens', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should trigger first alarm after 1 minute with low volume for 10 seconds', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(60000)

      expect(siren.log.at(-1)).toEqual({
          volume: 'low',
          duration: 10,
          melody: 10
        }
      )
    })

    it('should trigger second alarm after 2 minutes with medium volume for 20 seconds', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(120000)

      expect(siren.log).toHaveLength(2)
      expect(siren.log[1]).toEqual({
          volume: 'medium',
          duration: 20,
          melody: 10
        }
      )
    })

    it('should trigger third alarm after 3 minutes with high volume for 60 seconds', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(180000)

      expect(siren.log).toHaveLength(3)
      expect(siren.log[2]).toEqual({
          volume: 'high',
          duration: 60,
          melody: 10
        }
      )
    })

    it('should not trigger more alarms after final escalation step', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(240000) // 4 minutes

      expect(siren.log).toHaveLength(3)
    })

    it('should persist door state when door opens', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      expect(persistedCache.doorState).toBe(true)
      expect(persistedCache.doorOpenTime).toBeGreaterThan(0)
      expect(persistedCache.pendingAlarms).toHaveLength(3)
    })
  })

  describe('door close handling', () => {
    it('should cancel all timers when door closes', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(30000) // 30 seconds

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })

      // Wait for async cancelAlarms to complete
      await Promise.resolve()

      await jest.advanceTimersByTimeAsync(180000) // Fast forward past all timers

      // No step fired, and the bot did not sound the siren, so nothing is
      // sent: not even alarm OFF (#1770)
      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should cancel timers even after first alarm has triggered', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(90000) // 1.5 minutes - after first alarm

      expect(siren.log).toHaveLength(1)
      mockMqtt.publish.mockClear()
      siren.log.length = 0

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })

      // Wait for async cancelAlarms to complete
      await Promise.resolve()

      await jest.advanceTimersByTimeAsync(180000) // Fast forward

      // The first sound (10 s) ended at 70 s, so the close at 90 s sends no
      // alarm OFF: the siren may be sounding a safety alert by then (#1770)
      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should stop its own sound when the door closes while it still plays', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(65000) // the first sound (10 s) started at 60 s
      mockMqtt.publish.mockClear()
      siren.log.length = 0

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await Promise.resolve()

      expect(siren.log).toEqual(['stop'])
    })

    it('should stop its own sound after a restart when the door closes while it still plays', async () => {
      const doorOpenTime = Date.now() - 190000
      persistedCache.doorState = true
      persistedCache.doorOpenTime = doorOpenTime
      persistedCache.pendingAlarms = [
        { stepIndex: 0, scheduledTime: doorOpenTime + 60000, triggered: true },
        { stepIndex: 1, scheduledTime: doorOpenTime + 120000, triggered: true },
        // the last step (60 s) started 10 s ago, so it still plays
        { stepIndex: 2, scheduledTime: doorOpenTime + 180000, triggered: true }
      ]

      await bot.start({ mqtt: mockMqtt, persistedCache })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await Promise.resolve()

      expect(mockMqtt.publish.mock.calls).toEqual([['z2m/house1/floor1-alarm/set', { alarm: false }]])
    })

    it('should restart escalation if door opens again after closing', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      // First open/close cycle
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(30000)
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })

      // Wait for async cancelAlarms to complete
      await Promise.resolve()

      mockMqtt.publish.mockClear()
      siren.log.length = 0

      // Second open
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(60000)

      // Should trigger first alarm again (not second)
      expect(siren.log).toHaveLength(1)
      expect(siren.log.at(-1)).toEqual(expect.objectContaining({
          volume: 'low',
          duration: 10
        })
      )
    })

    it('should clear persisted state when door closes', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })

      // Wait for async cancelAlarms to complete
      await Promise.resolve()

      expect(persistedCache.doorState).toBe(false)
      expect(persistedCache.doorOpenTime).toBeNull()
      expect(persistedCache.pendingAlarms).toHaveLength(0)
    })

    it('should stop currently sounding alarm when door closes', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Open door and let first alarm trigger
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(60000)

      // First alarm should have triggered
      expect(siren.log.at(-1)).toEqual(expect.objectContaining({ duration: 10 })
      )

      mockMqtt.publish.mockClear()
      siren.log.length = 0

      // Close door while alarm is sounding
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })

      // Wait for async cancelAlarms to complete
      await Promise.resolve()

      // Should send alarm OFF command
      expect(siren.log).toEqual(['stop'])
    })

    it('should not stop the siren on door close when it did not sound it (#1770)', async () => {
      // The siren is shared with the safety-siren bot. A door closing must
      // never silence a safety alert, so the door bot only stops its own sound.
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(30000) // before the first step
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await Promise.resolve()

      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should handle alarm stop failure gracefully', async () => {
      const verboseConfig = { ...defaultConfig, verbose: true }
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation()

      mockMqtt.publish = jest.fn().mockRejectedValue(new Error('Device offline'))

      bot = doorAlarm('testDoorAlarm', verboseConfig)
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(60000) // the first step tries to sound
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })

      // Wait for async cancelAlarms to complete
      await Promise.resolve()

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('[testDoorAlarm]'),
        expect.stringContaining('failed to publish alarm stop'),
        expect.stringContaining('Device offline')
      )

      consoleSpy.mockRestore()
    })
  })

  describe('state persistence and restoration', () => {
    it('should restore timers after service restart with door still open', async () => {
      // Simulate door opened 30 seconds ago
      const doorOpenTime = Date.now() - 30000
      persistedCache.doorState = true
      persistedCache.doorOpenTime = doorOpenTime
      persistedCache.pendingAlarms = [
        { stepIndex: 0, scheduledTime: doorOpenTime + 60000, triggered: false },
        { stepIndex: 1, scheduledTime: doorOpenTime + 120000, triggered: false },
        { stepIndex: 2, scheduledTime: doorOpenTime + 180000, triggered: false }
      ]

      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Live reading after restart confirms the door is still open
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      // First alarm should trigger in 30 seconds (60s - 30s elapsed)
      await jest.advanceTimersByTimeAsync(30000)
      expect(siren.log).toHaveLength(1)

      // Second alarm should trigger 60 seconds later
      await jest.advanceTimersByTimeAsync(60000)
      expect(siren.log).toHaveLength(2)

      // Third alarm should trigger 60 seconds later
      await jest.advanceTimersByTimeAsync(60000)
      expect(siren.log).toHaveLength(3)
    })

    it('should trigger expired alarms immediately after restart', async () => {
      // Simulate door opened 5 minutes ago (all alarms should have fired)
      const doorOpenTime = Date.now() - 300000
      persistedCache.doorState = true
      persistedCache.doorOpenTime = doorOpenTime
      persistedCache.pendingAlarms = [
        { stepIndex: 0, scheduledTime: doorOpenTime + 60000, triggered: false },
        { stepIndex: 1, scheduledTime: doorOpenTime + 120000, triggered: false },
        { stepIndex: 2, scheduledTime: doorOpenTime + 180000, triggered: false }
      ]

      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Live reading after restart confirms the door is still open
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      // Wait for promises to resolve
      await Promise.resolve()
      await Promise.resolve()

      // The siren plays one sound at a time, so only the last step sounds
      expect(siren.log).toEqual([{ volume: 'high', duration: 60, melody: 10 }])
      expect(persistedCache.pendingAlarms.every((alarm) => alarm.triggered)).toBe(true)
    })

    it('should not restore alarms that already triggered', async () => {
      // Simulate door opened 90 seconds ago, first alarm already triggered
      const doorOpenTime = Date.now() - 90000
      persistedCache.doorState = true
      persistedCache.doorOpenTime = doorOpenTime
      persistedCache.pendingAlarms = [
        { stepIndex: 0, scheduledTime: doorOpenTime + 60000, triggered: true },  // Already fired
        { stepIndex: 1, scheduledTime: doorOpenTime + 120000, triggered: false },
        { stepIndex: 2, scheduledTime: doorOpenTime + 180000, triggered: false }
      ]

      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Live reading after restart confirms the door is still open
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      // First alarm should not trigger again
      await jest.advanceTimersByTimeAsync(1000)
      expect(mockMqtt.publish).not.toHaveBeenCalled()

      // Second alarm should trigger in 30 seconds (120s - 90s elapsed)
      await jest.advanceTimersByTimeAsync(29000)
      expect(siren.log).toHaveLength(1)
      expect(siren.log.at(-1)).toEqual(expect.objectContaining({
          volume: 'medium'
        })
      )
    })

    it('should not restore timers if door was closed', async () => {
      persistedCache.doorState = false
      persistedCache.doorOpenTime = null
      persistedCache.pendingAlarms = []

      await bot.start({ mqtt: mockMqtt, persistedCache })

      await jest.advanceTimersByTimeAsync(180000)

      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should not sound alarm on restart if live reading shows door closed', async () => {
      // Stale persisted "open" (e.g. set by a glitch/stuck sensor) with all
      // steps already elapsed - the door is actually closed now.
      const doorOpenTime = Date.now() - 300000
      persistedCache.doorState = true
      persistedCache.doorOpenTime = doorOpenTime
      persistedCache.pendingAlarms = [
        { stepIndex: 0, scheduledTime: doorOpenTime + 60000, triggered: false },
        { stepIndex: 1, scheduledTime: doorOpenTime + 120000, triggered: false },
        { stepIndex: 2, scheduledTime: doorOpenTime + 180000, triggered: false }
      ]

      await bot.start({ mqtt: mockMqtt, persistedCache })

      // First live reading reports the door is actually closed
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await Promise.resolve()
      await jest.advanceTimersByTimeAsync(300000)

      // No alarm should ever sound, and the stale state must be cleared
      expect(mockMqtt.publish).not.toHaveBeenCalled()
      expect(persistedCache.doorState).toBe(false)
      expect(persistedCache.doorOpenTime).toBeNull()
      expect(persistedCache.pendingAlarms).toHaveLength(0)
    })

    it('should treat inconsistent persisted open (no open-time) as a fresh transition', async () => {
      // doorState=true but doorOpenTime=null is an inconsistent state the normal
      // paths never produce; a live open reading must still schedule alarms.
      persistedCache.doorState = true
      persistedCache.doorOpenTime = null
      persistedCache.pendingAlarms = []

      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(60000)

      expect(siren.log).toHaveLength(1)
      expect(siren.log.at(-1)).toEqual(expect.objectContaining({ volume: 'low' })
      )
    })

    it('should cancel alarms when door closes after a confirmed-open restart', async () => {
      const doorOpenTime = Date.now() - 30000
      persistedCache.doorState = true
      persistedCache.doorOpenTime = doorOpenTime
      persistedCache.pendingAlarms = [
        { stepIndex: 0, scheduledTime: doorOpenTime + 60000, triggered: false },
        { stepIndex: 1, scheduledTime: doorOpenTime + 120000, triggered: false },
        { stepIndex: 2, scheduledTime: doorOpenTime + 180000, triggered: false }
      ]

      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Confirm still open, then door closes before any step fires
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await Promise.resolve()

      await jest.advanceTimersByTimeAsync(180000)

      // No escalation step fired and none had fired before the restart, so
      // nothing is sent, not even alarm OFF (#1770)
      expect(mockMqtt.publish).not.toHaveBeenCalled()
      expect(persistedCache.doorState).toBe(false)
    })

    it('should defer alarms on restart until a live reading confirms door open', async () => {
      const doorOpenTime = Date.now() - 300000
      persistedCache.doorState = true
      persistedCache.doorOpenTime = doorOpenTime
      persistedCache.pendingAlarms = [
        { stepIndex: 0, scheduledTime: doorOpenTime + 60000, triggered: false },
        { stepIndex: 1, scheduledTime: doorOpenTime + 120000, triggered: false },
        { stepIndex: 2, scheduledTime: doorOpenTime + 180000, triggered: false }
      ]

      await bot.start({ mqtt: mockMqtt, persistedCache })

      // No live reading yet - escalation must stay deferred, nothing fires
      await Promise.resolve()
      await jest.advanceTimersByTimeAsync(300000)
      expect(mockMqtt.publish).not.toHaveBeenCalled()

      // Once a live reading confirms open, escalation resumes (the last
      // elapsed step sounds immediately)
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await Promise.resolve()
      await Promise.resolve()
      expect(siren.log).toHaveLength(1)
    })
  })

  describe('custom configuration', () => {
    it('should support custom escalation steps', async () => {
      const customConfig = {
        ...defaultConfig,
        escalationSteps: [
          { delayMs: 30000, durationSec: 5, volume: 'medium' }
        ]
      }

      bot = doorAlarm('testDoorAlarm', customConfig)
      persistedCache = { doorState: null, doorOpenTime: null, pendingAlarms: [] }
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(30000)

      expect(siren.log.at(-1)).toEqual(expect.objectContaining({
          volume: 'medium',
          duration: 5
        })
      )
    })

    it('should support custom melody', async () => {
      const customConfig = {
        ...defaultConfig,
        melody: 5
      }

      bot = doorAlarm('testDoorAlarm', customConfig)
      persistedCache = { doorState: null, doorOpenTime: null, pendingAlarms: [] }
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(60000)

      expect(siren.log.at(-1)).toEqual(expect.objectContaining({
          melody: 5
        })
      )
    })
  })

  describe('verbose logging', () => {
    it('should log events when verbose is enabled', async () => {
      const verboseConfig = { ...defaultConfig, verbose: true }
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation()

      bot = doorAlarm('testDoorAlarm', verboseConfig)
      persistedCache = { doorState: null, doorOpenTime: null, pendingAlarms: [] }
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('[testDoorAlarm]'),
        expect.stringContaining('door opened')
      )

      consoleSpy.mockRestore()
    })

    it('should not log when verbose is disabled', async () => {
      const consoleSpy = jest.spyOn(console, 'log').mockImplementation()

      await bot.start({ mqtt: mockMqtt, persistedCache })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      expect(consoleSpy).not.toHaveBeenCalled()

      consoleSpy.mockRestore()
    })
  })

  describe('edge cases', () => {
    it('should handle rapid door open/close cycles', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      for (let i = 0; i < 5; i++) {
        await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
        await jest.advanceTimersByTimeAsync(5000)
        await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })

        // Wait for async cancelAlarms to complete
        await Promise.resolve()

        await jest.advanceTimersByTimeAsync(5000)
      }

      // No step was ever reached, so nothing is sent: no alarm ON and no
      // alarm OFF (#1770)
      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should handle door already open on startup', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(60000)

      expect(siren.log).toHaveLength(1)
    })
  })

  describe('message ordering and initial state handling', () => {
    it('should handle initial state null with first message being closed', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      // First message: door is closed
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })

      // Wait for any async operations
      await Promise.resolve()

      // Should update persisted state to closed
      expect(persistedCache.doorState).toBe(false)

      // Sends nothing: the bot did not sound the siren, and the siren may be
      // sounding a safety alert (#1770)
      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should recognize duplicate closed messages even from initial null state', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Multiple closed messages in a row
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })

      // Wait for async operations
      await Promise.resolve()

      // Processes only the first message, and sends nothing (#1770)
      expect(mockMqtt.publish).not.toHaveBeenCalled()
      expect(persistedCache.doorState).toBe(false)
    })

    it('should handle null->false->true->false sequence correctly', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Door starts closed
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await Promise.resolve()

      expect(persistedCache.doorState).toBe(false)
      expect(mockMqtt.publish).not.toHaveBeenCalled() // it did not sound, so no alarm OFF (#1770)

      // Door opens
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      expect(persistedCache.doorState).toBe(true)

      // Wait for first alarm
      await jest.advanceTimersByTimeAsync(60000)
      expect(siren.log).toHaveLength(1) // alarm ON
      mockMqtt.publish.mockClear()
      siren.log.length = 0

      // Door closes
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await Promise.resolve()

      expect(persistedCache.doorState).toBe(false)
      expect(siren.log).toHaveLength(1) // alarm OFF
    })

    it('should not schedule duplicate alarms when receiving same open message multiple times', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Door opens
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      // Sensor republishes same state multiple times
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })

      // Advance to trigger all possible alarms
      await jest.advanceTimersByTimeAsync(180000)

      // Should only have one set of alarms (3 escalation steps), not 4 sets
      expect(siren.log).toHaveLength(3)
    })

    it('should not cancel alarms multiple times when receiving same closed message', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Door opens and first alarm triggers
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await jest.advanceTimersByTimeAsync(60000)
      expect(siren.log).toHaveLength(1) // alarm ON
      mockMqtt.publish.mockClear()
      siren.log.length = 0

      // Door closes
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await Promise.resolve()
      expect(siren.log).toHaveLength(1) // alarm OFF
      mockMqtt.publish.mockClear()
      siren.log.length = 0

      // Sensor republishes same closed state multiple times
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await Promise.resolve()

      // Should not send additional alarm OFF commands
      expect(mockMqtt.publish).not.toHaveBeenCalled()
    })

    it('should handle interleaved duplicate messages during state transitions', async () => {
      await bot.start({ mqtt: mockMqtt, persistedCache })

      // Complex sequence: open, open, close, close, open, open
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true }) // dup

      await jest.advanceTimersByTimeAsync(30000) // 30 seconds

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false })
      await Promise.resolve()
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: false }) // dup
      await Promise.resolve()

      mockMqtt.publish.mockClear()
      siren.log.length = 0

      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true })
      await mockMqtt._triggerMessage('homy/features/open/front_main_door_open/status', { state: true }) // dup

      // Advance to first alarm of second opening
      await jest.advanceTimersByTimeAsync(60000)

      // Should only trigger one alarm (from second opening)
      expect(siren.log).toHaveLength(1)
      expect(siren.log.at(-1)).toEqual(expect.objectContaining({ volume: 'low' })
      )
    })
  })
})
