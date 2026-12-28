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

A person's switch counts at once, also while a window or door is open (#2169): a power write that is not from a bot, or a change in the readings that no bot's write and no restart of the unit explains.

When the unit restarts while a window or door is open, or one opens in the 30 s before the write-back, the restore bot may not write the power. This bot does not switch the room on after the close either, when it never saw the room on. So the wanted power waits and is written when every contact is closed. A wanted "off" waits too, until this bot has given up its tries: it switches the room on after the close when the unit had loaded "on".

Limits:

- At the panel, "off" in a room that is off already changes nothing that the bots can see.
- A change at the panel in the 30 s after a restart of the unit looks like the values that the unit loads.
- In the seconds after the close, a person's "on" at the panel can look like the "on" of this bot.
- When this bot switched a room off, it switches it on after the close, also when a person wrote "off" in between. Only a waiting "off" of the restore bot, after a restart of the unit, undoes that.

## Old contact data

The bot switches only while every contact reported in the last 10 min (`maxInputAgeMs`, #1743). It sends one Telegram message when the contact data stops and one when it is back.
