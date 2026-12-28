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

## The restore bot

`bac002-restore-state` reads the same thermostat and writes its wanted settings back after a restart. It must not take the "off" of this bot for a wish. So after a window was open, or after a start of the service, it stores "off" as the wanted power only:

- after a reading with closed contacts said `on`, or
- after 8 min of readings with closed contacts (`offSettleMs`) and 2 min without an "on" write (`onQuietMs`). Late readings make the tries of this bot take longer than 8 min, so the restore bot also waits for the writes to end. A stop in the readings or in their arrival starts the 8 min again.

The stored power has its own age. An "off" that is not stored does not keep an old "on" young: a power that was not stored for 24 h is not written back.

A room that a person switched off before the window was open stays "off": that was already stored. A manual "off" while a window or door is open, or after the close but before the room reported `on`, is stored only after the 8 min. When the unit restarts in that time, the room is switched on again.

When the unit restarts while a window or door is open, or one opens in the 30 s before the write-back, the restore bot cannot write the power. This bot does not switch the room on after the close either, when it never saw the room on. So the restore bot keeps the wanted power waiting and writes it when every contact is closed (#2169). An "off" of this bot does not count as a change by a person. A person who switches the room in that time is not overruled, with two limits:

- At the panel, "off" in a room that is off already changes nothing that the bots can see.
- In the seconds after the close, a person's "on" at the panel can look like the "on" of this bot.

## Old contact data

The bot switches only while every contact reported in the last 10 min (`maxInputAgeMs`, #1743). It sends one Telegram message when the contact data stops and one when it is back.
