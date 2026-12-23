const {afterEach, beforeEach, describe, expect, it, jest} = require('@jest/globals')
const http = require('http')
const path = require('path')
const zlib = require('zlib')
const {createWriteHandler, devicesFromBridgeConfig, toReading} = require('./adapter')
const {createInfluxWriter} = require('./influxdb')

const BRIDGE_CONFIG = require('../../config/ya-modbus/solar.json')

// A real reading of the old reader (modbus-serial, devices/microsyst-sr04.js)
// as one line of its NDJSON day file of 2026-12-23.
const OLD_LINE = '{"boilerLowE1":true,"solar2E4":false,"accumulE5":false,"heatInstallationE6":false,"poolE7":false,' +
  '"chimneyE8":false,"typeSens":false,"trial":false,"prior":false,"sumWin":true,"sensorError":0,"adc2":343,"adc3":160,' +
  '"t1":46.9,"t2":52.2,"t3":11.8,"t4":null,"t5":null,"t6":21.7,"t7":null,"t8":null,' +
  '"configuration":{"calibrationNtc5341k":47,"calibrationNtc2588k":160,"calibrationPt1000k":106,' +
  '"calibrationPt1385k":556,"filter":5,"adcJump":20,"jumpTime":15,"on1":5,"off1":24,"on2":24,"off2":24,"on3":24,' +
  '"off3":24,"spT1":80,"maxT2":90,"maxT3T4":110,"minT3T4":30,"freez":-20,"delta":5,"toler":10,"h":3,"h2":3,"h3":3,' +
  '"spT5":80,"spT7":35,"minT8":50,"maxT8":110,"freezT8":1,"sheme":2,"kickOff":20,"kickOn":8,"kickPause":30,' +
  '"kickTime":3,"time05C":60,"heatSp":40,"trialTime":250,"dPoint":1},' +
  '"communication":{"address":1,"nineBitMode":false,"parity":"none","baudRate":9600,"broadcast":false},' +
  '"outputs":{"fast":false,"p1":false,"p2":false,"p3":false,"p4":false,"p5":false,"p6":false,"p7":false,"p8":false},' +
  '"timer":{"ss":9,"mm":12,"hh":11,"dayWeek":3,"day":23,"month":12,"year":26},' +
  '"_tz":1798017122754,"_ms":275,"_addr":1,"_type":"microsyst-sr04","device":"solar_heater"}'

// The `xymd1` point of the old influxdb integration for that line, made with
// docker/modbus-serial/integrations/influxdb.js.
const OLD_POINT = 'xymd1,bus=monitoring,communication.parity=none,device.addr=1,device.name=solar_heater,device.type=microsyst-sr04 ' +
  'accumulE5=F,adc2=343,adc3=160,boilerLowE1=T,chimneyE8=F,communication.address=1,' +
  'communication.baudRate=9600,communication.broadcast=F,communication.nineBitMode=F,' +
  'configuration.adcJump=20,configuration.calibrationNtc2588k=160,configuration.calibrationNtc5341k=47,' +
  'configuration.calibrationPt1000k=106,configuration.calibrationPt1385k=556,configuration.dPoint=1,' +
  'configuration.delta=5,configuration.filter=5,configuration.freez=-20,configuration.freezT8=1,' +
  'configuration.h=3,configuration.h2=3,configuration.h3=3,configuration.heatSp=40,' +
  'configuration.jumpTime=15,configuration.kickOff=20,configuration.kickOn=8,configuration.kickPause=30,' +
  'configuration.kickTime=3,configuration.maxT2=90,configuration.maxT3T4=110,configuration.maxT8=110,' +
  'configuration.minT3T4=30,configuration.minT8=50,configuration.off1=24,configuration.off2=24,' +
  'configuration.off3=24,configuration.on1=5,configuration.on2=24,configuration.on3=24,' +
  'configuration.sheme=2,configuration.spT1=80,configuration.spT5=80,configuration.spT7=35,' +
  'configuration.time05C=60,configuration.toler=10,configuration.trialTime=250,heatInstallationE6=F,' +
  'outputs.fast=F,outputs.p1=F,outputs.p2=F,outputs.p3=F,outputs.p4=F,outputs.p5=F,outputs.p6=F,' +
  'outputs.p7=F,outputs.p8=F,poolE7=F,prior=F,sensorError=0,solar2E4=F,sumWin=T,t1=46.9,t2=52.2,t3=11.8,' +
  't6=21.7,timer.day=23,timer.dayWeek=3,timer.hh=11,timer.mm=12,timer.month=12,timer.ss=9,timer.year=26,' +
  'trial=F,typeSens=F' +
  ' 1798017122754'

// The same values as the bridge publishes them, by data point id of
// @ya-modbus/driver-microsyst-sr04.
const MESSAGE = {
  deviceId: 'solar_heater',
  timestamp: 1798017122754,
  readMs: 180,
  data: {
    boiler_low_enabled: true,
    solar2_enabled: false,
    storage_tank_enabled: false,
    heating_enabled: false,
    pool_enabled: false,
    stove_enabled: false,
    sensor_type: false,
    trial: false,
    priority: false,
    summer_winter: true,
    sensor_error: 0,
    adc2: 343,
    adc3: 160,
    t1_temperature: 46.9,
    t2_temperature: 52.2,
    t3_temperature: 11.8,
    t4_temperature: null,
    t5_temperature: null,
    t6_temperature: 21.7,
    t7_temperature: null,
    t8_temperature: null,
    fast: false,
    output_p1: false,
    output_p2: false,
    output_p3: false,
    output_p4: false,
    output_p5: false,
    output_p6: false,
    output_p7: false,
    output_p8: false,
    clock: '2026-12-23T11:12:09',
    clock_week_day: 3,
    calibration_ntc_53_41k: 47,
    calibration_ntc_2_588k: 160,
    calibration_pt_1_000k: 106,
    calibration_pt_1_385k: 556,
    filter: 5,
    adc_jump: 20,
    jump_time: 15,
    heater_on1: 5,
    heater_off1: 24,
    heater_on2: 24,
    heater_off2: 24,
    heater_on3: 24,
    heater_off3: 24,
    t1_setpoint: 80,
    t2_max: 90,
    t3_t4_max: 110,
    t3_t4_min: 30,
    freeze: -20,
    delta: 5,
    tolerance: 10,
    hysteresis: 3,
    hysteresis2: 3,
    hysteresis3: 3,
    t5_setpoint: 80,
    t7_setpoint: 35,
    t8_min: 50,
    t8_max: 110,
    t8_freeze: 1,
    scheme: 2,
    kick_off: 20,
    kick_on: 8,
    kick_pause: 30,
    kick_time: 3,
    time_05c: 60,
    heater_setpoint: 40,
    trial_time: 250,
    decimal_point: 1,
    stop_bits: 1,
    parity: 'none',
    baud_rate: 9600,
    broadcast: false,
    address: 1,
  },
}

const devices = devicesFromBridgeConfig(BRIDGE_CONFIG)
const [device] = devices
const withData = (data) => ({...MESSAGE, data: {...MESSAGE.data, ...data}})

// The old line without `_ms`: the adapter does not publish the read time.
const EXPECTED = (() => {
  // eslint-disable-next-line no-unused-vars
  const {_ms, ...rest} = JSON.parse(OLD_LINE)
  return rest
})()

describe('the microsyst-sr04 mapping', () => {
  it('gives the old reading, without _ms', () => {
    const reading = toReading(MESSAGE, device)

    expect(reading).toStrictEqual(EXPECTED)
    // Same keys in the same order, so the text is the same too.
    expect(JSON.stringify(reading)).toBe(JSON.stringify(EXPECTED))
  })

  it('uses every data point of the message', () => {
    const read = new Set()
    const data = new Proxy(MESSAGE.data, {
      get: (target, id) => { read.add(id); return target[id] },
    })
    toReading({...MESSAGE, data}, device)

    expect([...read].sort()).toStrictEqual(Object.keys(MESSAGE.data).sort())
  })

  it('gives different values to the right fields', () => {
    const reading = toReading(withData({
      stop_bits: 2, parity: 'even', baud_rate: 19200, broadcast: true,
      output_p1: true, output_p6: true, hysteresis2: 1.5,
      clock: '2005-01-02T03:04:05', clock_week_day: 0,
    }), device)

    expect(reading.communication).toStrictEqual({address: 1, nineBitMode: true, parity: 'even', baudRate: 19200, broadcast: true})
    expect(reading.outputs).toMatchObject({p1: true, p2: false, p6: true, p7: false})
    expect(reading.configuration).toMatchObject({h: 3, h2: 1.5, h3: 3})
    expect(reading.timer).toStrictEqual({ss: 5, mm: 4, hh: 3, dayWeek: 0, day: 2, month: 1, year: 5})
  })

  it('leaves the settings out while the bridge has not read them', () => {
    const settings = [...Object.values(device.mapping.configuration), 'stop_bits', 'parity', 'baud_rate', 'broadcast', 'address']
    const data = Object.fromEntries(Object.entries(MESSAGE.data).filter(([id]) => !settings.includes(id)))
    const reading = toReading({...MESSAGE, data}, device)

    expect(reading).not.toHaveProperty('configuration')
    expect(reading).not.toHaveProperty('communication')
    expect(reading.t1).toBe(46.9)
    expect(reading.timer).toStrictEqual(EXPECTED.timer)
  })

  it('leaves the timer out without a clock', () => {
    // eslint-disable-next-line no-unused-vars
    const {clock, clock_week_day, ...data} = MESSAGE.data

    expect(toReading({...MESSAGE, data}, device)).not.toHaveProperty('timer')
  })
})

describe('the InfluxDB point', () => {
  let server
  let body

  beforeEach(async () => {
    const chunks = []
    server = http.createServer((req, res) => {
      req.on('data', (chunk) => { chunks.push(chunk) })
      req.on('end', () => {
        // The client compresses a body of 1000 bytes or more.
        const raw = Buffer.concat(chunks)
        body = (req.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw).toString()
        res.writeHead(204)
        res.end()
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  })

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  // The settings of the old `solar` service: measurement xymd1, bus=monitoring.
  it('is the xymd1 point of the old integration', async () => {
    const influx = createInfluxWriter({
      url: `http://127.0.0.1:${server.address().port}`,
      username: 'writer',
      password: 'secret',
      database: 'homy',
      tags: {bus: 'monitoring'},
      measurement: 'xymd1',
    })
    influx.write(toReading(MESSAGE, device))
    await influx.flush()

    expect(body).toBe(OLD_POINT)
  })
})

describe('the write topic', () => {
  const SUBSCRIBE_TOPIC = '/modbus/monitoring/{name}/write'
  const WRITE = '/modbus/monitoring/solar_heater/write'
  const SET = 'ya-modbus/solar_heater/set'
  // Wed 2026-12-23 11:12:09
  const TIMER = {ss: 9, mm: 12, hh: 11, dayWeek: 3, day: 23, month: 12, year: 26}

  let published
  let errors
  let writes

  beforeEach(() => {
    published = []
    errors = []
    jest.spyOn(console, 'error').mockImplementation((...args) => errors.push(args.join(' ')))
    jest.spyOn(console, 'log').mockImplementation(() => {})
    writes = createWriteHandler({
      devices,
      subscribeTopic: SUBSCRIBE_TOPIC,
      publish: (topic, payload) => published.push({topic, payload: JSON.parse(payload)}),
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  const send = (message, {topic = WRITE, retain = false} = {}) =>
    writes.handle(topic, Buffer.from(typeof message === 'string' ? message : JSON.stringify(message)), {retain})

  it('is the full topic of this bus\'s own device, with no wildcard', () => {
    expect(writes.topics).toStrictEqual([WRITE])
  })

  it('sends the clock to the set topic of the bridge', () => {
    send({timer: TIMER, _bot: {name: 'syncClockSolar'}, _tz: 1798017129000})

    expect(published).toStrictEqual([{topic: SET, payload: {clock: '2026-12-23T11:12:09'}}])
    expect(errors).toHaveLength(0)
  })

  it('pads one-digit fields', () => {
    send({timer: {ss: 5, mm: 4, hh: 3, dayWeek: 0, day: 2, month: 1, year: 5}})

    expect(published[0].payload).toStrictEqual({clock: '2005-01-02T03:04:05'})
  })

  it('takes what the sr04-sync-clock bot sends, and the clock is the bot\'s local time', async () => {
    const {bots} = require('../../config/automations/config')
    const {type, ...config} = Object.values(bots).find((bot) => bot.type === 'sr04-sync-clock')
    const createBot = require(path.join('../automations/bots', type))
    const sent = []
    let onReading
    // Wed 2026-12-23 09:12:20 UTC, 11:12:20 in Europe/Sofia
    jest.useFakeTimers({now: Date.UTC(2026, 11, 23, 9, 12, 20)})
    await createBot('syncClockSolar', config).start({
      mqtt: {
        subscribe: async (topic, callback) => { onReading = {topic, callback} },
        publish: (topic, payload) => sent.push({topic, payload}),
      },
    })

    // The adapter's own reading, with a clock one hour ahead, starts the write.
    expect(onReading.topic).toBe('/modbus/monitoring/solar_heater/reading')
    onReading.callback(toReading({...withData({clock: '2026-12-23T12:12:20'}), timestamp: Date.now()}, device))
    expect(sent).toHaveLength(1)
    send(sent[0].payload, {topic: sent[0].topic})

    expect(published).toStrictEqual([{topic: SET, payload: {clock: '2026-12-23T11:12:20'}}])
  })

  it.each([
    ['a device of the monitoring bus', '/modbus/monitoring/thermostat-martin/write'],
    ['a relay board of the monitoring bus', '/modbus/monitoring/relays32-47/write'],
    ['the reading topic', '/modbus/monitoring/solar_heater/reading'],
    ['a longer topic', '/modbus/monitoring/solar_heater/write/x'],
  ])('ignores %s', (_, topic) => {
    send({timer: TIMER}, {topic})

    expect(published).toHaveLength(0)
  })

  it('ignores a retained message', () => {
    send({timer: TIMER}, {retain: true})

    expect(published).toHaveLength(0)
  })

  it.each([
    ['not JSON', '{"timer":'],
    ['null', null],
    ['an array', [TIMER]],
    ['nothing to write', {_bot: 'x'}],
    ['a setting', {configuration: {spT1: 90}}],
    ['a setting next to the timer', {timer: TIMER, configuration: {spT1: 90}}],
    ['an output', {outputs: {p1: true}}],
    ['a data point id of the bridge', {clock: '2026-12-23T11:12:09'}],
    ['a timer that is not an object', {timer: '11:12:09'}],
    ['a missing field', {timer: {...TIMER, ss: undefined}}],
    ['an unknown field', {timer: {...TIMER, ms: 1}}],
    ['a value out of range', {timer: {...TIMER, hh: 24}}],
    ['a value that is not a whole number', {timer: {...TIMER, mm: '12'}}],
    ['a date that does not exist', {timer: {...TIMER, day: 31, month: 2}}],
    ['a week day of another date', {timer: {...TIMER, dayWeek: 4}}],
  ])('refuses and logs %s', (_, message) => {
    send(message)

    expect(published).toHaveLength(0)
    expect(errors).toHaveLength(1)
  })
})

describe('the write settings', () => {
  const config = (extra) => ({devices: [{...BRIDGE_CONFIG.devices[0], ...extra}]})

  it('take no write topic for a device without allowWrites', () => {
    const readOnly = devicesFromBridgeConfig(config({allowWrites: false}))

    expect(createWriteHandler({devices: readOnly, publish: () => {}}).topics).toStrictEqual([])
  })

  it('stop the start when a device allows writes and its type has no write function', () => {
    expect(() => devicesFromBridgeConfig(config({driver: '@ya-modbus/driver-ex9em'}))).toThrow('writes/ex9em.js')
  })

  it.each([undefined, '/modbus/monitoring/+/write'])('stop the start when SUBSCRIBE_TOPIC is %s', (subscribeTopic) => {
    expect(() => createWriteHandler({devices, subscribeTopic, publish: () => {}})).toThrow('SUBSCRIBE_TOPIC')
  })
})
