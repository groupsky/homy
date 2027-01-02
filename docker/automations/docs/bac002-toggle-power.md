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

`bac002-restore-state` reads the same thermostat and writes its wanted settings back after a restart. It must not take the "off" of this bot for a wish. So after this bot wrote "off", or after a start of the service, it stores "off" as the wanted power only:

- after a reading said `on` (one from the first 30 s after the start, before the contacts report, does not count),
- after an "off" from Home Assistant (a write that no bot sent),
- after a start of the service: after 30 s of readings with closed contacts, when no bot wrote "on" or "off" since the start. The contact bot tries at once when it has an "on" to send, so it has none then, or
- after 8 min of readings with closed contacts (`offSettleMs`) and 2 min without an "on" write (`onQuietMs`). Late readings make the tries of this bot take longer than 8 min, so the restore bot also waits for the writes to end. A stop in the readings or in their arrival starts the 8 min again.

The stored power has its own age. An "off" that is not stored does not keep an old "on" young: a power that was not stored for 24 h is not written back.

A window or door that is open for less than 30 s brings no "off" of this bot, so a manual "off" right after it is stored at once, also from the first reading after the close.

The restore bot ignores a retained message on the write topic: it is an old command, and `modbus-serial` ignores it too.

Readings can stop for a short time while this bot tries to switch the room on. The restore bot then waits 30 s before it writes anything back. When the room reports `on` after an "on" write in that wait, later changes of the power seen with closed contacts are a person's: the restore bot keeps the last one. It does not do this when the clock of the unit was wrong, also if it is set right again during the wait, because then the unit did restart. A value from Home Assistant sent in the wait is always kept ("on" and "off" only with all contacts closed).

A room that a person switched off before the window was open stays "off": that was already stored. A manual "off" at the panel while a window or door is open, or after the close but before the room reported `on`, is stored only after the 8 min. When the unit restarts in that time, the room is switched on again.

## Old contact data

The bot switches only while every contact reported in the last 10 min (`maxInputAgeMs`, #1743). It sends one Telegram message when the contact data stops and one when it is back.
