const telegramAlert = require('./telegram-alert')

// After a power cut the bridge or the internet may come back later than this
// service, so a failed message is sent again, 30 s after each failed try. After 20 tries the log is all.
const RETRY_MS = 30 * 1000
const MAX_TRIES = 20

/**
 * Sends one Telegram message that lists the bots that are off because their saved
 * on/off file (`<bot>__control.json`) was broken (#2142). The state manager has
 * saved "off" by then, so the next start finds a good file and sends nothing.
 *
 * Never throws, and its timer does not keep the process alive.
 */
module.exports = (names, { httpPost, retryMs = RETRY_MS, maxTries = MAX_TRIES } = {}) => {
  if (names.length === 0) return
  const alert = telegramAlert({ httpPost })
  // Says what happened at the start, so it is still true when a late try gets
  // through and someone has enabled a bot by then.
  const message = '⚠️ When the service started, it switched these automations off, ' +
    `because their saved on/off file was broken: ${names.join(', ')}. ` +
    'Each stays off until someone enables it: send {"enabled": true} to homy/automation/NAME/control. ' +
    'See docker/automations/docs/broken-control-file.md.'

  const send = async (tries) => {
    if (await alert('automations', message)) return
    if (tries < maxTries) setTimeout(send, retryMs, tries + 1).unref()
  }
  send(1)
}
