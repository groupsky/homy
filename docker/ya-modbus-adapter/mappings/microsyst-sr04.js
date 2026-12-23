// Field of the old reading (docker/modbus-serial/devices/microsyst-sr04.js) →
// data point id of @ya-modbus/driver-microsyst-sr04. Same register, scale and
// unit for each pair. The order is the old reader's, so the JSON text of a
// reading is the same too.
//
// The bridge reads the settings (`configuration` and `communication`) once at
// its start and adds them to every message. The old reader read `configuration`
// again after each clock write.

// The driver joins the clock fields into one local time, for example
// "2026-12-23T11:12:09".
const clockField = (index) => ({clock}) => {
  if (typeof clock !== 'string') return undefined
  const value = Number(clock.split(/[-T:]/)[index])
  return Number.isNaN(value) ? null : value
}
const [year, month, day, hh, mm, ss] = [0, 1, 2, 3, 4, 5].map(clockField)

module.exports = {
  boilerLowE1: 'boiler_low_enabled',
  solar2E4: 'solar2_enabled',
  accumulE5: 'storage_tank_enabled',
  heatInstallationE6: 'heating_enabled',
  poolE7: 'pool_enabled',
  chimneyE8: 'stove_enabled',
  typeSens: 'sensor_type',
  trial: 'trial',
  prior: 'priority',
  sumWin: 'summer_winter',
  sensorError: 'sensor_error',
  adc2: 'adc2',
  adc3: 'adc3',
  t1: 't1_temperature',
  t2: 't2_temperature',
  t3: 't3_temperature',
  t4: 't4_temperature',
  t5: 't5_temperature',
  t6: 't6_temperature',
  t7: 't7_temperature',
  t8: 't8_temperature',
  configuration: {
    calibrationNtc5341k: 'calibration_ntc_53_41k',
    calibrationNtc2588k: 'calibration_ntc_2_588k',
    calibrationPt1000k: 'calibration_pt_1_000k',
    calibrationPt1385k: 'calibration_pt_1_385k',
    filter: 'filter',
    adcJump: 'adc_jump',
    jumpTime: 'jump_time',
    on1: 'heater_on1',
    off1: 'heater_off1',
    on2: 'heater_on2',
    off2: 'heater_off2',
    on3: 'heater_on3',
    off3: 'heater_off3',
    spT1: 't1_setpoint',
    maxT2: 't2_max',
    maxT3T4: 't3_t4_max',
    minT3T4: 't3_t4_min',
    freez: 'freeze',
    delta: 'delta',
    toler: 'tolerance',
    h: 'hysteresis',
    h2: 'hysteresis2',
    h3: 'hysteresis3',
    spT5: 't5_setpoint',
    spT7: 't7_setpoint',
    minT8: 't8_min',
    maxT8: 't8_max',
    freezT8: 't8_freeze',
    sheme: 'scheme',
    kickOff: 'kick_off',
    kickOn: 'kick_on',
    kickPause: 'kick_pause',
    kickTime: 'kick_time',
    time05C: 'time_05c',
    heatSp: 'heater_setpoint',
    trialTime: 'trial_time',
    dPoint: 'decimal_point',
  },
  communication: {
    address: 'address',
    // Coil 1000, "TX 9 bit". The driver shows it as the stop bits: 2 when set.
    nineBitMode: ({stop_bits: stopBits}) => stopBits === undefined ? undefined : stopBits === 2,
    parity: 'parity',
    baudRate: 'baud_rate',
    broadcast: 'broadcast',
  },
  outputs: {
    fast: 'fast',
    p1: 'output_p1',
    p2: 'output_p2',
    p3: 'output_p3',
    p4: 'output_p4',
    p5: 'output_p5',
    p6: 'output_p6',
    p7: 'output_p7',
    p8: 'output_p8',
  },
  timer: {
    ss,
    mm,
    hh,
    dayWeek: 'clock_week_day',
    day,
    month,
    // The old reading has the last two digits only.
    year: (data) => {
      const value = year(data)
      return typeof value === 'number' ? value % 100 : value
    },
  },
}
