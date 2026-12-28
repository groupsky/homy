const {afterEach, beforeEach, describe, expect, it, jest} = require('@jest/globals')
const http = require('http')
const path = require('path')
const zlib = require('zlib')
const {createWriteHandler, devicesFromBridgeConfig, toReading} = require('./adapter')
const {createInfluxWriter} = require('./influxdb')

const BRIDGE_CONFIG = require('../../config/ya-modbus/monitoring2.json')

// The two devices of the monitoring2 bus. For each: a real reading of the old
// reader (modbus-serial, devices/<type>.js) as one line of its NDJSON day file
// of 2026-12-28, with a made-up serial number, and the same values as the
// bridge publishes them, by data point id of the driver.
const TF3_OLD_LINE = '{"tempDivisor":10,"currentTemp":34.8,"targetTemp":32,"temperatureUnit":"celsius","inputs":577,' +
  '"s1Temp":34.7,"s2Temp":15.9,"s3Temp":36.9,"virtualTemp":34.8,"auxEnabled":true,"compEnabled":true,' +
  '"device":"heatpump-ctrl","pg1":{"inputType":"ntc5k-0.1","input2Enabled":true,"input3Type":"temp",' +
  '"virtualTempRate":3,"temperatureUnit":"celsius","input1Correction":0.6,"input2Correction":0,' +
  '"input3Correction":-0.6,"displayDelay":0.5,"defAuxOutput":"def","auxOutput":"off","buzzer":true},' +
  '"pg2":{"mode":"heating","hysteresis":2,"offset":3,"highTempLimit":40,"lowTempLimit":20,' +
  '"compressorStartupDelay":10,"compressorMinCycleTime":20,"compressorRestartDelay":10,"compressorMinRunTime":10,' +
  '"compressorContinuousOperation":0,"alarmDelayAfterContinuousOperation":2,' +
  '"compressorOperationCycleWhenSensorBreak":0,"compressorDutyRateWhenSensorBreak":50},' +
  '"pg3":{"defrostMethod":"heater_time","defrostCycle":0},"mode":"heating",' +
  '"_tz":1798437716676,"_ms":94,"_addr":50,"_type":"autonics-tf3"}'

const TF3_MESSAGE = {
  deviceId: 'heatpump-ctrl',
  timestamp: 1798437716676,
  readMs: 94,
  data: {
    current_temp: 34.8,
    target_temp: 32,
    temperature_unit: 0,
    inputs: 577,
    s1_temp: 34.7,
    s2_temp: 15.9,
    s3_temp: 36.9,
    virtual_temp: 34.8,
    temp_divisor: 10,
    aux_enabled: true,
    comp_enabled: true,
    product_number: 1234,
    hardware_version: 100,
    software_version: 100,
    model: 'TF33-34A-T',
    input_type: 1,
    input2_enabled: true,
    input3_type: 1,
    virtual_temp_rate: 3,
    temperature_unit_setting: 0,
    input1_correction: 0.6,
    input2_correction: 0,
    input3_correction: -0.6,
    display_delay: 0.5,
    def_aux_output: 0,
    aux_output: 0,
    buzzer: true,
    mode: 1,
    hysteresis: 2,
    offset: 3,
    high_temp_limit: 40,
    low_temp_limit: 20,
    compressor_startup_delay: 10,
    compressor_min_cycle_time: 20,
    compressor_restart_delay: 10,
    compressor_min_run_time: 10,
    compressor_continuous_operation: 0,
    alarm_delay_after_continuous_operation: 2,
    compressor_operation_cycle_when_sensor_break: 0,
    compressor_duty_rate_when_sensor_break: 50,
    defrost_method: 0,
    defrost_cycle: 0,
  },
}

// The driver's own points that the old reading never showed (see the mapping).
const TF3_NOT_IN_OLD = ['hardware_version', 'model', 'product_number', 'software_version']

// The `monitoring2` point of the old influxdb integration for that line, made
// with docker/modbus-serial/integrations/influxdb.js.
const TF3_OLD_POINT = 'monitoring2,bus=monitoring2,device.addr=50,device.name=heatpump-ctrl,device.type=autonics-tf3,' +
  'mode=heating,pg1.auxOutput=off,pg1.defAuxOutput=def,pg1.input3Type=temp,pg1.inputType=ntc5k-0.1,' +
  'pg1.temperatureUnit=celsius,pg2.mode=heating,pg3.defrostMethod=heater_time,' +
  'temperatureUnit=celsius auxEnabled=T,compEnabled=T,currentTemp=34.8,inputs=577,pg1.buzzer=T,' +
  'pg1.displayDelay=0.5,pg1.input1Correction=0.6,pg1.input2Correction=0,pg1.input2Enabled=T,' +
  'pg1.input3Correction=-0.6,pg1.virtualTempRate=3,pg2.alarmDelayAfterContinuousOperation=2,' +
  'pg2.compressorContinuousOperation=0,pg2.compressorDutyRateWhenSensorBreak=50,' +
  'pg2.compressorMinCycleTime=20,pg2.compressorMinRunTime=10,pg2.compressorOperationCycleWhenSensorBreak=0,' +
  'pg2.compressorRestartDelay=10,pg2.compressorStartupDelay=10,pg2.highTempLimit=40,pg2.hysteresis=2,' +
  'pg2.lowTempLimit=20,pg2.offset=3,pg3.defrostCycle=0,s1Temp=34.7,s2Temp=15.9,s3Temp=36.9,targetTemp=32,' +
  'tempDivisor=10,virtualTemp=34.8 1798437716676'

const METER_OLD_LINE = '{"serialNumber":4660,"address":77,"baudRate":9600,"softwareVersion":1.0199999809265137,' +
  '"hardwareVersion":1,"ctRate":0,"s0OutputRate":1000,"a3":5,"cycleTime":5,"av":229.8000030517578,' +
  '"bv":231.60000610351562,"cv":229.8000030517578,"gridFrequency":50.060001373291016,"ac":1.4500000476837158,' +
  '"bc":5.510000228881836,"cc":0.3799999952316284,"totalActivePower":1.4809999465942383,"ap":0.23800000548362732,' +
  '"bp":1.2200000286102295,"cp":0.02199999988079071,"totalReactivePower":0.6309999823570251,' +
  '"arp":0.18299999833106995,"brp":0.3659999966621399,"crp":0.08100000023841858,' +
  '"totalApparentPower":1.659000039100647,"aap":0.30000001192092896,"bap":1.2740000486373901,' +
  '"cap":0.08399999886751175,"totalPowerFactor":0.9200000166893005,"apf":0.7900000214576721,' +
  '"bpf":0.9599999785423279,"cpf":0.27000001072883606,"totalActiveEnergy":29083.310546875,' +
  '"aTotalActiveEnergy":11630.0703125,"bTotalActiveEnergy":9894.400390625,"cTotalActiveEnergy":7558.83984375,' +
  '"forwardActiveEnergy":29083.310546875,"aForwardActiveEnergy":11630.0703125,' +
  '"bForwardActiveEnergy":9894.400390625,"cForwardActiveEnergy":7558.83984375,"reverseActiveEnergy":0,' +
  '"aReverseActiveEnergy":0,"bReverseActiveEnergy":0,"cReverseActiveEnergy":0,' +
  '"totalReactiveEnergy":13515.419921875,"aTotalReactiveEnergy":4561.14013671875,' +
  '"bTotalReactiveEnergy":4577.14990234375,"cTotalReactiveEnergy":4377.1298828125,' +
  '"forwardReactiveEnergy":45.97999954223633,"aForwardReactiveEnergy":24.389999389648438,' +
  '"bForwardReactiveEnergy":20.920000076293945,"cForwardReactiveEnergy":0.6700000166893005,' +
  '"reverseReactiveEnergy":13469.4404296875,"aReverseReactiveEnergy":4536.75,' +
  '"bReverseReactiveEnergy":4556.22998046875,"cReverseReactiveEnergy":4376.4599609375,' +
  '"_tz":1798437718365,"_ms":421,"_addr":77,"_type":"or-we-516","device":"stab-em"}'

const METER_MESSAGE = {
  deviceId: 'stab-em',
  timestamp: 1798437718365,
  readMs: 421,
  data: {
    // 4660 is 0x1234, the first of the two registers
    serial_number: 0x12345678,
    device_address: 77,
    baud_rate: 9600,
    software_version: 1.0199999809265137,
    hardware_version: 1,
    ct_rate: 0,
    s0_output_rate: 1000,
    a3: 5,
    cycle_time: 5,
    voltage_l1: 229.8000030517578,
    voltage_l2: 231.60000610351562,
    voltage_l3: 229.8000030517578,
    frequency: 50.060001373291016,
    current_l1: 1.4500000476837158,
    current_l2: 5.510000228881836,
    current_l3: 0.3799999952316284,
    active_power_total: 1.4809999465942383,
    active_power_l1: 0.23800000548362732,
    active_power_l2: 1.2200000286102295,
    active_power_l3: 0.02199999988079071,
    reactive_power_total: 0.6309999823570251,
    reactive_power_l1: 0.18299999833106995,
    reactive_power_l2: 0.3659999966621399,
    reactive_power_l3: 0.08100000023841858,
    apparent_power_total: 1.659000039100647,
    apparent_power_l1: 0.30000001192092896,
    apparent_power_l2: 1.2740000486373901,
    apparent_power_l3: 0.08399999886751175,
    power_factor_total: 0.9200000166893005,
    power_factor_l1: 0.7900000214576721,
    power_factor_l2: 0.9599999785423279,
    power_factor_l3: 0.27000001072883606,
    active_energy_total: 29083.310546875,
    active_energy_l1: 11630.0703125,
    active_energy_l2: 9894.400390625,
    active_energy_l3: 7558.83984375,
    active_energy_forward: 29083.310546875,
    active_energy_forward_l1: 11630.0703125,
    active_energy_forward_l2: 9894.400390625,
    active_energy_forward_l3: 7558.83984375,
    active_energy_reverse: 0,
    active_energy_reverse_l1: 0,
    active_energy_reverse_l2: 0,
    active_energy_reverse_l3: 0,
    reactive_energy_total: 13515.419921875,
    reactive_energy_l1: 4561.14013671875,
    reactive_energy_l2: 4577.14990234375,
    reactive_energy_l3: 4377.1298828125,
    reactive_energy_forward: 45.97999954223633,
    reactive_energy_forward_l1: 24.389999389648438,
    reactive_energy_forward_l2: 20.920000076293945,
    reactive_energy_forward_l3: 0.6700000166893005,
    reactive_energy_reverse: 13469.4404296875,
    reactive_energy_reverse_l1: 4536.75,
    reactive_energy_reverse_l2: 4556.22998046875,
    reactive_energy_reverse_l3: 4376.4599609375,
  },
}

const METER_OLD_POINT = 'monitoring2,bus=monitoring2,device.addr=77,device.name=stab-em,device.type=or-we-516 a3=5,' +
  'aForwardActiveEnergy=11630.0703125,aForwardReactiveEnergy=24.389999389648438,aReverseActiveEnergy=0,' +
  'aReverseReactiveEnergy=4536.75,aTotalActiveEnergy=11630.0703125,aTotalReactiveEnergy=4561.14013671875,' +
  'aap=0.30000001192092896,ac=1.4500000476837158,address=77,ap=0.23800000548362732,apf=0.7900000214576721,' +
  'arp=0.18299999833106995,av=229.8000030517578,bForwardActiveEnergy=9894.400390625,' +
  'bForwardReactiveEnergy=20.920000076293945,bReverseActiveEnergy=0,bReverseReactiveEnergy=4556.22998046875,' +
  'bTotalActiveEnergy=9894.400390625,bTotalReactiveEnergy=4577.14990234375,bap=1.2740000486373901,' +
  'baudRate=9600,bc=5.510000228881836,bp=1.2200000286102295,bpf=0.9599999785423279,brp=0.3659999966621399,' +
  'bv=231.60000610351562,cForwardActiveEnergy=7558.83984375,cForwardReactiveEnergy=0.6700000166893005,' +
  'cReverseActiveEnergy=0,cReverseReactiveEnergy=4376.4599609375,cTotalActiveEnergy=7558.83984375,' +
  'cTotalReactiveEnergy=4377.1298828125,cap=0.08399999886751175,cc=0.3799999952316284,cp=0.02199999988079071,' +
  'cpf=0.27000001072883606,crp=0.08100000023841858,ctRate=0,cv=229.8000030517578,cycleTime=5,' +
  'forwardActiveEnergy=29083.310546875,forwardReactiveEnergy=45.97999954223633,' +
  'gridFrequency=50.060001373291016,hardwareVersion=1,reverseActiveEnergy=0,' +
  'reverseReactiveEnergy=13469.4404296875,s0OutputRate=1000,serialNumber=4660,' +
  'softwareVersion=1.0199999809265137,totalActiveEnergy=29083.310546875,totalActivePower=1.4809999465942383,' +
  'totalApparentPower=1.659000039100647,totalPowerFactor=0.9200000166893005,' +
  'totalReactiveEnergy=13515.419921875,totalReactivePower=0.6309999823570251 1798437718365'

const devices = devicesFromBridgeConfig(BRIDGE_CONFIG)
const [tf3, meter] = devices

// The old line without `_ms`: the adapter does not publish the read time.
const withoutMs = (line) => {
  // eslint-disable-next-line no-unused-vars
  const {_ms, ...rest} = JSON.parse(line)
  return rest
}

const CASES = [
  {type: 'autonics-tf3', device: tf3, oldLine: TF3_OLD_LINE, message: TF3_MESSAGE, point: TF3_OLD_POINT, notUsed: TF3_NOT_IN_OLD},
  {type: 'or-we-516', device: meter, oldLine: METER_OLD_LINE, message: METER_MESSAGE, point: METER_OLD_POINT, notUsed: []},
]

describe('the bridge config', () => {
  it('has the devices of the old reader\'s config, with the same port, settings and addresses', () => {
    const {modbus, devices: old} = require('../../config/modbus-serial/monitoring2.config')

    expect(BRIDGE_CONFIG.devices.map(({deviceId, driver, connection: {slaveId, port, baudRate, parity, interDeviceDelay}}) =>
      ({deviceId, driver, slaveId, port, baudRate, parity, interDeviceDelay}))).toStrictEqual(old.map(({name, address, type}) => ({
      deviceId: name,
      driver: `@ya-modbus/driver-${type}`,
      slaveId: address,
      port: modbus.port,
      ...modbus.portConfig,
      interDeviceDelay: modbus.msDelayBetweenDevices,
    })))
  })

  it('publishes the heat pump controller on a change and as often as the old reader without one', () => {
    const {devices: [{options}]} = require('../../config/modbus-serial/monitoring2.config')

    expect(BRIDGE_CONFIG.devices[0].publish).toStrictEqual({mode: 'on-change', heartbeat: options.maxMsBetweenReports})
    expect(BRIDGE_CONFIG.devices[1]).not.toHaveProperty('publish')
  })
})

describe.each(CASES)('the $type mapping', ({device, oldLine, message, notUsed}) => {
  it('gives the old reading, without _ms', () => {
    expect(toReading(message, device)).toStrictEqual(withoutMs(oldLine))
  })

  it('uses every data point of the message that the old reading had', () => {
    const read = new Set()
    const track = (target) => new Proxy(target, {
      get: (object, id) => { read.add(id); return object[id] },
    })
    toReading({...message, data: track(message.data)}, device)

    expect([...read, ...notUsed].sort()).toStrictEqual(Object.keys(message.data).sort())
  })
})

describe('the autonics-tf3 mapping', () => {
  const reading = (data) => toReading({...TF3_MESSAGE, data: {...TF3_MESSAGE.data, ...data}}, tf3)

  it('gives the old text for each enum value', () => {
    const texts = (id, count, field) => Array.from({length: count}, (_, i) => field(reading({[id]: i})))

    expect(texts('mode', 2, (r) => r.mode)).toStrictEqual(['cooling', 'heating'])
    expect(texts('mode', 2, (r) => r.pg2.mode)).toStrictEqual(['cooling', 'heating'])
    expect(texts('temperature_unit', 2, (r) => r.temperatureUnit)).toStrictEqual(['celsius', 'fahrenheit'])
    expect(texts('temperature_unit_setting', 2, (r) => r.pg1.temperatureUnit)).toStrictEqual(['celsius', 'fahrenheit'])
    expect(texts('input_type', 6, (r) => r.pg1.inputType))
      .toStrictEqual(['ntc5k-1', 'ntc5k-0.1', 'ntc10k-1', 'ntc10k-0.1', 'dpt100-1', 'dpt100-0.1'])
    expect(texts('input3_type', 2, (r) => r.pg1.input3Type)).toStrictEqual(['di', 'temp'])
    expect(texts('def_aux_output', 2, (r) => r.pg1.defAuxOutput)).toStrictEqual(['def', 'aux'])
    expect(texts('aux_output', 3, (r) => r.pg1.auxOutput)).toStrictEqual(['off', 'fan', 'alarm'])
    expect(texts('defrost_method', 4, (r) => r.pg3.defrostMethod))
      .toStrictEqual(['heater_time', 'hotgas_time', 'heater_temperature', 'hotgas_temperature'])
  })

  // The thermostat bot writes only in the mode `heating`, so a missing mode
  // must not look like one.
  it.each([
    ['an unknown mode', {mode: 7}],
    ['no mode, while the bridge has not read the settings', {mode: undefined}],
  ])('leaves the mode out for %s', (_, data) => {
    expect(reading(data)).not.toHaveProperty('mode')
    expect(reading(data).pg2).not.toHaveProperty('mode')
    expect(reading(data).targetTemp).toBe(32)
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

  // The settings of the old `monitoring2` service.
  it.each(CASES)('is the monitoring2 point of the old integration for $type', async ({device, message, point}) => {
    const influx = createInfluxWriter({
      url: `http://127.0.0.1:${server.address().port}`,
      username: 'writer',
      password: 'secret',
      database: 'homy',
      tags: {bus: 'monitoring2'},
      measurement: 'monitoring2',
    })
    influx.write(toReading(message, device))
    await influx.flush()

    expect(body).toBe(point)
  })
})

describe('the write topic', () => {
  const SUBSCRIBE_TOPIC = '/modbus/monitoring2/{name}/write'
  const WRITE = '/modbus/monitoring2/heatpump-ctrl/write'
  const SET = 'ya-modbus/heatpump-ctrl/set'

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

  it('is the full topic of the heat pump controller only, with no wildcard', () => {
    expect(writes.topics).toStrictEqual([WRITE])
  })

  it.each([20, 28.5, 40])('sends the water target %s to the set topic of the bridge', (targetTemp) => {
    send({targetTemp, _bot: {name: 'livingRoomThermostat'}, _tz: 1798437716676})

    expect(published).toStrictEqual([{topic: SET, payload: {target_temp: targetTemp}}])
    expect(errors).toHaveLength(0)
  })

  it('takes what the virtual-thermostat bot sends', async () => {
    const {bots} = require('../../config/automations/config')
    const bot = Object.values(bots).filter(({controllerWriteTopic}) => controllerWriteTopic)
    expect(bot).toHaveLength(1)
    const [{type, ...config}] = bot
    const now = Date.UTC(2026, 11, 28, 6, 0, 0)
    jest.useFakeTimers({now})
    const sent = []
    const callbacks = {}
    const instance = require(path.join('../automations/bots', type))('livingRoomThermostat', config)
    instance.start({
      mqtt: {
        subscribe: (topic, callback) => { callbacks[topic] = callback },
        publish: (topic, payload) => sent.push({topic, payload}),
      },
      persistedCache: {...instance.persistedCache.default},
    })

    // The adapter's own reading: its target (32) is far from what a warm room
    // needs, so the bot writes at its next check.
    expect(Object.keys(callbacks)).toContain('/modbus/monitoring2/heatpump-ctrl/reading')
    callbacks[config.roomTopic]({temperature: 24, last_seen: now})
    callbacks[config.outdoorTopic]({temperature: 10, time: new Date(now).toISOString()})
    callbacks['/modbus/monitoring2/heatpump-ctrl/reading'](toReading({...TF3_MESSAGE, timestamp: now}, tf3))
    jest.advanceTimersByTime(config.checkMs)

    const commands = sent.filter(({topic}) => topic === WRITE)
    expect(commands).toHaveLength(1)
    send({...commands[0].payload, _bot: {name: 'livingRoomThermostat'}, _tz: now})

    expect(published).toStrictEqual([{topic: SET, payload: {target_temp: commands[0].payload.targetTemp}}])
    expect(errors).toHaveLength(0)
  })

  it('takes every target the virtual-thermostat bot can send', () => {
    const {bots} = require('../../config/automations/config')
    const {minWater, maxWater} = Object.values(bots).find(({type}) => type === 'virtual-thermostat')
    send({targetTemp: minWater})
    send({targetTemp: maxWater})

    expect(published).toHaveLength(2)
  })

  it.each([
    ['the meter of this bus', '/modbus/monitoring2/stab-em/write'],
    ['a device of another bus', '/modbus/monitoring/heatpump-ctrl/write'],
    ['the reading topic', '/modbus/monitoring2/heatpump-ctrl/reading'],
    ['a longer topic', '/modbus/monitoring2/heatpump-ctrl/write/x'],
  ])('ignores %s', (_, topic) => {
    send({targetTemp: 30}, {topic})

    expect(published).toHaveLength(0)
  })

  it('ignores a retained message', () => {
    send({targetTemp: 30}, {retain: true})

    expect(published).toHaveLength(0)
  })

  it.each([
    ['not JSON', '{"targetTemp":'],
    ['null', null],
    ['an array', [30]],
    ['nothing to write', {_bot: 'x'}],
    ['an output', {compEnabled: false}],
    ['the mode', {mode: 'cooling'}],
    ['a setting next to the target', {targetTemp: 30, pg2: {hysteresis: 1}}],
    ['a data point id of the bridge', {target_temp: 30}],
    ['a target as text', {targetTemp: '30'}],
    ['a null target', {targetTemp: null}],
    ['a target below the limit', {targetTemp: 19.9}],
    ['a target above the limit', {targetTemp: 40.1}],
  ])('refuses and logs %s', (_, message) => {
    send(message)

    expect(published).toHaveLength(0)
    expect(errors).toHaveLength(1)
  })
})
