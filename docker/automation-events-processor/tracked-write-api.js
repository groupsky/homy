// An InfluxDB write API whose close() waits until every point is written or
// known to be lost. The client's own close() can drop points that wait for a
// retry and can return before an earlier HTTP write is done, so the points
// are counted here (same approach as docker/modbus-serial/integrations/influxdb.js).
// The caller sets the deadline: close() waits as long as InfluxDB needs.
const {HttpError} = require('@influxdata/influxdb-client')

const MAX_RETRIES = 5
const RECHECK_MS = 50

// Tells whether the client keeps the lines of a failed write for a retry. It
// repeats the client's own rule: no retry when the client is closed, when the
// retries are used up (attempt counts from 1), or for an HTTP error below 429.
// Not retried, but not lost: InfluxDB 1.x "hinted handoff queue not empty",
// which the client counts as a success.
const outcome = (error, attempt, closed) => {
  if (error instanceof HttpError && error.json && typeof error.json.error === 'string' &&
      error.json.error.includes('hinted handoff queue not empty')) return 'written'
  if (error && error.message === 'Max retry time exceeded.') return 'lost'
  if (closed || attempt > MAX_RETRIES) return 'lost'
  if (error instanceof HttpError && error.statusCode < 429) return 'lost'
  return 'retry'
}

module.exports = ({influx, org, bucket, tags}) => {
  let published = 0
  let delivered = 0
  let lost = 0
  let wake = null
  const pending = () => published - delivered - lost
  const notify = () => { if (wake) wake() }

  const writeApi = influx.getWriteApi(org, bucket, 'ms', {
    defaultTags: tags,
    writeSuccess: (lines) => { delivered += lines.length; notify() },
    maxRetries: MAX_RETRIES,
    writeFailed: (error, lines, attempt) => {
      // Called before the client decides about a retry. A line that will not
      // be retried is lost; the client never reports it again.
      if (outcome(error, attempt, writeApi.closed) === 'lost') lost += lines.length
      notify()
    },
    writeRetrySkipped: ({lines}) => { lost += lines.length; notify() },
  })

  const writePoints = (points) => {
    // The client drops a point with no fields without any callback, so it is
    // not counted: close() would wait for it until the deadline.
    const written = points.filter((point) => point.toLineProtocol())
    published += written.length
    writeApi.writePoints(written)
  }

  // A failed flush rejects, but its points stay in the client's retry buffer
  // and are counted as pending, so the failure is reported below.
  const flushAll = () => writeApi.flush(true).catch(() => {})

  // Sends the points still in the client's memory batch, including the ones
  // waiting for a retry, and waits for the writes in flight. It keeps sending
  // and waiting until every point is written or lost: one failed write does not
  // end the wait for the others. The caller's deadline ends it. Rejects when a
  // point was not delivered.
  const close = async () => {
    // Points lost before the stop do not fail it; the ones lost now do.
    const lostBefore = lost
    while (pending() > 0) {
      await flushAll()
      if (pending() > 0) {
        // Writes are still in flight, or a failed one waits for the next
        // flush: wake on the next result, or look again soon.
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, RECHECK_MS)
          wake = () => { clearTimeout(timer); resolve() }
        })
        wake = null
      }
    }
    if (lost > lostBefore) {
      throw new Error(`${lost - lostBefore} points were not written to InfluxDB`)
    }
    await writeApi.close()
  }

  return {writePoints, close}
}
