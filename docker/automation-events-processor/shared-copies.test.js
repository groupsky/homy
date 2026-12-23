const fs = require('fs')
const path = require('path')

// mqtt-influx and automation-events-processor each build from their own
// folder, so both hold a copy of these files. A fix must go in both copies.
const services = ['mqtt-influx', 'automation-events-processor']
const files = [
  'shutdown.js',
  'shutdown.test.js',
  'tracked-write-api.js',
  'tracked-write-api.test.js',
  'fake-broker.js',
  'shared-copies.test.js',
]

it.each(files)('%s is the same in both services', (file) => {
  const [one, other] = services.map((service) => fs.readFileSync(path.join(__dirname, '..', service, file), 'utf8'))
  expect(one).toBe(other)
})
