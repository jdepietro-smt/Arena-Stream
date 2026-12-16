import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocket } from 'ws'
import { createServer, loadConfig } from '../server.js'
import { createPortal } from '../portal.js'

const baseCfg = () => ({ ...loadConfig('/nonexistent.json'), dataFile: null, auth: { mode: 'accounts' } })

async function join(port, username, password) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  await new Promise(r => ws.on('open', r))
  const reply = new Promise(r => ws.on('message', raw => { const m = JSON.parse(raw.toString()); if (m.type === 'error' || m.type === 'welcome' || m.type === 'joined') r(m) }))
  ws.send(JSON.stringify({ type: 'join', username, password }))
  const m = await reply
  ws.close()
  return m.type === 'error' ? m.code : 'ok'
}

test('portal: a linked person signs in to Comms with their Portal password; Comms passwords keep working', async () => {
  process.env.COMMS_ADMIN_PASSWORD = 'adminpass1'
  const asked = []
  let reachable = true
  const portal = { async check(u, p, ip) { asked.push([u, ip]); if (!reachable) throw new Error('down'); return u === 'dana' && p === 'portal-pass-1' ? { username: 'dana' } : null } }
  const srv = createServer(baseCfg(), { portal })
  const port = await srv.listen(0)
  const base = `http://127.0.0.1:${port}`
  const api = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, body: await r.json() }
  }
  try {
    const { body: { token } } = await api('POST', '/admin/api/login', { username: 'admin', password: 'adminpass1' })
    await api('POST', '/admin/api/users', { username: 'dana', name: 'Dana', password: 'comms-pass-1', groups: [] }, token)

    assert.equal(await join(port, 'dana', 'portal-pass-1'), 'ok', 'Portal password')
    assert.equal(await join(port, 'dana', 'comms-pass-1'), 'ok', 'Comms password still works')
    assert.equal(await join(port, 'dana', 'wrong-pass-1'), 'bad-login')
    // A Portal account with no Comms account is not let in: Comms decides who has channels.
    portal.check = async () => ({ username: 'erin' })
    assert.equal(await join(port, 'erin', 'anything-1'), 'bad-login')
    // The Portal away: Comms passwords still work, Portal ones do not.
    reachable = false
    portal.check = async () => { throw new Error('down') }
    assert.equal(await join(port, 'dana', 'comms-pass-1'), 'ok')
    assert.equal(await join(port, 'dana', 'portal-pass-1'), 'bad-login')
    // Comms admin sign-in takes the Portal password too.
    portal.check = async (u, p) => (u === 'admin' && p === 'portal-admin-1' ? { username: 'admin' } : null)
    assert.equal((await api('POST', '/admin/api/login', { username: 'admin', password: 'portal-admin-1' })).status, 200)
    assert.ok(asked.length >= 2 && asked.every(([, ip]) => typeof ip === 'string'))
  } finally {
    await srv.close()
  }
})

test('portal client: accepted, refused, throttled and misconfigured answers', async () => {
  const answers = { ok: [200, { username: 'dana' }], no: [401, { error: 'wrong username or password' }], many: [429, {}], key: [401, { error: 'unknown app key' }] }
  let next = 'ok', sent = null
  const p = createPortal({ url: 'https://portal.test/', key: 'k1' }, async (url, o) => { sent = { url, key: o.headers['x-app-key'], body: JSON.parse(o.body) }; const [s, b] = answers[next]; return { status: s, json: async () => b } })
  assert.deepEqual(await p.check('dana', 'pw', '1.2.3.4'), { username: 'dana' })
  assert.deepEqual(sent, { url: 'https://portal.test/portal/api/apps/check', key: 'k1', body: { username: 'dana', password: 'pw', ip: '1.2.3.4' } })
  next = 'no'; assert.equal(await p.check('dana', 'x', ''), null)
  next = 'many'; await assert.rejects(p.check('dana', 'x', ''), e => e.tooMany)
  next = 'key'; await assert.rejects(p.check('dana', 'x', ''), /app key/)
  assert.equal(createPortal(null), null); assert.equal(createPortal({ url: 'x' }), null)
})

test('clientIp: the address nginx passes on, trusted from loopback only', async () => {
  const { clientIp } = await import('../auth.js')
  const req = (host, fwd) => ({ socket: { remoteAddress: host }, headers: fwd ? { 'x-forwarded-for': fwd } : {} })
  assert.equal(clientIp(req('127.0.0.1', '198.51.100.7')), '198.51.100.7')
  assert.equal(clientIp(req('::ffff:127.0.0.1', '10.1.1.1, 198.51.100.7')), '198.51.100.7')
  assert.equal(clientIp(req('203.0.113.9', '198.51.100.7')), '203.0.113.9')
  assert.equal(clientIp(req('::1')), '::1')
})
