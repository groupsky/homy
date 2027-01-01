const {afterEach, beforeEach, describe, expect, it, jest} = require('@jest/globals')

// The client's real write API on a fake clock, with a transport that stands in
// for the HTTP requests. A long InfluxDB outage takes no real time this way.
let mockSend
jest.mock('@influxdata/influxdb-client', () => {
  const actual = jest.requireActual('@influxdata/influxdb-client')
  const transport = {send: (path, body, options, callbacks) => mockSend(body, callbacks)}
  return {
    ...actual,
    InfluxDB: class extends actual.InfluxDB {
      constructor(options) { super({...options, transport}) }
    },
  }
})
const {HttpError, setLogger} = require('@influxdata/influxdb-client')
const createInfluxIntegration = require('./influxdb')

const SECOND = 1000
const MINUTE = 60 * SECOND

describe('an InfluxDB outage', () => {
  let written
  let previousLogger

  const up = (body, callbacks) => {
    written.push(...body.split('\n'))
    callbacks.responseStarted({}, 204)
    callbacks.complete()
  }

  beforeEach(() => {
    jest.useFakeTimers()
    // The client logs every failed attempt.
    previousLogger = setLogger({error: () => {}, warn: () => {}})
    written = []
    mockSend = up
  })

  afterEach(() => {
    setLogger(previousLogger)
    jest.useRealTimers()
  })

  it.each([
    ['refuses connections', (body, callbacks) => callbacks.error(new Error('connect ECONNREFUSED'))],
    ['answers 503', (body, callbacks) => callbacks.error(new HttpError(503, 'Service Unavailable', '', '1'))],
  ])('of 10 minutes that %s loses no point', async (name, away) => {
    const influx = createInfluxIntegration({url: 'http://influxdb.test', username: 'u', password: 'p', database: 'homy'})
    let n = 0
    const run = async (duration) => {
      for (let t = 0; t < duration; t += 10 * SECOND) {
        influx.publish({device: 'main', _type: 'sdm630', _addr: 1, _tz: Date.now(), n: n++})
        await jest.advanceTimersByTimeAsync(10 * SECOND)
      }
    }
    await run(MINUTE)
    mockSend = away
    await run(10 * MINUTE)
    expect(written.length).toBeLessThan(10)
    mockSend = up
    await run(5 * MINUTE)

    const stopping = influx.close()
    await jest.advanceTimersByTimeAsync(SECOND)
    await stopping
    expect(new Set(written.map((line) => line.match(/ n=(\d+) /)[1])).size).toBe(n)
  })
})
