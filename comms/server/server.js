// Arena Comms server.
//
// Audio never passes through this process: it is a signaling + presence +
// routing-state server. Who may talk/listen where comes from the directory
// (users -> groups -> per-channel grants, see directory.js), is enforced here
// on every state change, and is re-applied live when an admin edits it.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { pipeline, Readable } from 'node:stream'
import { WebSocketServer } from 'ws'
import { createLiveKit } from './sfu.js'
import { Directory, DirectoryError, seedFromConfig } from './directory.js'
import { AuthError, createAuth } from './auth.js'
import { createAdmin } from './admin.js'
import { createEventLog } from './eventlog.js'
import { createAlerter } from './alerts.js'
import { createArenaWatcher } from './arena.js'
import { createPlayers } from './player.js'
import { createStandby } from './standby.js'
import { createPortal } from './portal.js'

const here = path.dirname(fileURLToPath(import.meta.url))

const DEFAULT_CONFIG = JSON.parse(
  fs.readFileSync(path.join(here, 'comms.config.example.json'), 'utf8'),
)

export function loadConfig(file = process.env.COMMS_CONFIG || path.join(here, 'comms.config.json')) {
  let cfg = { ...DEFAULT_CONFIG }
  try {
    cfg = { ...cfg, ...JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`bad config ${file}: ${e.message}`)
  }
  if (process.env.COMMS_PORT) cfg.port = Number(process.env.COMMS_PORT)
  if (process.env.COMMS_PIN !== undefined) cfg.pin = process.env.COMMS_PIN
  if (process.env.COMMS_ICE) cfg.iceServers = JSON.parse(process.env.COMMS_ICE)
  if (process.env.COMMS_AUTH) cfg.auth = { mode: process.env.COMMS_AUTH }
  // Sign in with Arena Portal accounts too: set by deploy/use-portal.sh after pairing with the Portal.
  if (process.env.COMMS_PORTAL_KEY) cfg.portal = { url: process.env.COMMS_PORTAL_URL, key: process.env.COMMS_PORTAL_KEY }
  // Run as a standby of another server: COMMS_STANDBY_URL=https://host/comms COMMS_STANDBY_USER=… COMMS_STANDBY_PASSWORD=… [COMMS_STANDBY_CA=/path/server.crt]
  if (process.env.COMMS_STANDBY_URL) cfg.standby = { ...cfg.standby, primaryUrl: process.env.COMMS_STANDBY_URL, username: process.env.COMMS_STANDBY_USER, password: process.env.COMMS_STANDBY_PASSWORD, ...(process.env.COMMS_STANDBY_CA ? { ca: process.env.COMMS_STANDBY_CA } : {}) }
  // The directory file holds users/groups/channels once created; config channels/roles only seed it.
  cfg.dataFile = process.env.COMMS_DATA ?? cfg.dataFile ?? path.join(here, 'data', 'directory.json')
  return cfg
}

const MAX_NAME = 32
const MAX_PEERS = 400 // connections at once; cfg.maxPeers overrides (35 gateways and their crews is well under this)

function safeEqual(a, b) {
  const ba = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

export function createServer(
  cfg = loadConfig(),
  deps = {},
) {
  const { sfu = cfg.media?.mode === 'sfu' ? createLiveKit(cfg.media.livekit) : null, arenaFetch, playerDeps = {} } = deps
  const authMode = cfg.auth?.mode === 'open' ? 'open' : 'accounts'
  const dir = Directory.load(cfg.dataFile ?? null, () => seedFromConfig(cfg))
  const bootstrap = dir.ensureAdmin(process.env.COMMS_ADMIN_PASSWORD)
  const elog = createEventLog(cfg.dataFile ? path.join(path.dirname(cfg.dataFile), 'events.jsonl') : null)
  const alerter = createAlerter(cfg.dataFile ? path.join(path.dirname(cfg.dataFile), 'alerts.json') : null, cfg.fetchImpl)
  const goneGateways = new Set() // gateways we have already announced as offline
  elog.onEvent = e => {
    if (e.k === 'loss') void alerter.notify(`${e.name} has packet loss (${e.detail})`, `loss:${e.name}`, 5 * 60_000)
    if (e.k === 'join' && e.detail === 'gateway' && goneGateways.delete(e.name)) void alerter.notify(`gateway ${e.name} is back online`)
  }
  // Session tokens are signed with a secret kept next to the directory so they survive restarts.
  const sessionSecret = (() => {
    const file = cfg.dataFile ? path.join(path.dirname(cfg.dataFile), 'session.key') : null
    try { if (file && fs.existsSync(file)) return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64url') } catch { /* make a new one */ }
    const secret = randomBytes(32)
    try {
      if (file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, secret.toString('base64url'), { mode: 0o600 }) }
    } catch { /* sessions then last until the next restart */ }
    return secret
  })()
  const auth = createAuth(dir, { secret: sessionSecret, portal: deps.portal !== undefined ? deps.portal : createPortal(cfg.portal) })
  // Standby: mirror a primary server's directory (see standby.js). Its session secret is kept next to ours.
  const secretFile = cfg.dataFile ? path.join(path.dirname(cfg.dataFile), 'session.key') : null
  const standby = createStandby({
    cfg, dir,
    setSecret: b => { auth.setSecret(b); try { if (secretFile) fs.writeFileSync(secretFile, b.toString('base64url'), { mode: 0o600 }) } catch { /* in memory until restart */ } },
  })

  /** @type {Map<string, any>} connected peers by connection id */
  const peers = new Map()

  // Music channels are separate SFU tracks, so the mesh cannot carry them: hide them there.
  // The groups that may use a channel at all (talk, listen or music), shown in small text under its name on the key.
  const groupNamesFor = id => dir.groups.filter(g => { const x = g.grants?.[id]; return x && (x.talk || x.listen || x.music) }).map(g => g.name)
  const visibleChannels = (perms, gateway = false) => dir.channels
    .filter(c => perms[c.id] && (sfu || !c.music))
    // The stream URL stays on the server (it may carry credentials); clients only learn that one exists.
    // The Comms apps show the channel's app name (its label) where the admin set one; the admin's name rides along as
    // adminName. The gateway keeps the full channel name, which is what the broadcast comms side knows it by.
    .map(({ source, label, ...c }) => ({
      ...c, ...(label && !gateway ? { name: label, adminName: c.name } : {}), groups: groupNamesFor(c.id), ...(source ? { stream: true } : {}), canTalk: perms[c.id].talk, canListen: perms[c.id].listen,
      canMusic: !!sfu && mayStartMusic(perms, c.id),
    }))
  // Stage-announce channels cannot be switched off by the people allowed to hear them.
  const mustListen = p => dir.channels.filter(c => c.announce && p.perms[c.id]?.listen).map(c => c.id)
  const publicInfo = p => ({ id: p.id, name: p.user.name, role: p.title, talk: p.talk, listen: p.listen, ...(p.user.gateway ? { gateway: true } : {}) })
  const titleOf = u => u.title || dir.group(u.groups?.[0])?.name || ''
  const send = (p, msg) => { if (p.ws.readyState === 1) p.ws.send(JSON.stringify(msg)) }
  const broadcast = (msg, exceptId) => {
    for (const p of peers.values()) if (p.id !== exceptId) send(p, msg)
  }
  const kick = (id, code = 'kicked', message = 'You were removed by an administrator') => {
    const p = peers.get(id)
    if (!p) return false
    send(p, { type: 'error', code, message })
    p.ws.close(4000, code)
    return true
  }

  // ── Arena stream awareness ─────────────────────────────────────────────────
  // Feed health from the stream server, announced on the channel each stream belongs to.
  const arena = cfg.arena?.apiUrl && cfg.arena.streams?.length
    ? createArenaWatcher({
        apiUrl: cfg.arena.apiUrl, streams: cfg.arena.streams, pollMs: cfg.arena.pollMs, confirmPolls: cfg.arena.confirmPolls,
        stallPolls: cfg.arena.stallPolls, fetchImpl: arenaFetch ?? fetch,
        onChange: (streams, events) => {
          broadcast({ type: 'streams', streams })
          for (const ev of events) {
            const level = ev.kind === 'restored' || ev.kind === 'monitor-online' ? 'ok' : 'warn'
            for (const p of peers.values()) {
              if (ev.channel && !(p.perms[ev.channel]?.listen && p.listen.includes(ev.channel))) continue
              send(p, { type: 'alert', level, kind: ev.kind, stream: ev.stream ?? null, channel: ev.channel, text: ev.text })
            }
          }
        },
      })
    : null

  // ── Music feed ─────────────────────────────────────────────────────────────
  // A music channel is a channel an operator (usually the A1) plays stereo music into, as its own track named
  // `music:<channel>`. Group grants decide who may send (talk) and who may hear (listen); listeners only ever
  // receive it while a permitted sender has it switched on. SFU only: the mesh has no separate per-purpose tracks.
  // A music-only channel never carries talk; a party-line channel with `withMusic` carries both.
  const isMusic = id => !!sfu && !!dir.channel(id)?.music
  const hasMusic = id => !!sfu && !!(dir.channel(id)?.music || dir.channel(id)?.withMusic)
  // Starting music has its own permission, so a channel nobody may talk on (Program) can still have an A1 who plays
  // music there. On a music-only channel, Talk keeps meaning "may send" for existing setups.
  function mayStartMusic(perms, id) {
    const c = dir.channel(id)
    const p = perms[id]
    return !!p && !!(c?.music ? (p.music || p.talk) : c?.withMusic && p.music)
  }
  // ── Server player ──────────────────────────────────────────────────────────
  // Plays a channel's saved stream URL on the server (started from the admin's channel settings) and publishes it as that
  // channel's music track, so listeners get it with nobody's computer involved. Clients see it as the sender "SERVER PLAYER".
  const PLAYER_NAME = 'SERVER PLAYER'
  const announcedPlayers = new Set()
  const onPlayerChange = (ch, st) => {
    const on = st.state === 'playing'
    if (on !== announcedPlayers.has(ch)) {
      if (on) announcedPlayers.add(ch); else announcedPlayers.delete(ch)
      for (const L of peers.values()) if (L.perms[ch]?.listen) send(L, { type: 'music', channel: ch, id: `player:${ch}`, name: PLAYER_NAME, on })
    }
    void reconcileAll()
  }
  const players = sfu ? createPlayers({ livekit: sfu, onChange: onPlayerChange, ...playerDeps }) : null
  /** Stop a player whose channel was deleted, stopped carrying music, or got a different stream URL. */
  function syncPlayers() {
    for (const ch of players?.channels() ?? []) {
      const c = dir.channel(ch)
      if (!c || !(c.music || c.withMusic) || c.source !== players.urlOf(ch)) void players.stop(ch)
    }
  }

  /** Who is sending music on the channels this peer may hear. */
  const musicSendersFor = L => [
    ...[...peers.values()].flatMap(p =>
      [...p.musicOn].filter(ch => L.perms[ch]?.listen).map(ch => ({ channel: ch, id: p.id, name: p.user.name }))),
    ...(players?.playing() ?? []).filter(x => L.perms[x.channel]?.listen).map(x => ({ channel: x.channel, id: `player:${x.channel}`, name: PLAYER_NAME })),
  ]
  const announceMusic = (P, channel, on) => {
    for (const L of peers.values()) if (L.perms[channel]?.listen) send(L, { type: 'music', channel, id: P.id, name: P.user.name, on })
  }

  // ── SFU subscription routing ───────────────────────────────────────────────
  // A listener may receive a publisher's `ch:<id>` track iff the publisher may
  // talk there, the listener may listen there and has it switched on, and the
  // publisher's `direct` track only while a direct call targets that listener.
  const wantedSids = L => {
    const want = new Set()
    for (const P of peers.values()) {
      if (P === L) continue
      for (const [name, sid] of P.tracks) {
        if (name === 'direct') {
          if (P.talk.includes(`u:${L.id}`)) want.add(sid)
        } else if (name.startsWith('music:')) {
          const ch = name.slice(6)
          if (P.musicOn.has(ch) && mayStartMusic(P.perms, ch) && L.perms[ch]?.listen && L.listen.includes(ch)) want.add(sid)
        } else if (name.startsWith('ch:')) {
          const ch = name.slice(3)
          if (P.perms[ch]?.talk && L.perms[ch]?.listen && L.listen.includes(ch)) want.add(sid)
        }
      }
    }
    // The server player is a sender too: listeners of its channel receive it while it is on air.
    for (const x of players?.playing() ?? []) if (L.perms[x.channel]?.listen && L.listen.includes(x.channel)) want.add(x.sid)
    return want
  }

  const reconcile = L => {
    if (!sfu) return Promise.resolve()
    L.recon = (L.recon ?? Promise.resolve()).then(async () => {
      if (peers.get(L.id) !== L) return
      const want = wantedSids(L)
      const live = new Set([...peers.values()].flatMap(p => [...p.tracks.values()]).concat((players?.playing() ?? []).map(x => x.sid)))
      const add = [...want].filter(x => !L.subs.has(x))
      // Tracks of departed peers are already gone from LiveKit; don't try to unsubscribe them.
      const drop = [...L.subs].filter(x => !want.has(x) && live.has(x))
      try {
        if (add.length) await sfu.updateSubscriptions(L.id, add, true)
        if (drop.length) await sfu.updateSubscriptions(L.id, drop, false)
        L.subs = want
      } catch (e) {
        console.warn(`[arena-comms] subscription update for ${L.user.name} failed: ${e.message}`)
      }
    })
    return L.recon
  }
  const reconcileAll = () => Promise.all([...peers.values()].map(reconcile))

  const refreshTracks = async P => {
    try {
      P.tracks = new Map((await sfu.listTracks(P.id)).map(t => [t.name, t.sid]))
      if (P.user.gateway && P.user.gwKey) dir.noteGatewayChannels(P.user.gwKey, [...P.tracks.keys()].filter(n => n.startsWith('ch:') || n.startsWith('music:')).map(n => n.slice(n.indexOf(':') + 1)))
      // P announces its tracks only once it is connected to the SFU. Whatever was subscribed for it before that
      // point never took effect (it was not in the room yet), so forget it and subscribe from scratch.
      P.subs = new Set()
      await reconcileAll()
    } catch (e) {
      console.warn(`[arena-comms] track refresh for ${P.user.name} failed: ${e.message}`)
    }
  }

  // Self-heal: retry anything a transient LiveKit error left unsynced.
  // Every third tick it also forgets what it believes is subscribed and sends each listener the whole wanted set again
  // (idempotent), so a subscription LiveKit lost without telling us is repaired within seconds instead of staying silent.
  let healTick = 0
  const healTimer = sfu
    ? setInterval(() => {
        if (++healTick % 3 === 0) for (const p of peers.values()) p.subs = new Set()
        void reconcileAll()
      }, cfg.sfuHealMs ?? 5_000)
    : null

  // ── live directory changes ─────────────────────────────────────────────────
  // After any admin edit: drop disabled/removed users, and push each affected
  // client its new channel list; clamp talk/listen to what is still allowed.
  // The gateway app filters its routing grid by group: which channels each group can talk or listen on.
  const groupsInfo = () => dir.groups.map(g => ({ id: g.id, name: g.name, channels: Object.entries(g.grants ?? {}).filter(([ch, gr]) => dir.channel(ch) && (gr.talk || gr.listen || gr.music)).map(([ch]) => ch) }))

  function refreshAll() {
    for (const p of [...peers.values()]) {
      const user = p.user.ephemeral ? p.user : dir.user(p.user.id)
      const gone = !user || user.disabled || (user.ephemeral && !user.groups.every(g => dir.group(g)))
      if (gone) { kick(p.id, 'account-disabled', 'Your account was disabled or removed'); continue }
      const prevIds = new Set(Object.keys(p.perms))
      const nameChanged = user.name !== p.user.name || titleOf(user) !== p.title
      p.user = user
      p.title = titleOf(user)
      p.perms = dir.effective(user)
      const chans = visibleChannels(p.perms, !!p.user.gateway)
      const json = JSON.stringify(chans)
      if (json !== p.chansJson) {
        p.chansJson = json
        // Newly visible, listenable channels start switched on, like at join.
        const added = chans.filter(c => !prevIds.has(c.id) && c.canListen).map(c => c.id)
        p.listen = [...new Set([...p.listen, ...added, ...mustListen(p)])].filter(id => p.perms[id]?.listen)
        p.talk = p.talk.filter(t => (t.startsWith('u:') ? peers.has(t.slice(2)) : p.perms[t]?.talk))
        // Lost the right to send on a music channel (or it stopped being one): switch it off for everyone.
        for (const ch of [...p.musicOn]) {
          if (!hasMusic(ch) || !mayStartMusic(p.perms, ch)) { p.musicOn.delete(ch); announceMusic(p, ch, false) }
        }
        send(p, { type: 'directory', channels: chans, listen: p.listen, musicSenders: musicSendersFor(p) })
        broadcast({ type: 'peer-state', id: p.id, talk: p.talk, listen: p.listen }, p.id)
      }
      if (p.user.gateway) {
        const gj = JSON.stringify(groupsInfo())
        if (gj !== p.groupsJson) { p.groupsJson = gj; send(p, { type: 'groups', groups: JSON.parse(gj) }) }
      }
      if (nameChanged) broadcast({ type: 'peer-update', id: p.id, name: user.name, role: p.title })
    }
    syncPlayers()
    void reconcileAll()
  }
  dir.onChange(refreshAll)

  // An all-call from the admin side (the Portal): everyone's call light, and an optional message shown and read out.
  let lastAllCall = 0
  const allCall = (from, message) => {
    const now = Date.now()
    if (now - lastAllCall < 1500) throw new DirectoryError('Wait a moment before calling everyone again', 429)
    lastAllCall = now
    let sent = 0
    for (const p of peers.values()) {
      if (p.user.gateway && !p.wantsCalls) continue    // a gateway only hears it if it drives hardware call lights
      send(p, { type: 'call', from: `admin:${from}`, fromName: from, channel: '*' })
      if (message && !p.user.gateway) send(p, { type: 'alert', level: 'warn', kind: 'all-call', stream: null, channel: null, text: `${from}: ${message}` })
      sent++
    }
    return { sent }
  }

  const admin = createAdmin({
    allCall,
    dir, auth, kick, players, history: () => ({ events: elog.recent(300), history: elog.history(24) }), alerter,
    readOnly: () => !!standby, standby: () => standby?.status() ?? null,
    gateways: () => dir.gateways.map(g => ({ ...g, online: [...peers.values()].some(p => p.user.gwKey === g.id) })),
    online: () => [...peers.values()].map(p => ({
      id: p.id, userId: p.user.ephemeral ? null : p.user.id, name: p.user.name, title: p.title, ephemeral: !!p.user.ephemeral,
      ...(p.user.gateway ? { gateway: true, gwKey: p.user.gwKey || null, // A gateway publishes one track per channel it actually bridges (a port is routed to it), so those tracks say which
      // channels it carries. Its listen list is not used: a gateway listens to every channel it may, bridged or not.
      channels: [...new Set([...p.tracks.keys()].filter(n => n.startsWith('ch:') || n.startsWith('music:')).map(n => n.slice(n.indexOf(':') + 1)))] } : {}),
      link: p.link && Date.now() - p.link.at < 15_000 ? p.link : null, linkWorst: p.linkWorst ?? null, rttMs: p.rttMs ?? null, rttMax: p.rttMax ?? null,
    })),
  })

  // Relays a music channel's configured stream URL to the people who may send on that channel. The browser
  // plays it from here (same origin, no CORS problems) and publishes it into the channel. Only the URL an
  // admin saved on the channel is ever fetched, and only for a connected user with the Talk right on it.
  async function serveMusicStream(ch, key, res) {
    const cors = { 'access-control-allow-origin': '*' }
    const P = key ? [...peers.values()].find(p => p.musicKey === key) : null
    if (!P) return void res.writeHead(403, cors).end()
    const c = dir.channel(ch)
    if (!(c?.music || c?.withMusic) || !c.source || !mayStartMusic(P.perms, ch)) return void res.writeHead(404, cors).end()
    const ac = new AbortController()
    res.on('close', () => ac.abort())
    try {
      const up = await fetch(c.source, { signal: ac.signal, headers: { 'icy-metadata': '0', 'user-agent': 'ArenaComms/1' } })
      if (!up.ok || !up.body) return void res.writeHead(502, cors).end()
      // A web page (HTML), JSON, etc. is not an audio stream: say so instead of feeding it to the player.
      if (/^(text\/|application\/(json|xml|xhtml))/i.test(up.headers.get('content-type') ?? '')) {
        ac.abort()
        return void res.writeHead(415, cors).end()
      }
      res.writeHead(200, {
        ...cors, 'content-type': up.headers.get('content-type') || 'audio/mpeg',
        'cache-control': 'no-store', 'x-accel-buffering': 'no', // tell nginx not to buffer a live stream
      })
      pipeline(Readable.fromWeb(up.body), res, () => ac.abort())
    } catch {
      if (!res.headersSent) res.writeHead(502, cors)
      res.end()
    }
  }

  const httpServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    const music = url.pathname.match(/^\/music\/([\w-]+)$/)
    if (music) return void serveMusicStream(music[1], url.searchParams.get('k'), res)
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, peers: peers.size, ...(standby ? { standby: true, lastSync: standby.status().lastSync } : {}) }))
      return
    }
    if (url.pathname === '/info') {
      // Lets the client adapt its login form before connecting.
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' })
      res.end(JSON.stringify({
        auth: authMode,
        pin: authMode === 'open' && !!cfg.pin,
        groups: authMode === 'open' ? dir.groups.filter(g => g.selfJoin).map(g => ({ id: g.id, name: g.name })) : [],
      }))
      return
    }
    admin(req, res, url).then(handled => { if (!handled) res.writeHead(404).end() }, () => res.writeHead(500).end())
  })

  const wss = new WebSocketServer({ server: httpServer, maxPayload: 64 * 1024 })

  // Heartbeat: drop peers whose TCP connection died without a close frame.
  const heartbeat = setInterval(() => {
    for (const p of peers.values()) {
      if (!p.alive) { p.ws.terminate(); continue }
      p.alive = false
      p.pingAt = Date.now()
      p.ws.ping()
    }
  }, 10_000)
  wss.on('close', () => { clearInterval(heartbeat); if (healTimer) clearInterval(healTimer) })

  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress
    let me = null
    let joining = false
    const joinTimer = setTimeout(() => { if (!me) ws.close(4001, 'join timeout') }, 10_000)

    const fail = (code, message) => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', code, message }))
      ws.close(4000, code)
    }

    /** The media relay lives behind the same web address the client used to reach this server, so it matches that address's certificate. */
    const livekitUrlFor = request => {
      // Only behind the web proxy (it sets X-Forwarded-For and passes the client's own Host); a direct connection keeps the configured address.
      if (!request.headers['x-forwarded-for']) return sfu.url
      const host = String(request.headers['x-forwarded-host'] || request.headers.host || '').split(',')[0].trim()
      if (!host) return sfu.url
      try { const u = new URL(sfu.url); u.host = host; return u.toString().replace(/\/$/, '') } catch { return sfu.url }
    }

    async function join(msg) {
      let user
      if (msg.gateway && !msg.token && !msg.username) {
        // The Arena Comms Gateway app: no account, no password. Just the server address.
        const gwKey = /^[\w-]{8,64}$/.test(String(msg.gatewayId ?? '')) ? String(msg.gatewayId) : ''
        user = { id: `gateway:${randomUUID()}`, ephemeral: true, gateway: true, gwKey, name: String(msg.name || 'Gateway').slice(0, MAX_NAME), title: 'Gateway', groups: [], overrides: {} }
        if (gwKey) dir.noteGateway(gwKey, user.name)
      } else if (authMode === 'accounts' && msg.token) {
        user = auth.userForSession(msg.token)
        if (!user) return fail('bad-token', 'Your session expired. Sign in again.')
      } else if (authMode === 'accounts') {
        try {
          user = await auth.authenticate(msg.username, msg.password, `${ip}:${String(msg.username).toLowerCase()}`, ip)
        } catch (e) {
          if (e instanceof AuthError) return fail(e.code, e.message)
          throw e
        }
      } else {
        if (cfg.pin && !safeEqual(msg.pin ?? '', cfg.pin)) return fail('bad-pin', 'Incorrect PIN')
        const name = String(msg.name ?? '').trim().slice(0, MAX_NAME)
        if (!name) return fail('bad-name', 'A name is required')
        const sel = msg.group ?? msg.role
        const group = dir.groups.find(g => g.selfJoin && (g.id === sel || g.name === sel))
        if (!group) return fail('bad-group', 'Pick a valid role')
        user = { id: `guest:${randomUUID()}`, ephemeral: true, name, title: '', groups: [group.id], overrides: {} }
      }
      if (peers.size >= (cfg.maxPeers ?? MAX_PEERS)) return fail('full', 'Server is full')
      if (!user.ephemeral) {
        for (const p of peers.values()) if (p.user.id === user.id) kick(p.id, 'signed-in-elsewhere', 'Signed in on another device')
      }

      const perms = dir.effective(user)
      const chans = visibleChannels(perms, !!user.gateway)
      me = {
        id: randomUUID(), ws, user, title: titleOf(user), perms, talk: [], alive: true,
        listen: chans.filter(c => c.canListen).map(c => c.id),
        tracks: new Map(), subs: new Set(), chansJson: JSON.stringify(chans), groupsJson: user.gateway ? JSON.stringify(groupsInfo()) : '',
        musicOn: new Set(), musicKey: randomUUID(),
      }
      clearTimeout(joinTimer)
      const others = [...peers.values()].map(publicInfo)
      peers.set(me.id, me)
      elog.event('join', user.name, user.gwKey ? 'gateway' : '')
      const joined = me
      const groupNames = user.groups.map(g => dir.group(g)?.name?.toLowerCase())
      const prog = cfg.program
      const progOk = prog?.whepUrl && (!prog.roles?.length || prog.roles.some(r => groupNames.includes(String(r).toLowerCase())))
      Promise.resolve(sfu ? sfu.token({ id: joined.id, name: user.name }) : null).then(token => send(joined, {
        type: 'welcome',
        media: sfu ? 'sfu' : 'mesh',
        livekit: sfu ? { url: livekitUrlFor(req), token } : null,
        id: joined.id,
        me: { name: user.name, title: joined.title, admin: !!user.admin },
        session: authMode === 'accounts' && !user.ephemeral ? auth.issueSession(user) : null,
        iceServers: cfg.iceServers,
        channels: chans,
        groups: user.gateway ? groupsInfo() : undefined,
        program: progOk ? { name: prog.name || 'PGM', whepUrl: prog.whepUrl } : null,
        musicSenders: musicSendersFor(joined),
        musicKey: joined.musicKey,
        listen: joined.listen,
        streams: arena ? arena.snapshot() : [],
        peers: others,
      }), e => fail('sfu', `Media server unavailable: ${e.message}`))
      broadcast({ type: 'peer-join', peer: publicInfo(me) }, me.id)
    }

    ws.on('message', raw => {
      let msg
      try { msg = JSON.parse(raw.toString()) } catch { return }
      if (!msg || typeof msg.type !== 'string') return

      if (!me) {
        if (msg.type !== 'join' || joining) return
        joining = true
        join(msg).catch(e => { console.error('[arena-comms] join error', e); fail('server', 'Join failed') })
        return
      }

      switch (msg.type) {
        case 'rename': {
          // Only the gateway app names itself; everyone else's name comes from their account.
          if (!me.user.gateway) break
          const name = String(msg.name ?? '').trim().slice(0, MAX_NAME) || 'Gateway'
          me.user.name = name
          if (me.user.gwKey) dir.noteGateway(me.user.gwKey, name)
          broadcast({ type: 'peer-update', id: me.id, name, role: me.title })
          break
        }
        case 'state': {
          const asList = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string') : [])
          const prevDirect = me.talk.filter(t => t.startsWith('u:')).join()
          me.listen = [...new Set([...asList(msg.listen).filter(id => me.perms[id]?.listen), ...mustListen(me)])]
          me.talk = [...new Set(asList(msg.talk).filter(id =>
            (me.perms[id]?.talk && !isMusic(id)) || (id.startsWith('u:') && peers.has(id.slice(2)) && !peers.get(id.slice(2)).user.gateway)))]
          broadcast({ type: 'peer-state', id: me.id, talk: me.talk, listen: me.listen })
          // Listen changes affect me; a changed direct target affects that listener.
          void reconcile(me)
          if (me.talk.filter(t => t.startsWith('u:')).join() !== prevDirect) void reconcileAll()
          break
        }
        case 'signal': {
          const to = peers.get(msg.to)
          if (to && to !== me) send(to, { type: 'signal', from: me.id, data: msg.data })
          break
        }
        case 'music': {
          const ch = String(msg.channel ?? '')
          if (!hasMusic(ch) || !mayStartMusic(me.perms, ch)) break
          const on = !!msg.on
          if (on === me.musicOn.has(ch)) break
          if (on) me.musicOn.add(ch); else me.musicOn.delete(ch)
          announceMusic(me, ch, on)
          void reconcileAll()
          break
        }
        case 'tracks':
          // Only a trigger: the real track list is read back from LiveKit.
          if (sfu) void refreshTracks(me)
          break
        case 'call': {
          // A call light: one signal per second per sender at most, so a stuck button cannot flood the room.
          const now = Date.now()
          if (now - (me.lastCall ?? 0) < 1000) break
          me.lastCall = now
          if (msg.all === true) {                      // all-call: everyone who can hear me on any channel I may talk on, one signal each
            const mine = [...Object.keys(me.perms)].filter(c => me.perms[c]?.talk && !isMusic(c))
            for (const p of peers.values()) if (p !== me && (!p.user.gateway || p.wantsCalls) && mine.some(c => p.perms[c]?.listen)) send(p, { type: 'call', from: me.id, channel: '*' })
            break
          }
          if (typeof msg.to === 'string') {            // a call to one person
            const to = peers.get(msg.to)
            if (to && to !== me && !to.user.gateway) send(to, { type: 'call', from: me.id, channel: null })
            break
          }
          const ch = String(msg.channel ?? '')
          if (!me.perms[ch]?.talk || isMusic(ch)) break
          // Everyone who may listen is called, whether or not they have the channel switched on right now.
          for (const p of peers.values()) if (p !== me && (!p.user.gateway || p.wantsCalls) && p.perms[ch]?.listen) send(p, { type: 'call', from: me.id, channel: ch })
          break
        }
        case 'call-lights':                            // a gateway with hardware call lights asks to receive calls
          if (me.user.gateway) me.wantsCalls = !!msg.on
          break
        case 'call-ack': {                             // "seen": tell the caller
          const to = peers.get(msg.to)
          if (to && to !== me) send(to, { type: 'call-ack', from: me.id, channel: typeof msg.channel === 'string' ? msg.channel : null })
          break
        }
        case 'link': {
          const n = k => (Number.isFinite(msg[k]) ? Math.max(0, Math.min(100, msg[k])) : 0)
          me.link = { tx: n('tx'), rx: n('rx'), conceal: n('conceal'), jitter: Math.min(5000, Math.max(0, Number(msg.jitter) || 0)), at: Date.now() }
          me.linkWorst = Math.max(me.linkWorst ?? 0, me.link.tx, me.link.rx)
          elog.link(me.user.name, (me.linkAgg ??= {}), me.link)
          break
        }
        case 'ping':
          send(me, { type: 'pong', t: msg.t })
          break
      }
    })

    ws.on('pong', () => {
      if (!me) return
      me.alive = true
      // Round trip of the control connection, smoothed: the network delay between this person (or gateway) and the server.
      if (me.pingAt) { const rtt = Date.now() - me.pingAt; me.rttMs = me.rttMs == null ? rtt : Math.round(me.rttMs * 0.7 + rtt * 0.3); me.rttMax = Math.max(me.rttMax ?? 0, rtt) }
    })
    ws.on('close', () => {
      clearTimeout(joinTimer)
      if (me && peers.get(me.id) === me) {
        peers.delete(me.id)
        elog.flush(me.user.name, me.linkAgg ?? {})
        elog.event('leave', me.user.name, me.user.gwKey ? 'gateway' : '')
        if (me.user.gwKey) {
          // A gateway that does not come back within 45 s is reported (a quick rejoin is not worth an alert).
          const key = me.user.gwKey, gname = me.user.name
          setTimeout(() => {
            if ([...peers.values()].some(p => p.user.gwKey === key)) return
            goneGateways.add(gname)
            void alerter.notify(`gateway ${gname} is offline`, `off:${key}`, 60_000)
          }, cfg.gatewayOfflineMs ?? 45_000).unref?.()
        }
        if (me.user.gwKey) {
          dir.noteGateway(me.user.gwKey, me.user.name)
          // Last chance to remember what it carried, in case it left before any earlier note was saved.
          dir.noteGatewayChannels(me.user.gwKey, [...(me.tracks?.keys() ?? [])].filter(n => n.startsWith('ch:') || n.startsWith('music:')).map(n => n.slice(n.indexOf(':') + 1)))
        }
        for (const ch of me.musicOn) announceMusic(me, ch, false)
        broadcast({ type: 'peer-leave', id: me.id })
      }
    })
    ws.on('error', () => {})
  })

  return {
    httpServer,
    peers,
    directory: dir,
    bootstrap,
    listen: (port = cfg.port) =>
      new Promise(resolve => httpServer.listen(port, process.env.COMMS_HOST || undefined, () => { arena?.start(); standby?.start(); resolve(httpServer.address().port) })),
    close: () => new Promise(resolve => {
      arena?.stop()
      standby?.stop()
      void players?.stopAll()
      for (const c of wss.clients) c.terminate()
      wss.close(() => httpServer.close(() => resolve()))
    }),
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = loadConfig()
  const srv = createServer(cfg)
  srv.listen().then(port => {
    console.log(`[arena-comms] listening on :${port} — auth ${cfg.auth?.mode === 'open' ? 'open' : 'accounts'}, admin UI at /admin`)
    if (srv.bootstrap) {
      const b = srv.bootstrap
      console.log(`[arena-comms] created administrator "${b.username}" ${b.generated ? `with password: ${b.password}  (shown once — change it in the admin UI)` : 'from COMMS_ADMIN_PASSWORD'}`)
    }
  })
}
