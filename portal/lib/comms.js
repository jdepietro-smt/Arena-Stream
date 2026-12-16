'use strict'
// Client for the Arena Comms admin API (/admin/api/*), which runs on another server. The Portal only sends controls and
// permissions there; audio never touches it.
//
// Trust: the Comms server usually has a self-signed certificate. The connection is pinned to the exact certificate the
// owner confirmed (by its SHA-256 fingerprint): the server's certificate must have that fingerprint, checked before anything
// is sent, so a different or forged certificate is refused. The hostname is not checked, because the certificate belongs to an IP address.
const http = require('node:http')
const https = require('node:https')
const tls = require('node:tls')
const net = require('node:net')
const crypto = require('node:crypto')

// ── keeping the Comms admin password at rest ──────────────────────────────────
// AES-256-GCM with a key made from the portal secret. It is only to keep the password out of plain sight in the data
// file; whoever holds the portal secret can read it, as the portal itself must.
const keyFor = secret => crypto.createHash('sha256').update('arena-portal-comms|' + secret).digest()
function seal(secret, text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', keyFor(secret), iv)
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()])
  return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.')
}
function unseal(secret, blob) {
  try {
    const [iv, tag, enc] = String(blob).split('.').map(s => Buffer.from(s, 'base64'))
    const d = crypto.createDecipheriv('aes-256-gcm', keyFor(secret), iv); d.setAuthTag(tag)
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8')
  } catch { return '' }
}

const pemOf = der => '-----BEGIN CERTIFICATE-----\n' + der.toString('base64').replace(/(.{64})/g, '$1\n').trim() + '\n-----END CERTIFICATE-----\n'

function parseUrl(url) {
  let u, s = String(url || '').trim()
  if (s && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '')   // "5.161.235.143/comms" means https
  try { u = new URL(s) } catch { throw new Error('that does not look like a web address; try https://5.161.235.143/comms') }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('the address must start with https:// (or http://)')
  return u
}

// Reads the certificate a server presents, without trusting it, so the owner can confirm its fingerprint.
function probeCert(url) {
  return new Promise((resolve, reject) => {
    let u
    try { u = parseUrl(url) } catch (e) { return reject(e) }
    if (u.protocol !== 'https:') return resolve({ https: false })
    const s = tls.connect({ host: u.hostname, port: Number(u.port) || 443, rejectUnauthorized: false, servername: net.isIP(u.hostname) ? undefined : u.hostname, timeout: 8000 }, () => {
      const c = s.getPeerCertificate(true)
      s.end()
      if (!c || !c.raw) return reject(new Error('the server did not present a certificate'))
      resolve({ https: true, fingerprint: c.fingerprint256, subject: (c.subject && (c.subject.CN || c.subject.O)) || '', validTo: c.valid_to, pem: pemOf(c.raw), trusted: publiclyTrusted(s, u, c) })
    })
    s.on('timeout', () => { s.destroy(); reject(new Error('no answer from the Comms server')) })
    s.on('error', e => reject(new Error('could not reach the Comms server: ' + (e.code || e.message))))
  })
}

// A certificate any browser would accept for this address (signed by a public authority such as Let's Encrypt, in date,
// and naming this host or IP). Such certificates are renewed often (Let's Encrypt IP certificates every few days), so
// pinning one exact certificate would break at each renewal: these are checked the normal way instead.
function publiclyTrusted(sock, u, cert) {
  return !!sock.authorized && tls.checkServerIdentity(u.hostname.replace(/^\[|\]$/g, ''), cert) === undefined
}

class CommsError extends Error { constructor(message, status = 502) { super(message); this.status = status } }

// conn: { url, user, pass, pem }. `get` returns the current connection or null, so settings changes apply at once.
function createComms(get) {
  let token = '', tokenFor = ''

  // Opens the TLS connection ourselves and accepts it only if the server's certificate has exactly the confirmed fingerprint.
  // Nothing is sent before that check, and the certificate does not have to be (or be signed by) a certificate authority.
  function pinnedSocket(u, fingerprint) {
    return new Promise((resolve, reject) => {
      const s = tls.connect({ host: u.hostname, port: Number(u.port) || 443, rejectUnauthorized: false, servername: net.isIP(u.hostname) ? undefined : u.hostname, timeout: 10000 }, () => {
        const c = s.getPeerCertificate()
        // The confirmed certificate, or any publicly trusted one for this address (a renewed certificate is fine).
        if (!c || !((fingerprint && c.fingerprint256 === fingerprint) || publiclyTrusted(s, u, c))) { s.destroy(); return reject(new CommsError('the Comms server presented a different certificate than the one you confirmed, and it is not one a browser would trust. Disconnect and connect again to confirm the new one.')) }
        s.setTimeout(0); resolve(s)
      })
      s.on('timeout', () => { s.destroy(); reject(new CommsError('could not reach the Comms server: timed out')) })
      s.on('error', e => reject(new CommsError('could not reach the Comms server: ' + (e.code || e.message))))
    })
  }

  async function raw(conn, method, route, body, bearer) {
    const u0 = parseUrl(conn.url)
    const sock = u0.protocol === 'https:' ? await pinnedSocket(u0, conn.fingerprint) : null
    return new Promise((resolve, reject) => {
      const u = u0, isHttps = u.protocol === 'https:'
      const data = body === undefined ? null : Buffer.from(JSON.stringify(body))
      const headers = { Accept: 'application/json' }
      if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = data.length }
      if (bearer) headers.Authorization = 'Bearer ' + bearer
      const opts = { hostname: u.hostname, port: Number(u.port) || (isHttps ? 443 : 80), path: u.pathname.replace(/\/$/, '') + '/admin/api/' + route, method, headers, timeout: 10000 }
      if (!isHttps) opts.agent = false
      if (isHttps) opts.createConnection = () => sock   // the already-checked, pinned connection
      const req = (isHttps ? https : http).request(opts, res => {
        const chunks = []
        res.on('data', c => { chunks.push(c); if (chunks.length > 2000) req.destroy() })
        res.on('end', () => {
          let j = {}
          try { j = JSON.parse(Buffer.concat(chunks).toString() || '{}') } catch { /* not json */ }
          resolve({ status: res.statusCode, body: j })
        })
      })
      req.on('timeout', () => req.destroy(new Error('timed out')))
      req.on('error', e => reject(new CommsError('could not reach the Comms server: ' + (e.code || e.message))))
      if (data) req.write(data)
      req.end()
    })
  }

  async function login(conn) {
    const r = await raw(conn, 'POST', 'login', { username: conn.user, password: conn.pass })
    if (r.status !== 200 || !r.body.token) throw new CommsError(r.status === 401 || r.status === 403 ? (r.body.error || 'the Comms admin sign-in was refused') : `the Comms server answered ${r.status}`, r.status === 429 ? 429 : r.status === 401 || r.status === 403 ? 400 : 502)
    return r.body.token
  }

  const api = {
    configured: () => !!get(),
    // Checks that a connection works before it is saved.
    async test(conn) { const t = await login(conn); await raw(conn, 'POST', 'logout', undefined, t).catch(() => {}); return true },
    async call(method, route, body) {
      const conn = get()
      if (!conn) throw new CommsError('Comms is not connected yet', 409)
      const id = conn.url + '|' + conn.user
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!token || tokenFor !== id) { token = await login(conn); tokenFor = id }
        const r = await raw(conn, method, route, body, token)
        if (r.status === 401) { token = ''; continue }
        if (r.status >= 400) throw new CommsError(r.body.error || `the Comms server answered ${r.status}`, r.status >= 500 ? 502 : r.status)
        return r.body
      }
      throw new CommsError('the Comms server would not accept the admin sign-in', 502)
    },
    forget() { token = ''; tokenFor = '' },
  }
  return api
}

module.exports = { createComms, probeCert, seal, unseal, CommsError, parseUrl }
