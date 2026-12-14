import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const INDEX = fileURLToPath(new URL('./index.mjs', import.meta.url))

function run (compose, networks, routes) {
  const input = typeof compose === 'string' ? compose : JSON.stringify({ compose, networks, routes })
  return spawnSync(process.execPath, [INDEX], { input, encoding: 'utf8' })
}

const compose = { name: 'homy', networks: { ingress: { name: 'homy_ingress', ipam: { config: [{ subnet: '10.28.29.0/24' }] } } } }

test('exit 0 and no conflicts when the host is free of the pinned subnet (an empty network list too)', () => {
  const r = run(compose, [], '')
  assert.equal(r.status, 0)
  assert.deepEqual(JSON.parse(r.stdout), { conflicts: [], warnings: [] })
})

test('exit 0 and the conflict in the JSON when a host network overlaps', () => {
  const networks = [{ Name: 'homy_dmz', IPAM: { Config: [{ Subnet: '10.28.0.0/16' }] } }]
  const r = run(compose, networks, '')
  assert.equal(r.status, 0)
  assert.match(JSON.parse(r.stdout).conflicts[0], /homy_ingress.*homy_dmz/)
})

test('a route only in another table is a warning', () => {
  const input = JSON.stringify({ compose, networks: [], routes: '', allRoutes: '10.28.0.0/16 dev tun0 table 52\n' })
  const r = run(input)
  assert.equal(r.status, 0)
  const out = JSON.parse(r.stdout)
  assert.deepEqual(out.conflicts, [])
  assert.match(out.warnings[0], /routing table other than main/)
})

test('exit 2 on input that is not JSON', () => {
  assert.equal(run('not json').status, 2)
})

test('exit 2 when the compose config is missing', () => {
  assert.equal(run(JSON.stringify({ networks: [], routes: '' })).status, 2)
})

test('a long report on a pipe is written in full', () => {
  const networks = Array.from({ length: 3000 }, (_, i) => ({ Name: `net${i}`, IPAM: { Config: [{ Subnet: '10.28.0.0/16' }] } }))
  const r = run(compose, networks, '')
  assert.equal(r.status, 0)
  assert.equal(JSON.parse(r.stdout).conflicts.length, 3000)
})
