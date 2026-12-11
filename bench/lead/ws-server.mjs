import { createServer } from 'node:http'
import { attachSignaling } from '../verify/build/ws-baseline.mjs'
const server = createServer((req, res) => {
  if (req.url === '/__stats') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ cpu: process.cpuUsage(), mem: process.memoryUsage() }))
    return
  }
  res.end('ok')
})
attachSignaling(server)
const port = Number(process.argv[2] || 0)
server.listen(port, '127.0.0.1', () => {
  console.log('LISTEN ' + server.address().port)
})
