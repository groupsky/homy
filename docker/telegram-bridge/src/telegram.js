// Telegram's error text when it cannot read the HTML of a message, for example
// because of a tag it does not know.
const PARSE_ERROR = /can't parse entities/i

// `silent` sends the message without sound (Telegram's disable_notification).
export async function sendToTelegram(message, botToken, chatId, { silent = false } = {}) {
  try {
    const telegramApiUrl = `https://api.telegram.org/bot${botToken}/sendMessage`

    const post = (format) => fetch(telegramApiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        ...format,
        disable_notification: silent
      })
    })

    let response = await post({ parse_mode: 'HTML' })
    let errorText = response.ok ? null : await response.text()

    // Without parse_mode Telegram does not read tags, so the text arrives with
    // the tags visible. One bad alert text must not stop the alerts in its group.
    if (response.status === 400 && PARSE_ERROR.test(errorText)) {
      console.error(`❌ Telegram cannot parse the message, sending it as plain text: ${errorText}`)
      response = await post({})
      errorText = response.ok ? null : await response.text()
    }

    if (response.ok) {
      const result = await response.json()
      console.log(`📤 Telegram API response: ${result.ok ? 'Success' : 'Failed'}`)
      return { success: result.ok, data: result }
    } else {
      console.error(`❌ Telegram API error (${response.status}): ${errorText}`)
      return { success: false, error: errorText, status: response.status }
    }

  } catch (error) {
    console.error('❌ Error calling Telegram API:', error.message)
    return { success: false, error: error.message }
  }
}
