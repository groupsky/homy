#!/usr/bin/env node
/* eslint-env node */

const mqtt = require('mqtt')
const {InfluxDB} = require('@influxdata/influxdb-client')
const {processAutomationDecisionEvent} = require('./processor')
const createShutdown = require('./shutdown')
const createWriteApi = require('./tracked-write-api')

// Utility function to read Docker secrets or environment variables
function loadSecret(name) {
    const fileEnvVar = `${name}_FILE`
    const directEnvVar = name

    if (process.env[fileEnvVar]) {
        try {
            const fs = require('fs')
            return fs.readFileSync(process.env[fileEnvVar], 'utf8').trim()
        } catch (error) {
            console.error(`Failed to read secret from file ${process.env[fileEnvVar]}:`, error.message)
            return null
        }
    } else if (process.env[directEnvVar]) {
        return process.env[directEnvVar]
    }

    return null
}

// Environment configuration
const mqttUrl = process.env.BROKER
const topic = process.env.TOPIC || 'homy/automation/+/status'
const influxUrl = process.env.INFLUXDB_URL
const influxUsername = loadSecret('INFLUXDB_USERNAME')
const influxPassword = loadSecret('INFLUXDB_PASSWORD')
const influxToken = process.env.INFLUXDB_TOKEN || `${influxUsername}:${influxPassword}`
const influxOrg = process.env.INFLUXDB_ORG || ''
const influxBucket = process.env.INFLUXDB_BUCKET || `${process.env.INFLUXDB_DATABASE}/${process.env.INFLUXDB_RP || 'autogen'}`
const tags = process.env.TAGS ? JSON.parse(process.env.TAGS) : []

// Validate configuration
if (!mqttUrl) {
    console.error('ERROR: BROKER is required')
    process.exit(1)
}

if (!influxUrl) {
    console.error('ERROR: INFLUXDB_URL is required')
    process.exit(1)
}

if (!influxUsername || !influxPassword) {
    console.error('ERROR: InfluxDB credentials are required (set via INFLUXDB_USERNAME/INFLUXDB_PASSWORD or INFLUXDB_USERNAME_FILE/INFLUXDB_PASSWORD_FILE)')
    process.exit(1)
}

if (!process.env.INFLUXDB_DATABASE) {
    console.error('ERROR: INFLUXDB_DATABASE is required')
    process.exit(1)
}

// Initialize clients
const client = mqtt.connect(mqttUrl, {
    clientId: process.env.MQTT_CLIENT_ID || 'automation-events-processor',
    // mqtt 5.16+ stops reconnecting after a refused login unless this is set.
    reconnectOnConnackError: true
})

const writeApi = createWriteApi({
    influx: new InfluxDB({url: influxUrl, token: influxToken}),
    org: influxOrg,
    bucket: influxBucket,
    tags,
})


// Set once the service stops (a stop signal or a lost MQTT connection), so
// closing the MQTT connection is not taken for a connection failure and late
// messages are not written.
let stopping = false

// MQTT connection handlers
client.on('connect', function () {
    console.log('Connected to MQTT broker:', mqttUrl)
    client.subscribe(topic, function (err) {
        // Closing MQTT during a pending subscribe also ends here: that is the
        // stop in progress, which must not cut the flush.
        if (err) {
            if (stopping) return
            console.error('Failed to subscribe to topic:', topic, err)
            shutdown('MQTT subscribe failed', 1)
            return
        }
        console.log('Subscribed to automation events:', topic)
    })
})

client.on('reconnect', function () {
    console.log('Reconnected to MQTT broker')
})

client.on('close', function () {
    if (stopping) return
    console.log('MQTT connection closed')
    shutdown('MQTT connection lost', 1)
})

client.on('disconnect', function () {
    if (stopping) return
    console.log('MQTT disconnected')
    shutdown('MQTT connection lost', 1)
})

client.on('error', function (err) {
    if (stopping) return
    console.error('MQTT error:', err)
    shutdown('MQTT connection lost', 1)
})

client.on('offline', function () {
    if (stopping) return
    console.log('MQTT offline')
    shutdown('MQTT connection lost', 1)
})

// Process automation decision events
client.on('message', function (topic, message) {
    if (stopping) return
    try {
        const data = JSON.parse(message.toString())

        console.log('Processing automation event from:', topic)

        const points = processAutomationDecisionEvent(data)

        if (points.length > 0) {
            writeApi.writePoints(points)
            console.log('Wrote', points.length, 'points to InfluxDB for service:', data._bot?.name)
        } else {
            console.warn('No points generated for event from:', topic)
        }
    } catch (error) {
        console.error('Error processing automation event:', error, 'Raw message:', message.toString())
    }
})

// Graceful shutdown. docker stop sends SIGTERM. The write API is flushed and
// awaited before exit so pending points are kept. The MQTT handlers above use
// the same path with exit code 1.
const shutdown = createShutdown({
    writeApis: [writeApi],
    stop: async () => {
        stopping = true
        // On a lost connection this runs inside an event of the MQTT client,
        // which then still sets its reconnect timer. end() must come after
        // that to clear it, or the client connects again during the flush.
        await new Promise(setImmediate)
        await new Promise((resolve) => client.end(true, {}, resolve))
    },
})
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

console.log('Automation Events Processor starting...')
console.log('MQTT Broker:', mqttUrl)
console.log('MQTT Topic:', topic)
console.log('InfluxDB URL:', influxUrl)
console.log('InfluxDB Database:', process.env.INFLUXDB_DATABASE)
console.log('InfluxDB Username:', influxUsername ? 'configured' : 'missing')
console.log('InfluxDB Bucket:', influxBucket)
console.log('Default Tags:', tags)