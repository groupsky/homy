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
  const point = () => new Point('m').floatField('v', 1).timestamp(1000)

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

  it('does not wait longer than the timeout for a stuck InfluxDB', async () => {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    gates.push(release)
    server.use(http.post(`${url}/api/v2/write`, async () => {
      await gate
      return new HttpResponse(null, {status: 204})
    }))
    const writeApi = newWriteApi()
    writeApi.writePoints([point()])

    const exit = jest.fn()
    const start = Date.now()
    await createShutdown({writeApis: [writeApi], exit, log: () => {}, msTimeout: 300})('SIGTERM')

    expect(Date.now() - start).toBeLessThan(2000)
    expect(exit).toHaveBeenCalledWith(1)
  })
})
