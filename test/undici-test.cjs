const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const { buffer } = require('node:stream/consumers')
const { Pool } = require('undici')
const ProxyServer = require('..')

describe('undici HTTP transport', function () {
  let servers, proxy
  async function listen(handler) {
    const server = http.createServer(handler).listen(0, '127.0.0.1')
    servers.push(server)
    await once(server, 'listening')
    return 'http://127.0.0.1:' + server.address().port
  }
  async function start(target, opts) {
    proxy = new ProxyServer({ target, ...opts })
    return listen((req, res) =>
      proxy.web(req, res, (err) => {
        res.statusCode = 502
        res.end(err.message)
      }),
    )
  }
  beforeEach(() => {
    servers = []
    proxy = undefined
  })
  afterEach(async () => {
    for (const server of servers) {
      server.closeAllConnections()
      server.close()
    }
    if (proxy) await new Promise((resolve) => proxy.close(resolve))
  })

  it('reuses upstream sockets across independent downstream connections', async () => {
    const sockets = new Set()
    const target = await listen((req, res) => {
      sockets.add(req.socket.remotePort)
      res.end(req.url)
    })
    const url = await start(new URL('/base', target))
    for (let n = 0; n < 6; n++) {
      const [res] = await once(http.get(url + '/items?a=//b', { agent: false }), 'response')
      assert.equal((await buffer(res)).toString(), '/base/items?a=//b')
    }
    assert.ok(sockets.size <= 2, 'got ' + sockets.size + ' distinct upstream connections')
  })

  it('preserves the status message and cookies, and strips hop headers on both hops', async () => {
    const target = await listen((req, res) => {
      assert.equal(req.headers['x-local'], undefined)
      assert.equal(req.headers['x-number'], '42')
      res.writeHead(201, 'Stored here', {
        Connection: 'keep-alive, X-Upstream-Only',
        'X-Upstream-Only': 'local',
        'Set-Cookie': ['a=1; Path=/old', 'b=2; Path=/old'],
        Location: target + '/created',
      })
      res.end('created')
    })
    const url = await start(target, {
      headers: { 'X-Number': 42 },
      autoRewrite: true,
      cookiePathRewrite: { '/old': '/new' },
    })
    const [res] = await once(
      http.get(url, { headers: { Connection: 'X-Local', 'X-Local': 'local' } }),
      'response',
    )
    assert.equal(res.statusCode, 201)
    assert.equal(res.statusMessage, 'Stored here')
    assert.equal(res.headers.location, url + '/created')
    assert.equal(res.headers['x-upstream-only'], undefined)
    assert.deepEqual(res.headers['set-cookie'], ['a=1; Path=/new', 'b=2; Path=/new'])
    assert.equal((await buffer(res)).toString(), 'created')
  })

  it('streams a chunked DELETE body and response before upload completion', async () => {
    const target = await listen((req, res) => req.pipe(res))
    const url = await start(target)
    const req = http.request(url, { method: 'DELETE', headers: { 'transfer-encoding': 'chunked' } })
    const response = once(req, 'response')
    req.write('first')
    const [res] = await response
    const first = await once(res, 'data')
    assert.equal(first[0].toString(), 'first')
    res.pause()
    const rest = Buffer.alloc(512 * 1024, 120)
    req.end(rest)
    assert.deepEqual(await buffer(res), rest)
  })

  it('releases a streaming upstream on client disconnect and leaves a caller-owned pool usable', async () => {
    let resolveClosed
    const closed = new Promise((resolve) => {
      resolveClosed = resolve
    })
    const target = await listen((req, res) => {
      if (req.url === '/stream') {
        res.on('close', resolveClosed)
        res.write('ready')
      } else res.end('ok')
    })
    const pool = new Pool(target, { connections: 1 })
    try {
      const url = await start(target, { undici: pool })
      const [res] = await once(http.get(url + '/stream'), 'response')
      res.destroy()
      await closed
      await new Promise((resolve) => proxy.close(resolve))
      const reply = await pool.request({ path: '/', method: 'GET' })
      assert.equal(await reply.body.text(), 'ok')
    } finally {
      await pool.destroy()
    }
  })
})
