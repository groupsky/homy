const { describe, test, expect, jest, beforeEach, afterEach } = require('@jest/globals')

// #1696: after a restart the status must not wait for the 15-minute heartbeat.
describe('boiler-controller status at start', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  const setup = (config = {}) => {
    const bot = require('./boiler-controller')('boilerController', {
      httpPost: jest.fn().mockResolvedValue({ ok: true }),
      temperatureTopTopic: 'temp/top',
      boilerRelayTopic: 'relay/boiler',
      controlModeTopic: 'control/mode/set',
      ...config
    })
    const handlers = {}
    const mqtt = {
      subscribe: jest.fn((topic, cb) => { handlers[topic] = cb }),
      publish: jest.fn()
    }
    const params = { mqtt, persistedCache: { controlMode: 'automatic', manualOverrideExpires: null } }
    bot.start(params)
    const statuses = () => mqtt.publish.mock.calls
      .filter(([topic]) => topic === 'homy/automation/boilerController/status')
      .map(([, payload]) => payload)
    return { bot, params, handlers, mqtt, statuses }
  }

  test.each([true, false])('disable with contactor state %s and restart', async state => {
    const { bot, params, handlers, mqtt, statuses } = setup({ contactorStatusTopic: 'contactor/status' })
    handlers['temp/top']({ state: 50 })
    handlers['contactor/status'](false)
    if (state) handlers['contactor/status'](true)
    mqtt.publish.mockClear()
    await bot.onDisable(params)
    expect(mqtt.publish.mock.calls).toEqual(state ? [['relay/boiler', { state: false }]] : [])
    jest.advanceTimersByTime(60 * 60 * 1000)
    expect(statuses()).toEqual([])
    expect(jest.getTimerCount()).toBe(0)

    bot.start(params)
    jest.advanceTimersByTime(10000)
    expect(statuses().at(-1).temperatures.top).toBeNull()
    handlers['temp/top']({ state: 25 })
    handlers['contactor/status'](false)
    expect(mqtt.publish).toHaveBeenCalledWith('relay/boiler', expect.objectContaining({ state: true }))
  })

  test.each([
    ['its own OFF', [true], [true, false]],
    ['its own ON and OFF', [], [false, true, false, true]]
  ])('a quick restart takes late readings of %s as its own', async (_, before, after) => {
    const { bot, params, handlers, mqtt } = setup({ contactorStatusTopic: 'contactor/status' })
    handlers['temp/top']({ state: 25 })
    handlers['contactor/status'](false)
    before.forEach(handlers['contactor/status']) // the reading of the controller's own ON
    mqtt.publish.mockClear()
    await bot.onDisable(params)
    expect(mqtt.publish.mock.calls).toEqual([['relay/boiler', { state: false }]])

    bot.start(params)
    handlers['temp/top']({ state: 25 })
    after.forEach(state => handlers['contactor/status'](state))
    jest.advanceTimersByTime(2 * 60 * 1000)
    const last = mqtt.publish.mock.calls.filter(([topic]) => topic === 'relay/boiler').at(-1)[1]
    expect(last.state).toBe(true)
    expect(last.reason).not.toMatch(/external/)
  })

  test('publishes a full status 10 s after start, long before the heartbeat', () => {
    const { handlers, mqtt, statuses } = setup()
    handlers['temp/top']({ state: 50 })
    mqtt.publish.mockClear()

    jest.advanceTimersByTime(10 * 1000)

    expect(statuses()).toEqual([expect.objectContaining({
      startup: true,
      controlMode: 'automatic',
      reason: expect.any(String),
      temperatures: expect.objectContaining({ top: 50 })
    })])
  })

  test('publishes it once, even when nothing changed since start', () => {
    const { statuses } = setup()
    jest.advanceTimersByTime(14 * 60 * 1000)
    expect(statuses().filter((s) => s.startup)).toHaveLength(1)
    expect(statuses().every((s) => typeof s.reason === 'string' && s.reason)).toBe(true)
  })

  test('does not wait for the contactor status timeout', () => {
    const { mqtt, statuses } = setup({ contactorStatusTopic: 'contactor/status' })
    jest.advanceTimersByTime(10 * 1000)
    // Still waiting for the contactor: no command to the heater yet.
    expect(mqtt.publish).not.toHaveBeenCalledWith('relay/boiler', expect.anything())
    expect(statuses()).toEqual([expect.objectContaining({ startup: true, reason: expect.any(String) })])
  })
})
