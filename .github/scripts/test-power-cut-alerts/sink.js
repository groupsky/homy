// Logs one line per alert in each webhook call: ALERT <tab> status <tab> alertname <tab> summary
require('http').createServer((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    for (const { status, labels, annotations } of JSON.parse(body || '{}').alerts || []) {
      console.log(['ALERT', status, labels.alertname, annotations.summary].join('\t'))
    }
    res.end('ok')
  })
}).listen(8080)
