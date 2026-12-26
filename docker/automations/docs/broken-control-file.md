# A bot is off because its saved on/off file was broken

Each bot keeps its on/off state in `<bot>__control.json` in the state folder
(`STATE_DIR`). A power cut during a write can break such a file. The file may
have said "off", so the service then switches the bot off and saves that (#2095).
The bot stays off, also after a restart, until someone enables it.

At the start that finds the broken file, the service sends one Telegram message
with the names of these bots (#2142). When the message cannot be sent, it
tries again 30 s after each failed try, 20 tries in all, or until the service
stops. The message may then come late: a bot in it may be on again. A later start
finds the saved "off" and sends nothing. The broken file is kept as `<bot>__control.json.corrupt`.

## Enable the bot again

Some bots have a switch "Автоматизация" in Home Assistant: switch it on.

For any bot, also `safetySiren` and `frontDoorAlarm`, which have no switch, send
an MQTT message from the folder of `docker-compose.yml`. Replace `NAME`:

```bash
docker compose exec broker mosquitto_pub -t homy/automation/NAME/control -m '{"enabled": true}'
```

Do not send it as retained (`-r`): it would then enable the bot at every start.

Check it: the retained status must say `"enabled": true`.

```bash
docker compose exec broker mosquitto_sub -C 1 -t homy/automation/NAME/status
```
