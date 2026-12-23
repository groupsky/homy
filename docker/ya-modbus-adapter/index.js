#!/usr/bin/env node
/* eslint-env node */

const fs = require('fs')
const mqtt = require('mqtt')
const {createDayFileWriter} = require('./day-file-writer')
const {createAdapter, createWriteHandler, devicesFromBridgeConfig} = require('./adapter')
const {createShutdown} = require('./shutdown')

// The first line of the file named by NAME_FILE, or else NAME.
function fileEnv(name) {
  const file = process.env[`${name}_FILE`]
  if (file) return fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim()
  return process.env[name]
}

// The bridge's own config file, mounted at the same path as in the bridge:
// the devices, their addresses and drivers, and the topic prefix. Only the test
// sets another path.
const BRIDGE_CONFIG = process.env.BRIDGE_CONFIG || '/etc/ya-modbus/config.json'

const mqttUrl = process.env.BROKER
const publishTopic = process.env.TOPIC
if (!mqttUrl || !publishTopic) {
  console.error('BROKER and TOPIC must be set')
  process.exit(1)
}

// Throws at startup on a driver without a mapping.
const devices = devicesFromBridgeConfig(JSON.parse(fs.readFileSync(BRIDGE_CONFIG, 'utf8')))

// Throws, and so stops the service at startup, when RAW_DIR, COLLECTION or
// SERVICE_NAME is missing or the stream directory cannot be written.
const writer = createDayFileWriter({
  root: process.env.RAW_DIR,
  stream: process.env.COLLECTION,
  service: process.env.SERVICE_NAME,
})
writer.ensureWritable()

// MongoDB is optional, so the #1622 cut-over only removes the MONGODB_*
// variables. As in the old reader, readings that arrive before the
// connection is up are not inserted.
let collection = null
let insert = null
if (process.env.MONGODB_URL) {
  const {MongoClient} = require('mongodb')
  const {connectWithRetry} = require('./mongo-connect')
  connectWithRetry({
    connect: () => MongoClient.connect(process.env.MONGODB_URL, {
      auth: {username: fileEnv('MONGODB_USERNAME'), password: fileEnv('MONGODB_PASSWORD')},
    }),
  })
    .then((client) => {
      collection = client.db().collection(process.env.COLLECTION)
    })
  insert = (doc) => collection && collection.insertOne(doc)
}

// InfluxDB is optional too: only the buses whose old readings are used from
// there write it (docs/ya-modbus.md).
let influx = null
if (process.env.INFLUXDB_URL) {
  const {createInfluxWriter} = require('./influxdb')
  influx = createInfluxWriter({
    url: process.env.INFLUXDB_URL,
    username: fileEnv('INFLUXDB_USERNAME'),
    password: fileEnv('INFLUXDB_PASSWORD'),
    database: process.env.INFLUXDB_DATABASE,
    tags: process.env.INFLUXDB_TAGS ? JSON.parse(process.env.INFLUXDB_TAGS) : [],
    measurement: process.env.INFLUXDB_MEASUREMENT,
  })
}

const shutdown = createShutdown({influx})

const publish = (topic, payload) => client.publish(topic, payload)
// Throws at startup when a device allows writes and SUBSCRIBE_TOPIC is not set.
const writes = createWriteHandler({devices, subscribeTopic: process.env.SUBSCRIBE_TOPIC, publish})

const client = mqtt.connect(mqttUrl)

const handle = createAdapter({
  devices,
  publishTopic,
  publish,
  writer,
  insert,
  influx,
})

// Registered once, before connecting, so a reconnect does not add a second
// listener.
client.on('message', (topic, payload, packet) => {
  handle(topic, payload)
  writes.handle(topic, payload, packet)
})

client.on('connect', () => {
  const topics = [...devices.map((device) => device.topic), ...writes.topics]
  client.subscribe(topics, (err) => {
    if (err) {
      console.error('Failure subscribing to', topics, err)
      shutdown(1)
      return
    }
    console.log('subscribed to', topics.join(', '), 'publishing to', publishTopic)
  })
})

// As in mqtt-ndjson: a lost broker connection ends the process and Docker
// starts it again. While shutdown sends the waiting InfluxDB points, the client
// may connect again, so commands and readings are still handled until the exit.
for (const event of ['close', 'offline', 'error']) {
  client.on(event, (err) => {
    console.error(`mqtt ${event}`, err ?? '')
    shutdown(1)
  })
}

// Node as PID 1 ignores SIGTERM without a handler (#1680).
process.on('SIGTERM', () => {
  console.error('Received SIGTERM, exiting')
  shutdown(0)
})
