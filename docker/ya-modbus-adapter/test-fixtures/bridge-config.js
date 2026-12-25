// Loaded with `node --require` before index.js in index.stop.test.js: gives the
// service a bridge config at the fixed path it has in the container.
const fs = require('fs')

const CONFIG = JSON.stringify({
  topicPrefix: 'ya-modbus',
  devices: [{deviceId: 'boiler', driver: '@ya-modbus/driver-dds519mr', connection: {slaveId: 20}}],
})

fs.readFileSync = new Proxy(fs.readFileSync, {
  apply: (target, self, args) =>
    args[0] === '/etc/ya-modbus/config.json' ? CONFIG : Reflect.apply(target, self, args),
})
