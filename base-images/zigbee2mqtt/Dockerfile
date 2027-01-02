FROM ghcr.io/koenkk/zigbee2mqtt:2.15.0

HEALTHCHECK CMD wget --no-verbose --tries=1 --spider http://localhost:8080/ || exit 1
