// Stops the service in order: stop taking messages, flush every InfluxDB write
// API, then exit. Flushing starts right after the stop call, without waiting
// for MQTT to close. The write APIs are the ones from tracked-write-api.js:
// their close() waits for writes in flight and for points waiting for a
// retry. A stuck InfluxDB must not block the stop, so the flush is cut off
// after msTimeout. Keep msTimeout well under the 10 s that `docker stop` waits
// before it kills the process.
//
// The returned function takes the reason for the log and the exit code to use
// when every point that was waiting at the stop is written: 0 for a stop
// signal, 1 for a failure. The code is always 1 when the stop lost points or
// the flush was cut off. Points lost earlier do not count. Only the first call
// counts.
module.exports = ({
  writeApis,
  stop = () => {},
  exit = process.exit,
  log = console.error,
  msTimeout = 5000,
}) => {
  let stopping = null

  const run = async (reason, exitCode) => {
    log(`Stopping (${reason}): flushing and exiting`)
    let code = exitCode
    // stop() sets the flag that blocks new messages as soon as it is called.
    // The flush starts at once after that: a slow MQTT close must not use up
    // the time the write APIs need.
    const stopped = (async () => stop())().catch((e) => {
      log('Error stopping the input', e)
    })
    const flushed = Promise.all(writeApis.map(async (writeApi) => {
      try {
        await writeApi.close()
      } catch (e) {
        code = 1
        log('Error closing the InfluxDB write API', e)
      }
    }))
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        code = 1
        log(`Closing InfluxDB took more than ${msTimeout} ms, exiting anyway`)
        resolve()
      }, msTimeout)
    })
    await Promise.race([flushed, timeout])
    // The cutoff is only for the points: once they are safe, a slow MQTT close
    // does not change the exit code.
    clearTimeout(timer)
    // The MQTT connections are closed by force; give them a moment, but a slow
    // close is not waited for. This timer also keeps the process alive until
    // exit() sets the code, so it must not be unref'ed.
    await Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, 200))])
    exit(code)
  }

  return (reason, exitCode = 0) => {
    stopping = stopping || run(reason, exitCode)
    return stopping
  }
}
