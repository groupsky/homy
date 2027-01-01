const { afterEach, beforeEach, describe, expect, jest, test } = require('@jest/globals')
const EventEmitter = require('events')
const fs = require('fs').promises
const os = require('os')
const path = require('path')

/**
 * Starts the real `index.js` on a state folder with broken files. Before issue
 * #2095 one such file was an unhandled rejection that ended the process, so no
 * bot ran at all. A bot with a broken control file stays off until it is enabled.
 */

const CONFIG_PATH = path.join(__dirname, '__fixtures__', 'state-files-config.js')
const BOTS = ['brokenState', 'brokenControl', 'otherBrokenControl', 'healthy']
const CUT_OFF = '{"default":{"enabled":true},"state":{"ena'

describe('index.js with a broken state file', () => {
  let client
  let stateDir
  let errorSpy
  let fetchSpy
  let originalEnv

  beforeEach(async () => {
    jest.resetModules()
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'index-state-test-'))
    originalEnv = { CONFIG: process.env.CONFIG, STATE_DIR: process.env.STATE_DIR }
    process.env.CONFIG = CONFIG_PATH
    process.env.STATE_DIR = stateDir

    client = new EventEmitter()
    client.subscribe = jest.fn((topic, options, cb) => (typeof options === 'function' ? options : cb)?.(null))
    client.publish = jest.fn((topic, message, options, cb) => cb?.(null))
    client.endAsync = jest.fn(async () => {})
    jest.doMock('mqtt', () => ({ connect: jest.fn(() => client) }))

    // telegram-bridge
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true })
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    process.removeAllListeners('SIGTERM')
    process.removeAllListeners('SIGINT')
    await fs.rm(stateDir, { recursive: true, force: true })
  })

  const waitFor = async (check) => {
    const end = Date.now() + 2000
    while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5))
  }

  const subscribed = () => client.subscribe.mock.calls.map(([topic]) => topic)

  const counts = (name) => client.publish.mock.calls
    .filter(([topic]) => topic === `test/${name}/out`)
    .map(([, message]) => JSON.parse(message).count)

  const statuses = (name) => client.publish.mock.calls
    .filter(([topic]) => topic === `homy/automation/${name}/status`)
    .map(([, message]) => JSON.parse(message).enabled)

  const increment = (name) => client.emit('message', `test/${name}/in`, Buffer.from('{"increment":2}'))

  const start = async () => {
    require('./index')
    const inputs = BOTS.map(name => `test/${name}/in`)
    await waitFor(() => inputs.every(topic => subscribed().includes(topic)))
    expect(subscribed()).toEqual(expect.arrayContaining(inputs))
  }

  // Writes what is still waiting, as before a restart.
  const stop = async () => {
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {})
    process.emit('SIGTERM')
    await waitFor(() => exit.mock.calls.length > 0)
    expect(exit).toHaveBeenCalledWith(0)
    process.removeAllListeners('SIGTERM')
    process.removeAllListeners('SIGINT')
    exit.mockRestore()
  }

  test.each([['empty', ''], ['cut-off', CUT_OFF]])('starts with an %s file, off if it was the control file', async (kind, content) => {
    const broken = ['brokenState.json', 'brokenControl__control.json']
    for (const file of broken) await fs.writeFile(path.join(stateDir, file), content)

    await start()
    for (const name of BOTS) increment(name)

    expect(counts('brokenState')).toEqual([2])
    expect(counts('healthy')).toEqual([2])
    expect(counts('brokenControl')).toEqual([])
    expect(statuses('brokenControl')).toEqual([false])
    for (const file of broken) {
      expect(await fs.readFile(path.join(stateDir, `${file}.corrupt`), 'utf8')).toBe(content)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(file), expect.any(Error))
    }

    // The broken file is gone now, but the bot is still off after a restart.
    await stop()
    jest.resetModules()
    client.removeAllListeners()
    client.publish.mockClear()
    client.subscribe.mockClear()
    await start()
    increment('brokenControl')
    expect(counts('brokenControl')).toEqual([])
    expect(statuses('brokenControl')).toEqual([false])

    client.emit('message', 'homy/automation/brokenControl/control', Buffer.from('{"enabled":true}'))
    await waitFor(() => statuses('brokenControl').includes(true))
    increment('brokenControl')
    expect(counts('brokenControl')).toEqual([2])
    await stop()
  })

  const messages = () => fetchSpy.mock.calls.map(([, { body }]) => JSON.parse(body).message)
  const breakControl = (...names) => Promise.all(names.map(name =>
    fs.writeFile(path.join(stateDir, `${name}__control.json`), CUT_OFF)))
  const restart = async () => {
    await stop()
    jest.resetModules()
    client.removeAllListeners()
    client.subscribe.mockClear()
    await start()
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 50))

  test('names all bots with a broken control file in one Telegram message, and only at that start', async () => {
    await breakControl('brokenControl', 'otherBrokenControl')
    // A broken state file does not switch a bot off
    await fs.writeFile(path.join(stateDir, 'brokenState.json'), CUT_OFF)

    await start()
    await settle()
    expect(messages()).toEqual([expect.stringContaining('was broken: brokenControl, otherBrokenControl.')])
    expect(messages()[0]).toContain('homy/automation/NAME/control')
    // True also for a late try, after someone has enabled one of them
    expect(messages()[0]).toContain('When the service started, it switched these automations off')

    fetchSpy.mockClear()
    await restart()
    await settle()
    expect(statuses('brokenControl').at(-1)).toBe(false)
    expect(messages()).toEqual([])
    await stop()
  })

  test('sends no message when the control files are good or missing', async () => {
    await start()
    await settle()
    expect(messages()).toEqual([])
    await stop()
  })

  test('goes on when the Telegram message cannot be sent', async () => {
    fetchSpy.mockRejectedValue(new Error('connect ECONNREFUSED'))
    await breakControl('brokenControl')

    await start()
    await settle()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    increment('healthy')
    expect(counts('healthy')).toEqual([2])

    client.emit('message', 'homy/automation/brokenControl/control', Buffer.from('{"enabled":true}'))
    await waitFor(() => statuses('brokenControl').includes(true))
    increment('brokenControl')
    expect(counts('brokenControl')).toEqual([2])
    await stop()
  })
})
