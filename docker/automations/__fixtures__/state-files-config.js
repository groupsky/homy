/**
 * `index.js` configuration used by `index-state.test.js`: bots with state
 * persistence on. The test sets STATE_DIR to its own temp folder.
 */
const counter = (name) => ({
  type: 'stateful-counter',
  incrementTopic: `test/${name}/in`,
  outputTopic: `test/${name}/out`
})

module.exports = {
  bots: {
    brokenState: counter('brokenState'),
    brokenControl: counter('brokenControl'),
    otherBrokenControl: counter('otherBrokenControl'),
    healthy: counter('healthy')
  },
  gates: {
    mqtt: {
      url: 'mqtt://test-broker',
      clientId: 'index-state-test'
    },
    state: {
      enabled: true,
      dir: process.env.STATE_DIR
    }
  }
}
