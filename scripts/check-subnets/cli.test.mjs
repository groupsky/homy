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

test('exit 0 when the host is free of the pinned subnet (an empty network list too)', () => {
  assert.equal(run(compose, [], '').status, 0)
})

test('exit 1 and the conflict on stderr when a host network overlaps', () => {
  const networks = [{ Name: 'homy_dmz', IPAM: { Config: [{ Subnet: '10.28.0.0/16' }] } }]
  const r = run(compose, networks, '')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /homy_ingress.*homy_dmz/)
})

test('exit 2 on input that is not JSON', () => {
  assert.equal(run('not json').status, 2)
})

test('exit 2 when the compose config is missing', () => {
  assert.equal(run(JSON.stringify({ networks: [], routes: '' })).status, 2)
})
