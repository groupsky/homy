const { afterEach, beforeEach, describe, expect, it, jest } = require('@jest/globals')
const reportBrokenControl = require('./broken-control-alert')

describe('reportBrokenControl', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => jest.useRealTimers())

  it('sends nothing without a broken file', async () => {
    const httpPost = jest.fn()
    reportBrokenControl([], { httpPost })
    await jest.advanceTimersByTimeAsync(60 * 1000)
    expect(httpPost).not.toHaveBeenCalled()
  })

  it('sends the message again until the bridge takes it, then never again', async () => {
    const httpPost = jest.fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce({ ok: false, status: 502 })
      .mockResolvedValue({ ok: true })
    reportBrokenControl(['safetySiren', 'frontDoorAlarm'], { httpPost })
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000)

    expect(httpPost).toHaveBeenCalledTimes(3)
    expect(httpPost.mock.calls[2][1].message).toContain('safetySiren, frontDoorAlarm')
  })

  it('gives up after 20 tries', async () => {
    const httpPost = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'))
    reportBrokenControl(['safetySiren'], { httpPost })
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect(httpPost).toHaveBeenCalledTimes(20)
  })
})
