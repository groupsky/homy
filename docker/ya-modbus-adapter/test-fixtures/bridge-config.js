// Loaded with `node --require` before index.js in index.stop.test.js: the
// service reads the bridge config at a fixed path in the container, and the
// test has its own file.
const fs = require('fs')

const {readFileSync} = fs
fs.readFileSync = (file, ...args) =>
  readFileSync(file === '/etc/ya-modbus/config.json' ? process.env.TEST_BRIDGE_CONFIG : file, ...args)
