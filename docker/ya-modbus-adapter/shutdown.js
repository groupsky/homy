/**
 * Stops the service: first sends the InfluxDB points that wait in the
 * client's memory (it batches them for up to 60 s), then exits (#2114).
 *
 * InfluxDB may not answer, so the wait ends after msTimeout. Keep it well
 * under the 10 s that `docker stop` waits before it kills the process.
 *
 * @param influx the InfluxDB writer; null without InfluxDB
 * @returns (exit code) => Promise. Only the first call counts. The process
 *   exits with 1 when not all points were sent.
 */
function createShutdown({influx, exit = process.exit, log = console.error, msTimeout = 5000}) {
  let stopping = null

  const stop = async (code) => {
    // Nothing to wait for: exits before the first await, so at once.
    if (!influx) return exit(code)

    let timer
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no result after ${msTimeout} ms`)), msTimeout)
    })
    try {
      await Promise.race([influx.close(), timeout])
    } catch (err) {
      log('Not all waiting points were sent to InfluxDB, exiting anyway:', err)
      code = 1
    } finally {
      clearTimeout(timer)
    }
    exit(code)
  }

  return (code) => {
    stopping ??= stop(code)
    return stopping
  }
}

module.exports = {createShutdown}
