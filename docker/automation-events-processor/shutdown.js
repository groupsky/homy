// Stops the service in order: stop taking messages, flush every InfluxDB write
// API, then exit. Flushing starts right after the stop call, without waiting
// for MQTT to close. The write APIs are the ones from tracked-write-api.js:
// their close() waits for writes in flight and for points waiting for a
// retry. A stuck InfluxDB must not block the stop, so the flush is cut off after msTimeout. Keep msTimeout well under the 10 s that
// `docker stop` waits before it kills the process.
module.exports = ({
  writeApis,
  stop = () => {},
  exit = process.exit,
  log = console.error,
  msTimeout = 5000,
}) => {
  let stopping = null

  return (reason) => {
    stopping = stopping || (async () => {
      log(`Received ${reason}, flushing and exiting`)
      let code = 0
      let timer
      try {
        const flush = (async () => {
          // stop() sets the flag that blocks new messages as soon as it is
          // called. The flush starts at once after that: a slow MQTT close
          // must not use up the time the write APIs need.
          const stopped = (async () => stop())().catch((e) => {
            log('Error stopping the input', e)
          })
          await Promise.all(writeApis.map(async (writeApi) => {
            try {
              await writeApi.close()
            } catch (e) {
              code = 1
              log('Error closing the InfluxDB write API', e)
            }
          }))
          // The MQTT connections are closed by force; give them a moment, but
          // the points are already safe, so a slow close is not waited for.
          await Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, 200).unref())])
        })()
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => {
            code = 1
            log(`Closing InfluxDB took more than ${msTimeout} ms, exiting anyway`)
            resolve()
          }, msTimeout)
        })
        await Promise.race([flush, timeout])
      } catch (e) {
        code = 1
        log('Error while stopping', e)
      } finally {
        clearTimeout(timer)
      }
      exit(code)
    })()
    return stopping
  }
}
