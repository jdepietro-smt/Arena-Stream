'use strict'
// Arena Portal: web links to watch live Arena Link streams in a browser, stream status, and remote
// control of decoders. Runs on 127.0.0.1 behind nginx. Standard library only (Node 18+).
//
//   /portal/            admin page (password login)
//   /portal/api/...     admin API (cookie)
//   /w/<link id>        public viewer page for a share link (optional link password)
//
// Browser playback: the portal makes mediamtx pull the stream from the SRT relay on demand and hands
// the browser WebRTC (WHEP) through this server, so a link can be revoked or expire at any moment and
// the media path name is never exposed.
const http = require('node:http')
const https = require('node:https')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const auth = require('./lib/auth')
const os = require('node:os')
const { execFile } = require('node:child_process')
const { openStore } = require('./lib/store')
const { openAdmin, SETTINGS, USERNAME, ROLES, cleanProfile } = require('./lib/admin')
const permsLib = require('./lib/perms')
const commsLib = require('./lib/comms')
const { createThumbs } = require('./lib/thumbs')
const { createLocalHost, createRemoteHost } = require('./lib/host')
const captest = require('./lib/captest-core')
const { openMonitor, webhookBody } = require('./lib/monitor')
const sched = require('./lib/schedule')
const { openUpdates, MAX_BYTES: UPDATE_MAX } = require('./lib/updates')

// Services the owner can look at and restart from the Admin page. Restarts go through a root helper
// (portal/deploy/ctl.sh) that accepts only these names; the portal itself runs unprivileged.
const SERVICES = [
  ['mediamtx', 'Stream server (mediamtx)'], ['arena-lowlat', 'Low-latency relay'], ['arena-link-directory', 'Arena Link directory'],
  ['arena-linkd', 'Share-link check'], ['arena-portal', 'Portal'], ['arena-comms', 'Comms'], ['arena-livekit', 'Comms media (LiveKit)'], ['nginx', 'Web server (nginx)'],
]
const OWNER_SEC = 15 * 60

function loadConfig(env = process.env) {
  // A portal on its own server reaches the media server through that server's Arena agent (agent/): its services are
  // then at https://<media server>/agent/up/<service>, unless an address below is set explicitly.
  const agentUrl = (env.PORTAL_AGENT_URL || '').replace(/\/$/, '')
  const viaAgent = (name, own, local) => (own || (agentUrl ? `${agentUrl}/agent/up/${name}` : local)).replace(/\/$/, '')
  return {
    agentUrl, agentKey: env.PORTAL_AGENT_KEY || '',
    port: parseInt(env.PORTAL_PORT || '8910', 10),
    adminPassword: env.PORTAL_ADMIN_PASSWORD || '',
    secret: env.PORTAL_SECRET || '',
    directoryUrl: viaAgent('directory', env.DIRECTORY_URL, 'http://127.0.0.1:8002'),
    directoryKey: env.LINK_KEY || '',
    mediamtxApi: viaAgent('mtx', env.MEDIAMTX_API, 'http://127.0.0.1:9997'),
    mediamtxWebrtc: viaAgent('whep', env.MEDIAMTX_WEBRTC, 'http://127.0.0.1:8889'),
    relaySrt: env.RELAY_SRT || '127.0.0.1:8895',
    ffmpeg: env.PORTAL_FFMPEG || 'ffmpeg',
    thumbDir: env.PORTAL_THUMB_DIR || '/tmp/arena-portal-thumbs',
    relayLatencyMs: parseInt(env.PORTAL_RELAY_LATENCY_MS || '150', 10),
    dataDir: env.PORTAL_DATA_DIR || '/var/lib/arena-portal',
    publicBase: (env.PORTAL_PUBLIC_BASE || '').replace(/\/$/, ''),   // what share links start with, e.g. http://5.78.236.254
    ownerInit: env.PORTAL_OWNER_PASSWORD_INIT || '',                // first owner password; stored hashed, then removed from the env file
    recorderUrl: viaAgent('recorder', env.REC_URL, 'http://127.0.0.1:8920'),   // the recorder service (recorder/), localhost only
    recorderToken: env.REC_TOKEN || '',                                           // set by the recorder installer; empty = recording is not installed
    updatesDir: env.PORTAL_UPDATES_DIR || '/var/lib/arena-updates',   // app releases; the Link directory serves them to the apps
    scheduleEverySec: parseInt(env.PORTAL_SCHEDULE_SEC || '10', 10),   // how often schedules are checked (0 = off)
    monitorEverySec: parseInt(env.PORTAL_MONITOR_SEC || '5', 10),   // how often the system is checked for alerts (0 = off)
    localComms: viaAgent('comms', env.PORTAL_LOCAL_COMMS, 'http://127.0.0.1:8900'), // the media server's own Comms server, if any
    ctlDir: env.PORTAL_CTL_DIR || '',
    localAppKey: env.PORTAL_LOCAL_APP_KEY || '',                     // the Arena Remote server on this same machine signs people in with this                               // where restart requests are left for the root helper
  }
}

const PUBLIC_DIR = path.join(__dirname, 'public')
// Pages carry the browser deinterlacer (public/deint.js) inline where they say <!--DEINT-->.
const readPublic = f => fs.readFileSync(path.join(PUBLIC_DIR, f), 'utf8').replace('<!--DEINT-->', () => '<script>' + fs.readFileSync(path.join(PUBLIC_DIR, 'deint.js'), 'utf8') + '</script>')

const SESSION_SEC = 12 * 3600
const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }]

function createPortal(cfg) {
  if (!cfg.adminPassword) throw new Error('PORTAL_ADMIN_PASSWORD is not set')
  if (!cfg.secret || cfg.secret.length < 16) throw new Error('PORTAL_SECRET must be at least 16 characters')
  const store = openStore(cfg.dataDir)
  const admin = openAdmin(cfg.dataDir)
  // A media server paired from the Admin page (see /mediaserver/pair) when the env file names none: its agent, and the
  // directory and recorder keys it handed over, replace the local addresses.
  const agentFromEnv = !!cfg.agentUrl
  if (!cfg.agentUrl && admin.agent) {
    const a = admin.agent, open = v => (v ? commsLib.unseal(cfg.secret, v) || '' : '')
    const key = open(a.key)
    if (key) {
      const via = n => `${a.url}/agent/up/${n}`
      cfg = { ...cfg, agentUrl: a.url, agentKey: key, directoryKey: open(a.linkKey) || cfg.directoryKey, recorderToken: open(a.recToken),
        directoryUrl: via('directory'), mediamtxApi: via('mtx'), mediamtxWebrtc: via('whep'), recorderUrl: via('recorder'), localComms: via('comms') }
    }
  }
  const S = () => admin.settings()
  const relayLatency = () => S().relayLatencyMs || cfg.relayLatencyMs
  const publicBase = () => S().publicBase || cfg.publicBase
  const ctlDir = cfg.ctlDir || path.join(cfg.dataDir, 'ctl')
  // Is this Comms address this very machine (the address the browser used to reach the portal, or loopback)?
  const isSelf = cfg.isSelf || ((url, req) => {
    let h = ''
    try { h = new URL(url).hostname.replace(/^\[|\]$/g, '') } catch { return false }
    // "This machine" is the media server: the agent's server when the portal has one, else the portal's own.
    let mine = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
    if (cfg.agentUrl) { try { mine = new URL(cfg.agentUrl).hostname.replace(/^\[|\]$/g, '') } catch { /* keep */ } }
    return h === mine || h === 'localhost' || h === '::1' || h.startsWith('127.')
  })
  const run = cfg.execFile || execFile
  // Machine-level work (service status, restarts, thumbnails, the capacity test): here, or on the media server through its agent.
  const remote = cfg.agentUrl ? createRemoteHost({ url: cfg.agentUrl, key: cfg.agentKey, fetchImpl: cfg.fetchImpl }) : null
  // A call to one of the media server's services: through the agent (with its key) when there is one.
  const upFetch = (url, opts = {}) => (remote ? fetch(url, { ...opts, headers: remote.authHeaders(url, opts.headers || {}) }) : fetch(url, opts))
  if (!admin.ownerPwHash && cfg.ownerInit) { admin.ownerPwHash = auth.hashPassword(cfg.ownerInit); admin.audit('system', 'owner.init', 'owner password set from the installer') }
  const thumbs = createThumbs({ ffmpeg: cfg.ffmpeg, dir: cfg.thumbDir, relaySrt: cfg.relaySrt, latencyMs: relayLatency, everySec: () => S().thumbEverySec, spawn: cfg.spawn, log: m => console.log(m) })
  const host = remote || createLocalHost({ ctlDir, captestDir: path.join(cfg.dataDir, 'captest'), run, thumbs })
  const DUMMY_HASH = auth.hashPassword('not-a-real-account-' + crypto.randomBytes(8).toString('hex'))
  const loginOk = auth.throttle(8, 60000)
  const ownerLoginOk = auth.throttle(5, 60000)
  const pwOk = auth.throttle(10, 60000)

  // ── helpers ────────────────────────────────────────────────────────────────
  const send = (res, code, body, headers = {}) => {
    const isStr = typeof body === 'string' || Buffer.isBuffer(body)
    const buf = isStr ? body : JSON.stringify(body)
    res.writeHead(code, { 'Content-Type': isStr ? 'text/html; charset=utf-8' : 'application/json', 'Cache-Control': 'no-store', ...headers })
    res.end(buf)
  }
  const readBody = (req, max = 65536) => new Promise((resolve, reject) => {
    const chunks = []; let n = 0
    req.on('data', c => { n += c.length; if (n > max) { reject(new Error('too large')); req.destroy() } else chunks.push(c) })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
  const readJson = async req => { try { return JSON.parse((await readBody(req)).toString() || '{}') } catch { return null } }
  const clientIp = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim()
  const secure = req => req.headers['x-forwarded-proto'] === 'https'   // nginx sets it; plain http (tests, local) gets a non-Secure cookie

  // Session cookies carry the epoch: "sign out everywhere" bumps it and every cookie stops working.
  const isAdmin = req => {
    const c = auth.parseCookies(req.headers.cookie).arena_portal
    const v = auth.unsign(c, cfg.secret)
    if (!v) return false
    const [kind, exp, epoch, user, ver] = v.split('|')
    if (kind !== 'admin' || !(Number(exp) > Date.now()) || Number(epoch) !== admin.epoch) return false
    if (user) { const u = admin.user(user); return !!u && String(u.ver) === ver }   // a removed account, or one whose password changed, is signed out
    return true
  }
  const sessionUser = req => {
    const v = auth.unsign(auth.parseCookies(req.headers.cookie).arena_portal, cfg.secret)
    return v ? (v.split('|')[3] || '') : ''
  }
  // An account with the admin role gets the Admin area with no second password. Anyone else (a plain
  // user, or the shared password) has to unlock it with the owner password.
  const roleOf = u => (u ? u.role || 'admin' : '')
  const accountAdmin = req => { const n = sessionUser(req); return !!n && roleOf(admin.user(n)) === 'admin' }
  // What the person behind a request may do: an account's permissions, the shared password's video access,
  // or everything once the owner password has been given.
  const accountPerms = req => { const n = sessionUser(req); return n ? permsLib.permsOf(admin.user(n)) : null }
  const permsFor = req => new Set(ownerCookieValid(req) ? permsLib.ALL : accountPerms(req) || permsLib.SHARED)
  const actor = req => sessionUser(req) || 'admin'
  // The permission each owner call needs (any one of the list). Anything not named needs the top one.
  const ownerNeed = sub => {
    if (/^users\/[^/]+\/comms$/.test(sub)) return ['admin.accounts']
    if (sub.startsWith('comms')) return ['comms.admin']
    if (sub === 'settings' || sub.startsWith('monitor')) return ['admin.settings']
    if (sub.startsWith('updates')) return ['admin.updates']
    if (sub.startsWith('encoders') || sub.startsWith('schedules')) return ['admin.encoders']
    if (sub === 'health' || sub.startsWith('mediaserver') || sub.startsWith('captest') || sub.startsWith('services/')) return ['admin.servers']
    if (sub === 'activity') return ['admin.activity', 'admin.accounts']
    if (sub === 'links') return ['admin.activity']
    return ['admin.accounts']
  }
  const ADMIN_PERMS = permsLib.ALL.filter(k => k.startsWith('admin.') || k.startsWith('comms.'))
  const ownerCookieValid = req => {
    const v = auth.unsign(auth.parseCookies(req.headers.cookie).arena_owner, cfg.secret)
    if (!v) return 0
    const [kind, exp, epoch] = v.split('|')
    return kind === 'owner' && Number(exp) > Date.now() && Number(epoch) === admin.epoch ? Number(exp) : 0
  }
  const ownerCookie = req => auth.cookie('arena_owner', auth.sign(`owner|${Date.now() + OWNER_SEC * 1000}|${admin.epoch}`, cfg.secret), { maxAgeSec: OWNER_SEC, secure: secure(req) })
  const adminPasswordOk = pw => (admin.adminPwHash ? auth.checkPassword(pw, admin.adminPwHash) : auth.safeEqual(pw, cfg.adminPassword))
  // State-changing admin calls must come from this site (cookie is SameSite=Lax as well).
  const sameOrigin = req => {
    const o = req.headers.origin
    if (!o) return true
    try { return new URL(o).host === req.headers.host } catch { return false }
  }

  // ── directory + mediamtx ───────────────────────────────────────────────────
  async function dir(pathname, body) {
    const r = await upFetch(cfg.directoryUrl + pathname, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Arena-Key': cfg.directoryKey, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(3000),
    })
    if (!r.ok) throw new Error(`directory ${r.status}`)
    return r.json()
  }
  let encCache = { at: 0, list: [] }
  async function encoders() {
    if (Date.now() - encCache.at < 1000) return encCache.list
    try { encCache = { at: Date.now(), list: (await dir('/v1/encoders')).encoders || [] } } catch { encCache = { at: Date.now(), list: [] } }
    return encCache.list
  }
  const findEncoder = async name => (await encoders()).find(e => e.name === name && e.relay && e.relay.name) || null
  const browserOk = e => !/hevc|h265|265/i.test(e.codec || '')

  const mtx = (p, opts = {}) => upFetch(cfg.mediamtxApi + p, { signal: AbortSignal.timeout(3000), ...opts })
  // The mediamtx path for a relay stream: unguessable, so nobody can play it around the portal.
  const pathName = relayName => {
    const tag = crypto.createHmac('sha256', cfg.secret).update('path:' + relayName).digest('hex').slice(0, 10)
    return `portal_${String(relayName).replace(/[^A-Za-z0-9_.-]/g, '-')}_${tag}`
  }
  const pathLatency = new Map()   // path -> the relay latency its source was configured with
  async function ensurePath(relayName) {
    const name = pathName(relayName)
    const lat = relayLatency()
    const body = {
      source: `srt://${cfg.relaySrt}?streamid=read:${relayName}&mode=caller&latency=${lat}`,
      sourceOnDemand: true, sourceOnDemandStartTimeout: '10s', sourceOnDemandCloseAfter: '15s',
    }
    const hdr = { 'Content-Type': 'application/json' }
    const r = await mtx(`/v3/config/paths/add/${encodeURIComponent(name)}`, { method: 'POST', headers: hdr, body: JSON.stringify(body) })
    if (r.ok) pathLatency.set(name, lat)
    else if (r.status === 400) {   // already configured: follow a changed relay latency setting
      if (pathLatency.get(name) !== lat) {
        const pr = await mtx(`/v3/config/paths/patch/${encodeURIComponent(name)}`, { method: 'PATCH', headers: hdr, body: JSON.stringify({ source: body.source }) })
        if (pr.ok) pathLatency.set(name, lat)
      }
    } else throw new Error(`mediamtx ${r.status}`)
    return name
  }
  async function readerCounts() {
    try {
      const r = await mtx('/v3/paths/list?itemsPerPage=500')
      const j = await r.json()
      const m = {}
      for (const it of j.items || []) m[it.name] = (it.readers || []).length
      return m
    } catch { return {} }
  }

  // ── links ──────────────────────────────────────────────────────────────────
  const linkState = l => (l.revoked ? 'revoked' : l.expiresAt && l.expiresAt < Date.now() ? 'expired' : 'active')
  const publicLink = l => ({
    id: l.id, stream: l.stream, label: l.label, createdAt: l.createdAt, expiresAt: l.expiresAt,
    state: linkState(l), hasPassword: !!l.pwHash, views: store.viewCount(l.id),
  })

  function viewerAuthorized(req, l) {
    if (!l.pwHash) return true
    const v = auth.unsign(auth.parseCookies(req.headers.cookie)['pw_' + l.id], cfg.secret)
    return v === 'pw:' + l.id
  }

  // ── routes ─────────────────────────────────────────────────────────────────
  async function handle(req, res) {
    const url = new URL(req.url, 'http://x')
    const p = url.pathname
    const m = req.method

    // Public viewer
    let mm
    if ((mm = p.match(/^\/w\/([a-z0-9]{6,32})(\/.*)?$/))) return viewer(req, res, mm[1], mm[2] || '', m)

    // The admin side only works over https (its password and cookie must not cross the network in the clear).
    if (p.startsWith('/portal') && req.headers['x-forwarded-proto'] === 'http') {
      res.writeHead(301, { Location: `https://${req.headers.host}${req.url}` }); return res.end()
    }
    if (p === '/portal') { res.writeHead(301, { Location: '/portal/' }); return res.end() }
    // A portal that was replaced by the main one sends people there (its API keeps working, for the account import).
    if (p === '/portal/' && m === 'GET' && S().movedTo && !url.searchParams.has('stay')) { res.writeHead(302, { Location: S().movedTo + '/portal/' }); return res.end() }
    if (p === '/portal/' && m === 'GET') return send(res, 200, readPublic('admin.html'))

    // Admin API
    if (p === '/portal/api/login' && m === 'POST') {
      if (!sameOrigin(req)) return send(res, 403, { error: 'bad origin' })
      if (!loginOk(clientIp(req))) return send(res, 429, { error: 'too many attempts, wait a minute' })
      const b = await readJson(req)
      const name = b ? String(b.username || '').trim() : ''
      const pw = b ? String(b.password || '') : ''
      let who = ''   // '' = the shared portal password
      let ok
      if (name) {
        const u = admin.user(name)
        ok = auth.checkPassword(pw, u ? u.pwHash : DUMMY_HASH) && !!u   // checks a dummy hash for unknown names, so timing does not reveal them
        who = u ? u.username : ''
      } else ok = S().sharedLogin && adminPasswordOk(pw)
      if (!b || !ok) { admin.audit(name || 'admin', 'login.fail', name ? 'account sign-in' : 'shared password', clientIp(req)); return send(res, 401, { error: name ? 'wrong username or password' : 'wrong password' }) }
      admin.audit(who || 'admin', 'login', who ? 'account' : 'shared password', clientIp(req))
      const u2 = who ? admin.user(who) : null
      const sess = auth.sign(`admin|${Date.now() + SESSION_SEC * 1000}|${admin.epoch}|${who}|${u2 ? u2.ver : ''}`, cfg.secret)
      return send(res, 200, { ok: true }, { 'Set-Cookie': auth.cookie('arena_portal', sess, { maxAgeSec: SESSION_SEC, secure: secure(req) }) })
    }
    // Apps that sign people in with portal accounts (ArenaHub, Arena Remote). They hold a key from pairing.
    if (p.startsWith('/portal/api/apps/') && m === 'POST') return appsApi(req, res, p.slice('/portal/api/apps/'.length))
    if (p === '/portal/api/logout' && m === 'POST') {
      res.setHeader('Set-Cookie', [auth.cookie('arena_portal', '', { maxAgeSec: 0, secure: secure(req) }), auth.cookie('arena_owner', '', { maxAgeSec: 0, secure: secure(req) })])
      return send(res, 200, { ok: true })
    }
    if (p.startsWith('/portal/api/')) {
      if (!isAdmin(req)) return send(res, 401, { error: 'sign in' })
      if (m !== 'GET' && !sameOrigin(req)) return send(res, 403, { error: 'bad origin' })
      return adminApi(req, res, p, m)
    }
    send(res, 404, { error: 'not found' })
  }

  async function adminApi(req, res, p, m) {
    if (p === '/portal/api/me') {
      const s = S()
      const mu = admin.user(sessionUser(req))
      return send(res, 200, { ok: true, user: sessionUser(req), name: mu ? mu.name || '' : '', email: mu ? mu.email || '' : '', role: roleOf(mu), perms: [...permsFor(req)], account: !!mu, publicBase: publicBase(), defaultExpiryMin: s.defaultLinkExpiryMin, requireLinkPassword: s.requireLinkPassword })
    }
    if (p === '/portal/api/profile' && m === 'POST') {   // an account edits its own name and email
      const u = admin.user(sessionUser(req))
      if (!u) return send(res, 400, { error: 'sign in with an account to have a profile' })
      const b = await readJson(req)
      let prof
      try { prof = cleanProfile(b) } catch (e) { return send(res, 400, { error: e.message }) }
      admin.setProfile(u.username, prof)
      admin.audit(u.username, 'account.profile', 'own profile', clientIp(req))
      return send(res, 200, { ok: true, ...prof })
    }
    if (p.startsWith('/portal/api/owner/')) return ownerApi(req, res, p, m)

    // The video side, by permission.
    const can = permsFor(req)
    if (p === '/portal/api/links' && m === 'GET' && !can.has('video.links')) return send(res, 200, { links: [] })
    const needV = p.startsWith('/portal/api/links') ? 'video.links' : p.startsWith('/portal/api/rec/') ? 'video.recordings' : p.startsWith('/portal/api/decoders') ? 'video.decoders' : 'video.view'
    if (!can.has(needV)) return send(res, 403, { error: 'your account does not have permission for this', perm: needV })

    if (p === '/portal/api/streams' && m === 'GET') {
      const [list, readers] = await Promise.all([encoders(), readerCounts()])
      const links = store.links().filter(l => linkState(l) === 'active')
      return send(res, 200, {
        streams: list.map(e => {
          const rn = e.relay && e.relay.name
          return {
            id: e.id, name: e.name, format: e.format, source: e.source, codec: e.codec, kbps: e.kbps, ageMs: e.ageMs,
            canShare: !!rn, browserOk: browserOk(e),
            webViewers: rn ? (readers[pathName(rn)] || 0) : 0,
            links: links.filter(l => l.stream === e.name).length,
          }
        }),
      })
    }

    // Thumbnail: asking for it starts the picture worker for that stream; it stops when nobody asks.
    let tm
    if ((tm = p.match(/^\/portal\/api\/thumb\/([^/]+)$/)) && m === 'GET') {
      const e = (await encoders()).find(x => x.id === decodeURIComponent(tm[1]))
      if (!e || !e.relay || !e.relay.name || !browserOk(e) || !S().thumbnailsEnabled) { res.writeHead(204); return res.end() }
      const img = await host.thumb(e.relay.name)
      if (!img) { res.writeHead(204); return res.end() }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': img.length })
      return res.end(img)
    }
    // Live preview in the admin page: same browser playback as a share link, without making a link.
    let pm
    if ((pm = p.match(/^\/portal\/api\/whep\/([^/]+)$/)) && m === 'POST') {
      const e = (await encoders()).find(x => x.id === decodeURIComponent(pm[1]))
      if (!e) return send(res, 404, { error: 'stream is offline' })
      if (!e.relay || !e.relay.name) return send(res, 409, { error: 'this stream is not sent to the relay' })
      if (!browserOk(e)) return send(res, 415, { error: 'this stream is H.265, which browsers cannot play' })
      if (livePreviews() >= S().maxPreviews) return send(res, 429, { error: 'close another preview first' })
      return whepStart(req, res, e, sid => { previews.set(sid, Date.now()); return `/portal/api/whep/${pm[1]}/${encodeURIComponent(sid)}` })
    }
    if ((pm = p.match(/^\/portal\/api\/whep\/([^/]+)\/([^/]+)$/)) && (m === 'DELETE' || m === 'PATCH')) {
      const e = (await encoders()).find(x => x.id === decodeURIComponent(pm[1]))
      const sid = decodeURIComponent(pm[2])
      if (m === 'DELETE') previews.delete(sid)
      if (!e || !e.relay) { res.writeHead(204); return res.end() }
      const body = m === 'PATCH' ? await readBody(req, 65536) : undefined
      try {
        await upFetch(`${cfg.mediamtxWebrtc}/${pathName(e.relay.name)}/whep/${encodeURIComponent(sid)}`, { method: m, headers: m === 'PATCH' ? { 'Content-Type': req.headers['content-type'] || 'application/trickle-ice-sdpfrag' } : {}, body, signal: AbortSignal.timeout(5000) })
      } catch { /* the session ends by itself when the browser goes away */ }
      res.writeHead(204); return res.end()
    }

    if (p === '/portal/api/links' && m === 'GET') {
      return send(res, 200, { links: store.links().sort((a, b) => b.createdAt - a.createdAt).map(publicLink) })
    }
    if (p === '/portal/api/links' && m === 'POST') {
      const b = await readJson(req)
      if (!b || typeof b.stream !== 'string' || !b.stream.trim()) return send(res, 400, { error: 'choose a stream' })
      const mins = b.expiresInMin === undefined ? S().defaultLinkExpiryMin : (Number(b.expiresInMin) || 0)
      if (mins < 0 || mins > 60 * 24 * 365) return send(res, 400, { error: 'bad expiry' })
      if (S().requireLinkPassword && !b.password) return send(res, 400, { error: 'links need a password (Admin settings)' })
      const l = {
        id: auth.newId(12), stream: b.stream.trim().slice(0, 128), label: String(b.label || '').trim().slice(0, 80),
        createdAt: Date.now(), expiresAt: mins ? Date.now() + mins * 60000 : 0, revoked: false,
        pwHash: b.password ? auth.hashPassword(String(b.password).slice(0, 128)) : '',
      }
      store.putLink(l)
      admin.audit(actor(req), 'link.create', `${l.id} ${l.stream}${l.expiresAt ? '' : ' (no expiry)'}${l.pwHash ? ' (password)' : ''}`, clientIp(req))
      return send(res, 200, { link: publicLink(l) })
    }
    let mm
    if ((mm = p.match(/^\/portal\/api\/links\/([a-z0-9]+)$/))) {
      const l = store.link(mm[1])
      if (!l) return send(res, 404, { error: 'no such link' })
      if (m === 'DELETE') { l.revoked = true; store.putLink(l); admin.audit(actor(req), 'link.revoke', `${l.id} ${l.stream}`, clientIp(req)); return send(res, 200, { link: publicLink(l) }) }
      if (m === 'GET') return send(res, 200, { link: publicLink(l), recent: store.views(l.id).slice(-50).reverse() })
    }

    // ── Recordings (the recorder service does the work; this checks who is asking and writes it down) ──────────
    if (p.startsWith('/portal/api/rec/')) {
      if (!cfg.recorderToken) return send(res, 404, { error: 'recording is not installed on this server (see recorder/deploy/install.sh)' })
      const sub2 = p.slice('/portal/api/rec/'.length), qs = new URL(req.url, 'http://x').search
      const who = actor(req)
      let rm
      try {
        if (sub2 === 'status' && m === 'GET') return send(res, 200, await recGet('/status'))
        if (sub2 === 'config' && m === 'PUT') {
          const b = await readJson(req) || {}
          const r = await recCall('PUT', '/config', b)
          admin.audit(who, 'recording.config', `record: ${(r.body.streams || []).filter(s => s.selected).map(s => s.name).join(', ') || 'nothing'}; keep ${r.body.keepDays} days`, clientIp(req))
          return send(res, r.status, r.body)
        }
        if (sub2 === 'coverage' && m === 'GET') return send(res, 200, await recGet('/coverage' + qs))
        if (sub2 === 'clips' && m === 'GET') return send(res, 200, await recGet('/clips'))
        if (sub2 === 'clip' && m === 'POST') {
          const b = await readJson(req) || {}
          const r = await recCall('POST', '/clip', { stream: b.stream, in: b.in, out: b.out, name: b.name, kind: b.kind })
          if (r.status === 200 && r.body.clip.kind === 'saved') admin.audit(who, 'recording.clip', `${r.body.clip.stream} ${new Date(r.body.clip.inMs).toISOString()} (${r.body.clip.durationSec} s) "${r.body.clip.name}"`, clientIp(req))
          return send(res, r.status, r.body)
        }
        if ((rm = sub2.match(/^clip\/([0-9a-f]{16})\/keep$/)) && m === 'POST') {
          const b = await readJson(req) || {}
          const r = await recCall('POST', `/clip/${rm[1]}/keep`, { name: b.name })
          if (r.status === 200) admin.audit(who, 'recording.clip', `saved "${r.body.clip.name}" (${r.body.clip.stream}, ${r.body.clip.durationSec} s)`, clientIp(req))
          return send(res, r.status, r.body)
        }
        if ((rm = sub2.match(/^clip\/([0-9a-f]{16})$/))) {
          if (m === 'DELETE') { const r = await recCall('DELETE', `/clip/${rm[1]}`); admin.audit(who, 'recording.clip.delete', rm[1], clientIp(req)); return send(res, r.status, r.body) }
          if (m === 'GET') {
            if (qs.includes('download=1')) admin.audit(who, 'recording.download', rm[1], clientIp(req))
            return recStream(req, res, `/clip/${rm[1]}${qs}`)
          }
        }
        if (sub2 === 'recording' && m === 'DELETE') {
          const r = await recCall('DELETE', '/recording' + qs)
          if (r.status === 200) admin.audit(who, 'recording.delete', new URL(req.url, 'http://x').searchParams.get('stream') || '', clientIp(req))
          return send(res, r.status, r.body)
        }
      } catch (e) { return send(res, 502, { error: 'the recorder is not answering: ' + e.message + '. Is the arena-recorder service running?' }) }
      return send(res, 404, { error: 'not found' })
    }

    // The multiview wall: every stream that is on air, plus streams seen in the last day that are not (shown as off air),
    // each with the state the monitor has given it.
    if (p === '/portal/api/wall' && m === 'GET') {
      const [list, readers] = await Promise.all([encoders(), readerCounts()])
      const ms = monitor.state()
      const sev = {}, kind = {}
      for (const a of ms.alerts) {          // alerts come most severe first, so the first one for a stream names its problem
        const mm2 = a.key.match(/^stream\.(offline|lowrate|relays|redundancy|lossy):(.+)$/)
        if (!mm2) continue
        if (!sev[mm2[2]]) kind[mm2[2]] = mm2[1]
        sev[mm2[2]] = (sev[mm2[2]] === 'critical' || a.severity === 'critical') ? 'critical' : 'warning'
      }
      const known = new Map(ms.streams.map(x => [x.id, x]))
      const links = store.links().filter(l => linkState(l) === 'active')
      const onAir = list.map(e => {
        const rn = e.relay && e.relay.name
        const k = known.get(e.id)
        return {
          id: e.id, name: e.name, format: e.format, codec: e.codec, kbps: e.kbps, live: true,
          canShare: !!rn, browserOk: browserOk(e), measuredKbps: k && k.measuredKbps != null ? k.measuredKbps : null,
          webViewers: rn ? (readers[pathName(rn)] || 0) : 0, links: links.filter(l => l.stream === e.name).length,
          alert: sev[e.id] || null, alertKind: kind[e.id] || null, uptimePct: k ? k.uptimePct : null, relays: k && k.paths ? { up: k.paths.up, total: k.paths.total } : null,
        }
      })
      const live = new Set(list.map(e => e.id))
      const off = ms.streams.filter(x => !live.has(x.id)).map(x => ({
        id: x.id, name: x.name, live: false, stopped: !!x.stopped, kbps: x.kbps, lastSeen: x.lastSeen, canShare: false, browserOk: false,
        webViewers: 0, links: 0, alert: x.stopped ? null : 'critical', uptimePct: x.uptimePct,
      }))
      return send(res, 200, { tiles: onAir.concat(off), monitoring: ms.running, at: Date.now() })
    }

    if (p === '/portal/api/decoders' && m === 'GET') {
      try { return send(res, 200, await dir('/v1/decoders')) } catch (e) { return send(res, 502, { error: String(e.message) }) }
    }
    if ((mm = p.match(/^\/portal\/api\/decoders\/([^/]+)\/want$/)) && m === 'POST') {
      const b = await readJson(req)
      if (!b || typeof b.stream !== 'string') return send(res, 400, { error: 'stream required ("" disconnects)' })
      admin.audit(actor(req), 'decoder.want', `${decodeURIComponent(mm[1])} -> ${b.stream || '(disconnect)'}`, clientIp(req))
      try { return send(res, 200, await dir('/v1/decoder/want', { id: decodeURIComponent(mm[1]), stream: b.stream })) } catch (e) { return send(res, 502, { error: String(e.message) }) }
    }
    send(res, 404, { error: 'not found' })
  }

  // ── owner section ──────────────────────────────────────────────────────────
  // Needs the normal admin login plus the owner password, re-asked after 15 idle minutes.

  async function health() {
    let sys
    try { sys = await host.system(SERVICES.map(s => s[0]), ['/', '/var/recordings']) } catch (e) {
      sys = { services: [], disks: [], system: null, error: e.message }
    }
    const byName = new Map((sys.services || []).map(s => [s.name, s]))
    const services = SERVICES.map(([name, label]) => ({ name, label, ...(byName.get(name) || { installed: false, state: sys.error ? 'unknown (media server agent not answering)' : 'not installed', active: false, since: '' }) }))
    const disks = sys.disks || []
    const [list, readers] = await Promise.all([encoders(), readerCounts()])
    let mediamtx = false
    try { mediamtx = (await mtx('/v3/paths/list?itemsPerPage=1')).ok } catch { /* down */ }
    let directory = false
    try { await dir('/v1/encoders'); directory = true } catch { /* down */ }
    return {
      services, disks,
      system: sys.system || { load: [0, 0, 0], cpus: 0, memTotal: 0, memFree: 0, uptimeSec: 0 },
      ...(remote ? { mediaServer: cfg.agentUrl, agentError: sys.error || '' } : {}),
      app: { directory, mediamtx, encoders: list.length, webViewers: Object.entries(readers).filter(([k]) => k.startsWith('portal_')).reduce((a, [, n]) => a + n, 0),
             thumbWorkers: sys.thumbWorkers || 0, previews: livePreviews() },
    }
  }

  const recHeaders = (u, h) => (remote ? remote.authHeaders(u.href, h) : h)
  // ── The recorder service (localhost HTTP) ──────────────────────────────────────────────────────────────
  const recCall = (method, urlPath, body) => new Promise((resolve, reject) => {
    const u = new URL(cfg.recorderUrl + urlPath)
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const r = (u.protocol === 'https:' ? https : http).request({ method, hostname: u.hostname, port: u.port, path: u.pathname + u.search, agent: false, timeout: 20 * 60 * 1000,
      headers: recHeaders(u, { 'X-Rec-Token': cfg.recorderToken, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) }) }, resp => {
      let t = ''
      resp.setEncoding('utf8'); resp.on('data', c => { t += c }); resp.on('end', () => { try { resolve({ status: resp.statusCode, body: JSON.parse(t || '{}') }) } catch { reject(new Error('bad answer')) } })
    })
    r.on('timeout', () => r.destroy(new Error('timed out'))); r.on('error', reject)
    r.end(data)
  })
  const recGet = async urlPath => { const r = await recCall('GET', urlPath); if (r.status !== 200) throw new Error(r.body.error || 'HTTP ' + r.status); return r.body }
  // Passes a clip (video) through with its range headers, so the browser can seek and download.
  const recStream = (req, res, urlPath) => new Promise(resolve => {
    const u = new URL(cfg.recorderUrl + urlPath)
    const r = (u.protocol === 'https:' ? https : http).request({ method: 'GET', hostname: u.hostname, port: u.port, path: u.pathname + u.search, agent: false, headers: recHeaders(u, { 'X-Rec-Token': cfg.recorderToken, ...(req.headers.range ? { Range: req.headers.range } : {}) }) }, resp => {
      const h = {}
      for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'cache-control']) if (resp.headers[k]) h[k] = resp.headers[k]
      res.writeHead(resp.statusCode, h)
      resp.pipe(res); resp.on('end', resolve); res.on('close', () => { resp.destroy(); resolve() })
    })
    r.on('error', e => { if (!res.headersSent) send(res, 502, { error: 'the recorder is not answering: ' + e.message }); else res.end(); resolve() })
    r.end()
  })

  // ── Monitoring and alerts: see lib/monitor.js ───────────────────────────────────────────────────────────
  // What the monitor looks at every few seconds. The measured rate of a stream is what the media server actually receives
  // from it (not what the encoder says it sends), so a struggling link shows up even while the encoder still announces itself.
  const prevBytes = new Map()
  async function collect() {
    const [h, list] = await Promise.all([health(), encoders()])
    // Per-relay health is reported by the encoder PCs (through the directory's host list), matched to a stream by its name.
    const pathsByName = new Map()
    try { for (const host of (await dir('/v1/hosts')).hosts || []) for (const st of host.streams || []) if (st.paths && st.name) pathsByName.set(st.name, st.paths) } catch { /* older directory or none: no path data */ }
    // A backup directory, if one is set: asked for its list so the monitor can check it is up and knows the same streams.
    let standby = null
    const sbUrl = S().directoryStandbyUrl
    if (sbUrl) {
      try {
        const r = await fetch(sbUrl + '/v1/encoders', { headers: { 'X-Arena-Key': cfg.directoryKey }, signal: AbortSignal.timeout(3000) })
        if (!r.ok) throw new Error(r.status === 401 ? 'it rejected the access key (is it the same as the main one?)' : 'it answered HTTP ' + r.status)
        standby = { ok: true, ids: ((await r.json()).encoders || []).map(e => e.id) }
      } catch (e) { standby = { ok: false, error: e.message, ids: [] } }
    }
    // The recorder service, if installed: is it up, is every chosen stream that is on air actually being recorded, is the disk all right.
    let recorder = null
    if (cfg.recorderToken) {
      try { const st = await recGet('/status'); recorder = { ok: true, streams: st.streams.map(s => ({ name: s.name, selected: s.selected, live: s.live, state: s.state })), freePct: st.disk.total ? st.disk.free / st.disk.total * 100 : 100, minFreePct: st.minFreePct, trimmedAt: st.trimmed ? st.trimmed.at : 0, trimmedBytes: st.trimmed ? st.trimmed.bytes : 0 } }
      catch (e) { recorder = { ok: false, error: e.message, streams: [] } }
    }
    let decoders = []
    try { decoders = (await dir('/v1/decoders')).decoders || [] } catch { /* directory down: the monitor says so */ }
    const rate = {}
    try {
      const j = await (await mtx('/v3/paths/list?itemsPerPage=500')).json()
      const t = Date.now()
      for (const it of j.items || []) {
        const b = Number(it.bytesReceived)
        if (!Number.isFinite(b)) continue
        const prev = prevBytes.get(it.name)
        prevBytes.set(it.name, { b, t })
        if (prev && t > prev.t && b >= prev.b) rate[it.name] = (b - prev.b) * 8 / ((t - prev.t) / 1000) / 1000
      }
    } catch { /* media server API down: no measured rates, the service rule reports it */ }
    return {
      directoryOk: h.app.directory, standby, recorder,
      encoders: list.map(e => { const m = rate[e.relay && e.relay.name] ?? rate[e.name]; return { id: e.id, name: e.name, kbps: e.kbps || 0, measuredKbps: m, paths: pathsByName.get(e.name) || null } }),
      decoders: decoders.map(d => ({ id: d.id, name: d.name, paths: d.paths || null })),
      services: h.services, system: h.system, disks: h.disks,
    }
  }
  async function postWebhook(kind, a) {
    const s = S()
    if (!s.alertsEnabled || !s.alertWebhook) return
    const r = await fetch(s.alertWebhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(webhookBody(kind, a)), signal: AbortSignal.timeout(5000) })
    if (!r.ok) throw new Error('webhook answered ' + r.status)
  }
  const monitor = openMonitor({
    dir: cfg.dataDir, collect, opts: cfg.monitorOpts,
    notify: (kind, a) => { admin.audit('monitor', 'alert.' + kind, `${a.title}`, ''); return postWebhook(kind, a).catch(e => console.log('alert webhook failed: ' + e.message)) },
  })
  let monitorTimer = null
  if (cfg.monitorEverySec > 0) {
    monitorTimer = setInterval(() => { monitor.tick().catch(() => {}) }, cfg.monitorEverySec * 1000)
    monitorTimer.unref?.()
    monitor.tick().catch(() => {})
  }

  // ── Remote encoder control and schedules ───────────────────────────────────────────────────────────────
  // Encoder PCs report their streams to the directory and pick up commands from it (see link/directory). The portal queues
  // commands, either from the Encoder control page or from a schedule that has come due, and watches for the answer.
  const updates = openUpdates(cfg.updatesDir)
  // With the portal on its own server, the Link directory (on the media server) hands out the agent's copy of the releases:
  // every change is copied there. Returns an error message, or '' when the copy is in step (or there is no agent).
  const syncUpdates = async app => {
    if (!remote) return ''
    try { await remote.syncUpdates(cfg.updatesDir, app); return '' } catch (e) {
      console.log('update copy failed: ' + e.message)
      return 'Saved here, but not yet copied to the media server (' + e.message + '). The apps only see it once it is copied: try again from this page.'
    }
  }
  if (remote) setTimeout(() => { for (const a of Object.keys(updates.apps)) syncUpdates(a) }, 3000).unref?.()
  const schedules = sched.openSchedules(cfg.dataDir)
  const awaiting = new Map()   // command seq -> what it was for, until the PC has answered
  const hostsNow = async () => { try { return (await dir('/v1/hosts')).hosts || [] } catch { return null } }
  async function sendCommand(host, stream, action, value) {
    return dir('/v1/host/command', { host, stream, action, ...(value != null ? { value } : {}) })
  }
  async function scheduleTick(now = Date.now()) {
    const tz = S().scheduleTz
    for (const e of schedules.list()) {
      for (const occ of sched.due(e, now, tz)) {
        schedules.markFired(e.id, occ.key, now)             // marked first: a command is never sent twice
        const what = `${e.label}: ${occ.action} ${e.streamName || e.sid} on ${e.hostName || e.host}`
        try {
          const r = await sendCommand(e.host, e.sid, occ.action)
          awaiting.set(r.seq, { what, at: now, key: `schedule:${e.id}:${occ.key}`, manual: false })
          if (occ.action === 'stop' && e.streamName) monitor.expectOff(e.streamName)
          admin.audit('schedule', 'schedule.' + occ.action, what, '')
        } catch (err) {
          admin.audit('schedule', 'schedule.fail', `${what}: ${err.message}`, '')
          monitor.external(`schedule:${e.id}:${occ.key}`, 'critical', `Scheduled ${occ.action} did not happen: ${e.streamName || e.sid}`, `${err.message}. ${e.hostName || e.host} may be off or not running the Arena Link app.`)
        }
      }
    }
    if (awaiting.size) {
      const hosts = await hostsNow()
      if (hosts) for (const [seq, w] of [...awaiting]) {
        const results = hosts.flatMap(h => h.results || [])
        const r = results.find(x => x.seq === seq)
        if (r) {
          awaiting.delete(seq)
          if (r.ok) admin.audit('schedule', 'schedule.done', w.what, '')
          else if (w.manual) admin.audit('owner', 'encoder.fail', `${w.what}: ${r.error}`, '')
          else { admin.audit('schedule', 'schedule.fail', `${w.what}: ${r.error}`, ''); monitor.external(w.key, 'critical', `Scheduled command failed: ${w.what}`, r.error || 'the PC refused it') }
        } else if (now - w.at > 60000) {
          awaiting.delete(seq)
          if (!w.manual) { admin.audit('schedule', 'schedule.fail', `${w.what}: no answer`, ''); monitor.external(w.key, 'critical', `Scheduled command not acknowledged: ${w.what}`, 'The PC did not answer within a minute. Is the Arena Link app running there, and is remote control allowed in its Connection settings?') }
        }
      }
    }
  }
  let scheduleTimer = null
  if (cfg.scheduleEverySec > 0) {
    scheduleTimer = setInterval(() => { scheduleTick().catch(e => console.log('schedule tick failed: ' + e.message)) }, cfg.scheduleEverySec * 1000)
    scheduleTimer.unref?.()
  }
  const withNext = e => { const n = sched.nextRun(e, Date.now(), S().scheduleTz); return { ...e, next: n ? { at: n.at, action: n.action } : null } }

  const captestState = async () => {
    const c = await host.captest()
    const status = c.status
    const fresh = c.statusAgeMs != null && c.statusAgeMs < 15000
    const requested = !!c.requested
    const unfinished = !!status && status.phase !== 'done'
    return { running: unfinished && fresh, stalled: unfinished && !fresh && !requested, starting: !status && requested, status, history: c.history || [] }
  }

  // ── Comms (the intercom server): controls and permissions only, never audio ────────────────────────────
  const commsConn = () => {
    const c = admin.comms
    if (!c) return null
    const pass = commsLib.unseal(cfg.secret, c.pass)
    return pass ? { url: c.url, user: c.user, pass, fingerprint: c.fingerprint } : null
  }
  const comms = commsLib.createComms(commsConn)
  const commsOf = res => async fn => {
    try { return await fn() } catch (e) { return send(res, e.status && e.status < 600 ? e.status : 502, { error: e.message }) }
  }
  // Makes (or updates) the Comms account that goes with a portal account: same username, display name from the profile.
  // `password` is only known when it is being set; a new Comms account needs one.
  async function commsSync(name, { password, groups } = {}) {
    const u = admin.users().find(x => x.username.toLowerCase() === String(name).toLowerCase())
    if (!u) throw Object.assign(new Error('no such user'), { status: 404 })
    const display = (u.name || u.username).slice(0, 32)
    const link = admin.commsLink(u.username)
    const st = await comms.call('GET', 'state')
    const cu = (link && st.users.find(x => x.id === link.id)) || st.users.find(x => x.username.toLowerCase() === u.username.toLowerCase())
    let out
    if (cu) out = await comms.call('PUT', 'users/' + encodeURIComponent(cu.id), { name: display, disabled: false, ...(Array.isArray(groups) ? { groups } : {}), ...(password ? { password } : {}) })
    else {
      if (!password) throw Object.assign(new Error('enter a password for their Comms login (the same one as the portal is fine)'), { status: 400 })
      out = await comms.call('POST', 'users', { username: u.username, name: display, password, groups: Array.isArray(groups) ? groups : [] })
    }
    admin.setCommsLink(u.username, { id: out.id })
    return out
  }
  // Best effort, for changes that must not fail just because Comms is away: returns a note for the page.
  async function commsTry(fn) { try { await fn(); return '' } catch (e) { return 'The Comms side was not updated: ' + e.message } }
  async function commsDisable(name) {
    const link = admin.commsLink(name)
    if (!link) return
    await comms.call('PUT', 'users/' + encodeURIComponent(link.id), { disabled: true })
  }

  const MIN_PW = 10
  // ── apps ────────────────────────────────────────────────────────────────────────────────────────────
  const sha = v => crypto.createHash('sha256').update(String(v)).digest('hex')
  const appFor = req => {
    const k = String(req.headers['x-app-key'] || '')
    if (k.length < 32) return null
    if (cfg.localAppKey && auth.safeEqual(sha(k), sha(cfg.localAppKey))) return { id: 'local-remote', name: 'Arena Remote (this server)' }
    const h = sha(k)
    for (const [id, a] of Object.entries(admin.apps)) if (auth.safeEqual(h, a.keyHash)) return { id, ...a }
    return null
  }
  const appLoginOk = auth.throttle(10, 60000)
  const appPairOk = auth.throttle(5, 60000)
  const appView = u => { const pl = permsLib.permsOf(u); return { username: u.username, name: u.name || '', email: u.email || '', perms: pl, hubRole: permsLib.hubRole(pl), remote: pl.includes('remote.use') } }
  async function appsApi(req, res, sub) {
    if (sub === 'pair') {
      if (!appPairOk(clientIp(req))) return send(res, 429, { error: 'too many attempts, wait a minute' })
      const b = await readJson(req) || {}
      const h = sha(String(b.code || '').toLowerCase().replace(/[^a-z0-9]/g, ''))
      const codes = admin.appCodes, c = codes[h]
      const live = Object.fromEntries(Object.entries(codes).filter(([k, v]) => v.expires > Date.now() && k !== h))
      if (!c || !(c.expires > Date.now())) { admin.setAppCodes(live); return send(res, 403, { error: 'that pairing code is wrong or has expired; make a new one in the portal' }) }
      admin.setAppCodes(live)
      const key = crypto.randomBytes(32).toString('hex'), id = auth.newId(10)
      admin.setApps({ ...admin.apps, [id]: { name: c.name, keyHash: sha(key), createdAt: Date.now(), lastUsed: 0 } })
      admin.audit('owner', 'app.pair', `${c.name} (${id}) from ${clientIp(req)}`, clientIp(req))
      return send(res, 200, { key, id, name: c.name })
    }
    const app = appFor(req)
    if (!app) return send(res, 401, { error: 'unknown app key; pair the app with the portal again' })
    if (app.id !== 'local-remote' && Date.now() - (app.lastUsed || 0) > 3600e3) { const all = admin.apps; if (all[app.id]) { all[app.id].lastUsed = Date.now(); admin.setApps(all) } }
    const b = await readJson(req) || {}
    const name = String(b.username || '').trim()
    // The person's own address, as the app saw it, for the throttle and the log.
    const who = String(b.ip || '').slice(0, 64) || clientIp(req)
    if (sub === 'check') {
      if (!appLoginOk(app.id + '|' + who + '|' + name.toLowerCase())) return send(res, 429, { error: 'too many attempts, wait a minute' })
      const u = name ? admin.user(name) : null
      const ok = auth.checkPassword(String(b.password || ''), u ? u.pwHash : DUMMY_HASH) && !!u
      if (!ok) { admin.audit(name || '?', 'login.fail', 'via ' + app.name, who); return send(res, 401, { error: 'wrong username or password' }) }
      admin.audit(u.username, 'login', 'via ' + app.name, who)
      return send(res, 200, appView(u))
    }
    if (sub === 'user') {
      const u = name ? admin.user(name) : null
      return send(res, 200, u ? { active: true, ...appView(u) } : { active: false, username: name })
    }
    return send(res, 404, { error: 'not found' })
  }

  async function ownerApi(req, res, p, m) {
    const ip = clientIp(req)
    const sub = p.slice('/portal/api/owner/'.length)

    if (sub === 'status' && m === 'GET') {
      // unlocked: the person can use some of the owner area; perms says which parts. An account with admin permissions
      // needs no owner password for those; the owner password opens everything for 15 minutes.
      const exp = ownerCookieValid(req)
      const ap = accountPerms(req) || []
      const own = ap.filter(k => ADMIN_PERMS.includes(k))
      if (exp) return send(res, 200, { configured: !!admin.ownerPwHash, unlocked: true, viaAccount: false, remainingSec: Math.max(0, Math.round((exp - Date.now()) / 1000)), reauth: 'owner', perms: permsLib.ALL })
      return send(res, 200, { configured: !!admin.ownerPwHash, unlocked: own.length > 0, viaAccount: own.length > 0, remainingSec: 0, reauth: own.length ? 'account' : 'owner', perms: ap, all: own.length === ADMIN_PERMS.length })
    }
    if (sub === 'login' && m === 'POST') {
      if (!admin.ownerPwHash) return send(res, 503, { error: 'no owner password is set; see the portal README' })
      if (!ownerLoginOk(ip)) return send(res, 429, { error: 'too many attempts, wait a minute' })
      const b = await readJson(req)
      if (!b || !auth.checkPassword(String(b.password || ''), admin.ownerPwHash)) { admin.audit('owner', 'owner.login.fail', '', ip); return send(res, 401, { error: 'wrong owner password' }) }
      admin.audit('owner', 'owner.login', '', ip)
      res.setHeader('Set-Cookie', ownerCookie(req))
      return send(res, 200, { ok: true, remainingSec: OWNER_SEC })
    }
    if (sub === 'logout' && m === 'POST') {
      res.setHeader('Set-Cookie', auth.cookie('arena_owner', '', { maxAgeSec: 0, secure: secure(req) }))
      return send(res, 200, { ok: true })
    }

    // Everything below needs the owner unlock; each call keeps it alive for another 15 minutes.
    const need = ownerNeed(sub)
    const ap = accountPerms(req)
    const viaAccount = !!ap && need.some(k => ap.includes(k))
    if (!viaAccount && !ownerCookieValid(req)) return send(res, 403, { error: ap && ap.some(k => ADMIN_PERMS.includes(k)) ? 'your account does not have permission for this' : 'owner password needed', locked: true, perm: need[0] })
    if (!viaAccount) res.setHeader('Set-Cookie', ownerCookie(req))   // the owner-password unlock slides; an account with the permission stays signed in

    if (sub === 'settings' && m === 'GET') return send(res, 200, { settings: S(), defs: SETTINGS, installed: { relayLatencyMs: cfg.relayLatencyMs, publicBase: cfg.publicBase } })
    if (sub === 'settings' && m === 'POST') {
      const b = await readJson(req)
      if (!b || typeof b.settings !== 'object') return send(res, 400, { error: 'settings required' })
      if ('sharedLogin' in b.settings && !(b.settings.sharedLogin === true || b.settings.sharedLogin === 'true') && !admin.users().length) return send(res, 400, { error: 'create an account first, or nobody could sign in' })
      let changed
      try { changed = admin.patchSettings(b.settings) } catch (e) { return send(res, 400, { error: e.message }) }
      for (const [k, v] of Object.entries(changed)) admin.audit('owner', 'settings.change', `${k}: ${JSON.stringify(v.from)} -> ${JSON.stringify(v.to)}`, ip)
      return send(res, 200, { settings: S(), changed })
    }

    if (sub === 'password' && m === 'POST') {
      const b = await readJson(req)
      if (!b || !['admin', 'owner'].includes(b.which)) return send(res, 400, { error: 'say which password' })
      const me = viaAccount ? admin.user(sessionUser(req)) : null
      if (!auth.checkPassword(String(b.current || ''), me ? me.pwHash : admin.ownerPwHash)) { admin.audit(me ? me.username : 'owner', 'account.password.fail', b.which, ip); return send(res, 401, { error: me ? 'your current password is wrong' : 'the current owner password is wrong' }) }
      const next = String(b.next || '')
      if (next.length < MIN_PW) return send(res, 400, { error: `use at least ${MIN_PW} characters` })
      if (b.which === 'owner') admin.ownerPwHash = auth.hashPassword(next); else admin.adminPwHash = auth.hashPassword(next)
      admin.bumpEpoch()   // everyone signs in again, this browser included
      admin.audit('owner', `account.password.${b.which}`, 'changed; all sessions signed out', ip)
      return send(res, 200, { ok: true, signedOut: true })
    }
    if (sub === 'users' && m === 'GET') return send(res, 200, { users: admin.users().sort((a, b) => a.username.localeCompare(b.username)), sharedLogin: S().sharedLogin, permDefs: permsLib.PERMS, presets: permsLib.PRESETS, presetLabels: permsLib.PRESET_LABELS })
    if (sub === 'users' && m === 'POST') {
      const b = await readJson(req)
      const name = b ? String(b.username || '').trim() : ''
      if (!USERNAME.test(name)) return send(res, 400, { error: 'username: 2 to 40 letters, digits, dot, dash, underscore or @' })
      if (admin.user(name)) return send(res, 409, { error: 'that username already exists' })
      const pw = String(b.password || '')
      if (pw.length < MIN_PW) return send(res, 400, { error: `use at least ${MIN_PW} characters` })
      const role = b.role === undefined ? 'user' : b.role
      if (!ROLES.includes(role)) return send(res, 400, { error: 'role must be admin or user' })
      let prof, plist = null
      try { prof = cleanProfile(b); if (b.perms !== undefined) plist = permsLib.clean(b.perms) } catch (e) { return send(res, 400, { error: e.message }) }
      admin.setUser(name, auth.hashPassword(pw), role)
      if (plist) admin.setPerms(name, plist)
      admin.setProfile(name, prof)
      admin.audit(actor(req), 'account.user.create', `${name} (${plist ? permsLib.presetOf(plist) : role})`, ip)
      let commsNote = ''
      if (b.comms && b.comms.link) { commsNote = await commsTry(() => commsSync(name, { password: pw, groups: b.comms.groups })); admin.audit('owner', 'comms.link', name + (commsNote ? ' (failed)' : ''), ip) }
      return send(res, 200, { ok: true, users: admin.users(), commsNote })
    }
    let um
    if ((um = sub.match(/^users\/([^/]+)$/)) && m === 'DELETE') {
      const name = decodeURIComponent(um[1])
      if (!S().sharedLogin && admin.users().length <= 1 && admin.user(name)) return send(res, 400, { error: 'this is the last account and shared sign-in is off; turn shared sign-in on first' })
      const commsNote = admin.commsLink(name) ? await commsTry(() => commsDisable(name)) : ''
      if (!admin.deleteUser(name)) return send(res, 404, { error: 'no such user' })
      admin.audit(actor(req), 'account.user.delete', name, ip)
      return send(res, 200, { ok: true, users: admin.users(), commsNote })
    }
    if ((um = sub.match(/^users\/([^/]+)\/profile$/)) && m === 'POST') {
      const name = decodeURIComponent(um[1])
      if (!admin.user(name)) return send(res, 404, { error: 'no such user' })
      const b = await readJson(req)
      let prof
      try { prof = cleanProfile(b) } catch (e) { return send(res, 400, { error: e.message }) }
      admin.setProfile(name, prof)
      admin.audit(actor(req), 'account.user.profile', name, ip)
      const commsNote = admin.commsLink(name) ? await commsTry(() => commsSync(name)) : ''
      return send(res, 200, { ok: true, users: admin.users(), commsNote })
    }
    if ((um = sub.match(/^users\/([^/]+)\/role$/)) && m === 'POST') {
      const name = decodeURIComponent(um[1])
      const b = await readJson(req)
      if (!b || !ROLES.includes(b.role)) return send(res, 400, { error: 'role must be admin or user' })
      if (!admin.user(name)) return send(res, 404, { error: 'no such user' })
      admin.setRole(name, b.role)
      admin.audit(actor(req), 'account.user.role', `${name} -> ${b.role}`, ip)
      return send(res, 200, { ok: true, users: admin.users() })
    }
    if ((um = sub.match(/^users\/([^/]+)\/perms$/)) && m === 'POST') {
      const name = decodeURIComponent(um[1])
      const u = admin.user(name)
      if (!u) return send(res, 404, { error: 'no such user' })
      const b = await readJson(req)
      let plist
      try { plist = permsLib.clean(b && b.perms) } catch (e) { return send(res, 400, { error: e.message }) }
      // Nobody locks themselves out of managing accounts by accident (the owner password still could).
      if (u.username === sessionUser(req) && !ownerCookieValid(req) && !plist.includes('admin.accounts')) return send(res, 400, { error: 'you cannot take Accounts and permissions away from yourself; another admin or the owner password can' })
      const before = permsLib.permsOf(u)
      admin.setPerms(u.username, plist)
      admin.audit(actor(req), 'account.user.perms', `${u.username}: ${permsLib.presetOf(plist)} (${plist.join(', ') || 'nothing'})${before.join() === plist.join() ? '' : ''}`, ip)
      return send(res, 200, { ok: true, users: admin.users() })
    }
    if (sub === 'apps' && m === 'GET') {
      const list = Object.entries(admin.apps).map(([id, a]) => ({ id, name: a.name, createdAt: a.createdAt, lastUsed: a.lastUsed || 0 }))
      if (cfg.localAppKey) list.unshift({ id: 'local-remote', name: 'Arena Remote (this server)', builtIn: true })
      return send(res, 200, { apps: list })
    }
    if (sub === 'apps' && m === 'POST') {
      const b = await readJson(req) || {}
      const name = String(b.name || '').trim().slice(0, 60)
      if (!name) return send(res, 400, { error: 'give the app a name, for example ArenaHub Hillsboro' })
      // Digits only: typed into a server console whose keyboard layout may not be ours (y and z swap on some), so no letters.
      const raw = Array.from({ length: 12 }, () => crypto.randomInt(10)).join('')
      const codes = Object.fromEntries(Object.entries(admin.appCodes).filter(([, v]) => v.expires > Date.now()))
      codes[sha(raw)] = { name, expires: Date.now() + 3600e3 }
      admin.setAppCodes(codes)
      admin.audit(actor(req), 'app.code', name, ip)
      return send(res, 200, { code: raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8), expiresInMin: 60, portal: publicBase() || ('https://' + (req.headers.host || '')) })
    }
    let am
    if ((am = sub.match(/^apps\/([A-Za-z0-9_-]+)$/)) && m === 'DELETE') {
      const all = admin.apps
      if (!all[am[1]]) return send(res, 404, { error: 'no such app' })
      const n = all[am[1]].name
      delete all[am[1]]; admin.setApps(all)
      admin.audit(actor(req), 'app.remove', n, ip)
      return send(res, 200, { ok: true })
    }
    if (sub === 'users/shared-login' && m === 'POST') {
      const b = await readJson(req)
      const on = !!(b && (b.on === true || b.on === 'true'))
      if (!on && !admin.users().length) return send(res, 400, { error: 'create an account first, or nobody could sign in' })
      const changed = admin.patchSettings({ sharedLogin: on })
      for (const [k, v] of Object.entries(changed)) admin.audit(actor(req), 'settings.change', `${k}: ${JSON.stringify(v.from)} -> ${JSON.stringify(v.to)}`, ip)
      return send(res, 200, { ok: true, sharedLogin: S().sharedLogin })
    }
    // Accounts move between portals with their password hashes, so everyone keeps their password.
    if (sub === 'users/export' && m === 'GET') {
      admin.audit(actor(req), 'account.export', `${admin.users().length} accounts`, ip)
      return send(res, 200, { users: admin.exportUsers(), from: publicBase() || req.headers.host || '' })
    }
    if (sub === 'users/import' && m === 'POST') {
      const b = await readJson(req) || {}
      let u
      try { u = commsLib.parseUrl(b.url) } catch (e) { return send(res, 400, { error: e.message }) }
      if (u.protocol !== 'https:' && !/^(127\.|localhost$)/.test(u.hostname)) return send(res, 400, { error: 'the other portal\'s address must start with https://' })
      const from = u.origin
      const f = (path, opt = {}) => (cfg.fetchImpl || fetch)(from + path, { ...opt, signal: AbortSignal.timeout(10000) })
      let list
      try {
        const lr = await f('/portal/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: String(b.username || ''), password: String(b.password || '') }) })
        if (lr.status === 401) return send(res, 400, { error: 'the other portal refused that username and password' })
        if (lr.status === 429) return send(res, 400, { error: 'the other portal says too many attempts; wait a minute' })
        if (!lr.ok) return send(res, 502, { error: 'the other portal answered HTTP ' + lr.status })
        const cookie = lr.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
        const er = await f('/portal/api/owner/users/export', { headers: { Cookie: cookie } })
        const ej = await er.json().catch(() => ({}))
        if (er.status === 404) return send(res, 400, { error: 'the other portal is too old to export accounts; update it first (bash portal/deploy/install.sh there)' })
        if (er.status === 403) return send(res, 400, { error: 'that account cannot manage accounts on the other portal; use an admin account' })
        if (!er.ok || !Array.isArray(ej.users)) return send(res, 502, { error: ej.error || 'the other portal answered HTTP ' + er.status })
        list = ej.users
        f('/portal/api/logout', { method: 'POST', headers: { Cookie: cookie } }).catch(() => {})
      } catch (e) {
        return send(res, 502, { error: 'could not reach ' + from + ' (' + (e.name === 'TimeoutError' ? 'no answer' : e.cause?.code || e.message) + ')' })
      }
      const r = admin.importUsers(list)
      admin.audit(actor(req), 'account.import', `from ${from}: added ${r.added.join(', ') || 'nobody'}${r.skipped.length ? '; already here or unusable: ' + r.skipped.join(', ') : ''}`, ip)
      return send(res, 200, { ok: true, ...r, users: admin.users() })
    }
    if ((um = sub.match(/^users\/([^/]+)\/password$/)) && m === 'POST') {
      const name = decodeURIComponent(um[1])
      const u = admin.user(name)
      if (!u) return send(res, 404, { error: 'no such user' })
      const b = await readJson(req)
      const pw = String((b && b.password) || '')
      if (pw.length < MIN_PW) return send(res, 400, { error: `use at least ${MIN_PW} characters` })
      admin.setUser(u.username, auth.hashPassword(pw))
      admin.audit(actor(req), 'account.user.password', u.username, ip)
      const commsNote = admin.commsLink(u.username) ? await commsTry(() => commsSync(u.username, { password: pw })) : ''
      return send(res, 200, { ok: true, commsNote })
    }
    // Comms: connect, look, and change controls and permissions. The Comms admin password never reaches the browser.
    if (sub === 'comms' && m === 'GET') {
      const c = admin.comms
      return send(res, 200, { configured: !!commsConn(), url: c ? c.url : '', user: c ? c.user : '', fingerprint: c ? c.fingerprint : '', linked: admin.users().filter(u => u.commsLinked).length })
    }
    if (sub === 'comms/probe' && m === 'POST') return commsOf(res)(async () => {
      const b = await readJson(req)
      const r = await commsLib.probeCert(b && b.url)
      return send(res, 200, { https: r.https, fingerprint: r.fingerprint || '', subject: r.subject || '', validTo: r.validTo || '', trusted: !!r.trusted })
    })
    if (sub === 'comms/connect' && m === 'POST') return commsOf(res)(async () => {
      const b = await readJson(req) || {}
      const u = commsLib.parseUrl(b.url)
      const url = u.origin + u.pathname.replace(/\/$/, '')
      const user = String(b.user || '').trim(), password = String(b.password || '')
      if (!user || !password) return send(res, 400, { error: 'the Comms admin username and password are required' })
      let pem = '', fingerprint = ''
      if (u.protocol === 'https:') {
        const pr = await commsLib.probeCert(url)
        // A publicly trusted certificate needs no confirming (and is renewed too often to pin); a self-signed one is pinned.
        if (!pr.trusted && (!b.fingerprint || pr.fingerprint !== b.fingerprint)) return send(res, 409, { error: 'the certificate is not the one you confirmed; check it again' })
        if (!pr.trusted) { pem = pr.pem; fingerprint = pr.fingerprint }
      }
      await commsLib.createComms(() => null).test({ url, user, pass: password, fingerprint })
      admin.setComms({ url, user, pass: commsLib.seal(cfg.secret, password), pem, fingerprint })
      comms.forget()
      admin.audit('owner', 'comms.connect', url, ip)
      return send(res, 200, { ok: true })
    })
    if (sub === 'comms/disconnect' && m === 'POST') {
      admin.setComms(null); comms.forget(); admin.audit('owner', 'comms.disconnect', '', ip)
      return send(res, 200, { ok: true })
    }
    // Backup server: this machine's own Comms server becomes a read-only standby of the Comms server the portal manages
    // (it copies accounts, groups and channels, and takes over if that one goes down). The portal makes a dedicated
    // admin account for it on the main server, then hands the root helper (deploy/ctl.sh) the address, that account
    // and the pinned certificate; the helper writes them into /etc/arena-comms/env and restarts arena-comms.
    if (sub === 'comms/standby' && m === 'GET') {
      let local = null
      try {
        const r = await upFetch(cfg.localComms + '/health', { signal: AbortSignal.timeout(3000) })
        if (r.ok) local = await r.json()
      } catch { /* no Comms server on this machine */ }
      const c = admin.comms
      let pending = ''
      try { pending = await host.ctlPending() } catch { /* agent not answering */ }
      return send(res, 200, { local, primaryUrl: c ? c.url : '', self: c ? isSelf(c.url, req) : false, pending: pending.startsWith('comms-standby') ? pending : '' })
    }
    if (sub === 'comms/standby' && m === 'POST') return commsOf(res)(async () => {
      const b = await readJson(req) || {}
      const c = admin.comms
      if (!b.on) {
        await host.ctl('comms-standby-off')
        admin.audit('owner', 'comms.standby.off', '', ip)
        return send(res, 200, { ok: true })
      }
      if (isSelf(c.url, req)) return send(res, 400, { error: 'the portal is connected to this server\'s own Comms; connect it to the main Comms server first' })
      // Named after the media server whose Comms becomes the backup (this machine, or the agent's).
      let mediaHost = os.hostname()
      if (remote) { try { mediaHost = (await host.system([], [])).system.host || mediaHost } catch { /* keep */ } }
      const username = ('standby-' + mediaHost.toLowerCase().replace(/[^a-z0-9-]+/g, '-')).slice(0, 40).replace(/-+$/, '')
      const password = crypto.randomBytes(24).toString('hex')
      const st = await comms.call('GET', 'state')
      const had = (st.users || []).find(u => u.username === username)
      if (had) await comms.call('PUT', 'users/' + encodeURIComponent(had.id), { password, admin: true, disabled: false })
      else await comms.call('POST', 'users', { username, name: 'Standby ' + mediaHost.slice(0, 20), title: 'Backup server', password, admin: true })
      // A main server with a publicly trusted certificate is checked the normal way; only a self-signed one is pinned.
      let pem = c.pem || ''
      if (pem) { try { if ((await commsLib.probeCert(c.url)).trusted) pem = '' } catch { /* keep the pin */ } }
      await host.ctl('comms-standby', { 'standby.json': { url: c.url, user: username, password, pem } })
      admin.audit('owner', 'comms.standby.on', c.url + ' as ' + username, ip)
      return send(res, 200, { ok: true, user: username })
    })
    if (sub === 'comms/state' && m === 'GET') return commsOf(res)(async () => {
      const st = await comms.call('GET', 'state')
      const links = {}
      for (const pu of admin.users()) { const l = admin.commsLink(pu.username); if (l) links[l.id] = pu.username }
      return send(res, 200, { ...st, links })
    })
    let cm
    if ((cm = sub.match(/^comms\/kick\/([^/]+)$/)) && m === 'POST') return commsOf(res)(async () => {
      await comms.call('POST', 'kick/' + encodeURIComponent(decodeURIComponent(cm[1])))
      admin.audit('owner', 'comms.kick', decodeURIComponent(cm[1]), ip)
      return send(res, 200, { ok: true })
    })
    if (sub === 'comms/all-call' && m === 'POST') return commsOf(res)(async () => {
      const b = await readJson(req) || {}
      const message = String(b.message || '').trim().slice(0, 140)
      const r = await comms.call('POST', 'all-call', { from: 'Portal', message })
      admin.audit('owner', 'comms.all-call', message || '(call light only)', ip)
      return send(res, 200, r)
    })
    // A channel's gain trim (dB) is the one channel setting the portal changes; everything else about a channel stays on Comms.
    if ((cm = sub.match(/^comms\/channels\/([^/]+)$/)) && m === 'PUT') return commsOf(res)(async () => {
      const b = await readJson(req) || {}
      const id = decodeURIComponent(cm[1])
      const c = await comms.call('PUT', 'channels/' + encodeURIComponent(id), { ...(b.gainDb !== undefined ? { gainDb: b.gainDb } : {}), ...(b.talkGainDb !== undefined ? { talkGainDb: b.talkGainDb } : {}), ...(b.label !== undefined ? { label: String(b.label) } : {}) })
      if (b.label !== undefined) admin.audit('owner', 'comms.channel.label', id + ' shows as ' + (c.label || c.name), ip)
      else admin.audit('owner', 'comms.channel.gain', id + ' listen ' + (c.gainDb || 0) + ' dB, talk ' + (c.talkGainDb || 0) + ' dB', ip)
      return send(res, 200, c)
    })
    if (sub === 'comms/groups' && m === 'POST') return commsOf(res)(async () => {
      const b = await readJson(req) || {}
      const g = await comms.call('POST', 'groups', { name: b.name, selfJoin: b.selfJoin, newcomers: b.newcomers, grants: b.grants })
      admin.audit('owner', 'comms.group.create', g.name, ip)
      return send(res, 200, g)
    })
    if ((cm = sub.match(/^comms\/groups\/([^/]+)$/)) && (m === 'PUT' || m === 'DELETE')) return commsOf(res)(async () => {
      const id = encodeURIComponent(decodeURIComponent(cm[1]))
      if (m === 'DELETE') { await comms.call('DELETE', 'groups/' + id); admin.audit('owner', 'comms.group.delete', decodeURIComponent(cm[1]), ip); return send(res, 200, { ok: true }) }
      const b = await readJson(req) || {}
      const g = await comms.call('PUT', 'groups/' + id, { ...(b.name !== undefined ? { name: b.name } : {}), ...(b.selfJoin !== undefined ? { selfJoin: b.selfJoin } : {}), ...(b.newcomers !== undefined ? { newcomers: b.newcomers } : {}), ...(b.grants !== undefined ? { grants: b.grants } : {}) })
      admin.audit('owner', 'comms.group.update', g.name, ip)
      return send(res, 200, g)
    })
    // Who may do what for one Comms user. Only these fields: no password and no administrator flag from here.
    if ((cm = sub.match(/^comms\/users\/([^/]+)$/)) && m === 'PUT') return commsOf(res)(async () => {
      const b = await readJson(req) || {}
      const patch = {}
      for (const k of ['groups', 'overrides', 'disabled', 'title']) if (b[k] !== undefined) patch[k] = b[k]
      const u = await comms.call('PUT', 'users/' + encodeURIComponent(decodeURIComponent(cm[1])), patch)
      admin.audit('owner', 'comms.user.update', u.username + ' ' + Object.keys(patch).join(','), ip)
      return send(res, 200, u)
    })
    // Link a portal account to a Comms account (creating it if needed), or unlink (the Comms account is disabled).
    if ((um = sub.match(/^users\/([^/]+)\/comms$/)) && (m === 'POST' || m === 'DELETE')) return commsOf(res)(async () => {
      const name = decodeURIComponent(um[1])
      if (!admin.user(name)) return send(res, 404, { error: 'no such user' })
      if (m === 'DELETE') {
        await commsDisable(name); admin.setCommsLink(name, null)
        admin.audit('owner', 'comms.unlink', name, ip)
        return send(res, 200, { ok: true, users: admin.users() })
      }
      const b = await readJson(req) || {}
      const pw = String(b.password || '')
      if (pw && pw.length < MIN_PW) return send(res, 400, { error: `use at least ${MIN_PW} characters` })
      await commsSync(name, { password: pw || undefined, groups: b.groups })
      admin.audit('owner', 'comms.link', name, ip)
      return send(res, 200, { ok: true, users: admin.users() })
    })
    if (sub === 'signout-all' && m === 'POST') {
      admin.bumpEpoch(); admin.audit('owner', 'account.signout-all', '', ip)
      return send(res, 200, { ok: true, signedOut: true })
    }

    // ── Software updates for the Arena Link apps ──────────────────────────────────────────────────────────
    if (sub === 'updates' && m === 'GET') {
      const hosts = await hostsNow()
      let decs = []
      try { decs = (await dir('/v1/decoders')).decoders || [] } catch { /* none */ }
      const byPc = new Map()           // one row per PC, whichever of encoder or decoder it is running
      for (const h of hosts || []) byPc.set(h.host || h.name, { pc: h.host || h.name, name: h.name, roles: ['encoder'], version: h.version || null, updater: h.updater || null, ageMs: h.ageMs })
      for (const d of decs) {
        const k = d.host || d.name, cur = byPc.get(k)
        if (cur) { cur.roles.push('decoder'); cur.version = cur.version || d.version || null; cur.updater = cur.updater || d.updater || null }
        else byPc.set(k, { pc: k, name: d.name, roles: ['decoder'], version: d.version || null, updater: d.updater || null, ageMs: d.ageMs })
      }
      return send(res, 200, { apps: Object.keys(updates.apps).filter(a => updates.apps[a].selfUpdates).map(a => updates.state(a)), fleet: [...byPc.values()].sort((a, b) => a.pc.localeCompare(b.pc)) })
    }
    if (sub === 'updates/upload' && m === 'POST') {
      const q = new URL(req.url, 'http://x').searchParams
      const parsed = updates.parseName(q.get('name'))
      if (!parsed) return send(res, 400, { error: 'the file must be named like Arena-Link-Setup-0.2.0.exe (the name carries the version)' })
      if (Number(req.headers['content-length']) > UPDATE_MAX) return send(res, 413, { error: 'the file is larger than 500 MB' })
      let got
      try { got = await updates.receive(parsed.app, parsed.file, req) } catch (e) { return send(res, 400, { error: e.message }) }
      const st = updates.publish(parsed.app, { version: parsed.version, file: parsed.file, sha256: got.sha256, size: got.size, notes: q.get('notes') })
      admin.audit('owner', 'updates.upload', `${parsed.file} (${Math.round(got.size / 1048576)} MB), held back until released`, ip)
      const syncErr = await syncUpdates(parsed.app)
      return send(res, 200, syncErr ? { ...st, warning: syncErr } : st)
    }
    let up
    if ((up = sub.match(/^updates\/([a-z]+)\/(rollout|rollback)$/)) && m === 'POST' && updates.apps[up[1]]) {
      const b = await readJson(req) || {}
      try {
        if (up[2] === 'rollout') {
          const st = updates.setRollout(up[1], b.mode, b.hosts)
          admin.audit('owner', 'updates.rollout', `${up[1]} ${st.latest.version}: ${b.mode}${b.mode === 'only' ? ' ' + st.latest.allow.join(', ') : ''}`, ip)
          const syncErr = await syncUpdates(up[1])
          return send(res, 200, syncErr ? { ...st, warning: syncErr } : st)
        }
        const st = updates.rollback(up[1], String(b.version || ''))
        admin.audit('owner', 'updates.rollback', `${up[1]} back to ${st.latest.version}, held back until released`, ip)
        const syncErr = await syncUpdates(up[1])
        return send(res, 200, syncErr ? { ...st, warning: syncErr } : st)
      } catch (e) { return send(res, 400, { error: e.message }) }
    }
    if ((up = sub.match(/^updates\/([a-z]+)\/(\d+\.\d+\.\d+)$/)) && m === 'DELETE' && updates.apps[up[1]]) {
      try { updates.remove(up[1], up[2]) } catch (e) { return send(res, 400, { error: e.message }) }
      admin.audit('owner', 'updates.delete', `${up[1]} ${up[2]}`, ip)
      await syncUpdates(up[1])
      return send(res, 200, updates.state(up[1]))
    }
    if (sub === 'encoders' && m === 'GET') {
      const hosts = await hostsNow()
      if (!hosts) return send(res, 502, { error: 'the directory is not reachable' })
      return send(res, 200, { hosts, schedules: schedules.list().map(withNext), tz: S().scheduleTz, now: Date.now() })
    }
    if (sub === 'encoders/command' && m === 'POST') {
      const b = await readJson(req) || {}
      if (!['start', 'stop', 'restart', 'bitrate'].includes(b.action)) return send(res, 400, { error: 'action must be start, stop, restart or bitrate' })
      const hosts = await hostsNow()
      const h = hosts && hosts.find(x => x.id === b.host)
      const st = h && h.streams.find(x => x.sid === b.stream)
      if (!h) return send(res, 404, { error: 'that encoder PC is not connected' })
      if (!st) return send(res, 404, { error: 'no such stream on that PC' })
      try {
        const r = await sendCommand(b.host, b.stream, b.action, b.action === 'bitrate' ? Number(b.value) : undefined)
        if (b.action === 'stop' && st.name) monitor.expectOff(st.name)
        const what = `${b.action}${b.action === 'bitrate' ? ' ' + Number(b.value) : ''} ${st.name || b.stream} on ${h.name}`
        awaiting.set(r.seq, { what, at: Date.now(), key: 'manual:' + r.seq, manual: true })
        admin.audit('owner', 'encoder.' + b.action, what, ip)
        return send(res, 200, { ok: true, seq: r.seq })
      } catch (e) { return send(res, 400, { error: e.message }) }
    }
    if (sub === 'schedules' && m === 'POST') {
      const b = await readJson(req) || {}
      let e
      try { e = sched.clean(b, S().scheduleTz) } catch (err) { return send(res, 400, { error: err.message }) }
      const saved = schedules.add(e)
      admin.audit('owner', 'schedule.create', saved.label, ip)
      return send(res, 200, { schedule: withNext(saved) })
    }
    let sc
    if ((sc = sub.match(/^schedules\/(\d+)$/)) && (m === 'PUT' || m === 'DELETE')) {
      const id = Number(sc[1])
      if (!schedules.get(id)) return send(res, 404, { error: 'no such schedule' })
      if (m === 'DELETE') { const old = schedules.get(id); schedules.remove(id); admin.audit('owner', 'schedule.delete', old.label, ip); return send(res, 200, { ok: true }) }
      const b = await readJson(req) || {}
      let e
      try { e = sched.clean({ ...schedules.get(id), ...b }, S().scheduleTz) } catch (err) { return send(res, 400, { error: err.message }) }
      const saved = schedules.update(id, e)
      admin.audit('owner', 'schedule.update', saved.label + (b.enabled === false ? ' (turned off)' : ''), ip)
      return send(res, 200, { schedule: withNext(saved) })
    }
    if (sub === 'monitor' && m === 'GET') return send(res, 200, { ...monitor.state(), webhookSet: !!S().alertWebhook, alertsEnabled: S().alertsEnabled })
    if (sub === 'monitor/test' && m === 'POST') {
      if (!S().alertWebhook) return send(res, 400, { error: 'enter a webhook address and save it first' })
      try { await postWebhook('open', { key: 'test', severity: 'warning', title: 'Test alert from Arena Portal', detail: 'If you can read this, alerts reach you.', openedAt: Date.now() }) } catch (e) { return send(res, 502, { error: 'the webhook did not accept it: ' + e.message }) }
      admin.audit('owner', 'monitor.test', '', ip)
      return send(res, 200, { ok: true })
    }
    if (sub === 'health' && m === 'GET') return send(res, 200, await health())
    // The media server: this machine, or one paired through its Arena agent with the code its installer printed.
    if (sub === 'mediaserver' && m === 'GET') {
      let host = ''
      if (remote) { try { host = (await remote.system([], [])).system.host } catch { /* not answering */ } }
      return send(res, 200, { mode: remote ? 'agent' : 'local', url: cfg.agentUrl || '', host, fromEnv: agentFromEnv })
    }
    if (sub === 'mediaserver/pair' && m === 'POST') {
      if (agentFromEnv) return send(res, 409, { error: 'the media server is set in the portal\'s env file; change it there' })
      const b = await readJson(req) || {}
      let u
      try { u = commsLib.parseUrl(b.url) } catch (e) { return send(res, 400, { error: e.message }) }
      if (u.protocol !== 'https:' && !/^(127\.|localhost$)/.test(u.hostname)) return send(res, 400, { error: 'the media server address must start with https://' })
      const url = u.origin
      let got
      try {
        const r = await fetch(url + '/agent/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: String(b.code || '') }), signal: AbortSignal.timeout(10000) })
        got = await r.json().catch(() => ({}))
        if (!r.ok) return send(res, r.status === 403 || r.status === 410 ? 400 : 502, { error: got.error || 'the media server answered HTTP ' + r.status })
        // Prove the key works before keeping it.
        await createRemoteHost({ url, key: got.key, fetchImpl: cfg.fetchImpl }).system([], [])
      } catch (e) {
        const why = e.name === 'TimeoutError' ? 'no answer' : e.cause?.code || e.cause?.errors?.[0]?.code || e.message
        return send(res, 502, { error: 'could not reach the agent at ' + url + ' (' + why + '). Is the agent installed there (bash agent/deploy/install.sh) and its address right?' })
      }
      const seal = v => (v ? commsLib.seal(cfg.secret, v) : '')
      admin.setAgent({ url, key: seal(got.key), linkKey: seal(got.linkKey), recToken: seal(got.recToken), pairedAt: Date.now() })
      admin.audit('owner', 'mediaserver.pair', url, ip)
      send(res, 200, { ok: true, restarting: true })
      return cfg.restart?.()
    }
    if (sub === 'mediaserver/unpair' && m === 'POST') {
      if (agentFromEnv) return send(res, 409, { error: 'the media server is set in the portal\'s env file; change it there' })
      admin.setAgent(null)
      admin.audit('owner', 'mediaserver.unpair', cfg.agentUrl || '', ip)
      send(res, 200, { ok: true, restarting: true })
      return cfg.restart?.()
    }
    let sm
    if ((sm = sub.match(/^services\/([a-z0-9-]+)\/restart$/)) && m === 'POST') {
      const svc = SERVICES.find(s => s[0] === sm[1])
      if (!svc) return send(res, 404, { error: 'unknown service' })
      try { await host.ctl(svc[0]) } catch (e) { return send(res, 500, { error: 'could not leave the restart request: ' + e.message }) }
      admin.audit('owner', 'service.restart', svc[0], ip)
      return send(res, 200, { ok: true, requested: svc[0] })
    }

    // Capacity test: the runner (captest.js) is started by the root helper as its own service; the portal only
    // leaves the request and reads what the runner writes.
    if (sub === 'captest' && m === 'GET') { try { return send(res, 200, await captestState()) } catch (e) { return send(res, 502, { error: e.message }) } }
    if (sub === 'captest/start' && m === 'POST') {
      const b = await readJson(req)
      if (!b || b.ack !== true) return send(res, 400, { error: 'tick the box to confirm this loads the live server' })
      if ((await captestState()).running) return send(res, 409, { error: 'a capacity test is already running' })
      const live = (await encoders()).filter(e => !/^CT-/.test(e.name))
      if (live.length && b.allowLive !== true) return send(res, 409, { error: `live streams are on air (${live.map(e => e.name).join(', ')}). Stop them, or allow the test to run alongside them.`, live: live.map(e => e.name) })
      const cfgOut = captest.defaults(b)
      try { await host.ctl('captest-start', { 'captest.json': cfgOut }) } catch (e) { return send(res, 500, { error: 'could not leave the request: ' + e.message }) }
      admin.audit('owner', 'captest.start', JSON.stringify({ streams: cfgOut.streamsMax, step: cfgOut.step, live: live.length }), ip)
      return send(res, 200, { ok: true, config: cfgOut })
    }
    if (sub === 'captest/stop' && m === 'POST') {
      try { await host.ctl('captest-stop') } catch (e) { return send(res, 500, { error: e.message }) }
      admin.audit('owner', 'captest.stop', '', ip)
      return send(res, 200, { ok: true })
    }

    if (sub === 'activity' && m === 'GET') {
      const u = new URL(req.url, 'http://x')
      return send(res, 200, { entries: admin.auditList({ limit: Math.min(1000, Number(u.searchParams.get('limit')) || 200), action: u.searchParams.get('action') || '' }) })
    }
    if (sub === 'links' && m === 'GET') {
      return send(res, 200, { links: store.links().sort((a, b) => b.createdAt - a.createdAt).map(l => {
        const v = store.views(l.id)
        return { ...publicLink(l), lastView: v.length ? v[v.length - 1].at : 0, uniqueViewers: new Set(v.map(x => x.ip)).size, recent: v.slice(-10).reverse() }
      }) })
    }
    send(res, 404, { error: 'not found' })
  }

  // Browser playback of one encoder: make sure mediamtx pulls it from the relay, pass the browser's
  // WHEP offer through, and hand back the answer. `locate(sid)` records the view and builds the
  // Location the browser will use to close the session.
  async function whepStart(req, res, e, locate) {
    let name
    try { name = await ensurePath(e.relay.name) } catch { return send(res, 502, { error: 'media server unavailable' }) }
    const offer = (await readBody(req, 65536)).toString()
    let r
    try {
      r = await upFetch(`${cfg.mediamtxWebrtc}/${name}/whep`, { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: offer, signal: AbortSignal.timeout(15000) })
    } catch { return send(res, 502, { error: 'media server unavailable' }) }
    const text = await r.text()
    if (r.status !== 201) return send(res, r.status === 404 ? 404 : 502, { error: 'stream is not ready yet' })
    const sid = (r.headers.get('location') || '').split('/').pop()
    res.writeHead(201, { 'Content-Type': 'application/sdp', Location: locate(sid), 'Cache-Control': 'no-store' })
    return res.end(text)
  }

  // Admin previews: a few at a time, because each one sends the full stream to the browser.
  const previews = new Map()   // session id -> started
  const livePreviews = () => { const now = Date.now(); for (const [k, t] of previews) if (now - t > 15 * 60000) previews.delete(k); return previews.size }

  async function viewer(req, res, id, rest, m) {
    const l = store.link(id)
    const st = l ? linkState(l) : 'missing'
    if (st !== 'active') {
      const msg = st === 'expired' ? 'This link has expired.' : 'This link is no longer available.'
      return send(res, 410, readPublic('closed.html').replace('{{MESSAGE}}', msg))
    }
    if (rest === '' && m === 'GET') {
      if (!viewerAuthorized(req, l)) return send(res, 200, readPublic('password.html').replace(/{{ID}}/g, id).replace('{{LABEL}}', esc(l.label || l.stream)))
      return send(res, 200, readPublic('viewer.html').replace(/{{ID}}/g, id).replace('{{TITLE}}', esc(l.label || l.stream)).replace('{{ICE}}', esc(JSON.stringify(ICE_SERVERS))))
    }
    if (rest === '/auth' && m === 'POST') {
      if (!pwOk(clientIp(req) + id)) return send(res, 429, { error: 'too many attempts, wait a minute' })
      const b = await readJson(req)
      if (!b || !l.pwHash || !auth.checkPassword(b.password || '', l.pwHash)) return send(res, 401, { error: 'wrong password' })
      return send(res, 200, { ok: true }, { 'Set-Cookie': auth.cookie('pw_' + id, auth.sign('pw:' + id, cfg.secret), { maxAgeSec: 86400, secure: secure(req) }) })
    }
    if (!viewerAuthorized(req, l)) return send(res, 401, { error: 'password required' })

    if (rest === '/state' && m === 'GET') {
      const e = await findEncoder(l.stream)
      return send(res, 200, { state: e ? (browserOk(e) ? 'live' : 'unsupported') : 'offline', title: l.label || l.stream })
    }
    if (rest === '/whep' && m === 'POST') {
      const e = await findEncoder(l.stream)
      if (!e) return send(res, 404, { error: 'stream is offline' })
      if (!browserOk(e)) return send(res, 415, { error: 'this stream is H.265, which browsers cannot play' })
      return whepStart(req, res, e, sid => {
        store.addView({ id, at: Date.now(), ip: clientIp(req), ua: String(req.headers['user-agent'] || '').slice(0, 160) })
        admin.audit('viewer', 'link.view', `${id} ${l.stream}`, clientIp(req))
        return `/w/${id}/whep/${encodeURIComponent(sid)}`
      })
    }
    let mm
    if ((mm = rest.match(/^\/whep\/([^/]+)$/)) && (m === 'PATCH' || m === 'DELETE')) {
      const e = await findEncoder(l.stream)
      if (!e) return send(res, 404, { error: 'stream is offline' })
      const name = pathName(e.relay.name)
      const body = m === 'PATCH' ? (await readBody(req, 65536)) : undefined
      try {
        const r = await upFetch(`${cfg.mediamtxWebrtc}/${name}/whep/${mm[1]}`, { method: m, headers: m === 'PATCH' ? { 'Content-Type': req.headers['content-type'] || 'application/trickle-ice-sdpfrag' } : {}, body, signal: AbortSignal.timeout(5000) })
        res.writeHead(r.status === 204 || r.status === 200 ? 204 : r.status); return res.end()
      } catch { return send(res, 502, { error: 'media server unavailable' }) }
    }
    send(res, 404, { error: 'not found' })
  }

  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

  const server = http.createServer((req, res) => {
    handle(req, res).catch(err => {
      console.error('error', req.method, req.url, err && err.message)
      if (!res.headersSent) send(res, 500, { error: 'server error' })
      else res.end()
    })
  })
  server.on('close', () => { host.stop(); admin.flush(); clearInterval(monitorTimer); clearInterval(scheduleTimer); monitor.flush() })
  return { server, store, pathName, thumbs, admin, monitor, schedules, scheduleTick }
}

module.exports = { createPortal, loadConfig }

if (require.main === module) {
  const cfg = loadConfig()
  // After pairing with a media server (or unpairing), exit so systemd starts the portal again with the new addresses.
  cfg.restart = () => setTimeout(() => process.exit(0), 300)
  const { server, store } = createPortal(cfg)
  server.listen(cfg.port, '127.0.0.1', () => console.log(`arena portal on 127.0.0.1:${cfg.port}`))
  const bye = () => { store.flush(); process.exit(0) }
  process.on('SIGTERM', bye); process.on('SIGINT', bye)
}
