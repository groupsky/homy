const {spawn} = require('child_process')
const http = require('http')
const createBroker = require('./fake-broker')

// Runs the real service as a process with a fake MQTT broker and a fake
// InfluxDB. It is stopped with SIGTERM like `docker stop` does (#1972), or by a
// dropped broker connection (#2097). The child is a separate process, so MSW
// cannot see its requests: a local HTTP server stands in for InfluxDB.
describe('service stop', () => {
  let broker
  let influx
  let bodies
  let child
  let output

  beforeEach(async () => {
    bodies = []
    influx = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        bodies.push(body)
        res.statusCode = 204
        res.end()
      })
    })
    await new Promise((resolve) => influx.listen(0, 'localhost', resolve))
    broker = await createBroker({
      messageFor: (clientId) => ({_type: 'power-dip', state: `from-${clientId}`, durationMs: 5, readings: [], _tz: 1700000000000}),
    })
  })

  afterEach(async () => {
    if (child && child.exitCode === null) child.kill('SIGKILL')
    await Promise.all([broker.stop(), new Promise((resolve) => { influx.closeAllConnections(); influx.close(resolve) })])
  })

  // Starts the service and resolves when a point waits in its memory. The
  // result holds a promise for the exit code and signal.
  const startWithWaitingPoint = async () => {
    child = spawn('node', ['index.js'], {
      cwd: __dirname,
      env: {
        ...process.env,
        BROKER: broker.url,
        INFLUXDB_URL: `http://localhost:${influx.address().port}`,
        INFLUXDB_TOKEN: 't',
        INFLUXDB_DATABASE: 'homy',
        INSTANCES: JSON.stringify([
          {clientId: 'bridge-one', topic: '/one/+', converter: 'power-dip'},
          {clientId: 'bridge-two', topic: '/two/+', converter: 'power-dip'},
        ]),
      },
    })
    output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({code, signal})))
    await broker.subscribed(2)
    // Let the child handle the two published messages.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(bodies).toHaveLength(0)
    return {exited}
  }

  it('sends the points of every bridge on SIGTERM and exits 0 within 10 s', async () => {
    const {exited} = await startWithWaitingPoint()

    const start = Date.now()
    child.kill('SIGTERM')
    const {code, signal} = await exited

    expect(signal).toBeNull()
    expect(code).toBe(0)
    expect(Date.now() - start).toBeLessThan(10000)
    const sent = bodies.join('\n')
    expect(sent).toContain('state=from-bridge-one')
    expect(sent).toContain('state=from-bridge-two')
  }, 20000)

  it('sends the waiting points when the broker connection drops, then exits 1', async () => {
    const {exited} = await startWithWaitingPoint()

    await broker.stop()
    const {code, signal} = await exited

    expect(signal).toBeNull()
    expect(code).toBe(1)
    const sent = bodies.join('\n')
    expect(sent).toContain('state=from-bridge-one')
    expect(sent).toContain('state=from-bridge-two')
  }, 20000)

  it('exits 1 within the shutdown limit when InfluxDB is away too', async () => {
    const {exited} = await startWithWaitingPoint()
    await new Promise((resolve) => { influx.closeAllConnections(); influx.close(resolve) })

    const start = Date.now()
    await broker.stop()
    const {code, signal} = await exited

    expect(signal).toBeNull()
    expect(code).toBe(1)
    // It tried until the 5 s cutoff, and is well under the 10 s of `docker stop`.
    expect(Date.now() - start).toBeGreaterThan(4500)
    expect(Date.now() - start).toBeLessThan(8000)
    expect(bodies).toHaveLength(0)
    // The MQTT client does not connect again during the flush.
    expect(output).not.toMatch(/reconnected/i)
  }, 20000)
})
