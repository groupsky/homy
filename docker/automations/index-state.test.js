const { afterEach, beforeEach, describe, expect, jest, test } = require('@jest/globals')
const EventEmitter = require('events')
const fs = require('fs').promises
const os = require('os')
const path = require('path')

/**
 * Starts the real `index.js` on a state folder with broken files. Before issue
 * #2095 one such file was an unhandled rejection that ended the process, so no
 * bot ran at all.
 */

const CONFIG_PATH = path.join(__dirname, '__fixtures__', 'state-files-config.js')
const BOTS = ['brokenState', 'brokenControl', 'healthy']
const CUT_OFF = '{"default":{"enabled":true},"state":{"ena'

describe('index.js with a broken state file', () => {
  let client
  let stateDir
  let errorSpy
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

  test.each([['empty', ''], ['cut-off', CUT_OFF]])('every bot starts with an %s file', async (kind, content) => {
    const broken = ['brokenState.json', 'brokenControl__control.json']
    for (const file of broken) await fs.writeFile(path.join(stateDir, file), content)

    require('./index')
    const inputs = BOTS.map(name => `test/${name}/in`)
    await waitFor(() => inputs.every(topic => subscribed().includes(topic)))

    expect(subscribed()).toEqual(expect.arrayContaining(inputs))
    for (const name of BOTS) {
      client.emit('message', `test/${name}/in`, Buffer.from('{"increment":2}'))
      const sent = client.publish.mock.calls.filter(([topic]) => topic === `test/${name}/out`)
      expect(sent.map(([, message]) => JSON.parse(message).count)).toEqual([2])
    }
    for (const file of broken) {
      expect(await fs.readFile(path.join(stateDir, `${file}.corrupt`), 'utf8')).toBe(content)
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(file), expect.any(Error))
    }

    // Write what is still waiting before the folder is removed.
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {})
    process.emit('SIGTERM')
    await waitFor(() => exit.mock.calls.length > 0)
    expect(exit).toHaveBeenCalledWith(0)
  })
})
