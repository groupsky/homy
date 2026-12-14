import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findConflicts as findAll, otherTableRoutes, parseRoutes, wantedSubnets } from './lib.mjs'

// The sure conflicts only; findAll gives the warnings too
const findConflicts = (input) => findAll(input).conflicts

const compose = {
  name: 'homy',
  networks: {
    dmz: { name: 'homy_dmz', ipam: { config: [{ subnet: '10.28.28.0/24' }] } },
    ingress: { name: 'homy_ingress', ipam: { config: [{ subnet: '10.28.29.0/24', ip_range: '10.28.29.128/25' }] } },
    plain: { name: 'homy_plain' }
  },
  services: { vpn: { environment: { INTERNAL_SUBNET: '10.13.13.0' } } }
}
const net = (name, ...subnets) => ({ Name: name, IPAM: { Config: subnets.map((Subnet) => ({ Subnet })) } })

test('wantedSubnets lists the pinned networks only, plus the WireGuard range', () => {
  assert.deepEqual(wantedSubnets(compose), [
    { what: 'network homy_dmz', name: 'homy_dmz', cidr: '10.28.28.0/24', driver: undefined },
    { what: 'network homy_ingress', name: 'homy_ingress', cidr: '10.28.29.0/24', driver: undefined },
    { what: 'the WireGuard range', name: null, cidr: '10.13.13.0/24' }
  ])
})

test('a host that matches the repo has no conflicts', () => {
  const nets = [net('homy_dmz', '10.28.28.0/24'), net('homy_ingress', '10.28.29.0/24'), net('bridge', '172.17.0.0/16')]
  assert.deepEqual(findConflicts({ compose, networks: nets, routes: [] }), [])
})

test('the host dmz /16 swallows the pinned ingress subnet (the #1558 case)', () => {
  const nets = [net('homy_dmz', '10.28.0.0/16')]
  const out = findConflicts({ compose, networks: nets, routes: [] })
  assert.equal(out.length, 1)
  assert.match(out[0], /network homy_ingress \(10\.28\.29\.0\/24\) overlaps the existing Docker network homy_dmz \(10\.28\.0\.0\/16\)/)
})

test('the network being recreated is not a conflict with itself', () => {
  const nets = [net('homy_ingress', '10.28.29.0/24'), net('homy_dmz', '10.99.0.0/24')]
  assert.deepEqual(findConflicts({ compose, networks: nets, routes: [] }), [])
})

test('a host route that is not a Docker bridge conflicts', () => {
  const routes = parseRoutes('default via 192.0.2.1 dev eth0\n10.28.29.0/25 dev tun0 scope link\n')
  const out = findConflicts({ compose, networks: [], routes })
  assert.equal(out.length, 1)
  assert.match(out[0], /host route 10\.28\.29\.0\/25 \(dev tun0\)/)
})

test('routes through Docker bridges are covered by the network list', () => {
  const routes = parseRoutes('10.28.29.0/24 dev br-1a2b3c proto kernel\n172.17.0.0/16 dev docker0 proto kernel\n')
  assert.deepEqual(findConflicts({ compose, networks: [], routes }), [])
})

test('two pinned subnets that overlap each other conflict', () => {
  const bad = structuredClone(compose)
  bad.networks.ingress.ipam.config[0].subnet = '10.28.28.128/25'
  const out = findConflicts({ compose: bad, networks: [], routes: [] })
  assert.match(out.join('\n'), /network homy_dmz \(10\.28\.28\.0\/24\) overlaps network homy_ingress/)
})

test('a pinned subnet without a /prefix is a warning, not a conflict', () => {
  const bad = structuredClone(compose)
  bad.networks.ingress.ipam.config[0].subnet = '10.28.29.0'
  const out = findAll({ compose: bad, networks: [], routes: [] })
  assert.deepEqual(out.conflicts, [])
  assert.match(out.warnings[0], /network homy_ingress: '10\.28\.29\.0' is not an IPv4 CIDR with a \/prefix, so it is not checked/)
})

test('an IPv6 pinned subnet is a warning, never a stop', () => {
  const v6 = structuredClone(compose)
  v6.networks.ingress.ipam.config.push({ subnet: 'fd00:28::/64' })
  const out = findAll({ compose: v6, networks: [], routes: [] })
  assert.deepEqual(out.conflicts, [])
  assert.equal(out.warnings.length, 1)
})

test('an overlap only with a route in another routing table is a warning, not a conflict', () => {
  const main = parseRoutes('default via 192.0.2.1 dev eth0\n')
  const all = 'default via 192.0.2.1 dev eth0\n10.28.0.0/16 dev tun0 table 52\nlocal 10.28.28.1 dev tun0 table local proto kernel\nbroadcast 10.28.29.255 dev tun0 table local\n'
  const out = findAll({ compose, networks: [], routes: main, otherRoutes: otherTableRoutes(all, main) })
  assert.deepEqual(out.conflicts, [])
  assert.equal(out.warnings.length, 2)
  assert.match(out.warnings.join('\n'), /network homy_ingress \(10\.28\.29\.0\/24\) overlaps the route 10\.28\.0\.0\/16 \(dev tun0\) in a routing table other than main/)
})

test('otherTableRoutes: unicast routes not in the main table; local and broadcast are skipped', () => {
  const main = parseRoutes('192.0.2.0/24 dev eth0 proto kernel\n')
  const all = '192.0.2.0/24 dev eth0 proto kernel\n198.51.100.0/24 dev wg0 table 52\nlocal 192.0.2.5 dev eth0 table local\nbroadcast 192.0.2.255 dev eth0 table local\n'
  assert.deepEqual(otherTableRoutes(all, main), [{ cidr: '198.51.100.0/24', dev: 'wg0' }])
})

test('parseRoutes: host routes get /32, default and blackhole noise is skipped', () => {
  assert.deepEqual(parseRoutes('default via 1.1.1.1 dev eth0\n192.0.2.7 dev eth1\n\nbroadcast 10.0.0.255 dev x\n'), [
    { cidr: '192.0.2.7/32', dev: 'eth1' }
  ])
})

test('a wider main-table route that holds the pinned subnet (a VPN 0.0.0.0/1, a static /8) is a warning, not a conflict', () => {
  const routes = parseRoutes('0.0.0.0/1 via 192.0.2.9 dev tun0\n10.0.0.0/8 via 192.0.2.1 dev eth0\n')
  const out = findAll({ compose, networks: [], routes })
  assert.deepEqual(out.conflicts, [])
  assert.equal(out.warnings.length, 6)
  assert.match(out.warnings[0], /network homy_dmz \(10\.28\.28\.0\/24\) is inside the wider host route 0\.0\.0\.0\/1 \(dev tun0\)/)
})

test('a main-table route equal to the pinned subnet is a conflict', () => {
  const out = findConflicts({ compose, networks: [], routes: parseRoutes('10.28.29.0/24 dev tun0\n') })
  assert.equal(out.length, 1)
})

test('a route on a bridge with its own name (com.docker.network.bridge.name) is covered by the network list', () => {
  const nets = [{ Id: 'abc', Name: 'homy_ingress', Options: { 'com.docker.network.bridge.name': 'homy-ingress' }, IPAM: { Config: [{ Subnet: '10.28.29.0/24' }] } }]
  const routes = parseRoutes('10.28.29.0/24 dev homy-ingress proto kernel\n')
  assert.deepEqual(findConflicts({ compose, networks: nets, routes }), [])
})

test('the WireGuard range given to two services is one range, not an overlap with itself', () => {
  const two = structuredClone(compose)
  two.services.monitor = { environment: ['INTERNAL_SUBNET=10.13.13.0'] }
  assert.equal(wantedSubnets(two).filter((w) => w.name === null).length, 1)
  assert.deepEqual(findConflicts({ compose: two, networks: [], routes: [] }), [])
})

test('a pinned macvlan network is not a conflict with the host route to its own LAN', () => {
  const lan = { name: 'homy', networks: { lan: { name: 'homy_lan', driver: 'macvlan', ipam: { config: [{ subnet: '192.168.1.0/24' }] } } } }
  const routes = parseRoutes('192.168.1.0/24 dev eth0 proto kernel scope link\n')
  assert.deepEqual(findAll({ compose: lan, networks: [], routes }), { conflicts: [], warnings: [] })
})

test('a --config-only network reserves no subnet, so it is not a conflict', () => {
  const nets = [{ Name: 'homy_template', ConfigOnly: true, IPAM: { Config: [{ Subnet: '10.28.29.0/24' }] } }]
  assert.deepEqual(findConflicts({ compose, networks: nets, routes: [] }), [])
})
