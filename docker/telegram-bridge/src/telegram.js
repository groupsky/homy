// Telegram's error text when it cannot read the HTML of a message, for example
// because of a tag it does not know.
const PARSE_ERROR = /can't parse entities/i

// `silent` sends the message without sound (Telegram's disable_notification).
//
// When Telegram cannot parse the HTML, the same text goes out once more as plain
// text: it arrives with the tags visible. One bad alert text must not stop the
// other alerts of its group.
export async function sendToTelegram(message, botToken, chatId, { silent = false } = {}) {
  const result = await callTelegram(message, botToken, chatId, { silent, parseMode: 'HTML' })
  if (result.status !== 400 || !PARSE_ERROR.test(result.error)) return result

  console.error('❌ Telegram cannot parse the message, sending it as plain text')
  return callTelegram(message, botToken, chatId, { silent })
}

// One Bot API call. Without `parseMode` the field is left out of the request.
async function callTelegram(message, botToken, chatId, { silent, parseMode }) {
  try {
    const telegramApiUrl = `https://api.telegram.org/bot${botToken}/sendMessage`

    const response = await fetch(telegramApiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: parseMode,
        disable_notification: silent
      })
    })

    if (response.ok) {
      const result = await response.json()
      console.log(`📤 Telegram API response: ${result.ok ? 'Success' : 'Failed'}`)
      return { success: result.ok, data: result }
    } else {
      const errorText = await response.text()
      console.error(`❌ Telegram API error (${response.status}): ${errorText}`)
      return { success: false, error: errorText, status: response.status }
    }

  } catch (error) {
    console.error('❌ Error calling Telegram API:', error.message)
    return { success: false, error: error.message }
  }
}
