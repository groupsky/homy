const {HttpError, InfluxDB, Point, setLogger} = require('@influxdata/influxdb-client')
const createWriteApi = require('./tracked-write-api')

// The client's real write API on a fake clock, with a transport that stands in
// for the HTTP requests. A long InfluxDB outage takes no real time this way.
describe('tracked write API', () => {
  const MINUTE = 60 * 1000
  const SECOND = 1000
  const down = (body, callbacks) => callbacks.error(new Error('connect ECONNREFUSED'))
  const up = (body, callbacks) => {
    written.push(...body.split('\n'))
    callbacks.responseStarted({}, 204)
    callbacks.complete()
  }
  let influxdb
  let written
  let writeApi
  let previousLogger

  const write = (n) => writeApi.writePoints([new Point('m').intField('n', n).timestamp(n)])
  const sent = () => new Set(written.map((line) => Number(line.split(' ')[2])))
  const advance = (ms) => jest.advanceTimersByTimeAsync(ms)

  beforeEach(() => {
    jest.useFakeTimers()
    // The client logs every failed attempt.
    previousLogger = setLogger({error: () => {}, warn: () => {}})
    written = []
    influxdb = up
    const transport = {send: (path, body, options, callbacks) => influxdb(body, callbacks)}
    writeApi = createWriteApi({influx: new InfluxDB({url: 'http://influxdb.test', transport}), org: '', bucket: 'db/autogen', tags: {}})
  })

  afterEach(() => {
    setLogger(previousLogger)
    jest.useRealTimers()
  })

  it.each([
    ['refuses connections for 10 minutes', 10, down],
    ['refuses connections for 55 minutes', 55, down],
    ['answers 503 with a short Retry-After for 10 minutes', 10,
      (body, callbacks) => callbacks.error(new HttpError(503, 'Service Unavailable', '', '1'))],
    ['does not answer for 10 minutes', 10,
      (body, callbacks) => setTimeout(() => callbacks.error(new Error('Request timed out')), 10 * SECOND)],
  ])('loses no point when InfluxDB %s', async (name, minutes, away) => {
    let n = 0
    const run = async (duration) => {
      for (let t = 0; t < duration; t += 10 * SECOND) {
        write(n++)
        await advance(10 * SECOND)
      }
    }
    await run(MINUTE)
    influxdb = away
    await run(minutes * MINUTE)
    influxdb = up
    await run(5 * MINUTE)

    expect(writeApi.counts().lost).toBe(0)
    const stopping = writeApi.close()
    await advance(SECOND)
    await stopping
    expect(sent().size).toBe(n)
    expect(writeApi.counts()).toEqual({published: n, delivered: n, lost: 0, pending: 0})
  })

  it('drops and counts the oldest points when the buffer is full', async () => {
    influxdb = down
    const total = 100 * 1000
    for (let n = 0; n < total; n++) {
      write(n)
      // Each full batch of 1000 lines is sent at once and fails.
      if (n % 1000 === 999) {
        await advance(SECOND)
        // The retry buffer limit plus one batch.
        expect(writeApi.counts().pending).toBeLessThanOrEqual(33 * 1000)
      }
    }
    const {lost, pending} = writeApi.counts()
    expect(lost).toBeGreaterThan(0)
    expect(lost + pending).toBe(total)

    influxdb = up
    const stopping = writeApi.close()
    await advance(SECOND)
    await stopping
    // Exactly the newest points are left.
    expect(written).toHaveLength(pending)
    expect(Math.min(...sent())).toBe(lost)
    expect(writeApi.counts()).toEqual({published: total, delivered: pending, lost, pending: 0})
  })

  it('counts a point as lost after one hour of failed retries', async () => {
    influxdb = down
    write(1)
    await advance(59 * MINUTE)
    expect(writeApi.counts()).toMatchObject({lost: 0, pending: 1})
    await advance(5 * MINUTE)
    expect(writeApi.counts()).toMatchObject({lost: 1, pending: 0})
  })

  it('spreads the retries at stop and still sends every waiting batch', async () => {
    let attempts = 0
    influxdb = (body, callbacks) => { attempts += 1; down(body, callbacks) }
    write(1)
    await advance(MINUTE)
    write(2)
    await advance(MINUTE)
    write(3)
    attempts = 0
    const stopping = writeApi.close()
    await advance(4 * SECOND)
    expect(attempts).toBeGreaterThan(10)
    expect(attempts).toBeLessThan(40)

    influxdb = up
    await advance(SECOND)
    await stopping
    expect(sent()).toEqual(new Set([1, 2, 3]))
  })

  it('retries the other waiting batches at stop when one retry hangs', async () => {
    influxdb = down
    write(1)
    await advance(MINUTE)
    write(2)
    await advance(MINUTE)
    // The first request at stop never gets an answer.
    let hung = null
    influxdb = (body, callbacks) => {
      if (hung) return up(body, callbacks)
      hung = {body, callbacks}
    }
    const stopping = writeApi.close()
    await advance(SECOND)
    expect(sent().size).toBe(1)
    expect(writeApi.counts().pending).toBe(1)

    up(hung.body, hung.callbacks)
    await advance(SECOND)
    await stopping
    expect(sent()).toEqual(new Set([1, 2]))
  })
})
