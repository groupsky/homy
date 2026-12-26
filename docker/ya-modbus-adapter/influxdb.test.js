const {afterEach, beforeEach, describe, expect, it, jest} = require('@jest/globals')
const http = require('http')
const {createInfluxWriter} = require('./influxdb')

const READING = {v: 230, _tz: 1792281698680, _addr: 20, _type: 'dds519mr', device: 'boiler'}

describe('close of the InfluxDB writer', () => {
  let server
  let bodies
  // Answers one write request; replaced by the tests.
  let answer

  const status = (code, body = '') => (res) => {
    res.writeHead(code, {'content-type': 'application/json'})
    res.end(body)
  }

  beforeEach(async () => {
    // The client logs each failed write.
    jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    bodies = []
    answer = status(204)
    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        bodies.push(body)
        answer(res)
        server.emit('write')
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })

  const create = () => createInfluxWriter({
    url: `http://127.0.0.1:${server.address().port}`,
    username: 'writer',
    password: 'secret',
    database: 'homy',
    measurement: 'raw',
  })
  const nextWrite = () => new Promise((resolve) => server.once('write', resolve))

  it('sends the waiting points', async () => {
    const influx = create()
    influx.write(READING)
    influx.write({...READING, v: 231})

    await influx.close()

    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toMatch(/v=230 .*\n.*v=231 /)
  })

  it('has nothing to send for a reading without fields', async () => {
    const influx = create()
    influx.write({_tz: 1792281698680, _addr: 20, _type: 'dds519mr', device: 'boiler'})

    await influx.close()

    expect(bodies).toHaveLength(0)
  })

  it('sends the points that wait for a retry', async () => {
    const influx = create()
    answer = status(503)
    influx.write(READING)
    await expect(influx.flush()).rejects.toThrow()
    answer = status(204)

    await influx.close()

    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toContain('v=230')
  })

  it('tries again until InfluxDB works', async () => {
    const influx = create()
    answer = (res) => status(bodies.length < 3 ? 503 : 204)(res)
    influx.write(READING)

    await influx.close()

    expect(bodies).toHaveLength(3)
    expect(bodies[2]).toContain('v=230')
  })

  it('goes on trying while InfluxDB is away, so the time limit of the caller ends the wait', async () => {
    const influx = create()
    answer = status(503)
    influx.write(READING)

    let closed = false
    const closing = influx.close().then(() => { closed = true })
    while (bodies.length < 7) await nextWrite()
    expect(closed).toBe(false)

    answer = status(204)
    await closing
    expect(bodies.at(-1)).toContain('v=230')
  }, 20000)

  it('sends the other batches when InfluxDB refuses one', async () => {
    const influx = create()
    answer = status(503)
    for (const v of [1, 2, 3]) {
      influx.write({...READING, v})
      await expect(influx.flush()).rejects.toThrow()
    }
    bodies = []
    const written = []
    answer = (res) => {
      const body = bodies.at(-1)
      if (body.includes('v=3 ')) written.push(body)
      status(body.includes('v=3 ') ? 204 : 400)(res)
    }

    await expect(influx.close()).rejects.toThrow('2 points were not written')

    expect(written).toHaveLength(1)
  }, 20000)

  it('rejects when InfluxDB refuses the points', async () => {
    const influx = create()
    answer = status(400, '{"error":"partial write"}')
    influx.write(READING)

    await expect(influx.close()).rejects.toThrow('1 points were not written')

    expect(bodies).toHaveLength(1)
  })

  it('does not wait for points that were refused before the stop', async () => {
    const influx = create()
    answer = status(400, '{"error":"partial write"}')
    influx.write(READING)
    await expect(influx.flush()).rejects.toThrow()

    await influx.close()
  })

  it('waits for an earlier write and for a point written meanwhile', async () => {
    const influx = create()
    const waiting = []
    answer = (res) => waiting.push(res)
    influx.write(READING)
    const first = nextWrite()
    influx.flush()
    await first

    let closed = false
    const closing = influx.close().then(() => { closed = true })
    const second = nextWrite()
    influx.write({...READING, v: 231})
    await second
    status(204)(waiting[1])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(closed).toBe(false)

    status(204)(waiting[0])
    await closing
    expect(bodies[1]).toContain('v=231')
  })
})
