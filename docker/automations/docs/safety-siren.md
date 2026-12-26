# Safety siren

The bot `safetySiren` (type `safety-siren`, #1770) sounds the hall Zigbee siren
`floor1-alarm` (NEO NAS-AB02B0) for life-safety alerts. It works without the
internet, but not when routy or zigbee2mqtt is down. All numbers are in
`config/automations/config.js`.

## Alert table

The owner approved this table on 2026-10-16.

| Alert | Siren | Melody | Volume | Duration | In the bot |
|---|---|---|---|---|---|
| Smoke / fire | any hour | 14 Firetruck | high | 1800 s, repeat until stopped | no sensor yet |
| CO | any hour | 7 Red Alert | high | 1800 s, repeat until stopped | no sensor yet |
| Tank over 85 °C | day only (night later, after some weeks of data) | 6 High Pitch Siren | high | 60 s, up to 3 times | **yes**: `tank_overheat` |
| Water leak | day only | 11 Police | medium | 30 s | no sensor yet |
| Heat-pump freeze danger | day only | 16 Alarm Clock | medium | 30 s | no signal yet |

- **Tank over 85 °C** reads the tank top (SR-04 `t2`,
  `homy/features/sensor/temperature_boiler_high/status`, about one reading a
  second). It fires when every reading for 2 min is above 85 °C. It sounds
  60 s, then again after a 60 s pause, up to 3 times, while the value stays
  above 85 °C. It clears when every reading for 2 min is 85 °C or below, so a
  value near the limit does not start it again and again. The Grafana rule
  `boiler-controller-overheating` also sends a
  Telegram message for the same thing.
- **Day** is 07:00 to 23:00 in `Europe/Sofia`, the same hours as the Telegram
  quiet hours. An alert that starts at night sounds at 07:00 if it still holds.
- **Heat-pump freeze danger** has no usable signal yet. The heat pump's `s2`
  probe is not the outdoor air, and it was never under 12 °C in a year. The row
  is added when the owner picks a signal.

**Two alerts at the same time.** One alert never replaces another. An alert that
is due while another one sounds, or sends its settings, waits until that sound is
over, and then sounds within about 10 s. So no sound is cut or lost. An alert
does replace the test sound at once.

## Never for "no data"

An alert is confirmed only by a live reading that is still above the limit
when the confirm time has passed. The clock alone never confirms it. A null,
text or missing value is not a reading. A gap of more than 60 s (`maxAgeMs`)
starts the confirm time again, and it clears an active alert, so no repeat
sounds after the readings stop. While the newest reading is at or below the
limit, no repeat sounds either. The bot reads no other alerts: a Telegram or
Grafana alert never sounds the siren.

## Stop

- **A hall wall button**: `corridor1_kitchen_left` or `corridor1_kitchen_right`.
  It works only while a siren alert sounds or in the pause after a sound,
  until the next sound is due, and during the test. A press while another alert
  sounds also stops an alert that was heard before and waits. Not before the
  siren has reported the first sound of an alert (or 5 s after it, when the siren
  reports nothing), and not while the mute is on.
  At other times the bot ignores the buttons, so they keep working for
  the lights. A light press at night or during the mute never stops an alert
  that waits quietly. A press always toggles that button's light too: no bot
  can keep a press from the light bots.
- **Home Assistant**: the button *Спри сирената* (`button.safety_siren_stop`,
  device Коридор 1). It is a deliberate stop, so it also stops an alert that
  waits quietly (at night or during the mute). The siren's own switch in Home
  Assistant is **not** a stop: the alert sounds again (see "Another sender's
  command during a sound").
- **The alert clears**: the value stays at the limit or below it for 2 min, or
  the readings stop.

The bot sends `{"alarm": false}` only for its own sound, so it does not cut a
front-door sound. The one exception: a stop in the few seconds in which a safety
sound is replacing a front-door sound stops both. The same happens when the alert
stops being due in these seconds.

A stopped alert does not sound again until it has cleared and comes back. This
is not kept over a restart of the service: a tank that is still too hot is
confirmed again after 2 min and sounds. The stop buttons also stop a sound that
still plays from before a restart.

## Maintenance mute

The Home Assistant switch *Сирената без звук* (`switch.safety_siren_mute`)
blocks all alert sounds, and stops a sound that is playing. It turns itself off
after 2 h, and the time is kept over a restart. The test button still works
while it is on.

## Test

The Home Assistant button *Тест на сирената* (`button.safety_siren_test`)
sounds melody 6 at high volume for 30 s, at any hour. A hall wall button stops
it. Use it for the daytime test and for the loudness check at each pillow.

## Siren alive check

The bot sends one Telegram message when the siren has sent nothing for 3 h,
and one when it is back. zigbee2mqtt itself marks the siren offline only after
25 h. The age comes from the siren's own `last_seen`, not from when a message
arrives. After a zigbee2mqtt restart, zigbee2mqtt sends the old state again
with the old `last_seen`, and that is no sign of life. The siren normally
reports at least once an hour.

## The front-door bot

`frontDoorAlarm` (`door-alarm`) uses the same siren. On a door close it stops
the siren only while its own last sound still plays. So a door closing never
silences a safety alert.

A safety sound goes first. It replaces a door sound at once. A door sound that
is due while a safety sound plays waits until that sound is over, and is
dropped when the door closes. The safety bot keeps the end time of its sound over
a restart, so this holds then too. In the pause between two safety sounds the door
bot can sound. After a restart with the door open, only the last step that was
missed sounds.

## An outside agent gateway

An outside gateway on routy lets voice and chat assistants play short, gentle
sounds on this siren: an alarm a person set, or a reminder. It
is not part of this stack. It only sends to `z2m/house1/floor1-alarm/set`, like
the bots here.

**Reserved melodies.** The gateway uses only melodies **1, 2, 12 and 15**.
Homy's own bots must never use them, so a sound with one of them is never an
alert. The gateway never uses the melodies of the alert table, the test or the
front door: **6, 7, 8, 10, 11, 14, 16**. It also avoids 18 (it sounds like the
doorbell, so people would go to the front door) and 3, 9, 13 and 17.

**Volume and length.** `low` or `medium` only, never `high` (high is for
danger). 1 to 30 s per sound.

**Messages.** The gateway sends one key per message, like the bots here (see
"Commands"):

1. `{"volume": "<v>"}`
2. `{"melody": <n>}`
3. `{"duration": <s>}`
4. `{"alarm": true}`

It sends `{"alarm": true}` only after the siren has reported the volume and the
melody. The bots here never wait like this: a safety sound must not depend on an
answer.

**Limits and hours.**

- No sound in the quiet hours: by default 22:00 to 07:00, `Europe/Sofia`.
- At most one sound a minute in all, 4 an hour per assistant, and 12 in 24
  hours in all.
- No sound while the maintenance mute is on, or while its state is not known.
- No sound when the siren's state is older than 90 min or the siren is offline.

**It never cuts another sound.**

- It does not play while the siren sounds, whoever's sound it is.
- It does not play for 10 min after any `alarm: true` that it did not send
  itself. This covers a safety alert's pause and the front-door bot's steps.
- It sends nothing for 30 s after any message of another sender on the `set`
  topic, also when it is in the middle of its own messages.
- It watches the `set` topic, not only the siren's state, because the state
  changes only when the siren reports back.
- It sends `{"alarm": false}` only while its own last sound still plays, and
  never after a message of another sender on the `set` topic. It never stops or
  mutes a safety or front-door sound. It never writes the mute switch, the stop
  button or the test button.
- If a bot here sounds while a gateway sound plays, the bot's sound replaces it.
  That is wanted.
- If both send within the same few milliseconds, a gateway setting can land just
  after the bot's. The bot then sends its own setting again (see "Commands").

## Commands

Only the first key of a command seems to reach the siren (#2100). So both bots
send each sound as four messages to `z2m/house1/floor1-alarm/set`, one key per
message, with `alarm` last and alone:

1. `{"volume": "<v>"}`
2. `{"melody": <n>}`
3. `{"duration": <s>}`
4. `{"alarm": true}`

They stop it with `{"alarm": false}`. All are plain JSON without `_bot`/`_tz`
(#1713). The code is `docker/automations/lib/siren.js`. Other senders leave
their settings on the siren, so the bots send all of them before every sound.

**A sound never waits for an answer.** The bot waits 1 s after each setting. So
`{"alarm": true}` goes out 3 s after the first message, whatever the siren
reports.

**Another sender's setting lands in between.** The bot watches the `set` topic
until its `{"alarm": true}`. When another `volume`, `melody` or `duration` lands
after the bot's own, the bot sends its own again at once, at most 3 times per
setting. When the bot did not see its own message after the other value (the
message did not come back, or the repeat failed), it sends its own once more
right before `{"alarm": true}`, without waiting. `{"alarm": true}` still goes out
3 s after the first message. While the bots' own messages come back in time, they
lead to no repeat. A setting that the bot sees only after it sent
`{"alarm": true}` is not corrected. An own value counts as seen only when it is
the first key of a message, because the siren takes only that one.

**The hours are checked again right before the first `{"alarm": true}`.** When
the day ends during the settings, the alert waits for the morning. The newest
reading is checked again too: it must be fresh and above the limit.

**While the sound should play:**

- **The siren reports that it stopped early** (it may drop `duration`): the bot
  sends all four messages again, with the time that is left as the duration.
  Not in the last 3 s of a sound.
- **The siren does not report that it sounds** within 5 s: the bot sends
  `{"alarm": true}` once more, and the wanted time counts from there (only once
  per sound). A report
  with a `last_seen` from before the command does not count.
  When the first `{"alarm": true}` could not be sent, the three settings go
  out again right before the second one, without gaps.
- **`{"alarm": true}` could not be sent, two times**: the alert tries the whole
  sound again. It does not count as one of the alert's sounds. When the sound was
  already sent once and only a later `{"alarm": true}` fails, the bot tries every
  5 s until it is sent or the time of the sound is over.
- **The siren has not reported that it stopped** 3 s after the wanted end: the
  bot sends `{"alarm": false}`.
- **The siren still reports a sound** 5 s after the bot sent `{"alarm": false}`,
  or that message failed: the bot sends it once more.
- **Somebody else sends `{"alarm": true}` or `{"alarm": false}`**: the bot sounds
  again, see the next section.

### Another sender's command during a sound

The siren plays one sound at a time, so an `alarm` command of another sender
replaces or ends the sound of a bot. Both bots then start their sound again
(#2006):

- **Which commands.** `{"alarm": true}` and `{"alarm": false}` on the `set` topic,
  and the siren's own switch in Home Assistant. A `volume`, `melody` or `duration`
  alone does not start the sound again.
- **`{"alarm": false}` is not a stop** (owner, 2026-12-23). Only the bot's own
  stop, clear and mute end a safety alert (see "Stop"), and only the door
  closing ends the current step of the front-door bot. The same holds for the
  test sound: a hall wall button stops it.
- **What it sends.** All four messages again at once, with the time that is left
  as the duration, so it sounds about 3 s later. It does not wait for a report
  of the siren, or for the MQTT client to say that the first message is out. The
  sound may end about 3 s later than planned, and it does not count as one more
  sound of the alert.
- **One new sound.** A command that comes before the new `{"alarm": true}` adds no
  second one.
- **Not heard yet.** When another sender's `{"alarm": true}` comes before the
  siren has reported the bot's own sound (or it still plays when the bot starts
  its own), a report that it sounds may be about the other sound. So the bot
  does not count it as heard, and sends all four messages once more, without
  gaps, 5 s after its last `{"alarm": true}`. Until then a wall button does not
  stop an alert that nobody has heard.
- **Heard after two new sounds.** When the bot started a sound again two times, the
  sound counts as heard, also without a report. So a wall button still stops the
  alert when another sender answers every sound.
- **No endless loop.** The first 3 times in one sound the bot answers at once.
  After that it starts the sound again at most once in 10 s. Near the end of the
  sound it does not wait, because the wait would lose the rest of the sound. All of
  it stops when the time of the sound is over. So two senders that answer each
  other come to an end, and a safety sound is never given up before its time.
- **Not in the last 3 s of a sound**, because the settings take that long.
- **Also after a restart** of the service: the safety bot keeps the settings and the
  end of its sound, so it sounds again for the time that is left. It also does so
  when the siren reports after the restart that it is quiet, or does not report
  within 5 s that it sounds: somebody may have stopped it in the meantime. The
  front-door bot does not do this for a step from before the restart.
  When the clock is wrong after the restart (for example 1 hour early after a power
  cut), the sound ends at the latest when its own length has passed since the
  restart (#2155). Setting the clock right during a sound changes nothing.
- **A safety sound still goes first.** A door sound that it replaced does not
  start again.

The commands carry no sender. So the bots remember what they sent: each message
that comes back is their own, once. This also covers the messages of the other
bot. A second message with the same text is from somebody else. The settings that
come back before the `alarm` show how slow the broker is: an `alarm` that takes
over 1 s longer than the last own message did is from somebody else, because the
own one may be lost. So a slow broker leads to no extra sound. One that gets slow
just at the `alarm` can lead to one.

### A stop during the four messages

The Home Assistant stop, a clear or the mute during the four messages means no
sound. A wall button does this only for a repeat. A sound
that the mute drops this way does not count as one of the alert's sounds. The test
button does nothing while an alert sounds, because the test is shorter and
would cut it.
