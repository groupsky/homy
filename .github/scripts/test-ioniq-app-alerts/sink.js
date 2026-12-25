// Stands in for the telegram-bridge: logs every request with its body, one
// line each, so run.sh can count the messages.
require('http').createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    console.log('REQUEST', req.method, req.url, body.replace(/[\r\n]+/g, ' '))
    res.end('ok')
  })
}).listen(8080)
