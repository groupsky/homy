const {spawnSync} = require('child_process')
const {InfluxDB, Point} = require('@influxdata/influxdb-client')
const createShutdown = require('./shutdown')
const createWriteApi = require('./tracked-write-api')

// A real write API (the one the service uses) against MSW: no InfluxDB mock,
// so the tests show what is really sent over HTTP.
// MSW is an ES module: it is loaded with import(), which needs the test
// script's --experimental-vm-modules.
describe('shutdown', () => {
  let http, HttpResponse, server
  const url = 'http://influxdb.test'
  let bodies
  let statuses
  let gates

  const newWriteApi = () =>
    createWriteApi({influx: new InfluxDB({url, token: 't'}), org: '', bucket: 'db/autogen', tags: {}})
  const point = (name = 'm') => new Point(name).floatField('v', 1).timestamp(1000)

  beforeAll(async () => {
    const msw = await import('msw')
    const {setupServer} = await import('msw/node')
    http = msw.http
    HttpResponse = msw.HttpResponse
    server = setupServer()
    server.listen({onUnhandledRequest: 'error'})
  })
  afterAll(() => server.close())

  beforeEach(() => {
    bodies = []
    // One status per request; the last one repeats.
    statuses = [204]
    gates = []
    server.use(http.post(`${url}/api/v2/write`, async ({request}) => {
      bodies.push(await request.text())
      const status = statuses.length > 1 ? statuses.shift() : statuses[0]
      return new HttpResponse(null, {status})
    }))
  })

  afterEach(() => {
    gates.forEach((release) => release())
    server.resetHandlers()
  })

  it('sends a pending point before it exits', async () => {
    const writeApi = newWriteApi()
    writeApi.writePoints([point()])
    expect(bodies).toEqual([])

    const exit = jest.fn(() => { expect(bodies.join('')).toContain('m v=1') })
    await createShutdown({writeApis: [writeApi], exit, log: () => {}})('SIGTERM')

    expect(exit).toHaveBeenCalledWith(0)
  })

  it('sends a point that waits for a retry before it exits 0', async () => {
    statuses = [503, 204]
    const writeApi = newWriteApi()
    writeApi.writePoints([point()])

    const exit = jest.fn()
    await createShutdown({writeApis: [writeApi], exit, log: () => {}})('SIGTERM')

    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toContain('m v=1')
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('waits for a write that is still in flight before it exits 0', async () => {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    gates.push(release)
    server.use(http.post(`${url}/api/v2/write`, async ({request}) => {
      bodies.push(await request.text())
      await gate
      return new HttpResponse(null, {status: 204})
    }))
    const writeApi = newWriteApi()
    // The first flush leaves its HTTP write in flight; a second point is then
    // pending as well.
    writeApi.writePoints([point()])
    const events = []
    const exit = jest.fn((code) => events.push(`exit ${code}`))
    const stopping = createShutdown({writeApis: [writeApi], exit, log: () => {}})('SIGTERM')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(bodies).toHaveLength(1)
    expect(exit).not.toHaveBeenCalled()

    release()
    await stopping
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('exits 1 when InfluxDB rejects a point', async () => {
    // A 400 is not retried: the point is lost.
    statuses = [400]
    const writeApi = newWriteApi()
    writeApi.writePoints([point()])

    const exit = jest.fn()
    const log = jest.fn()
    await createShutdown({writeApis: [writeApi], exit, log})('SIGTERM')

    expect(exit).toHaveBeenCalledWith(1)
    expect(log).toHaveBeenCalledWith('Error closing the InfluxDB write API', expect.any(Error))
  })

  it('stops the input first and exits only once', async () => {
    const events = []
    const exit = jest.fn((c) => events.push(`exit ${c}`))
    const shutdown = createShutdown({
      writeApis: [{close: async () => { events.push('close') }}],
      stop: () => events.push('stop'),
      exit,
      log: () => {},
    })
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')])
    expect(events).toEqual(['stop', 'close', 'exit 0'])
  })

  it('flushes every write API even when MQTT is slow to close', async () => {
    const closed = []
    const writeApis = [1, 2].map((n) => ({close: async () => { closed.push(n) }}))
    const exit = jest.fn()
    // stop() never settles: the flush must not wait for it.
    await createShutdown({writeApis, stop: () => new Promise(() => {}), exit, log: () => {}, msTimeout: 3000})('SIGTERM')

    expect(closed).toEqual([1, 2])
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('waits for every write when one fails and is retried', async () => {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    gates.push(release)
    let bAttempts = 0
    server.use(http.post(`${url}/api/v2/write`, async ({request}) => {
      const body = await request.text()
      bodies.push(body)
      // The big first batch is the only one sent gzipped.
      if (request.headers.get('content-encoding') === 'gzip') {
        await gate
        return new HttpResponse(null, {status: 204})
      }
      bAttempts += 1
      return new HttpResponse(null, {status: bAttempts === 1 ? 503 : 204})
    }))
    const writeApi = newWriteApi()
    // A full batch (1000 points) is sent at once and stays in
    // flight behind the gate; the second point waits in the memory batch.
    writeApi.writePoints(Array.from({length: 1000}, (_, i) => point('slowa').tag('n', String(i))))
    for (let i = 0; i < 40 && bodies.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(bodies).toHaveLength(1)
    writeApi.writePoints([point('fastb')])
    const exit = jest.fn()
    const stopping = createShutdown({writeApis: [writeApi], exit, log: () => {}})('SIGTERM')
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(bAttempts).toBe(2)
    expect(exit).not.toHaveBeenCalled()

    release()
    await stopping
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('keeps retrying after two failures in a row', async () => {
    statuses = [503, 503, 204]
    const writeApi = newWriteApi()
    writeApi.writePoints([point()])

    const exit = jest.fn()
    await createShutdown({writeApis: [writeApi], exit, log: () => {}})('SIGTERM')

    expect(bodies).toHaveLength(3)
    expect(bodies[2]).toContain('m v=1')
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('does not wait longer than the timeout for a stuck InfluxDB', async () => {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    gates.push(release)
    let reached = 0
    server.use(http.post(`${url}/api/v2/write`, async () => {
      reached += 1
      await gate
      return new HttpResponse(null, {status: 204})
    }))
    const writeApi = newWriteApi()
    writeApi.writePoints([point()])

    const exit = jest.fn()
    const log = jest.fn()
    const start = Date.now()
    await createShutdown({writeApis: [writeApi], exit, log, msTimeout: 300})('SIGTERM')
    const took = Date.now() - start

    // The request reached the blocked handler and the exit came from the deadline.
    expect(reached).toBe(1)
    expect(took).toBeGreaterThanOrEqual(290)
    expect(took).toBeLessThan(2000)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('took more than 300 ms'))
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('writes the point when InfluxDB comes back 1 s after the stop began', async () => {
    const start = Date.now()
    server.use(http.post(`${url}/api/v2/write`, async ({request}) => {
      const body = await request.text()
      if (Date.now() - start < 1000) return HttpResponse.error()
      bodies.push(body)
      return new HttpResponse(null, {status: 204})
    }))
    const writeApi = newWriteApi()
    writeApi.writePoints([point()])

    const exit = jest.fn()
    await createShutdown({writeApis: [writeApi], exit, log: () => {}})('SIGTERM')

    expect(bodies.join('')).toContain('m v=1')
    expect(exit).toHaveBeenCalledWith(0)
  })

  it('retries an earlier batch while the last write hangs', async () => {
    const gate = new Promise((resolve) => { gates.push(resolve) })
    let attempts = 0
    let delivered = 0
    server.use(http.post(`${url}/api/v2/write`, async ({request}) => {
      // The big first batch is the only one sent gzipped.
      if (request.headers.get('content-encoding') === 'gzip') {
        attempts += 1
        if (attempts > 1) delivered += 1
        return new HttpResponse(null, {status: attempts === 1 ? 503 : 204})
      }
      await gate
      return new HttpResponse(null, {status: 204})
    }))
    const writeApi = newWriteApi()
    writeApi.writePoints(Array.from({length: 1000}, (_, i) => point('early').tag('n', String(i))))
    for (let i = 0; i < 40 && attempts === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(attempts).toBe(1)
    writeApi.writePoints([point('last')])

    const exit = jest.fn()
    await createShutdown({writeApis: [writeApi], exit, log: () => {}, msTimeout: 1500})('SIGTERM')

    expect(delivered).toBe(1)
    // The hung write was not saved.
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('exits 0 when the last write ends just before the cutoff and MQTT is slow to close', async () => {
    const writeApi = {close: () => new Promise((resolve) => setTimeout(resolve, 250))}
    const exit = jest.fn()
    await createShutdown({writeApis: [writeApi], stop: () => new Promise(() => {}), exit, log: () => {}, msTimeout: 300})('SIGTERM')

    expect(exit).toHaveBeenCalledWith(0)
  })

  // A separate process: Jest itself keeps the event loop alive and would hide a
  // process that ends before exit() is called.
  it('ends the process with the given code when MQTT never closes', () => {
    const script = `require('./shutdown')({
      writeApis: [{close: async () => {}}],
      stop: () => new Promise(() => {}),
    })('MQTT connection lost', 1)`
    const {status} = spawnSync('node', ['-e', script], {cwd: __dirname, timeout: 10000})
    expect(status).toBe(1)
  })

  it('exits with the given code after the flush', async () => {
    const writeApi = newWriteApi()
    writeApi.writePoints([point()])

    const exit = jest.fn(() => { expect(bodies.join('')).toContain('m v=1') })
    await createShutdown({writeApis: [writeApi], exit, log: () => {}})('MQTT connection lost', 1)

    expect(exit).toHaveBeenCalledWith(1)
  })
})
