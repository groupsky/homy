// Field of the old reading (docker/modbus-serial/devices/autonics-tf3.js) →
// data point id of @ya-modbus/driver-autonics-tf3. Same register, scale and
// unit for each pair. The order is the old reader's.
//
// The driver gives an enum as the register number, the old reader as text.
//
// The old reader also had an object `device` with the model and the versions,
// but it wrote the device name over it before it published. So the data points
// model, product_number, hardware_version and software_version are not used.

// A number that is not in the list leaves the field out, as undefined did in
// the old reader's JSON.
const label = (id, labels) => (data) => labels[data[id]]

const TEMPERATURE_UNIT = {0: 'celsius', 1: 'fahrenheit'}
const mode = label('mode', {0: 'cooling', 1: 'heating'})

module.exports = {
  tempDivisor: 'temp_divisor',
  currentTemp: 'current_temp',
  targetTemp: 'target_temp',
  temperatureUnit: label('temperature_unit', TEMPERATURE_UNIT),
  inputs: 'inputs',
  s1Temp: 's1_temp',
  s2Temp: 's2_temp',
  s3Temp: 's3_temp',
  virtualTemp: 'virtual_temp',
  auxEnabled: 'aux_enabled',
  compEnabled: 'comp_enabled',
  // The bridge reads the settings (pg1, pg2, pg3 and mode) once and then adds
  // them to every message, as the old reader did. Until it could read them,
  // they are missing.
  pg1: {
    inputType: label('input_type', {
      0: 'ntc5k-1',
      1: 'ntc5k-0.1',
      2: 'ntc10k-1',
      3: 'ntc10k-0.1',
      4: 'dpt100-1',
      5: 'dpt100-0.1',
    }),
    input2Enabled: 'input2_enabled',
    input3Type: label('input3_type', {0: 'di', 1: 'temp'}),
    virtualTempRate: 'virtual_temp_rate',
    temperatureUnit: label('temperature_unit_setting', TEMPERATURE_UNIT),
    input1Correction: 'input1_correction',
    input2Correction: 'input2_correction',
    input3Correction: 'input3_correction',
    displayDelay: 'display_delay',
    defAuxOutput: label('def_aux_output', {0: 'def', 1: 'aux'}),
    auxOutput: label('aux_output', {0: 'off', 1: 'fan', 2: 'alarm'}),
    buzzer: 'buzzer',
  },
  pg2: {
    mode,
    hysteresis: 'hysteresis',
    offset: 'offset',
    highTempLimit: 'high_temp_limit',
    lowTempLimit: 'low_temp_limit',
    compressorStartupDelay: 'compressor_startup_delay',
    compressorMinCycleTime: 'compressor_min_cycle_time',
    compressorRestartDelay: 'compressor_restart_delay',
    compressorMinRunTime: 'compressor_min_run_time',
    compressorContinuousOperation: 'compressor_continuous_operation',
    alarmDelayAfterContinuousOperation: 'alarm_delay_after_continuous_operation',
    compressorOperationCycleWhenSensorBreak: 'compressor_operation_cycle_when_sensor_break',
    compressorDutyRateWhenSensorBreak: 'compressor_duty_rate_when_sensor_break',
  },
  pg3: {
    defrostMethod: label('defrost_method', {
      0: 'heater_time',
      1: 'hotgas_time',
      2: 'heater_temperature',
      3: 'hotgas_temperature',
    }),
    defrostCycle: 'defrost_cycle',
  },
  mode,
}
