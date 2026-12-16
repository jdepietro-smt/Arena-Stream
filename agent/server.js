'use strict'
// Arena agent: lets a Portal on another server manage this media server. It listens on 127.0.0.1 only; nginx serves it
// at https://<this server>/agent/ with the server's own certificate. Every call needs the access key (X-Agent-Key).
//
//   POST /agent/pair {code}                  no key needed: trade the one-time pairing code the installer printed for the
//                                            key (and this server's directory and recorder keys). Five wrong tries end it.
//   GET  /agent/system?svc=a,b&mount=/,/x   service states, disks, load
//   GET  /agent/ctl                          the request still waiting for the root helper
//   POST /agent/ctl {word, files}            leave a request for the root helper (restarts, capacity test, Comms backup)
//   GET  /agent/captest                      what the capacity test runner wrote
//   GET  /agent/thumb/<relay stream>         small JPEG of a stream (starts its picture worker; 204 until there is one)
//   GET  /agent/updates/<app>                the app release files the Link directory hands out
//   PUT|DELETE /agent/updates/<app>/<file>   copy one in, or remove it
//   *    /agent/up/<service>/...             passed through to a local service: mtx (mediamtx API), whep (mediamtx
//                                            WebRTC), directory (Arena Link), recorder, comms. Media itself never
//                                            passes through here: a browser's video goes straight from mediamtx.
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { pipeline } = require('node:stream/promises')

const lib = name => require(fs.existsSync(path.join(__dirname, 'lib', name + '.js')) ? './lib/' + name : '../portal/lib/' + name)
const { createLocalHost } = lib('host')
const { createThumbs } = lib('thumbs')

function loadConfig(env = process.env) {
  const u = (v, d) => (v || d).replace(/\/$/, '')
  return {
    port: parseInt(env.AGENT_PORT || '8935', 10),
    host: env.AGENT_HOST || '127.0.0.1',
    key: env.AGENT_KEY || '',
    linkKey: env.LINK_KEY || '',        // this server's Arena Link directory key, handed to the portal when it pairs
    recToken: env.REC_TOKEN || '',      // this server's recorder token (empty: no recorder here)
    dataDir: env.AGENT_DATA_DIR || '/var/lib/arena-agent',
    updatesDir: env.AGENT_UPDATES_DIR || '/var/lib/arena-updates',
    ffmpeg: env.PORTAL_FFMPEG || 'ffmpeg',
    relaySrt: env.RELAY_SRT || '127.0.0.1:8895',
    relayLatencyMs: parseInt(env.PORTAL_RELAY_LATENCY_MS || '150', 10),
    thumbEverySec: parseInt(env.AGENT_THUMB_SEC || '3', 10),
    upstreams: {
      mtx: u(env.MEDIAMTX_API, 'http://127.0.0.1:9997'),
      whep: u(env.MEDIAMTX_WEBRTC, 'http://127.0.0.1:8889'),
      directory: u(env.DIRECTORY_URL, 'http://127.0.0.1:8002'),
      recorder: u(env.REC_URL, 'http://127.0.0.1:8920'),
      comms: u(env.COMMS_LOCAL, 'http://127.0.0.1:8900'),
    },
  }
}

const APP_RE = /^[a-z][a-z0-9-]{1,23}$/
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
const MAX_UPLOAD = 700 * 1024 * 1024
// Request headers passed on to a local service, and response headers passed back.
const PASS_IN = ['content-type', 'accept', 'range', 'x-arena-key', 'x-rec-token', 'authorization']
const PASS_OUT = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'location', 'cache-control', 'etag', 'link']

function createAgent(cfg, deps = {}) {
  if (!cfg.key || cfg.key.length < 24) throw new Error('AGENT_KEY must be at least 24 characters')
  const keyBuf = crypto.createHash('sha256').update(cfg.key).digest()
  const keyOk = k => typeof k === 'string' && crypto.timingSafeEqual(crypto.createHash('sha256').update(k).digest(), keyBuf)
  const thumbs = deps.thumbs || createThumbs({ ffmpeg: cfg.ffmpeg, dir: path.join(cfg.dataDir, 'thumbs'), relaySrt: cfg.relaySrt, latencyMs: cfg.relayLatencyMs, everySec: cfg.thumbEverySec, spawn: deps.spawn, log: m => console.log(m) })
  const host = createLocalHost({ ctlDir: path.join(cfg.dataDir, 'ctl'), captestDir: path.join(cfg.dataDir, 'captest'), run: deps.execFile, thumbs })

  const send = (res, code, body) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
    res.writeHead(code, { 'Content-Type': Buffer.isBuffer(body) ? 'image/jpeg' : 'application/json', 'Cache-Control': 'no-store', 'Content-Length': buf.length })
    res.end(buf)
  }
  const readJson = req => new Promise((resolve, reject) => {
    const chunks = []; let n = 0
    req.on('data', c => { n += c.length; if (n > 256 * 1024) { reject(new Error('too large')); req.destroy() } else chunks.push(c) })
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')) } catch { resolve(null) } })
    req.on('error', reject)
  })
  const list = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 40)

  // Pass one call through to a local service, streaming both ways (WHEP offers, recorder clips with range requests).
  function passThrough(req, res, name, rest, search) {
    const target = new URL(cfg.upstreams[name] + rest + search)
    const headers = {}
    for (const h of PASS_IN) if (req.headers[h]) headers[h] = req.headers[h]
    if (req.headers['content-length']) headers['content-length'] = req.headers['content-length']
    const up = http.request({ method: req.method, hostname: target.hostname, port: target.port, path: target.pathname + target.search, headers, agent: false, timeout: 20 * 60000 }, r => {
      const out = {}
      for (const h of PASS_OUT) if (r.headers[h]) out[h] = r.headers[h]
      res.writeHead(r.statusCode, out)
      r.pipe(res)
      res.on('close', () => r.destroy())
    })
    up.on('timeout', () => up.destroy(new Error('timed out')))
    up.on('error', e => { if (!res.headersSent) send(res, 502, { error: `${name} is not answering: ${e.code || e.message}` }); else res.end() })
    req.pipe(up)
  }

  // Pairing: the installer leaves pair.json ({hash, expires}) and prints the code; the portal trades it for the keys once.
  const pairFile = path.join(cfg.dataDir, 'pair.json')
  let pairFails = 0
  async function pair(req, res) {
    const b = await readJson(req)
    let p = null
    try { p = JSON.parse(fs.readFileSync(pairFile, 'utf8')) } catch { /* none */ }
    if (!p || !(p.expires > Date.now())) { fs.rmSync(pairFile, { force: true }); return send(res, 410, { error: 'no pairing code is open on this server; run the agent installer again for a new one' }) }
    const code = String((b && b.code) || '').toLowerCase().replace(/[^a-z0-9]/g, '')
    const h = crypto.createHash('sha256').update(code).digest('hex')
    if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(String(p.hash).padEnd(64).slice(0, 64)))) {
      if (++pairFails >= 5) { fs.rmSync(pairFile, { force: true }); pairFails = 0; console.log('agent: pairing closed after 5 wrong codes') }
      return send(res, 403, { error: 'wrong pairing code' })
    }
    fs.rmSync(pairFile, { force: true }); pairFails = 0
    console.log('agent: paired with a portal')
    return send(res, 200, { key: cfg.key, linkKey: cfg.linkKey, recToken: cfg.recToken })
  }

  async function handle(req, res) {
    const u = new URL(req.url, 'http://x')
    const p = u.pathname
    const m = req.method
    if (!p.startsWith('/agent/')) return send(res, 404, { error: 'not found' })
    if (p === '/agent/ping' && m === 'GET') return send(res, 200, { ok: true, agent: 1 })
    if (p === '/agent/pair' && m === 'POST') return pair(req, res)
    if (!keyOk(req.headers['x-agent-key'])) return send(res, 401, { error: 'wrong or missing agent key' })

    if (p === '/agent/system' && m === 'GET') return send(res, 200, await host.system(list(u.searchParams.get('svc')), list(u.searchParams.get('mount'))))
    if (p === '/agent/ctl' && m === 'GET') return send(res, 200, { pending: await host.ctlPending() })
    if (p === '/agent/ctl' && m === 'POST') {
      const b = await readJson(req)
      if (!b || typeof b.word !== 'string' || (b.files && typeof b.files !== 'object')) return send(res, 400, { error: 'bad request' })
      try { await host.ctl(b.word, b.files || {}) } catch (e) { return send(res, 400, { error: e.message }) }
      console.log('agent: request ' + b.word)
      return send(res, 200, { ok: true })
    }
    if (p === '/agent/captest' && m === 'GET') return send(res, 200, await host.captest())
    let mm
    if ((mm = p.match(/^\/agent\/thumb\/([^/]+)$/)) && m === 'GET') {
      const img = await host.thumb(decodeURIComponent(mm[1]))
      if (!img) { res.writeHead(204, { 'Cache-Control': 'no-store' }); return res.end() }
      return send(res, 200, img)
    }
    if ((mm = p.match(/^\/agent\/updates\/([^/]+)$/)) && m === 'GET') {
      const app = decodeURIComponent(mm[1])
      if (!APP_RE.test(app)) return send(res, 400, { error: 'bad app name' })
      const dir = path.join(cfg.updatesDir, app)
      let files = []
      try { files = fs.readdirSync(dir).filter(f => FILE_RE.test(f) && !f.endsWith('.part')).map(f => ({ name: f, size: fs.statSync(path.join(dir, f)).size })) } catch { /* none yet */ }
      return send(res, 200, { files })
    }
    if ((mm = p.match(/^\/agent\/updates\/([^/]+)\/([^/]+)$/)) && (m === 'PUT' || m === 'DELETE')) {
      const app = decodeURIComponent(mm[1]), file = decodeURIComponent(mm[2])
      if (!APP_RE.test(app) || !FILE_RE.test(file) || file.endsWith('.part')) return send(res, 400, { error: 'bad file name' })
      const dir = path.join(cfg.updatesDir, app)
      const dest = path.join(dir, file)
      if (m === 'DELETE') { fs.rmSync(dest, { force: true }); return send(res, 200, { ok: true }) }
      const len = Number(req.headers['content-length'])
      if (!Number.isFinite(len) || len < 0 || len > MAX_UPLOAD) return send(res, 413, { error: 'missing or too large Content-Length' })
      fs.mkdirSync(dir, { recursive: true })
      const part = dest + '.part'
      let got = 0
      req.on('data', c => { got += c.length; if (got > len) req.destroy(new Error('more than announced')) })
      try { await pipeline(req, fs.createWriteStream(part, { mode: 0o644 })) } catch (e) { fs.rmSync(part, { force: true }); return send(res, 400, { error: 'upload failed: ' + e.message }) }
      if (got !== len) { fs.rmSync(part, { force: true }); return send(res, 400, { error: 'upload was cut short' }) }
      fs.renameSync(part, dest)
      return send(res, 200, { ok: true, size: got })
    }
    if ((mm = p.match(/^\/agent\/up\/([a-z]+)(\/.*)?$/)) && cfg.upstreams[mm[1]]) return passThrough(req, res, mm[1], mm[2] || '/', u.search)
    send(res, 404, { error: 'not found' })
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(err => {
      console.error('agent error', req.method, req.url.split('?')[0], err && err.message)
      if (!res.headersSent) send(res, 500, { error: 'agent error' }); else res.end()
    })
  })
  server.on('close', () => host.stop())
  return { server }
}

module.exports = { createAgent, loadConfig }

if (require.main === module) {
  const cfg = loadConfig()
  const { server } = createAgent(cfg)
  server.listen(cfg.port, cfg.host, () => console.log(`arena-agent: listening on ${cfg.host}:${cfg.port}`))
}
