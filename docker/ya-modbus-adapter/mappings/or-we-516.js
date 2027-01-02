// Field of the old reading (docker/modbus-serial/devices/or-we-516.js) → data
// point id of @ya-modbus/driver-or-we-516. Same holding register, scale and
// unit for each pair (V, A, Hz, kW, kvar, kVA, kWh, kvarh). The order is the
// old reader's, so the JSON text of a reading is the same too.

// a, b and c of the old names are the phases L1, L2 and L3.
const phases = (prefix) => [`${prefix}_l1`, `${prefix}_l2`, `${prefix}_l3`]

const [av, bv, cv] = phases('voltage')
const [ac, bc, cc] = phases('current')
const [ap, bp, cp] = phases('active_power')
const [arp, brp, crp] = phases('reactive_power')
const [aap, bap, cap] = phases('apparent_power')
const [apf, bpf, cpf] = phases('power_factor')

// The total and the three phases of one energy counter.
const energy = (field, id) => {
  const [a, b, c] = phases(id)
  const name = field[0].toUpperCase() + field.slice(1)
  return {[field]: id, [`a${name}`]: a, [`b${name}`]: b, [`c${name}`]: c}
}

module.exports = {
  // The driver joins both registers of the serial number. The old reader read
  // only the first one, the high half.
  serialNumber: ({serial_number: serial}) => serial === undefined ? undefined : Math.floor(serial / 0x10000),
  address: 'device_address',
  baudRate: 'baud_rate',
  softwareVersion: 'software_version',
  hardwareVersion: 'hardware_version',
  ctRate: 'ct_rate',
  s0OutputRate: 's0_output_rate',
  a3: 'a3',
  cycleTime: 'cycle_time',
  av, bv, cv,
  gridFrequency: 'frequency',
  ac, bc, cc,
  totalActivePower: 'active_power_total',
  ap, bp, cp,
  totalReactivePower: 'reactive_power_total',
  arp, brp, crp,
  totalApparentPower: 'apparent_power_total',
  aap, bap, cap,
  totalPowerFactor: 'power_factor_total',
  apf, bpf, cpf,
  ...energy('totalActiveEnergy', 'active_energy'),
  totalActiveEnergy: 'active_energy_total',
  ...energy('forwardActiveEnergy', 'active_energy_forward'),
  ...energy('reverseActiveEnergy', 'active_energy_reverse'),
  ...energy('totalReactiveEnergy', 'reactive_energy'),
  totalReactiveEnergy: 'reactive_energy_total',
  ...energy('forwardReactiveEnergy', 'reactive_energy_forward'),
  ...energy('reverseReactiveEnergy', 'reactive_energy_reverse'),
}
