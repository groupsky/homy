/**
 * Writes each reading as one InfluxDB point, as the old reader's influxdb
 * integration does (docker/modbus-serial/integrations/influxdb.js, copied):
 * the device tags, the timestamp from `_tz`, a field per number or boolean
 * and a tag per string. `secondary` needs this: the boiler dashboard and an
 * alert read its `raw` points.
 */
const {HttpError, InfluxDB, Point} = require('@influxdata/influxdb-client')

// InfluxDB 1.x reserves the name "time": it strips such a field and fails the
// write with "partial write", so a device's own clock (for example the
// OR-WE-526 "time" register) is stored as "device_time" instead.
const fieldName = (name) => name === 'time' ? 'device_time' : name

const mapObject = (prefix, entry, point, skip = []) => {
  for (const key in entry) {
    if (!Object.hasOwnProperty.call(entry, key)) continue
    if (skip.includes(key)) continue
    const value = entry[key]
    const name = fieldName(prefix + key)
    switch (typeof value) {
      case 'boolean':
        point.booleanField(name, value)
        break
      case 'number':
        point.floatField(name, value)
        break
      case 'string':
        point.tag(name, value)
        break
      case 'object':
        if (!Array.isArray(value)) {
          mapObject(prefix + key + '.', value, point)
        }
        break
    }
  }
}

const MAX_RETRIES = 5

// The pause between two tries while close() sends the waiting points. The tries
// then last about as long as shutdown.js waits, so InfluxDB can come back.
const CLOSE_RETRY_MS = 800

// Whether the client gives up the lines of a failed write, instead of keeping
// them for a retry. It repeats the client's own rule (WriteApiImpl.sendBatch):
// no retry when the retries are used up (attempt counts from 1) or for an HTTP
// error below 429. The client counts the InfluxDB 1.x answer "hinted handoff
// queue not empty" as a success, and then calls writeSuccess.
const isLost = (error, attempt) => {
  if (error instanceof HttpError && typeof error.json?.error === 'string' &&
      error.json.error.includes('hinted handoff queue not empty')) return false
  if (error.message === 'Max retry time exceeded.') return true
  return attempt > MAX_RETRIES || (error instanceof HttpError && error.statusCode < 429)
}

function createInfluxWriter({
  url,
  username,
  password,
  token = `${username}:${password}`,
  org = '',
  database,
  rp = 'autogen',
  bucket = `${database}/${rp}`,
  tags,
  measurement = 'modbus',
}) {
  // The client's own close() drops the points that wait for a retry, and can
  // return before an earlier write is done. So the points without a result are
  // counted here, and close() waits for them.
  let pending = 0
  let lost = 0
  let closing = false
  let wake = () => {}

  const writeApi = new InfluxDB({url, token})
    .getWriteApi(org, bucket, 'ms', {
      defaultTags: tags,
      maxRetries: MAX_RETRIES,
      writeSuccess: (lines) => {
        pending -= lines.length
        wake()
      },
      writeFailed: (error, lines, attempt) => {
        if (isLost(error, attempt)) {
          pending -= lines.length
          lost += lines.length
        }
        // No wake: close() tries a failed write again only after a pause.
      },
      // The retry buffer is full and drops its oldest lines.
      writeRetrySkipped: ({lines}) => {
        pending -= lines.length
        lost += lines.length
        wake()
      },
    })

  // Sends the batch and the points that wait for a retry. After a failure the
  // points are in the retry buffer or lost, and counted as such.
  const sendAll = () => writeApi.flush(true).catch(() => {})

  return {
    write(entry) {
      const point = new Point(measurement)
        .tag('device.name', entry.device)
        .tag('device.type', entry._type)
        .tag('device.addr', entry._addr)
        .timestamp(entry._tz)

      mapObject('', entry, point, ['device', '_type', '_addr', '_ms', '_tz'])

      // The client drops a point without fields and reports nothing.
      if (!point.toLineProtocol()) return
      pending++
      writeApi.writePoint(point)
      // Too late for the batch that close() sends.
      if (closing) sendAll()
    },
    flush: () => writeApi.flush(),

    /**
     * Sends all waiting points, for the stop of the service. Rejects when some
     * were not written. It has no time limit: the caller sets one.
     * The writer cannot be used after it.
     */
    async close() {
      closing = true
      const lostBefore = lost
      while (pending > 0) {
        await sendAll()
        // Left are writes that started earlier and are still on their way, and
        // points of a failed write. The client gives a point up after
        // MAX_RETRIES, so this ends when InfluxDB answers.
        if (pending > 0) {
          await new Promise((resolve) => {
            wake = resolve
            setTimeout(resolve, CLOSE_RETRY_MS)
          })
        }
      }

      const missing = lost - lostBefore
      // Stops the client's timers; it takes no more points.
      writeApi.dispose()
      if (missing > 0) throw new Error(`${missing} points were not written`)
    },
  }
}

module.exports = {createInfluxWriter}
