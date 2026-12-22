# MQTT logins: the device users and the server users

The car app and the wall tablet (Fully Kiosk Browser) keep their MQTT user
name and password in plain text on the device. So the user each one holds
may do very little (#1962).

## Three listeners

The broker (`config/mosquitto/broker.conf`) has three listeners, each with
its own settings (`per_listener_settings true`):

| Port | Login | Rights | Published on routy | Used by |
|---|---|---|---|---|
| 1883 | none (anonymous) | everything | yes (closing it to the outside is #2018) | every service on the docker networks (`broker:1883`), and the clients that have not moved to 1884 or 1885 yet |
| 1884 | required, `passwd` | only what `config/mosquitto/car.acl` gives | yes | the devices: the car app and the wall tablet |
| 1885 | required, `servers.passwd` | only what `config/mosquitto/servers.acl` gives | yes | the server clients outside docker (#1964) |

In `docker-compose.yml` the broker is on two networks. The services reach it on
`automation`, which is internal, so Docker publishes no port there.
`mqtt-ports` is there only for the three published ports, and no other service
joins it. `.github/scripts/test-mqtt-car-user/networks.sh` checks this.

Port 1883 stays open and anonymous for now. #2018 publishes it on routy's
`127.0.0.1` only, after the clients outside routy log in on 1884 or 1885.

On 1884 the broker uses the user name as the client id. On 1885 it does
not: the fleet checkers share one user and can run at the same time, each
with its own client id. The two password files are apart, so the car's
password does not work on 1885.

## The clients outside docker (#1964)

Found from the broker log of 2026-11-18 (connections that came in through
the published port 1883), grouped by client id, and from the code of each
client.

| Client id | User | Port to use | Publishes | Reads |
|---|---|---|---|---|
| `ioniq-logger` (the car app) | `ioniq` | 1884 | see `car.acl` | see `car.acl` |
| the wall tablet's Fully Kiosk Browser (on 1884 the client id is the user name) | `fully-kitchen-display` | 1884 | `fully/deviceInfo/<deviceId>`, `fully/event/<event>/<deviceId>` | nothing |
| `fleet-<pid>` (the fleet checkers on the hosts other than routy) | `fleet-checker` | 1885 | `fleet/<host>/alert`, `fleet/<host>/influx`, `fleet/<host>/health` | nothing |
| `fleet-relay`, `fleet-relay-check` | `fleet-relay` | 1885 | nothing | `fleet/#` |
| `fleet-zigbee-availability-<pid>` | `fleet-zigbee-availability` | 1885 | nothing | `z2m/house1/#` |
| `fleet-media-volume` | `fleet-media-volume` | 1885 | `homy/media/living/volume/state` | `homy/media/living/volume/command` |
| `fleet-homeconnect-derived`, `fleet-homeconnect-derived-check` | `fleet-homeconnect-derived` | 1885 | `homeconnect/oven/derived/#` (with its will `homeconnect/oven/derived/status`), `homeassistant/sensor/homeconnect_oven_derived/#` | `homeconnect/oven/LWT`, `homeconnect/oven/state/bsh_common_status_operationstate`, `homeconnect/oven/state/cooking_oven_status_cavity_001_currenttemperature`, its own `homeconnect/oven/derived/#` (its deploy check reads a value back), `/modbus/secondary/oven/reading` |
| `fleet-fully-metrics`, `fleet-fully-metrics-check` | `fleet-fully-metrics` | 1885 | nothing | `fully/#` |

The clients that run on routy itself may stay on `127.0.0.1:1883` without a
login, also after #2018. Their users are there for when they move.
Client ids are shared by all listeners, so a client must not use the same id
on two ports at once (the second one pushes the first off). The others must move to
1884 or 1885 with a login before #2018 closes 1883 to the outside.
A user on 1885 that `servers.acl` does not name may do nothing.

## What the car user may do (`car.acl`)

User `ioniq` (the user name the car app already sends):

- **read and write** the car app's own topics: `ioniq/parsed/#`,
  `ioniq/raw/#`, `ioniq/log` and its will/status topic `ioniq/status`. Not
  other `ioniq/` topics: `ioniq/derived/#` comes from the automations.
- **read only** `homy/ioniq/journeys`, `homy/ioniq/road_check` and
  `homy/ioniq/home`, which ev-journal publishes for the car.
- nothing else: no write to any `homy/ioniq/` topic, and no other topic.

On 1884 the broker uses the user name as the client id
(`use_username_as_clientid`), so the car cannot take the id of another client.

## What the wall tablet's user may do (`car.acl`)

User `fully-kitchen-display`, for Fully Kiosk Browser's built-in MQTT on the
wall tablet:

- **write only** Fully's two default topics, `fully/deviceInfo/+` (one JSON
  object with battery, screen, Wi-Fi, memory ...) and `fully/event/+/+` (one
  message per event, such as `screenOn` or `unplugged`). The `+` is one
  topic level: the device id, and the event name.
- **read nothing.** Fully only publishes.

Port 1884, not 1885: 1885 is for servers we manage, and Fully keeps the
password in plain text in its settings, like the car app. Also on 1884 the
broker uses the user name as the client id, so the tablet cannot push
another client off. `fleet-fully-metrics` reads `fully/#` on 1885
(`servers.acl`) and sends the values on to the metrics store.

A user on port 1884 that `car.acl` does not name may do nothing.

## The password files the deploy must provide

`${SECRETS_PATH}/mosquitto/passwd` (port 1884: the users `ioniq` and
`fully-kitchen-display`) and
`${SECRETS_PATH}/mosquitto/servers.passwd` (port 1885: the users in
`servers.acl`), mosquitto password files. They are never in the repo. `docker-compose.yml` mounts the folder `${SECRETS_PATH}/mosquitto`
read-only, and `docker/mosquitto/entrypoint.sh` copies each file to a place
the broker owns when the broker starts. When a file is missing, the broker
still starts: port 1883 works, and nobody can log in on that file's port.

## Add the car user

On routy, in the homy folder (`SECRETS_PATH` from `.env`):

```bash
mkdir -p "$SECRETS_PATH/mosquitto"
# Asks for the password twice. Run again with another user to add more;
# leave out -c then, or it makes a new file.
docker compose run --rm --no-deps -v "$SECRETS_PATH/mosquitto:/out" \
  --entrypoint mosquitto_passwd broker -c /out/passwd ioniq
docker compose restart broker
```

Then, in the car app's settings: port 1884, user `ioniq`, and the password.
The wall tablet's user goes in the same file the same way (leave out `-c`):
`... broker /out/passwd fully-kitchen-display`. Then, in Fully's MQTT
settings: the broker URL `tcp://<broker host>:1884`, user
`fully-kitchen-display`, the password, and the client id
`fully-kitchen-display`.

A server user goes in `servers.passwd` the same way, for example
`... broker /out/servers.passwd fleet-relay` (add `-c` only for the first
user). The client then uses port 1885 with that user and password.

To change the password, run the same command without `-c`, then restart the
broker. To remove the user, then restart the broker:

```bash
docker compose run --rm --no-deps -v "$SECRETS_PATH/mosquitto:/out" \
  --entrypoint mosquitto_passwd broker -D /out/passwd ioniq
```

## Test

`.github/scripts/test-mqtt-car-user/run.sh` (CI: `test-mqtt-car-user.yml`)
starts the real broker image with this config and checks each rule above.
