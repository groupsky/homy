const { describe, expect, it } = require('@jest/globals')
const path = require('path')

const configDir = path.resolve(__dirname, '../../config/automations')

const load = () => require(path.join(configDir, 'ha_discovery.js')).bots

// What Home Assistant uses to keep an entity: the registry matches on
// unique_id, and the entity_id comes from default_entity_id (object_id).
// These must never change, only the shown name may (#1842).
const identity = (bots) => Object.fromEntries(Object.entries(bots).map(([key, bot]) => {
  const p = bot.input.params.payload
  return [key, {
    unique_id: p.unique_id,
    object_id: p.object_id,
    default_entity_id: p.default_entity_id,
    discovery_topic: bot.output.params.topic,
    state_topic: p.state_topic,
    command_topic: p.command_topic,
    device: p.device && p.device.identifiers,
  }]
}))

// SHA-256 of the identity of every entity, taken from ha_discovery.js before
// the names were changed (commit a8846ef). A hash and not the list itself,
// because the topics hold room names that must not be copied into new files.
// If this test fails, print canonical(identity(load())) here and for the
// file at a8846ef, and compare the two.
// Changed on purpose once since then (#1912): the boiler contactor became a
// read-only binary sensor and the boost button was added; no other entity
// changed.
// Changed on purpose again (#1841): the mower rain sensor was added. Without
// it the identity still hashed to ba121c52…f56c9.
// Changed on purpose again (#1955): the leaving-home check switch was added.
// Without it the identity still hashed to 8064950a…a110.
// Changed on purpose again (#1975): the boiler last command sensor was
// added. Without it the identity still hashed to b0fde0e1…7ed9.
// Changed on purpose again (#1984): the boiler baths ready sensor was added.
// Without it the identity still hashed to 3f3d847b…f8b3.
// Changed on purpose again (#1985): the boiler evening baths number was
// added. Without it the identity still hashed to 9de271aa…0b50.
// Changed on purpose again (#2034): the boiler hot water used today sensor
// was added. Without it the identity still hashed to 8d28fd5b…8157.
const BASELINE_SHA256 = '8e8c308e796dfbae3ae199e829fb680dd07964ad43dca14f43a012a11acd12d7'
const canonical = (ids) => JSON.stringify(Object.keys(ids).sort().map((k) => [k, ids[k]]))
const sha256 = (text) => require('crypto').createHash('sha256').update(text).digest('hex')

describe('Home Assistant discovery names (#1842)', () => {
  it('keeps unique_id, object_id, entity_id and topics of every entity', () => {
    expect(sha256(canonical(identity(load())))).toBe(BASELINE_SHA256)
  })

  it('has no entity name that repeats the name of its device', () => {
    const repeated = Object.entries(load())
      .map(([key, bot]) => [key, bot.input.params.payload])
      .filter(([, p]) => p.device && p.name === p.device.name)
      .map(([key]) => key)
    expect(repeated).toEqual([])
  })

  it('has no English or raw device name', () => {
    const names = new Set(Object.values(load()).map((bot) => bot.input.params.payload.device.name))
    const latin = [...names].filter((n) => /[A-Za-z_]/.test(n))
    expect(latin).toEqual([])
  })

  it('tells the door, the lock and the window of a room apart', () => {
    const shown = Object.values(load()).map((bot) => bot.input.params.payload)
      .filter((p) => p.device && p.device.name === 'Баня 1')
      .map((p) => p.name)
    expect(shown.sort()).toEqual(['Врата', 'Ключ', 'Прозорец', 'Таван'])
  })

  it('has no two entities with the same device and the same name', () => {
    const seen = {}
    for (const [key, bot] of Object.entries(load())) {
      const p = bot.input.params.payload
      if (!p.device) continue
      const id = `${p.device.identifiers}|${p.name}`
      expect(seen[id] === undefined ? null : [id, seen[id], key]).toBeNull()
      seen[id] = key
    }
  })
})

describe('automation switches', () => {
  it('each one has a bot in config.js, so its retained status exists', () => {
    // index.js publishes a retained status for every bot at start. A switch
    // without a bot has no state and Home Assistant shows "unknown".
    // The boiler bot runs in its own service, with its own config file.
    const configBots = {
      ...require(path.join(configDir, 'config.js')).bots,
      ...require(path.join(configDir, 'boiler-controller-config.js')).bots,
    }
    const switches = Object.entries(load())
      .map(([, bot]) => bot.input.params.payload)
      .filter((p) => /^homy\/automation\/.+\/control$/.test(p.command_topic || ''))
      .map((p) => p.command_topic.split('/')[2])

    expect(switches.length).toBeGreaterThan(0)
    expect(switches.filter((botName) => !configBots[botName])).toEqual([])
  })

  it('the pergola schedule is off by default, like the other zones', () => {
    const configBots = require(path.join(configDir, 'config.js')).bots
    expect(configBots.irrigationGrassPergolaSchedule).toMatchObject({ type: 'irrigation', enabled: false })
  })
})

describe('boiler control from Home Assistant (#1912)', () => {
  const payload = (key) => load()[key].input.params.payload
  const controlModeSet = 'homy/features/control_mode/boiler_controller/set'

  it('the boost button sends the boost mode to the controller', () => {
    const button = load().boilerBoostHaDiscovery
    expect(button.output.params.topic).toBe('homeassistant/button/boiler_boost/config')
    expect(button.input.params.payload).toMatchObject({
      name: 'Загрей целия бойлер',
      command_topic: controlModeSet,
      device: { identifiers: 'boiler_eldom_200l' },
    })
    expect(JSON.parse(button.input.params.payload.payload_press)).toMatchObject({ mode: 'boost' })
    const boiler = require(path.join(configDir, 'boiler-controller-config.js')).bots.boilerController
    expect(boiler.controlModeTopic).toBe(controlModeSet)
  })

  it('the mode select shows boost', () => {
    expect(payload('boilerControllerModeHaDiscovery').options).toContain('boost')
  })

  it('the contactor is read only', () => {
    const contactor = load().serviceBoilerContactorHaDiscovery
    expect(contactor.output.params.topic).toBe('homeassistant/binary_sensor/service_boiler_contactor/config')
    expect(contactor.input.params.payload.command_topic).toBeUndefined()
    expect(contactor.input.params.payload.state_topic).toBe('homy/features/relay/service_boiler_contactor/status')
    const switches = Object.values(load()).map((bot) => bot.input.params.payload)
      .filter((p) => (p.command_topic || '').startsWith('homy/features/relay/service_boiler_contactor'))
    expect(switches).toEqual([])
  })

  it('the old contactor switch is removed with an empty retained config', () => {
    const removal = require(path.join(configDir, 'config.js')).bots.haBoilerContactorSwitchRemoved
    expect(removal).toMatchObject({
      type: 'mqtt-publish',
      topic: 'homeassistant/switch/service_boiler_contactor/config',
      retain: true,
      content: 'plain',
      payload: '',
    })
  })
})
