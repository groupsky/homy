/**
 * An MQTT mock with a siren behind it that behaves as #2100 describes: it
 * takes only the first key of a command, and reports `latencyMs` later. It
 * never reports its duration.
 */
module.exports = (jest, {
  stateTopic = 'z2m/house1/floor1-alarm',
  commandTopic = 'z2m/house1/floor1-alarm/set',
  latencyMs = 0,
  echoMs = 0, // subscribers of the command topic see each command this much later
  silent = false, // it never reports anything
  maxSec = Infinity, // it stops by itself after this time
  neverStops = false, // it ignores its duration
  dropAlarms = 0, // the first alarm commands do not reach it
  dropStops = 0 // the first stop commands do not reach it
} = {}) => {
  const callbacks = {}
  const state = { alarm: false, volume: 'medium', melody: 1 }
  let duration = 10
  let offTimer = null
  const deliver = (topic, payload) => Promise.all((callbacks[topic] || []).map((cb) => cb(payload)))
  const report = () => {
    if (silent) return
    const seen = { ...state }
    if (latencyMs > 0) setTimeout(() => deliver(stateTopic, seen), latencyMs)
    else deliver(stateTopic, seen)
  }

  const siren = {
    state,
    sent: [], // every command as [ms since the mock was made, payload]
    heard: [], // each start of a sound, with the settings the siren had then
    log: [], // the same, with 'stop' for each command that turned it off
    startedAt: Date.now()
  }

  const receive = (payload, echo = true) => {
    siren.sent.push([Date.now() - siren.startedAt, payload])
    apply(payload)
    // Last: a subscriber may answer with a command, which reaches the siren later
    if (echo && echoMs > 0) setTimeout(() => deliver(commandTopic, payload), echoMs)
    else if (echo) deliver(commandTopic, payload)
  }

  const apply = (payload) => {
    const [[key, value]] = Object.entries(payload)
    if (key === 'duration') { duration = value; return }
    if (key === 'alarm') {
      if (value ? dropAlarms-- > 0 : dropStops-- > 0) return
      clearTimeout(offTimer)
      if (value) {
        const sound = { melody: state.melody, volume: state.volume, duration }
        siren.heard.push(sound)
        siren.log.push(sound)
        if (!neverStops) {
          offTimer = setTimeout(() => { state.alarm = false; report() }, Math.min(duration, maxSec) * 1000)
        }
      } else if (state.alarm) siren.log.push('stop')
    }
    state[key] = value
    report()
  }

  const mqtt = {
    subscribe: jest.fn((topic, cb) => { (callbacks[topic] ??= []).push(cb); return Promise.resolve() }),
    publish: jest.fn(async (topic, payload) => { if (topic === commandTopic) receive(payload) })
  }
  // The switch that zigbee2mqtt makes for Home Assistant
  const haSwitch = (alarm) => {
    deliver(`${commandTopic}/alarm`, alarm)
    receive({ alarm }, false)
  }
  return { mqtt, siren, callbacks, deliver, receive, haSwitch }
}
