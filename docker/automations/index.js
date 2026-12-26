#!/usr/bin/env node
/* eslint-env node */
const mqtt = require('mqtt')
const resolve = require('./lib/resolve')
const StateManager = require('./lib/state-manager')

const {
  bots: botConfigs,
  gates: {
    mqtt: {
      url: mqttUrl = 'mqtt://localhost',
      clientId: mqttClientId = 'homy-automations'
    },
    state: {
      enabled = false,
      dir: stateDir = process.env.STATE_DIR || '/app/state',
      debounceMs: stateDebounceMs = 100
    } = {}
  }
} = require(process.env.CONFIG || './config')

const stateManager = new StateManager({enabled, stateDir, debounceMs: stateDebounceMs})

// zigbee2mqtt commands: z2m/<instance>/<device>/set, or a sub-topic of it
const Z2M_SET_TOPIC = /^z2m\/[^/]+\/.+\/set(\/|$)/

const playground = {
  bots: Object.entries(botConfigs).map(([name, config]) => {
    console.log(`[${config.type}] loading ${name}`)
    return {
      config,
      name,
      hooks: resolve({ name: config.type, params: [name, config] }, 'bots')
    }
  }),
  gates: {
    mqtt: mqtt.connect(mqttUrl, {
      clientId: mqttClientId,
      // mqtt 5.16+ stops reconnecting after a refused login unless this is set.
      reconnectOnConnackError: true
    }),
    state: stateManager
  }
}

const contentProcessors = require('./lib/content-processors')
const { payloadPreview } = require('./lib/payload-preview')
const reportBrokenControl = require('./lib/broken-control-alert')

playground.gates.mqtt.setMaxListeners(1000)
const mqttSubscriptions = {}
const retainedState = new Map()

function deliver(topic, subscription, payload) {
  try {
    subscription(payload)
  } catch (err) {
    console.error('Error in subscription handler for topic', topic, err)
  }
}

playground.gates.mqtt.on('connect', () => {
    console.log('Connected to MQTT broker at', mqttUrl)
})
playground.gates.mqtt.on('reconnect', () => {
    console.log('Reconnecting to MQTT broker at', mqttUrl)
})
playground.gates.mqtt.on('disconnect', () => {
    console.log('Disconnected from MQTT broker at', mqttUrl)
})
playground.gates.mqtt.on('close', () => {
    console.log('Connection to MQTT broker closed', mqttUrl)
})
playground.gates.mqtt.on('offline', () => {
    console.log('MQTT broker offline', mqttUrl)
})
playground.gates.mqtt.on('error', (err) => {
    console.error('MQTT error', err)
})
playground.gates.mqtt.on('message', (msgTopic, payload, packet) => {
  if (!mqttSubscriptions[msgTopic]) {
    console.warn('No handler for topic', msgTopic)
    return
  }

  // A malformed payload must not take the handler down with it. This callback
  // runs inside the MQTT client's stream - handlePublish emits `message` from
  // writable._write - so an exception escaping here becomes an unhandled
  // `error` event on that stream and kills the process. With
  // `restart: unless-stopped` and a retained bad payload, that is a crash loop.
  // See issue #1224.
  let payloadJson
  try {
    payloadJson = contentProcessors.json.read(payload.toString())
  } catch (err) {
    // `err.cause` is the raw SyntaxError. The wrapper's own message repeats the
    // preview already logged here, so report the underlying reason instead.
    console.error('Failed to parse payload for topic', msgTopic, `"${payloadPreview(payload)}"`, err.cause ?? err)
    return
  }

  // Live updates normally arrive without retain. Only track topics where
  // the broker has already sent retained state, so commands stay transient.
  if (packet?.retain || retainedState.has(msgTopic)) {
    retainedState.set(msgTopic, { payload: payloadJson })
  }

  // Copy the list: a bot that joins during this loop gets the replay, not both.
  for (const subscription of [...mqttSubscriptions[msgTopic]]) {
    deliver(msgTopic, subscription, payloadJson)
  }
})

// One entry per bot: whether its saved on/off file was broken. Every bot adds its
// entry before its first wait, so the list is complete after the loop below.
const controlLoads = []

playground.bots.forEach(async bot => {
  console.log(`[${bot.config.type}] starting ${bot.name}`)

  // Initialize bot control state with persistence
  const controlStateKey = `${bot.name}__control`
  const defaultControlState = {
    enabled: typeof bot.config.enabled === 'boolean' ? bot.config.enabled : true
  }
  let brokenControl = false
  const loadControl = playground.gates.state.createBotState(
    controlStateKey,
    defaultControlState,
    1, // version
    null, // no migration needed
    // The file may have said "off": stay off until someone enables the bot
    { brokenState: { enabled: false }, onBroken: () => { brokenControl = true } }
  )
  controlLoads.push(loadControl.then(() => ({ name: bot.name, broken: brokenControl })))
  const controlState = await loadControl

  // Use reactive state for enabled
  bot.enabled = controlState.enabled

  // Publish bot status
  const publishBotStatus = () => {
    const statusTopic = `homy/automation/${bot.name}/status`
    playground.gates.mqtt.publish(statusTopic, JSON.stringify({
      enabled: bot.enabled,
      type: bot.config.type,
      _tz: Date.now()
    }), { retain: true }, (err) => {
      if (err) {
        console.error(`[${bot.config.type}] failure publishing status to ${statusTopic}`, err)
      }
    })
  }

  // Subscribe to control topic for enable/disable
  const controlTopic = `homy/automation/${bot.name}/control`
  playground.gates.mqtt.subscribe(controlTopic, (err) => {
    if (err) {
      console.error(`[${bot.config.type}] failure subscribing to control topic ${controlTopic}`, err)
    } else {
      console.log(`[${bot.config.type}] subscribed to control topic ${controlTopic}`)
    }
  })

  // Add control topic to subscriptions
  if (!mqttSubscriptions[controlTopic]) {
    mqttSubscriptions[controlTopic] = []
  }
  // Keep the latest request while an asynchronous stop is in progress.
  let requested = bot.enabled
  let stopping = false
  const subscriptions = []
  let initialized = false
  mqttSubscriptions[controlTopic].push(async payload => {
    const enabled = payload?.enabled
    if (typeof enabled !== 'boolean') return
    requested = enabled
    if (stopping) return
    while (requested !== bot.enabled) {
      const next = requested
      if (!next && bot.hooks.onDisable) {
        stopping = true
        try {
          await bot.hooks.onDisable(startParams)
        } catch (err) {
          console.error(`[${bot.name}] disable failed`, err)
        } finally {
          stopping = false
        }
      }
      bot.enabled = controlState.enabled = next
      if (bot.hooks.restartOnEnable && initialized) {
        if (next) bot.hooks.start(startParams)
        else {
          for (const [topic, cb] of subscriptions) {
            mqttSubscriptions[topic] = mqttSubscriptions[topic].filter(listener => listener !== cb)
          }
          subscriptions.length = 0
        }
      }
      console.log(`[${bot.config.type}] ${bot.name} ${next ? 'enabled' : 'disabled'}`)
      publishBotStatus()
    }
  })

  // Publish initial status
  publishBotStatus()

  const startParams = {
    isEnabled: () => bot.enabled,
    mqtt: {
      // qos is set by the first bot that subscribes to the topic
      subscribe: async (topic, cb, { qos = 0 } = {}) => new Promise((resolve, reject) => {
        console.log(`[${bot.config.type}] subscribing to ${topic}`)
        const wrappedCb = (payload) => {
          if (bot.enabled && !stopping) cb(payload)
        }
        if (bot.hooks.restartOnEnable) subscriptions.push([topic, wrappedCb])
        if (mqttSubscriptions[topic]) {
          mqttSubscriptions[topic].push(wrappedCb)
          const state = retainedState.get(topic)
          if (state) {
            queueMicrotask(() => {
              // A newer message already reached this subscriber through normal delivery.
              if (retainedState.get(topic) === state) deliver(topic, wrappedCb, state.payload)
            })
          }
          resolve()
        } else {
          mqttSubscriptions[topic] = [wrappedCb]
          playground.gates.mqtt.subscribe(topic, { qos }, (err) => {
            if (err) {
              console.error(`[${bot.config.type}] failure subscribing to ${topic}`, err)
              reject(err)
              return
            }
            resolve()
          })
        }
      }),
      publish: async (topic, payload, {
        content = 'json',
        qos = 0,
        retain = false,
      } = {}) => {
        // Check if bot is enabled before publishing
        if (!bot.enabled) {
          console.log(`[${bot.config.type}] ${bot.name} is disabled, skipping publish to ${topic}`)
          return
        }
        if (!contentProcessors[content]?.write) {
          throw new Error(`Missing ${content} write transformation!`)
        }
        const writer = contentProcessors[content].write
        // zigbee2mqtt has no converter for these keys and logs a warning for
        // each one in a set command (#1713)
        const meta = Z2M_SET_TOPIC.test(topic) ? {} : {
          _bot: {
            name: bot.name,
            type: bot.config.type
          },
          _tz: Date.now()
        }
        return new Promise((resolve, reject) => playground.gates.mqtt.publish(topic, writer(payload, meta), { qos, retain }, (err) => {
          if (err) {
            console.error(`[${bot.config.type}] failure sending to ${topic}`, payload)
            reject(err)
            return
          }
          resolve()
        }))
      }
    }
  }

  if (bot.hooks.persistedCache) {
    const { version = 1, default: defaultState = {}, migrate } = bot.hooks.persistedCache
    startParams.persistedCache = await playground.gates.state.createBotState(bot.name, defaultState, version, migrate)
  } else {
    // Provide warning getter to catch accidental usage
    Object.defineProperty(startParams, 'persistedCache', {
      get() {
        console.warn(`[${bot.name}] Attempted to access persistedCache but bot.persistedCache not configured. Changes will not persist!`)
        return null
      },
      enumerable: false
    })
  }

  if (bot.enabled || !bot.hooks.restartOnEnable) bot.hooks.start(startParams)
  initialized = true
})

// Not awaited: the bots do not depend on it. A bot whose file could not be read at
// all is not in the list.
Promise.allSettled(controlLoads).then((loads) => {
  reportBrokenControl(loads.filter(({ value }) => value?.broken).map(({ value }) => value.name))
})

process.on('SIGTERM', async () => {
  console.log('Received SIGTERM, cleaning up...')
  await Promise.all([
    playground.gates.mqtt.endAsync(),
    playground.gates.state.cleanup()
  ])
  process.exit(0)
})

process.on('SIGINT', async () => {
  console.log('Received SIGINT, cleaning up...')
  await Promise.all([
    playground.gates.mqtt.endAsync(),
    playground.gates.state.cleanup()
  ])
  process.exit(0)
})
