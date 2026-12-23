const { afterEach, describe, expect, jest, test } = require('@jest/globals')
const { bots } = require('../../config/automations/config')
const irrigation = require('./bots/irrigation')
const timeoutEmit = require('./bots/timeout-emit')

const backupFor = schedule => Object.values(bots).find(bot =>
  bot.type === 'timeout-emit' && bot.enabled !== false &&
  bot.listenTopic === schedule.valveControlTopic.replace(/\/set$/, '/status') &&
  bot.emitTopic === schedule.valveControlTopic
)

test('each enabled irrigation schedule has a longer shutoff timer on its valve', () => {
  for (const schedule of Object.values(bots)) {
    if (schedule.type !== 'irrigation' || schedule.enabled === false) continue
    const backup = backupFor(schedule)
    expect(backup).toBeDefined()
    expect(backup.timeout).toBeGreaterThan(schedule.duration)
    expect(backup.emitValue).toEqual({ state: false })
  }
})

describe.each([
  ['irrigationFlowerGroundSchedule', 0, 10],
  ['irrigationFlowerPotsSchedule', 25, 5]
])('%s', (name, minute, limit) => {
  const schedule = bots[name]
  const timeout = limit * 60000
  afterEach(() => jest.useRealTimers())

  function start() {
    jest.useFakeTimers({ now: new Date(2026, 5, 1, 9, minute, 1) })
    const backup = timeoutEmit('backup', backupFor(schedule))
    const publish = jest.fn()
    let status
    backup.start({
      persistedCache: { ...backup.persistedCache.default },
      mqtt: { publish, subscribe: (_, callback) => { status = callback } }
    })
    let enabled = true
    const commands = []
    irrigation(name, schedule).start({ mqtt: {
      publish: (_, payload) => {
        if (enabled) {
          commands.push(payload.state)
          status(payload)
        }
      }
    } })
    expect(commands).toEqual([true])
    return { publish, status, commands, disable: () => { enabled = false } }
  }

  test('backup closes the valve after the schedule is disabled and retries until closed', () => {
    const { publish, status, commands, disable } = start()
    disable()
    jest.advanceTimersByTime(timeout)
    expect(commands).toEqual([true])
    expect(publish).toHaveBeenCalledWith(schedule.valveControlTopic, { state: false })
    expect(publish).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(1000)
    status({ state: true })
    jest.advanceTimersByTime(timeout - 1000)
    expect(publish).toHaveBeenCalledTimes(2)
    status({ state: false })
    jest.advanceTimersByTime(timeout)
    expect(publish).toHaveBeenCalledTimes(2)
  })

  test('normal watering runs to the scheduled end and cancels the backup', () => {
    const { publish, commands } = start()
    // The schedule started one second before the bot started.
    jest.advanceTimersByTime(schedule.duration - 1001)
    expect(commands).toEqual([true])
    jest.advanceTimersByTime(1)
    expect(commands).toEqual([true, false])
    jest.advanceTimersByTime(timeout - schedule.duration + 1)
    expect(publish).not.toHaveBeenCalled()
  })
})
