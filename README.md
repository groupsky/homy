# homy

The home automation of one real house: lights, heating, hot water, irrigation,
solar power, energy meters and an electric car. It is a set of Docker services
around an MQTT broker, with Home Assistant, Grafana, InfluxDB, Modbus and
Zigbee devices, and automations written in JavaScript.

**This is my own home setup. Read it, copy it, ask, but there is no support.**
The configuration describes my house and my devices, so it does not run
unchanged in another one.

Good places to start reading:

* [ARCHITECTURE.md](ARCHITECTURE.md): how the parts work together
* [docker/automations](docker/automations/): the automation engine and its bots
* [config/automations/config.js](config/automations/config.js): what the bots do in this house
* [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): how a new version gets to the server
* [docs/CLAUDE.md](docs/CLAUDE.md): the index of the technical documents

## First steps

You need git and Docker with the Compose plugin.

1. Clone the repo with its submodules (one is a Home Assistant component that
   the `ha` service uses):

   ```bash
   git clone --recurse-submodules https://github.com/groupsky/homy
   cd homy
   ```

2. Copy the example settings. Without `.env` Compose stops with "required
   variable ... is missing a value":

   ```bash
   cp example.env .env
   ```

3. Check that Compose can read everything. This starts nothing. No error means
   that it is fine; a warning that `version` is obsolete is harmless:

   ```bash
   docker compose config --quiet
   ```

   To see the names of all services:

   ```bash
   docker compose config --services
   ```

### Before you start a service

The example files are enough for the check above, not for a running house:

* **Settings:** read the comments in `.env`. Some data folders must exist, with
  the right owner, before the first start.
* **Secrets:** the files in `secrets/` hold public example values. Copy the
  folder to a place outside the repo, put your own values there and set
  `SECRETS_PATH` in `.env` to its full path. Never commit real secrets.
* **Devices:** the files in `config/` name my devices and serial ports. Change
  them to yours. Services that read a device do not work without it.

Then start one service at a time and read its log, for example the MQTT broker.
It opens port 1883 without a login on all network addresses of the machine, so
read [Security](#security) first:

```bash
docker compose up -d broker
docker compose logs -f broker
```

`docker compose up -d` without a name starts everything.

### Where things are

* MQTT: port 1883 without a login, ports 1884 and 1885 with a login
  ([docs/mqtt-car-user.md](docs/mqtt-car-user.md)).
* Home Assistant and Grafana: `http://ha.<DOMAIN>` and
  `http://grafana.<DOMAIN>`, with `DOMAIN` from `.env`. They have no published
  port. The `ingress` service answers for them on `INGRESS_ADDRESS`, which you
  reach from the Docker host or through the VPN. Your DNS or hosts file must
  point the names to that address.
* A new Home Assistant answers with error 400 there until it trusts the
  ingress. For the first setup, open it from the Docker host at
  `http://<address of the ha container>:8123` (`docker inspect` shows the
  address). Make your admin user and a long-lived access token there. Then run
  [scripts/ha-provision](scripts/ha-provision/README.md) with `--http-only`.
  Without that option it also applies the names and dashboards of my house.
* WireGuard VPN: UDP port 51820 (`VPN_PUBLIC_PORT`).

### VPN clients

The `vpn` service makes the WireGuard keys and client files itself. In `.env`,
set `VPN_PUBLIC_URL` to the public address of your server and `VPN_PEERS` to
the names of your clients, for example `VPN_PEERS=phone,laptop`. Then run:

```bash
docker compose up -d vpn
```

The files for each client are then in `data/wireguard/peer_<name>/`. They hold
private keys, so keep them secret. Before you use `peer_<name>.conf`, add this
line to its `[Peer]` part, with the text from the file
`presharedkey-peer_<name>`. The server expects this key, and the client file
does not have it. The QR code (`peer_<name>.png`, also in the log) does not have
it either, so do not use that:

```ini
PresharedKey = <text from presharedkey-peer_<name>>
```

To add a client later, add its name to `VPN_PEERS` and run the command again.
This writes all client files again, without the added line.

### Security

* Anyone who can reach port 1883 can control the house: it has no login. Do not
  open it to the internet or to a network you do not trust.
* Docker opens its published ports past the rules of `ufw`. If you use `ufw`,
  see [ufw-docker](https://github.com/chaifeng/ufw-docker) for a solution.

## How this project is made

AI agents write most of the code, and other agents review it. A person decides
what is built and released, and answers for it.

## If you want to send a change

You may use AI tools. You answer for what you send:

* understand it,
* run it,
* keep it small,
* say in the pull request which tool wrote a big part.

## License

[Apache License 2.0](LICENSE)
