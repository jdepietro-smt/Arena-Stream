'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createAgent } = require('../server')
const { createRemoteHost } = require('../../portal/lib/host')

const KEY = 'agent-test-key-0123456789abcdef'
const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)))

async function setup() {
  const seen = []
  // A stand-in for mediamtx's WebRTC side: answers an offer with a session Location, like the real one.
  const whep = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c }); req.on('end', () => {
      seen.push({ m: req.method, u: req.url, b, ct: req.headers['content-type'], key: req.headers['x-agent-key'] })
      if (req.method === 'POST') { res.writeHead(201, { 'Content-Type': 'application/sdp', Location: req.url + '/sess-9', 'X-Secret': 'no' }); return res.end('ANSWER') }
      res.writeHead(204); res.end()
    })
  })
  const wp = await listen(whep)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-'))
  const fakeExec = (cmd, args, o, cb) => {
    if (cmd === 'systemctl') return cb(null, 'LoadState=loaded\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Mon\n')
    if (cmd === 'df') return cb(null, 'Filesystem 1-blocks Used Available Capacity Mounted\n/dev/sda1 1000 400 600 40% ' + args[2] + '\n')
    cb(new Error('unexpected'))
  }
  const thumbs = { want: () => {}, read: n => (n === 'ESPN-1' ? Buffer.from('JPEG') : null), active: () => 1, stopAll: () => {} }
  const { server } = createAgent({ key: KEY, linkKey: 'lk', recToken: 'rt', dataDir, updatesDir: path.join(dataDir, 'updates'), upstreams: { whep: `http://127.0.0.1:${wp}`, mtx: 'http://127.0.0.1:1' } }, { execFile: fakeExec, thumbs })
  const ap = await listen(server)
  const base = `http://127.0.0.1:${ap}`
  const call = (p, o = {}) => fetch(base + p, { ...o, headers: { 'X-Agent-Key': KEY, ...(o.headers || {}) } })
  return { base, call, seen, dataDir, close: () => { server.close(); whep.close() } }
}

test('needs the key for everything but the ping, and refuses a short key at start', async () => {
  assert.throws(() => createAgent({ key: 'short', dataDir: os.tmpdir(), upstreams: {} }), /24 characters/)
  const t = await setup()
  try {
    assert.equal((await fetch(t.base + '/agent/ping')).status, 200)
    for (const p of ['/agent/system', '/agent/ctl', '/agent/captest', '/agent/updates/link', '/agent/up/whep/x/whep']) {
      assert.equal((await fetch(t.base + p)).status, 401, p)
      assert.equal((await fetch(t.base + p, { headers: { 'X-Agent-Key': KEY + 'x' } })).status, 401, p + ' with a wrong key')
    }
    assert.equal(t.seen.length, 0, 'nothing reached the media server without the key')
  } finally { t.close() }
})

test('system status, and only allowed requests and files reach the root helper', async () => {
  const t = await setup()
  try {
    const s = await (await t.call('/agent/system?svc=mediamtx,bad;name&mount=/,/var/recordings')).json()
    assert.deepEqual(s.services.map(x => x.name), ['mediamtx'], 'a service name that is not a plain name is dropped')
    assert.equal(s.disks.length, 2); assert.ok(s.system.cpus > 0); assert.equal(s.thumbWorkers, 1)

    const post = body => t.call('/agent/ctl', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal((await post({ word: 'rm -rf /' })).status, 400)
    assert.equal((await post({ word: 'arena-comms', files: { 'evil.sh': 'x' } })).status, 400)
    assert.equal((await post({ word: 'comms-standby', files: { 'standby.json': { url: 'https://a/comms' } } })).status, 200)
    const ctl = path.join(t.dataDir, 'ctl')
    assert.equal(fs.readFileSync(path.join(ctl, 'request'), 'utf8'), 'comms-standby\n')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ctl, 'standby.json'), 'utf8')), { url: 'https://a/comms' })
    assert.equal((await (await t.call('/agent/ctl')).json()).pending, 'comms-standby')
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(ctl, 'standby.json')).mode & 0o777, 0o600)
  } finally { t.close() }
})

test('passes a WHEP offer through with its Location, and nothing else of the answer headers', async () => {
  const t = await setup()
  try {
    const r = await t.call('/agent/up/whep/portal_x/whep', { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: 'OFFER' })
    assert.equal(r.status, 201); assert.equal(await r.text(), 'ANSWER')
    assert.equal(r.headers.get('location'), '/portal_x/whep/sess-9'); assert.equal(r.headers.get('x-secret'), null)
    assert.deepEqual([t.seen[0].u, t.seen[0].b, t.seen[0].ct, t.seen[0].key], ['/portal_x/whep', 'OFFER', 'application/sdp', undefined], 'the key is not passed on')
    assert.equal((await t.call('/agent/up/nope/x')).status, 404, 'only the known services')
    assert.equal((await t.call('/agent/up/mtx/v3/paths/list')).status, 502, 'a service that is down says so')
  } finally { t.close() }
})

test('thumbnails: a picture when there is one, 204 until then', async () => {
  const t = await setup()
  try {
    const r = await t.call('/agent/thumb/ESPN-1')
    assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/jpeg'); assert.equal(Buffer.from(await r.arrayBuffer()).toString(), 'JPEG')
    assert.equal((await t.call('/agent/thumb/Other')).status, 204)
  } finally { t.close() }
})

test('update files: copied in whole or not at all, names cannot leave the folder, and the portal keeps the copy in step', async () => {
  const t = await setup()
  try {
    const up = path.join(t.dataDir, 'updates')
    for (const bad of ['..%2F..%2Fetc', '.hidden', 'a%5Cb', 'x.part']) {
      assert.equal((await t.call('/agent/updates/link/' + bad, { method: 'PUT', headers: { 'Content-Length': '1' }, body: 'x' })).status, 400, bad)
    }
    assert.equal((await t.call('/agent/updates/Bad_App')).status, 400)
    assert.ok(!fs.existsSync(path.join(t.dataDir, 'etc')))

    // The portal's own release folder, synced through a remote host.
    const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-upd-'))
    fs.mkdirSync(path.join(mine, 'link'))
    fs.writeFileSync(path.join(mine, 'link', 'Arena-Link-Setup-0.3.0.exe'), Buffer.alloc(300000, 7))
    fs.writeFileSync(path.join(mine, 'link', 'latest.json'), '{"version":"0.3.0"}')
    fs.writeFileSync(path.join(mine, 'link', 'half.exe.part'), 'x')
    fs.mkdirSync(path.join(up, 'link'), { recursive: true })
    fs.writeFileSync(path.join(up, 'link', 'Arena-Link-Setup-0.1.0.exe'), 'old')
    const host = createRemoteHost({ url: t.base, key: KEY })
    await host.syncUpdates(mine, 'link')
    assert.deepEqual(fs.readdirSync(path.join(up, 'link')).sort(), ['Arena-Link-Setup-0.3.0.exe', 'latest.json'], 'new files in, a removed release gone, half uploads never copied')
    assert.equal(fs.statSync(path.join(up, 'link', 'Arena-Link-Setup-0.3.0.exe')).size, 300000)
    fs.writeFileSync(path.join(mine, 'link', 'latest.json'), '{"version":"0.3.0","paused":true}')
    await host.syncUpdates(mine, 'link')
    assert.equal(fs.readFileSync(path.join(up, 'link', 'latest.json'), 'utf8'), '{"version":"0.3.0","paused":true}', 'the lists are always sent again')

    // An upload that stops short leaves nothing behind.
    const r = await new Promise(resolve => {
      const req = http.request(t.base + '/agent/updates/link/cut.exe', { method: 'PUT', headers: { 'X-Agent-Key': KEY, 'Content-Length': '1000' } }, resolve)
      req.on('error', () => resolve(null))
      req.write('only a little'); setTimeout(() => req.destroy(), 50)
    })
    void r
    await new Promise(r2 => setTimeout(r2, 100))
    assert.ok(!fs.existsSync(path.join(up, 'link', 'cut.exe')) && !fs.existsSync(path.join(up, 'link', 'cut.exe.part')))
  } finally { t.close() }
})

test('pairing: the code works once, before it expires, and five wrong tries close it', async () => {
  const t = await setup()
  const crypto = require('node:crypto')
  const open = (code, expires = Date.now() + 60000) => fs.writeFileSync(path.join(t.dataDir, 'pair.json'), JSON.stringify({ hash: crypto.createHash('sha256').update(code).digest('hex'), expires }))
  const pair = code => fetch(t.base + '/agent/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })
  try {
    assert.equal((await pair('abcd-efgh-jkmn')).status, 410, 'none open')
    open('abcdefghjkmn')
    assert.equal((await pair('wrong')).status, 403)
    const r = await pair('ABCD-EFGH-JKMN')
    assert.equal(r.status, 200); assert.deepEqual(await r.json(), { key: KEY, linkKey: 'lk', recToken: 'rt' })
    assert.equal((await pair('abcd-efgh-jkmn')).status, 410, 'used up')
    open('abcdefghjkmn', Date.now() - 1)
    assert.equal((await pair('abcd-efgh-jkmn')).status, 410, 'expired')
    open('abcdefghjkmn')
    for (let i = 0; i < 5; i++) assert.equal((await pair('nope' + i)).status, 403)
    assert.equal((await pair('abcd-efgh-jkmn')).status, 410, 'closed after five wrong codes')
  } finally { t.close() }
})
