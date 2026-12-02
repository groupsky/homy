const {spawn} = require('child_process')
const http = require('http')
const createBroker = require('./fake-broker')

// Runs the real service as a process with a fake MQTT broker and a fake
// InfluxDB, and stops it with SIGTERM like `docker stop` does (#1972). The
// child is a separate process, so MSW cannot see its requests: a local HTTP
// server stands in for InfluxDB.
describe('service stop', () => {
  let broker
  let influx
  let bodies
  let child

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
      messageFor: () => ({_bot: {name: 'boiler_controller'}, _tz: 1726325400000, reason: 'test_reason', controlMode: 'automatic', heaterState: true}),
    })
  })

  afterEach(async () => {
    if (child && child.exitCode === null) child.kill('SIGKILL')
    await Promise.all([broker.stop(), new Promise((resolve) => { influx.closeAllConnections(); influx.close(resolve) })])
  })

  it('sends the pending point on SIGTERM and exits 0 within 10 s', async () => {
    child = spawn('node', ['index.js'], {
      cwd: __dirname,
      env: {
        ...process.env,
        BROKER: broker.url,
        INFLUXDB_URL: `http://localhost:${influx.address().port}`,
        INFLUXDB_USERNAME: 'u',
        INFLUXDB_PASSWORD: 'p',
        INFLUXDB_DATABASE: 'homy',
      },
    })
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({code, signal})))
    await broker.subscribed(1)
    // Let the child handle the published message.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(bodies).toHaveLength(0)

    const start = Date.now()
    child.kill('SIGTERM')
    const {code, signal} = await exited

    expect(signal).toBeNull()
    expect(code).toBe(0)
    expect(Date.now() - start).toBeLessThan(10000)
    expect(bodies.join('\n')).toContain('reason=test_reason')
  }, 20000)
})
