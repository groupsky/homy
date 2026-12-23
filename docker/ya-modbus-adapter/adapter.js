/**
 * Turns the data messages of the ya-modbus bridge back into the readings of
 * the old reader (docker/modbus-serial), so no consumer has to change.
 *
 * The bridge publishes `<topicPrefix>/<deviceId>/data` with
 * `{deviceId, timestamp, data: {<data point id>: value}}`. For each one this
 * writes the three outputs of the old reader:
 *
 * - MQTT: the reading on the old topic, QoS 0, not retained;
 * - NDJSON: the same reading as one line of the day file;
 * - MongoDB: the same reading as one document (only while Mongo is
 *   configured; it is being retired, issue #1622);
 * - InfluxDB: the same reading as one point (only when configured, as the
 *   old reader's influxdb integration was for `secondary`).
 *
 * The reading has the old field names, in the old order, then `_tz` (the
 * message timestamp), `_addr`, `_type` and `device`. There is no `_ms`: the
 * bridge does not publish the read time.
 *
 * A device of a new driver needs only a table in mappings/<type>.js, where
 * the type is the driver package name without `@ya-modbus/driver-`. Each old
 * field is one of:
 *
 * - a data point id;
 * - a function of the message data, for a value the bridge gives in another
 *   form; undefined leaves the field out;
 * - a nested table, for a nested object of the old reading.
 *
 * Commands go the other way: a message on the old write topic of a device
 * becomes a message on the bridge's `<topicPrefix>/<deviceId>/set`. This is on
 * only for the devices with `allowWrites` in the bridge config, and each of
 * them needs writes/<type>.js: a function that checks the old message and
 * returns the data points to write, or throws.
 */

const DRIVER_PREFIX = '@ya-modbus/driver-'

// The bridge's own default (packages/mqtt-bridge README, `topicPrefix`).
const DEFAULT_TOPIC_PREFIX = 'modbus'

function loadOptional(path) {
  try {
    return require(path)
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null
    throw err
  }
}

/**
 * The devices of a bridge config file, each with its data topic, address,
 * old reader type and field mapping. Throws on a driver without a mapping,
 * so the adapter does not start and silently drop that device. The same for a
 * device that allows writes and has no write function.
 */
function devicesFromBridgeConfig(config) {
  if (!Array.isArray(config?.devices) || config.devices.length === 0) {
    throw new Error('the bridge config has no devices')
  }
  const prefix = config.topicPrefix ?? DEFAULT_TOPIC_PREFIX
  return config.devices.map(({deviceId, driver, connection, allowWrites}) => {
    const type = typeof driver === 'string' && driver.startsWith(DRIVER_PREFIX)
      ? driver.slice(DRIVER_PREFIX.length)
      : null
    const mapping = type && /^[a-z0-9-]+$/.test(type) ? loadOptional(`./mappings/${type}`) : null
    if (!mapping) {
      throw new Error(`device ${deviceId}: no mapping for driver ${driver} (expected mappings/<type>.js)`)
    }
    const toWrite = allowWrites === true ? loadOptional(`./writes/${type}`) : null
    if (allowWrites === true && !toWrite) {
      throw new Error(`device ${deviceId}: allowWrites is set, but there is no writes/${type}.js`)
    }
    return {
      name: deviceId,
      address: connection?.slaveId,
      type,
      mapping,
      topic: `${prefix}/${deviceId}/data`,
      toWrite,
      setTopic: `${prefix}/${deviceId}/set`,
    }
  })
}

/** The old fields of one mapping table. */
function mapFields(mapping, data) {
  const fields = {}
  for (const [field, source] of Object.entries(mapping)) {
    // A data point the message does not have is left out, not set to
    // undefined: undefined would be null in Mongo and missing in JSON.
    if (typeof source === 'string') {
      if (Object.prototype.hasOwnProperty.call(data, source)) fields[field] = data[source]
    } else if (typeof source === 'function') {
      const value = source(data)
      if (value !== undefined) fields[field] = value
    } else {
      const nested = mapFields(source, data)
      if (Object.keys(nested).length > 0) fields[field] = nested
    }
  }
  return fields
}

/** The old reader's reading for one bridge data message. */
function toReading(message, device) {
  const reading = mapFields(device.mapping, message.data)
  reading._tz = message.timestamp
  reading._addr = device.address
  reading._type = device.type
  reading.device = device.name
  return reading
}

function parseMessage(payload) {
  const message = JSON.parse(payload.toString())
  if (typeof message?.timestamp !== 'number' || !Number.isFinite(message.timestamp)) {
    throw new Error('no numeric timestamp')
  }
  if (message.data === null || typeof message.data !== 'object' || Array.isArray(message.data)) {
    throw new Error('no data object')
  }
  return message
}

/**
 * The MQTT message handler.
 *
 * @param devices from devicesFromBridgeConfig
 * @param publishTopic the old topic; `{name}` is replaced by the device name
 * @param publish (topic, payload) => void, the MQTT publish
 * @param writer the day-file writer
 * @param insert (document) => Promise, the Mongo insert; null without Mongo
 * @param influx the InfluxDB writer; null without InfluxDB
 */
function createAdapter({devices, publishTopic, publish, writer, insert, influx}) {
  const byTopic = new Map(devices.map((device) => [device.topic, device]))
  // Message of the NDJSON error being reported, or null while writes work.
  let ndjsonFailing = null

  return function handle(topic, payload) {
    const device = byTopic.get(topic)
    if (!device) return

    let message
    try {
      message = parseMessage(payload)
    } catch (err) {
      console.error(`[adapter] skipped a message on ${topic}: ${err.message}`)
      return
    }
    const reading = toReading(message, device)

    publish(publishTopic.replace(/\{name\}/g, device.name), JSON.stringify(reading))

    // Same rules as the old reader's ndjson integration: a failed write is
    // logged once, and must not stop the other outputs.
    try {
      writer.write(reading, reading._tz)
      if (ndjsonFailing !== null) {
        ndjsonFailing = null
        console.log('[adapter] writing NDJSON works again')
      }
    } catch (err) {
      if (err.message !== ndjsonFailing) {
        ndjsonFailing = err.message
        console.error(`[adapter] failed to write a reading of ${device.name}; further identical errors are not logged`, err)
      }
    }

    // insertOne adds `_id` to the object it gets, so it gets its own copy.
    if (insert) {
      const reportInsertError = (err) => console.error('[adapter] failed to insert a reading into MongoDB', err)
      try {
        Promise.resolve(insert({...reading})).catch(reportInsertError)
      } catch (err) {
        reportInsertError(err)
      }
    }

    // The client buffers and retries the writes itself and logs their errors.
    if (influx) {
      try {
        influx.write(reading)
      } catch (err) {
        console.error('[adapter] failed to write a reading into InfluxDB', err)
      }
    }
  }
}

/**
 * The handler of the old write topics, with the topics to subscribe to: one
 * full topic for each device that allows writes, never a wildcard. Several
 * buses share a topic prefix (`solar` and `monitoring`), so the messages for
 * the devices of another bus must not get here.
 *
 * @param devices from devicesFromBridgeConfig
 * @param subscribeTopic the old write topic; `{name}` is replaced by the
 *   device name. Must be set when a device allows writes.
 * @param publish (topic, payload) => void, the MQTT publish
 */
function createWriteHandler({devices, subscribeTopic, publish}) {
  const writable = devices.filter((device) => device.toWrite)
  if (writable.length > 0 && !subscribeTopic?.includes('{name}')) {
    throw new Error('SUBSCRIBE_TOPIC with {name} must be set: a device in the bridge config allows writes')
  }
  const byTopic = new Map(writable.map((device) => [subscribeTopic.replace(/\{name\}/g, device.name), device]))

  const handle = (topic, payload, packet) => {
    const device = byTopic.get(topic)
    if (!device) return

    // The broker hands a retained command to every new subscription, so a
    // restart would send an old command again, as in the old reader (#1708).
    if (packet?.retain) {
      console.log(`[adapter] ignored a retained message on ${topic}`)
      return
    }

    let values
    try {
      values = device.toWrite(JSON.parse(payload.toString()))
    } catch (err) {
      console.error(`[adapter] refused a write on ${topic}: ${err.message}`)
      return
    }
    publish(device.setTopic, JSON.stringify(values))
    console.log(`[adapter] sent a write to ${device.setTopic}: ${Object.keys(values).join(', ')}`)
  }

  return {topics: [...byTopic.keys()], handle}
}

module.exports = {createAdapter, createWriteHandler, devicesFromBridgeConfig, toReading}
