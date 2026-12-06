// A tiny MQTT broker for tests that run a service as a child process. It
// accepts connections, grants every subscription, and right after each one
// publishes the message that `messageFor(clientId, topic)` returns (if any).
// No real broker is needed, and no dependency besides mqtt-packet, which the
// mqtt client already uses.
const net = require('net')
const mqttPacket = require('mqtt-packet')

module.exports = async ({messageFor = () => null} = {}) => {
  const subscriptions = []
  const sockets = new Set()
  const waiting = []
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    const parser = mqttPacket.parser()
    let clientId = null
    const send = (packet) => socket.write(mqttPacket.generate(packet))
    parser.on('packet', (packet) => {
      if (packet.cmd === 'connect') {
        clientId = packet.clientId
        send({cmd: 'connack', returnCode: 0, sessionPresent: false})
      } else if (packet.cmd === 'subscribe') {
        send({cmd: 'suback', messageId: packet.messageId, granted: packet.subscriptions.map(() => 0)})
        packet.subscriptions.forEach(({topic}) => {
          subscriptions.push({clientId, topic})
          const payload = messageFor(clientId, topic)
          if (payload != null) {
            send({cmd: 'publish', topic: topic.replace(/[+#]/g, 'x'), payload: JSON.stringify(payload), qos: 0, retain: false})
          }
        })
        waiting.slice().forEach((check) => check())
      } else if (packet.cmd === 'pingreq') {
        send({cmd: 'pingresp'})
      } else if (packet.cmd === 'disconnect') {
        socket.end()
      }
    })
    parser.on('error', () => socket.destroy())
    socket.on('data', (chunk) => parser.parse(chunk))
  })
  await new Promise((resolve) => server.listen(0, 'localhost', resolve))

  return {
    url: `mqtt://localhost:${server.address().port}`,
    subscriptions,
    // Resolves when `count` subscriptions have been granted.
    subscribed: (count) => new Promise((resolve) => {
      const check = () => {
        if (subscriptions.length >= count) {
          waiting.splice(waiting.indexOf(check), 1)
          resolve()
        }
      }
      waiting.push(check)
      check()
    }),
    stop: () => new Promise((resolve) => {
      sockets.forEach((socket) => socket.destroy())
      server.close(resolve)
    }),
  }
}
