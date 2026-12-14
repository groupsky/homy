// The checks behind scripts/check-subnets.sh (#1559): do the subnets this
// repo pins collide with what the HOST already has? The inputs are plain data
// (the resolved compose config, `docker network inspect` objects, the output
// of `ip route`), so the same checks run in tests and on the host.

import { cidrsOverlap, parseCidr } from '../lib/cidr.mjs'

// Docker's own bridges (also the ones findConflicts reads from the network
// list). Their routes are the Docker networks, which the network list already
// covers (and the network being recreated must not count against itself).
const DOCKER_BRIDGE = /^(docker0|br-[0-9a-f]+)$/

const LAN_DRIVERS = new Set(['macvlan', 'ipvlan'])

const prefixLength = (cidr) => Number(cidr.split('/')[1])

/**
 * The subnets the compose file pins, as `{ what, name, cidr }`. `name` is the
 * Docker network's name (null for what is not a Docker network).
 * The WireGuard range is not a compose network but is routed to clients, so a
 * network inside it would break the VPN; it is given without a prefix length
 * and is a /24 (see example.env).
 */
export function wantedSubnets (compose) {
  const out = []
  for (const [key, network] of Object.entries(compose.networks ?? {})) {
    const name = network?.name ?? `${compose.name}_${key}`
    for (const conf of network?.ipam?.config ?? []) {
      if (conf.subnet === undefined) continue
      out.push({ what: `network ${name}`, name, cidr: conf.subnet, driver: network?.driver })
    }
  }
  for (const service of Object.values(compose.services ?? {})) {
    const env = service.environment
    const vpn = Array.isArray(env)
      ? env.find((e) => e.startsWith('INTERNAL_SUBNET='))?.slice('INTERNAL_SUBNET='.length)
      : env?.INTERNAL_SUBNET
    // One range, however many services are given it
    if (vpn && !out.some((w) => w.name === null && w.cidr === `${vpn}/24`)) {
      out.push({ what: 'the WireGuard range', name: null, cidr: `${vpn}/24` })
    }
  }
  return out
}

/** Routes from `ip -4 route show`: `{ cidr, dev }` for each destination. */
export function parseRoutes (text) {
  const routes = []
  for (const line of text.split('\n')) {
    const words = line.trim().split(/\s+/)
    const dest = words[0]
    if (!/^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(dest ?? '')) continue // default, broadcast, local...
    const dev = words[words.indexOf('dev') + 1] ?? ''
    routes.push({ cidr: dest.includes('/') ? dest : `${dest}/32`, dev })
  }
  return routes
}

/**
 * Routes from `ip -4 route show table all` that are not in the main table
 * (`main` from `ip -4 route show`). Unicast routes only: parseRoutes skips
 * `local`, `broadcast` and the other typed routes, whose line starts with
 * the type, not the destination.
 */
export function otherTableRoutes (allText, main) {
  const inMain = new Set(main.map((r) => `${r.cidr} ${r.dev}`))
  return parseRoutes(allText).filter((r) => !inMain.has(`${r.cidr} ${r.dev}`))
}

/**
 * What the pinned subnets collide with on this host, as human-readable lines.
 * `conflicts` are sure overlaps that would break the deploy: with an existing
 * Docker network, a route in the main table that is the pinned subnet or
 * inside it, or another pinned subnet.
 * `warnings` are found but not sure to break it: a wider main-table route
 * that holds the pinned subnet, a route only in another
 * routing table (`otherRoutes`, for example a VPN's policy table), or a pinned
 * subnet this check cannot read (IPv6, no /prefix).
 */
export function findConflicts ({ compose, networks, routes, otherRoutes = [] }) {
  const wanted = wantedSubnets(compose)
  const conflicts = []
  const warnings = []
  const valid = []
  for (const w of wanted) {
    if (parseCidr(w.cidr) === null) {
      warnings.push(`${w.what}: '${w.cidr}' is not an IPv4 CIDR with a /prefix, so it is not checked`)
    } else {
      valid.push(w)
    }
  }
  // A network's bridge is br-<first 12 of its Id>, or the name set in its
  // com.docker.network.bridge.name option
  const bridges = new Set(networks.flatMap((n) => [
    n.Options?.['com.docker.network.bridge.name'],
    typeof n.Id === 'string' ? `br-${n.Id.slice(0, 12)}` : undefined
  ]).filter(Boolean))
  const outsideDocker = (route) => !DOCKER_BRIDGE.test(route.dev) && !bridges.has(route.dev)
  valid.forEach((w, i) => {
    for (const other of valid.slice(i + 1)) {
      if (cidrsOverlap(w.cidr, other.cidr)) {
        conflicts.push(`${w.what} (${w.cidr}) overlaps ${other.what} (${other.cidr})`)
      }
    }
    for (const existing of networks) {
      if (w.name !== null && existing.Name === w.name) continue // it is the one being recreated
      if (existing.ConfigOnly === true) continue // a template: it reserves no subnet
      for (const conf of existing.IPAM?.Config ?? []) {
        if (conf.Subnet && cidrsOverlap(w.cidr, conf.Subnet)) {
          conflicts.push(`${w.what} (${w.cidr}) overlaps the existing Docker network ${existing.Name} (${conf.Subnet})`)
        }
      }
    }
    // A macvlan or ipvlan network shares the subnet of its parent's LAN, so
    // the host's own route to that LAN is expected, not a conflict
    if (LAN_DRIVERS.has(w.driver)) return
    for (const route of routes.filter(outsideDocker)) {
      if (!cidrsOverlap(w.cidr, route.cidr)) continue
      if (prefixLength(route.cidr) < prefixLength(w.cidr)) {
        // A wider route (a VPN's 0.0.0.0/1, a static 10.0.0.0/8) holds the
        // pinned subnet; the bridge's own, narrower route wins over it, so
        // it is not sure to break anything
        warnings.push(`${w.what} (${w.cidr}) is inside the wider host route ${route.cidr} (dev ${route.dev})`)
      } else {
        conflicts.push(`${w.what} (${w.cidr}) overlaps the host route ${route.cidr} (dev ${route.dev})`)
      }
    }
    for (const route of otherRoutes.filter(outsideDocker)) {
      if (cidrsOverlap(w.cidr, route.cidr)) {
        warnings.push(`${w.what} (${w.cidr}) overlaps the route ${route.cidr} (dev ${route.dev}) in a routing table other than main`)
      }
    }
  })
  return { conflicts, warnings }
}
