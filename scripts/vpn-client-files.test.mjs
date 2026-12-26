// A WireGuard client file must have the preshared key that the server expects
// for that client (#2133). Else the client cannot connect.
//
// Runs the script of the vpn image that writes these files, with our templates
// mounted as in docker-compose.yml. The container has no network, and its keys
// are made for the test and are gone with it.
// Needs docker (compose v2); it builds the vpn image from docker/wireguard.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const run = (args) => execFileSync('docker', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] })

const IMAGE = 'homy-vpn-client-files-test:throwaway'
const CONFS = '/etc/s6-overlay/s6-rc.d/init-wireguard-confs/run'
const FILES = ['wg_confs/wg0.conf', 'peer_phone/peer_phone.conf', 'peer_my-laptop/peer_my-laptop.conf', 'peer_old/peer_old.conf']

let files
let output

// The value of `name` in a part of a WireGuard file; undefined without the line
const value = (text, name) => text.match(new RegExp(`^${name} = (.*)$`, 'm'))?.[1]
// The [Peer] part of the server file for a client
const serverPeer = (peer) => {
  const part = files['wg_confs/wg0.conf'].split('[Peer]').find((text) => text.startsWith(`\n# peer_${peer}\n`))
  assert.ok(part, `the server file has a [Peer] part for ${peer}`)
  return part
}
const clientFile = (peer) => files[`peer_${peer}/peer_${peer}.conf`]

before(() => {
  const { services: { vpn } } = JSON.parse(run(['compose', '--env-file', 'example.env', 'config', '--format', 'json']))
  const templates = vpn.volumes.filter(({ target }) => target.startsWith('/config/templates/'))
  assert.equal(templates.length, 2)

  run(['build', '--quiet', '--tag', IMAGE, 'docker/wireguard'])
  const mark = '=== file '
  const text = run([
    'run', '--rm', '--network', 'none', '--entrypoint', 'bash',
    ...templates.flatMap(({ source, target, read_only: ro }) => ['-v', `${source}:${target}${ro ? ':ro' : ''}`]),
    '-e', 'SERVERURL=vpn.example.com', '-e', 'INTERNAL_SUBNET=192.0.2.0', '-e', 'ALLOWEDIPS=192.0.2.0/24',
    '-e', 'PEERS=phone,my-laptop,old', '-e', `LOG_CONFS=${vpn.environment.LOG_CONFS ?? ''}`,
    IMAGE, '-c', `
      # A client from before preshared keys: it has a key pair only
      mkdir -p /config/peer_old
      wg genkey | tee /config/peer_old/privatekey-peer_old | wg pubkey > /config/peer_old/publickey-peer_old
      bash ${CONFS} 2>&1
      cd /config
      # As README.md says for client files without the line
      cp peer_phone/peer_phone.conf /tmp/good.conf
      sed -i /PresharedKey/d peer_phone/peer_phone.conf
      rm wg_confs/wg0.conf
      bash ${CONFS} > /dev/null 2>&1
      cmp /tmp/good.conf peer_phone/peer_phone.conf && echo 'written again'
      for f in ${FILES.join(' ')}; do echo "${mark}$f"; cat "$f"; done`
  ])
  const [first, ...rest] = text.split(mark)
  output = first
  files = Object.fromEntries(rest.map((part) => {
    const end = part.indexOf('\n')
    return [part.slice(0, end), part.slice(end + 1)]
  }))
})

after(() => { run(['image', 'rm', IMAGE]) })

test('a new client has the same preshared key as the server', () => {
  for (const peer of ['phone', 'my-laptop']) {
    const key = value(clientFile(peer), 'PresharedKey')
    assert.match(key ?? '', /^[A-Za-z0-9+/]{43}=$/, `${peer} has a preshared key`)
    assert.equal(value(serverPeer(peer), 'PresharedKey'), key)
    assert.equal(value(clientFile(peer), 'Endpoint'), 'vpn.example.com:51820')
  }
  assert.notEqual(value(clientFile('phone'), 'PresharedKey'), value(clientFile('my-laptop'), 'PresharedKey'))
})

test('a client without a preshared key file has none on both sides', () => {
  assert.ok(value(clientFile('old'), 'PublicKey'))
  assert.doesNotMatch(clientFile('old'), /PresharedKey/)
  assert.ok(value(serverPeer('old'), 'PublicKey'))
  assert.doesNotMatch(serverPeer('old'), /PresharedKey/)
})

test('the client files can be written again with the same keys and address', () => {
  assert.match(output, /^written again$/m)
})

test('the log has no QR code, which holds the keys of a client', () => {
  assert.match(output, /conf and QR code png saved/)
  assert.doesNotMatch(output, /█|▀|▄/)
})

test('the script does not try to change the read-only template', () => {
  assert.doesNotMatch(output, /sed:/)
})
