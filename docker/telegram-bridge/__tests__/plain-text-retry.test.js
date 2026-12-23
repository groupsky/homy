import { jest } from '@jest/globals'
import { server } from './setup.js'
import { http as mswHttp, HttpResponse } from 'msw'
import { createTelegramBridgeServer } from '../src/server.js'

const PARSE_ERROR = 'Bad Request: can\'t parse entities: Unsupported start tag "w" at byte offset 97'
const TELEGRAM_URL = 'https://api.telegram.org/bot*/sendMessage'

const refuse = (status, description) =>
  HttpResponse.json({ ok: false, error_code: status, description }, { status })
const accept = () => HttpResponse.json({ ok: true, result: { message_id: 4711 } })

describe('retry without parse_mode', () => {
  let bridge
  let baseUrl
  let logSpy
  let errorSpy

  beforeAll(async () => {
    // 02:00 in Sofia, inside the quiet hours, so the silent flag can be checked too
    bridge = createTelegramBridgeServer('test-bot-token', '-123456789', {
      now: () => new Date('2026-11-03T02:00:00+02:00'),
    })
    await new Promise((resolve) => bridge.listen(0, resolve))
    baseUrl = `http://localhost:${bridge.address().port}`
  })

  afterAll(() => new Promise((resolve) => bridge.close(resolve)))

  beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    logSpy.mockRestore()
    errorSpy.mockRestore()
  })

  // Telegram gives these answers in order; returns the request bodies it got.
  const telegramAnswers = (...answers) => {
    const bodies = []
    server.use(mswHttp.post(TELEGRAM_URL, async ({ request }) => {
      bodies.push(await request.json())
      const answer = answers[bodies.length - 1]
      if (!answer) throw new Error(`Unexpected Telegram request ${bodies.length}`)
      return answer()
    }))
    return bodies
  }

  const postWebhook = (payload) => fetch(`${baseUrl}/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })

  const sentLines = () => logSpy.mock.calls
    .map(([line]) => line)
    .filter((line) => typeof line === 'string' && line.includes('"telegram.sent"'))
    .map((line) => JSON.parse(line))

  const tyreGroup = {
    status: 'firing',
    alerts: [
      { labels: { alertname: 'Tyre Critical' }, annotations: { summary: 'Tyre critically low', description: '1.4 bar' } },
      { labels: { alertname: 'Tyre Stale' }, annotations: { summary: 'No readings', description: 'derived/tire_<w>_bar' } },
    ],
  }

  test('a refused tag gives one more try with the same text and no parse_mode', async () => {
    const bodies = telegramAnswers(() => refuse(400, PARSE_ERROR), accept)

    const response = await postWebhook(tyreGroup)

    expect(response.status).toBe(200)
    expect(bodies).toHaveLength(2)
    expect(bodies[0].parse_mode).toBe('HTML')
    expect(bodies[0].text).toContain('Tyre critically low')
    expect(bodies[0].text).toContain('<w>')
    const { parse_mode: _, ...withoutParseMode } = bodies[0]
    expect(bodies[1]).toEqual(withoutParseMode)
    expect(bodies[1].disable_notification).toBe(true)
    expect(sentLines()).toEqual([expect.objectContaining({ ok: true, message_id: 4711, error: null })])
  })

  test('a second refusal is reported and not tried again', async () => {
    const bodies = telegramAnswers(() => refuse(400, PARSE_ERROR), () => refuse(400, PARSE_ERROR))

    const response = await postWebhook(tyreGroup)

    expect(response.status).toBe(500)
    expect(bodies).toHaveLength(2)
    expect(sentLines()).toEqual([expect.objectContaining({ ok: false, error: PARSE_ERROR })])
  })

  test.each([
    ['another 400', () => refuse(400, 'Bad Request: message is too long')],
    ['the same words with another status', () => refuse(500, PARSE_ERROR)],
    ['too many requests', () => refuse(429, 'Too Many Requests: retry after 5')],
    ['a network error', () => HttpResponse.error()],
  ])('%s is not tried again', async (_name, answer) => {
    const bodies = telegramAnswers(answer)

    const response = await postWebhook(tyreGroup)

    expect(response.status).toBe(500)
    expect(bodies).toHaveLength(1)
  })
})
