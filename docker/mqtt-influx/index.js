#!/usr/bin/env node
/* eslint-env node */

const mqtt = require('mqtt')
const {InfluxDB} = require('@influxdata/influxdb-client')

const {parseInstances} = require('./instances')
const createShutdown = require('./shutdown')
const createWriteApi = require('./tracked-write-api')

const mqttUrl = process.env.BROKER
// One or more bridges, each with its own topics, converter and tags. TOPIC may
// hold more than one comma-separated pattern because a producer can split a
// device's data across topics: zigbee2mqtt publishes availability separately
// from state, and availability is the half that shows a device dropping off
// the mesh.
//
// A bridge with a converter hands every message to that one converter, which
// receives (payload, topic). Producers that do not stamp a `_type` into the
// payload (anything not written by this project, zigbee2mqtt included) cannot
// be dispatched by payload inspection, so the bridge is told which converter
// to use instead. Without one, dispatch is on data._type.
const instances = parseInstances(process.env)
const influxUrl = process.env.INFLUXDB_URL
const influxToken = process.env.INFLUXDB_TOKEN || `${process.env.INFLUXDB_USERNAME}:${process.env.INFLUXDB_PASSWORD}`
const influxOrg = process.env.INFLUXDB_ORG || ''
const influxBucket = process.env.INFLUXDB_BUCKET || `${process.env.INFLUXDB_DATABASE}/${process.env.INFLUXDB_RP || 'autogen'}`

const influx = new InfluxDB({url: influxUrl, token: influxToken})
const converters = {
    'aspar-mod-16ro': require('./converters/aspar-mod-16ro'),
    dds024mr: require('./converters/dds024mr'),
    dds519mr: require('./converters/dds519mr'),
    ex9em: require('./converters/ex9em'),
    features: require('./converters/features'),
    homeconnect: require('./converters/homeconnect'),
    ioniq: require('./converters/ioniq'),
    'ioniq-session': require('./converters/ioniq-session'),
    mbsl32di: require('./converters/mbsl32di'),
    'or-we-514': require('./converters/or-we-514'),
    'power-dip': require('./converters/power-dip'),
    sdm630: require('./converters/sdm630'),
    zigbee: require('./converters/zigbee'),
}

/**
 * Resolves a converter by name, or null.
 *
 * Own-property lookup, never `name in converters`: the name comes either from
 * an MQTT payload (`data._type`) or from the environment (`CONVERTER`), and
 * `in` also matches inherited keys — `{"_type":"constructor"}` would pass an
 * `in` check and then be invoked as if Object.prototype.constructor were a
 * converter.
 */
function resolveConverter(name) {
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(converters, name)) {
        return null
    }
    return converters[name]
}

// Fail at startup rather than silently dropping every message, which is what
// an unknown converter would otherwise do.
for (const {clientId, converter} of instances) {
    if (converter && !resolveConverter(converter)) {
        throw new Error(`Unknown CONVERTER ${converter} for ${clientId}`)
    }
}

// Set once the service stops (a stop signal or a lost MQTT connection), so
// closing the MQTT connections is not taken for a connection failure and late
// messages are not written.
let stopping = false
const bridges = []

/**
 * Runs one bridge: subscribes to its topics and writes converted points with
 * its tags. Any MQTT connection problem stops the whole process (the
 * waiting points are flushed first), so Docker restarts every bridge together
 * and none is left silently disconnected.
 */
function startBridge({clientId, topics, converter, tags, skipRetained}) {
    const log = `[${clientId}]`
    const forcedConverterFn = converter ? resolveConverter(converter) : null
    const writeApi = createWriteApi({influx, org: influxOrg, bucket: influxBucket, tags})
    // mqtt 5.16+ stops reconnecting after a refused login unless this is set.
    const client = mqtt.connect(mqttUrl, {clientId, reconnectOnConnackError: true})
    bridges.push({client, writeApi})

    client.on('connect', function () {
        console.log(log, 'connected to', mqttUrl)
        client.subscribe(topics, function (err) {
            // Closing MQTT during a pending subscribe also ends here: that is
            // the stop in progress, which must not cut the flush.
            if (err) {
                if (stopping) return
                console.log(log, 'Failure subscribing to topic', err)
                shutdown('MQTT subscribe failed', 1)
                return
            }
            console.log(log, 'subscribed to', topics)
        })
    })
    client.on('reconnect', function () {
        console.log(log, 'reconnected to', mqttUrl)
    })
    client.on('close', function () {
        if (stopping) return
        console.log(log, 'closed', mqttUrl)
        shutdown('MQTT connection lost', 1)
    })
    client.on('disconnect', function () {
        if (stopping) return
        console.log(log, 'disconnect', mqttUrl)
        shutdown('MQTT connection lost', 1)
    })
    client.on('error', function (err) {
        if (stopping) return
        console.log(log, 'error from mqtt', err)
        shutdown('MQTT connection lost', 1)
    })
    client.on('offline', function () {
        if (stopping) return
        console.log(log, 'offline', mqttUrl)
        shutdown('MQTT connection lost', 1)
    })

    client.on('message', function (topic, message, packet) {
        if (stopping) return
        // A retained message is the broker replaying the last value, not a new
        // event (see skipRetained in instances.js).
        if (skipRetained && packet && packet.retain) return
        try {
            // Some producers (the Home Connect bridge) send plain text such as
            // `Inactive` or `True`. Only a named converter that says it takes
            // text (`acceptsText`) gets it; for the others a non-JSON message
            // is still an error and is skipped.
            let data
            try {
                data = JSON.parse(message)
            } catch (err) {
                if (!forcedConverterFn || !forcedConverterFn.acceptsText) throw err
                data = message.toString()
            }

            const converterFn = forcedConverterFn || resolveConverter(data._type)
            if (!converterFn) {
                console.warn(log, 'Unhandled type', data._type, data)
                return
            }

            const points = converterFn(data, topic)

            writeApi.writePoints(points)
        } catch (err) {
            // Log and skip a malformed message rather than crashing the bridge
            console.error(log, 'Failed to process message on', topic, err)
        }
    })
}

instances.forEach(startBridge)

// docker stop sends SIGTERM; as PID 1 the process would ignore it without a
// handler. The write APIs are flushed before exit so pending points are kept.
// The MQTT handlers above use the same path with exit code 1.
const shutdown = createShutdown({
    writeApis: bridges.map(({writeApi}) => writeApi),
    stop: async () => {
        stopping = true
        // On a lost connection this runs inside an event of the MQTT client,
        // which then still sets its reconnect timer. end() must come after
        // that to clear it, or the client connects again during the flush.
        await new Promise(setImmediate)
        await Promise.all(bridges.map(({client}) => new Promise((resolve) => client.end(true, {}, resolve))))
    },
})
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
