// An InfluxDB write API whose close() waits until every point is written or
// known to be lost. The client's own close() can drop points that wait for a
// retry and can return before an earlier HTTP write is done, so the points
// are counted here (same approach as docker/modbus-serial/integrations/influxdb.js).
// The caller sets the deadline: close() waits as long as InfluxDB needs.
const {HttpError} = require('@influxdata/influxdb-client')

// How long the client keeps trying to write a point. InfluxDB needs about
// 2 minutes to start, so this covers a restart and a longer outage.
const MAX_RETRY_TIME_MS = 60 * 60 * 1000
// The time above ends the retries, not their number. So this is a number that is
// never reached, also when a server asks for quick retries (Retry-After).
const MAX_RETRIES = 1e9
// The memory limit: lines that wait for a retry, per write API. The client
// drops the oldest ones above it, down to 70 % of the limit. It holds one hour at 8 lines per second, or
// 10 minutes at 53 (one message can make several lines). Most lines are 100 to
// 250 bytes. mqtt-influx has nine write APIs in a 256 MB container: all nine
// full with 256-byte lines just fit, with 400-byte lines they do not. A real
// outage fills only the busy ones. Measure again before raising this.
const MAX_BUFFER_LINES = 32000
// The pause between retries while closing. Without it a refused connection
// would be retried in a tight loop.
const CLOSE_RETRY_MS = 200

// Tells whether the client keeps the lines of a failed write for a retry. It
// repeats the client's own rule: no retry when the time or the retries are used
// up (attempt counts from 1), or for an HTTP error below 429. The client also
// does not retry after its own close(), but close() below calls that only when
// no point is pending.
// Not retried, but not lost: InfluxDB 1.x "hinted handoff queue not empty",
// which the client counts as a success.
const outcome = (error, attempt) => {
  if (error instanceof HttpError && error.json && typeof error.json.error === 'string' &&
      error.json.error.includes('hinted handoff queue not empty')) return 'written'
  if (error && error.message === 'Max retry time exceeded.') return 'lost'
  if (attempt > MAX_RETRIES) return 'lost'
  if (error instanceof HttpError && error.statusCode < 429) return 'lost'
  return 'retry'
}

module.exports = ({influx, org, bucket, tags}) => {
  let published = 0
  let delivered = 0
  let lost = 0
  let wake = null
  const pending = () => published - delivered - lost
  // Ends the wait in close() as soon as no point is pending.
  const notify = () => { if (wake && pending() === 0) wake() }

  const writeApi = influx.getWriteApi(org, bucket, 'ms', {
    defaultTags: tags,
    writeSuccess: (lines) => { delivered += lines.length; notify() },
    maxRetries: MAX_RETRIES,
    maxRetryTime: MAX_RETRY_TIME_MS,
    maxBufferLines: MAX_BUFFER_LINES,
    writeFailed: (error, lines, attempt) => {
      // Called before the client decides about a retry. A line that will not
      // be retried is lost; the client never reports it again.
      if (outcome(error, attempt) === 'lost') lost += lines.length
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
  // and are counted as pending.
  const flush = (withRetryBuffer) => { writeApi.flush(withRetryBuffer).catch(() => {}) }

  // Sends the points still in the client's memory batch and the ones waiting
  // for a retry, and waits for the writes in flight, until every point is
  // written or lost. The caller's deadline ends it. Rejects when a point was
  // not delivered.
  const close = async () => {
    // Points lost before the stop do not fail it; the ones lost now do.
    const lostBefore = lost
    // The memory batch goes on its own: flush(true) sends the waiting batches
    // only after it, so a hung write would hold them back.
    flush(false)
    while (pending() > 0) {
      // Sends the waiting batches one after the other and stops at the first
      // that fails. It is not awaited: when one hangs, the next round goes on
      // with the others.
      flush(true)
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, CLOSE_RETRY_MS)
        wake = () => { clearTimeout(timer); resolve() }
      })
      wake = null
    }
    if (lost > lostBefore) {
      throw new Error(`${lost - lostBefore} points were not written to InfluxDB`)
    }
    await writeApi.close()
  }

  // The number of points so far, by what happened to them.
  const counts = () => ({published, delivered, lost, pending: pending()})

  return {writePoints, close, counts}
}
