const {afterEach, beforeEach, describe, expect, it} = require('@jest/globals')
const {spawn} = require('child_process')
const {once} = require('events')
const fs = require('fs')
const http = require('http')
const net = require('net')
const os = require('os')
const path = require('path')
// The packet codec of the mqtt client, so its version always fits.
const mqttPacket = require(require.resolve('mqtt-packet', {paths: [require.resolve('mqtt')]}))

const HOST = '127.0.0.1'
const DATA_TOPIC = 'ya-modbus/boiler/data'
const READING_TOPIC = '/modbus/secondary/boiler/reading'

// Runs the real service as a process, with a small MQTT broker and a stand-in
// for InfluxDB, and stops it in the ways it stops in production (#2114).
describe('service stop', () => {
  let dir
  let broker
  let sockets
  let onPacket
  let influx
  // The bodies of the write requests, and whether InfluxDB answers one.
  let bodies
  let influxAnswers
  let child

  const send = (packet) => sockets.at(-1).write(mqttPacket.generate(packet))

  // Resolves with the first packet from the service that matches.
  const packetFrom = (matches) => new Promise((resolve) => {
    const previous = onPacket
    onPacket = (packet) => {
      previous(packet)
      if (matches(packet)) resolve(packet)
    }
  })

  beforeEach(async () => {
    sockets = []
    bodies = []
    influxAnswers = () => true
    onPacket = () => {}
    broker = net.createServer((socket) => {
      sockets.push(socket)
      socket.on('error', () => {})
      const parser = mqttPacket.parser()
      parser.on('packet', (packet) => {
        if (packet.cmd === 'connect') {
          send({cmd: 'connack', returnCode: 0, sessionPresent: false})
        }
        if (packet.cmd === 'subscribe') {
          send({cmd: 'suback', messageId: packet.messageId, granted: packet.subscriptions.map(() => 0)})
        }
        onPacket(packet)
      })
      socket.on('data', (chunk) => parser.parse(chunk))
    })
    influx = http.createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        bodies.push(body)
        influx.emit('write')
        if (!influxAnswers(body)) return
        res.writeHead(204)
        res.end()
      })
    })
    await Promise.all([broker, influx].map((server) => new Promise((resolve) => server.listen(0, HOST, resolve))))

    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-modbus-adapter-'))
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      topicPrefix: 'ya-modbus',
      devices: [{deviceId: 'boiler', driver: '@ya-modbus/driver-dds519mr', connection: {slaveId: 20}}],
    }))
  })

  afterEach(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await once(child, 'exit')
    }
    for (const socket of sockets) socket.destroy()
    influx.closeAllConnections()
    await Promise.all([broker, influx].map((server) => new Promise((resolve) => server.close(resolve))))
    fs.rmSync(dir, {recursive: true, force: true})
  })

  // Sends one bridge message and waits until the service has handled it.
  const reading = async (voltage) => {
    const published = packetFrom((p) => p.cmd === 'publish' && p.topic === READING_TOPIC &&
      JSON.parse(p.payload.toString()).v === voltage)
    send({
      cmd: 'publish',
      topic: DATA_TOPIC,
      qos: 0,
      dup: false,
      retain: false,
      payload: JSON.stringify({deviceId: 'boiler', timestamp: 1792281698680, data: {voltage}}),
    })
    await published
  }

  // Starts the service and gives it one reading, which then waits in the batch
  // of the InfluxDB client. Returns the promise of the exit in an object: an
  // async function that returns the promise itself would wait for the exit.
  const start = async (env = {}) => {
    const subscribed = packetFrom((p) => p.cmd === 'subscribe')
    child = spawn(process.execPath, ['index.js'], {
      cwd: __dirname,
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH,
        // As in the Dockerfile.
        NODE_OPTIONS: '--unhandled-rejections=strict',
        BRIDGE_CONFIG: path.join(dir, 'config.json'),
        BROKER: `mqtt://${HOST}:${broker.address().port}`,
        TOPIC: '/modbus/secondary/{name}/reading',
        RAW_DIR: dir,
        COLLECTION: 'secondary',
        SERVICE_NAME: 'secondary-adapter',
        INFLUXDB_URL: `http://${HOST}:${influx.address().port}`,
        INFLUXDB_DATABASE: 'homy',
        INFLUXDB_TAGS: '{"bus":"secondary"}',
        INFLUXDB_MEASUREMENT: 'raw',
        ...env,
      },
    })
    const exited = once(child, 'exit').then(([code, signal]) => ({code, signal, at: Date.now()}))
    await subscribed
    await reading(230)
    expect(bodies).toHaveLength(0)
    return {exited}
  }

  const STOPS = [
    {name: 'SIGTERM', stop: () => child.kill('SIGTERM'), code: 0},
    {name: 'a lost broker connection', stop: () => sockets.at(-1).destroy(), code: 1},
  ]

  it.each(STOPS)('sends the waiting point on $name, then exits', async ({stop, code}) => {
    const {exited} = await start()

    stop()

    expect(await exited).toMatchObject({code, signal: null})
    expect(bodies.join('\n')).toBe('raw,bus=secondary,device.addr=20,device.name=boiler,device.type=dds519mr ' +
      'v=230 1792281698680')
  }, 20000)

  it.each(STOPS)('exits before docker kills it on $name when InfluxDB does not answer', async ({stop}) => {
    influxAnswers = () => false
    const {exited} = await start()

    const from = Date.now()
    stop()

    const {code, signal, at} = await exited
    expect({code, signal}).toStrictEqual({code: 1, signal: null})
    // It did try, and `docker stop` waits 10 s.
    expect(bodies).toHaveLength(1)
    expect(at - from).toBeLessThan(8000)
  }, 20000)

  it('still handles the readings that come while it waits for InfluxDB', async () => {
    influxAnswers = (body) => body.includes('v=231')
    const {exited} = await start()
    const firstWrite = once(influx, 'write')
    child.kill('SIGTERM')
    await firstWrite

    await reading(231)

    // The first write never gets its answer, so the exit code is 1.
    expect(await exited).toMatchObject({code: 1, signal: null})
    expect(bodies.join('\n')).toContain('v=231')
  }, 20000)

  it('exits at once on a lost broker connection without InfluxDB', async () => {
    const {exited} = await start({INFLUXDB_URL: ''})

    const from = Date.now()
    sockets.at(-1).destroy()

    const {code, at} = await exited
    expect(code).toBe(1)
    expect(at - from).toBeLessThan(1000)
  }, 20000)
})
