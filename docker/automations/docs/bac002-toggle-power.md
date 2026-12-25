# Thermostat off while a window is open

The bot type `bac002-toggle-power` switches a room thermostat off while a window or door of the room is open, and on again when all are closed. There is one bot for each room in `config/automations/config.js`.

## Switching off

- A contact must be open for 30 s without a break (`openDelayMs`, #1797).
- "Off" is sent again on each reading that still says `on`, so a lost write does no harm.
- The bot remembers that the room was on (`wasOn`). This is saved, so it survives a restart.

## Switching on again

- When all contacts are closed and the thermostat reads `off`, the bot sends "on" at once.
- A write can be lost: when it times out on the bus, `modbus-serial` logs it and does not repeat it. So the bot keeps `wasOn` until a reading reports `on` (#2094).
- Until then it sends "on" again every 30 s (`confirmMs`), 10 times at most (`maxOnTries`).
- If the room is still off 30 s after the last try, the bot stops, forgets `wasOn` and sends one Telegram message. Then the room stays off until a person switches it on.
- While a window is open again, no "on" is sent. When a thermostat reading sees it open for 30 s, the next close starts with all tries again.
- The tries and their times are kept in memory only. After a restart the bot starts again with the first try, without waiting for the 30 s.

After the room reported `on`, a manual "off" is left alone. A manual "off" in the seconds before that report looks the same as a lost write, so the bot sends "on" again. The same is true for 30 s after an "off" of the bot that was lost, when the window closed in that time. It is also true after a restart between the "on" and the report, for the first 30 s after the start or until the room reads `on` after them.

## Old contact data

The bot switches only while every contact reported in the last 10 min (`maxInputAgeMs`, #1743). It sends one Telegram message when the contact data stops and one when it is back.
