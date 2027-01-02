const { afterEach, beforeEach, describe, expect, jest, test } = require('@jest/globals')
const EventEmitter = require('events')
const path = require('path')

/**
 * Regression tests for the MQTT message handler in `index.js`.
 *
 * The handler is the single dispatch point for every subscribed topic. Before
 * issue #1224 it parsed the payload with a bare `JSON.parse`, so one malformed
 * publish threw straight out of the MQTT client's `emit('message', ...)` -
 * an uncaught exception that took the whole service's message processing with
 * it, with no recovery short of a restart.
 *
 * These tests drive the real `index.js` with a fake MQTT client rather than a
 * re-implementation of the handler, because the bug lives in the wiring.
 */

const INPUT_TOPIC = 'test/malformed/in'
const OUTPUT_TOPIC = 'test/malformed/out'
const CONFIG_PATH = path.join(__dirname, '__fixtures__', 'malformed-payload-config.js')

describe('index.js MQTT message handler', () => {
  let client
  let second
  let disable
  let probe
  let errorSpy
  let originalConfig

  /** Minimal stand-in for the `mqtt` client surface `index.js` uses. */
  const createClient = () => {
    const emitter = new EventEmitter()
    emitter.setMaxListeners(1000)
    emitter.subscribe = jest.fn((topic, options, cb) => {
      const done = typeof options === 'function' ? options : cb
      if (done) done(null)
    })
    emitter.publish = jest.fn((topic, message, options, cb) => cb && cb(null))
    emitter.endAsync = jest.fn(async () => {})
    return emitter
  }

  beforeEach(async () => {
    jest.resetModules()
    disable = jest.fn()

    client = createClient()
    jest.doMock('mqtt', () => ({ connect: jest.fn(() => client) }))

    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})

    originalConfig = process.env.CONFIG
    process.env.CONFIG = CONFIG_PATH

    // Capture the MQTT API of the second bot so the test controls when it joins.
    jest.doMock('./bots/mqtt-transform', () => (name, config) => {
      const bot = jest.requireActual('./bots/mqtt-transform')(name, config)
      const hooks = { start(params) {
        if (name === 'z2mProbe') second = params.mqtt
        bot.start(params)
      } }
      if (name === 'z2mProbe') {
        probe = hooks
        hooks.onDisable = disable
      }
      return hooks
    })
    require('./index')
    // Bot startup is async; the subscription only exists once it has settled.
    await new Promise((resolve) => setImmediate(resolve))
  })

  afterEach(() => {
    if (originalConfig === undefined) {
      delete process.env.CONFIG
    } else {
      process.env.CONFIG = originalConfig
    }
    process.removeAllListeners('SIGTERM')
    process.removeAllListeners('SIGINT')
  })

  const publishedTo = (topic) => client.publish.mock.calls.filter(([t]) => t === topic)

  test('a quick re-enable replaces old listeners and replays retained state once, as a start does', async () => {
    const old = jest.fn()
    const fresh = jest.fn()
    probe.restartOnEnable = true
    probe.start = ({ mqtt }) => mqtt.subscribe(INPUT_TOPIC, fresh)
    await second.subscribe(INPUT_TOPIC, old)
    client.emit('message', INPUT_TOPIC, Buffer.from('1'), { retain: true })
    for (const enabled of [false, true]) {
      client.emit('message', 'homy/automation/z2mProbe/control', Buffer.from(JSON.stringify({ enabled })))
    }
    await new Promise(resolve => setImmediate(resolve))
    client.emit('message', INPUT_TOPIC, Buffer.from('2'))
    expect(old.mock.calls).toEqual([[1]])
    expect(fresh.mock.calls).toEqual([[1], [2]])
  })
  test.each([true, false])('disable runs once and blocks later publishes even if hook throws = %s', async fail => {
    disable.mockImplementation(async ({ mqtt }) => {
      await Promise.resolve()
      await mqtt.publish(OUTPUT_TOPIC, { state: false })
      if (fail) throw new Error('disable failed')
    })
    const stop = () => client.emit('message', 'homy/automation/z2mProbe/control', Buffer.from('{"enabled":false}'))
    stop()
    stop()
    await new Promise(resolve => setImmediate(resolve))
    stop()
    await second.publish(OUTPUT_TOPIC, true)
    expect(disable).toHaveBeenCalledTimes(1)
    expect(publishedTo(OUTPUT_TOPIC).map(call => JSON.parse(call[1]).state)).toEqual([false])
  })

  describe('shared topic', () => {
    const send = (value, retain = true) =>
      client.emit('message', INPUT_TOPIC, Buffer.from(JSON.stringify(value)), { retain })

    test.each([true, false])('delivers once per bot when the second joins late = %s', async late => {
      const receive = jest.fn()
      if (late) send(false)
      const subscribed = second.subscribe(INPUT_TOPIC, receive)
      expect(receive).not.toHaveBeenCalled()
      await subscribed
      if (!late) send(false)
      expect(publishedTo(OUTPUT_TOPIC)).toHaveLength(1)
      expect(receive.mock.calls).toEqual([[false]])
      expect(client.subscribe.mock.calls.filter(([topic]) => topic === INPUT_TOPIC)).toHaveLength(1)
    })

    test('does not replay to a disabled bot', async () => {
      send(1)
      client.emit('message', 'homy/automation/z2mProbe/control', Buffer.from('{"enabled":false}'), { retain: false })
      const receive = jest.fn()
      await second.subscribe(INPUT_TOPIC, receive)
      expect(receive).not.toHaveBeenCalled()
    })

    test('hands no retained message to a subscriber that ignores them', async () => {
      const receive = jest.fn()
      send(1)
      await second.subscribe(INPUT_TOPIC, receive, { ignoreRetained: true })
      send(2)
      send(3, false)
      expect(receive.mock.calls).toEqual([[3]])
    })

    test('does not replay a command', async () => {
      send('start', false)
      const receive = jest.fn()
      await second.subscribe(INPUT_TOPIC, receive)
      expect(receive).not.toHaveBeenCalled()
    })

    test('replays the latest update to retained state', async () => {
      send(1)
      send(2, false)
      const receive = jest.fn()
      await second.subscribe(INPUT_TOPIC, receive)
      expect(receive.mock.calls).toEqual([[2]])
    })

    test('skips pending replay when a fresh update arrives', async () => {
      send(1)
      const receive = jest.fn()
      const subscribed = second.subscribe(INPUT_TOPIC, receive)
      send(2, false)
      await subscribed
      expect(receive.mock.calls).toEqual([[2]])
    })

    test('keeps delivering after a replay throws', async () => {
      send(1)
      const error = new Error('failed replay')
      const receive = jest.fn().mockImplementationOnce(() => { throw error })
      await second.subscribe(INPUT_TOPIC, receive)
      expect(errorSpy).toHaveBeenCalledWith('Error in subscription handler for topic', INPUT_TOPIC, error)
      send(2, false)
      expect(receive.mock.calls).toEqual([[1], [2]])
    })
  })

  test('dispatches a well-formed payload to the subscriber', () => {
    client.emit('message', INPUT_TOPIC, Buffer.from(JSON.stringify({ value: 1 })))

    expect(publishedTo(OUTPUT_TOPIC)).toHaveLength(1)
    expect(JSON.parse(publishedTo(OUTPUT_TOPIC)[0][1])).toMatchObject({ value: 1 })
  })

  // zigbee2mqtt logs "No converter available for '_bot'" for every internal
  // key in a /set command (#1713); other consumers read _bot and _tz
  test('adds _bot and _tz to a published payload', () => {
    client.emit('message', INPUT_TOPIC, Buffer.from(JSON.stringify({ value: 1 })))

    const sent = JSON.parse(publishedTo(OUTPUT_TOPIC)[0][1])
    expect(sent._bot).toEqual({ name: 'malformedProbe', type: 'mqtt-transform' })
    expect(typeof sent._tz).toBe('number')
  })

  test('sends a zigbee2mqtt set command without _bot and _tz', () => {
    client.emit('message', 'test/z2m/in', Buffer.from(JSON.stringify({ state: 'ON' })))

    const sent = publishedTo('z2m/house1/test-device/set')
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0][1])).toEqual({ state: 'ON' })
  })

  test('does not throw out of the handler on a malformed payload', () => {
    expect(() => client.emit('message', INPUT_TOPIC, Buffer.from('{"value": '))).not.toThrow()
  })

  test('logs the topic and a payload preview for a malformed payload', () => {
    client.emit('message', INPUT_TOPIC, Buffer.from('{"value": '))

    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to parse payload for topic',
      INPUT_TOPIC,
      '"{"value": "',
      expect.any(SyntaxError)
    )
  })

  test('logs the payload preview exactly once', () => {
    client.emit('message', INPUT_TOPIC, Buffer.from('{"value": '))

    // The wrapper from contentProcessors.json.read carries the preview in its
    // own message too; logging it as well as the explicit argument repeated the
    // payload in every line. The underlying SyntaxError is logged instead.
    const rendered = errorSpy.mock.calls.at(-1).map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' ')
    expect(rendered.split('{"value": ').length - 1).toBe(1)
    expect(rendered).not.toContain('Invalid JSON payload')
  })

  test('truncates the logged preview to the first 100 characters', () => {
    const longPayload = `{"value": "${'x'.repeat(500)}`
    client.emit('message', INPUT_TOPIC, Buffer.from(longPayload))

    const preview = errorSpy.mock.calls.at(-1)[2]
    expect(preview).toBe(`"${longPayload.slice(0, 100)}... (${longPayload.length} chars)"`)
  })

  test('drops only the malformed message and keeps processing the topic', () => {
    client.emit('message', INPUT_TOPIC, Buffer.from('not json at all'))
    client.emit('message', INPUT_TOPIC, Buffer.from(JSON.stringify({ value: 2 })))

    expect(publishedTo(OUTPUT_TOPIC)).toHaveLength(1)
    expect(JSON.parse(publishedTo(OUTPUT_TOPIC)[0][1])).toMatchObject({ value: 2 })
  })

  test('keeps processing other topics after a malformed payload', () => {
    const controlTopic = 'homy/automation/malformedProbe/control'
    const statusTopic = 'homy/automation/malformedProbe/status'
    const statusesBefore = publishedTo(statusTopic).length

    client.emit('message', INPUT_TOPIC, Buffer.from('{'))
    client.emit('message', controlTopic, Buffer.from(JSON.stringify({ enabled: false })))

    expect(publishedTo(statusTopic).length).toBe(statusesBefore + 1)
    expect(JSON.parse(publishedTo(statusTopic).at(-1)[1])).toMatchObject({ enabled: false })
  })
})
