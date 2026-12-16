'use strict'
// The machine-level work behind the Admin page: service status and restarts, disks and load, the root helper's
// requests (restarts, the capacity test, the Comms backup switch), the capacity test's results, and stream thumbnails.
//
// A local host does it on this machine (the portal and the media server share a machine). A remote host asks a media
// server's Arena agent (agent/server.js) to do it, so the portal can live on its own server. Both have the same methods,
// all async. The agent itself runs a local host and serves it over HTTPS behind a key.
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFile } = require('node:child_process')

const SERVICE_RE = /^[a-z0-9][a-z0-9-]{1,40}$/
const MOUNT_RE = /^\/[A-Za-z0-9/_.-]{0,80}$/
// What the root helper (portal/deploy/ctl.sh) acts on. Anything else is refused here already.
const CTL_WORDS = /^(mediamtx|arena-lowlat|arena-link-directory|arena-linkd|arena-portal|arena-comms|arena-livekit|arena-agent|nginx|captest-start|captest-stop|comms-standby|comms-standby-off)$/
const CTL_FILES = new Set(['standby.json', 'captest.json'])

function createLocalHost({ ctlDir, captestDir, run = execFile, thumbs = null }) {
  const exec = (cmd, args) => new Promise(resolve => {
    try { run(cmd, args, { timeout: 3000 }, (err, stdout) => resolve(err ? '' : String(stdout))) } catch { resolve('') }
  })
  const parseShow = text => { const o = {}; for (const l of text.split('\n')) { const i = l.indexOf('='); if (i > 0) o[l.slice(0, i)] = l.slice(i + 1) } return o }
  const readJson = f => { try { return JSON.parse(fs.readFileSync(path.join(captestDir, f), 'utf8')) } catch { return null } }

  return {
    remote: false,
    /** Service states, disk use and load for this machine. */
    async system(services = [], mounts = []) {
      const svc = await Promise.all(services.filter(n => SERVICE_RE.test(n)).map(async name => {
        const o = parseShow(await exec('systemctl', ['show', name + '.service', '-p', 'LoadState', '-p', 'ActiveState', '-p', 'SubState', '-p', 'ActiveEnterTimestamp', '--no-pager']))
        const installed = !!o.LoadState && o.LoadState !== 'not-found'
        return { name, installed, state: installed ? `${o.ActiveState}${o.SubState && o.SubState !== o.ActiveState ? ' (' + o.SubState + ')' : ''}` : 'not installed', active: o.ActiveState === 'active', since: o.ActiveEnterTimestamp || '' }
      }))
      const df = async mount => {
        const l = (await exec('df', ['-P', '-B1', mount])).trim().split('\n')[1]
        if (!l) return null
        const f = l.split(/\s+/)
        // df answers for the filesystem holding the path; only report a mount point that really exists as its own.
        if (f[5] !== mount) return null
        return { mount, total: Number(f[1]), used: Number(f[2]), free: Number(f[3]) }
      }
      const disks = (await Promise.all(mounts.filter(m => MOUNT_RE.test(m)).map(df))).filter(Boolean)
      return {
        services: svc, disks,
        system: { host: os.hostname(), load: os.loadavg(), cpus: os.cpus().length, memTotal: os.totalmem(), memFree: os.freemem(), uptimeSec: Math.round(os.uptime()) },
        thumbWorkers: thumbs ? thumbs.active() : 0,
      }
    },
    /** Leave one request for the root helper, with the files it reads (standby.json, captest.json). */
    async ctl(word, files = {}) {
      if (!CTL_WORDS.test(String(word))) throw new Error('not an allowed request')
      for (const k of Object.keys(files)) if (!CTL_FILES.has(k)) throw new Error('not an allowed file: ' + k)
      fs.mkdirSync(ctlDir, { recursive: true })
      if (word === 'captest-start') { try { fs.unlinkSync(path.join(captestDir, 'status.json')) } catch { /* none yet */ } }
      for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(ctlDir, k), typeof v === 'string' ? v : JSON.stringify(v), { mode: 0o600 })
      fs.writeFileSync(path.join(ctlDir, 'request'), word + '\n')
    },
    /** The request still waiting for the root helper ('' when none). */
    async ctlPending() {
      try { return fs.readFileSync(path.join(ctlDir, 'request'), 'utf8').trim() } catch { return '' }
    },
    /** What the capacity test runner wrote: its live status, how old that is, and earlier runs. */
    async captest() {
      let ageMs = null
      try { ageMs = Date.now() - fs.statSync(path.join(captestDir, 'status.json')).mtimeMs } catch { /* no file */ }
      return { status: readJson('status.json'), statusAgeMs: ageMs, history: readJson('history.json') || [], requested: fs.existsSync(path.join(ctlDir, 'request')) }
    },
    /** A small JPEG of a relay stream (null until the worker has written one). Asking keeps its worker running. */
    async thumb(relayName) {
      if (!thumbs) return null
      thumbs.want(relayName)
      return thumbs.read(relayName)
    },
    stop() { thumbs?.stopAll() },
  }
}

/**
 * The same work, done by a media server's Arena agent. `url` is the agent's base (https://5.78.236.254), `key` its access key.
 * `up(name)` is the base URL of one of the services the agent passes calls through to (mtx, whep, directory, recorder, comms).
 */
function createRemoteHost({ url, key, fetchImpl = fetch }) {
  const base = String(url).replace(/\/$/, '') + '/agent'
  const headers = (h = {}) => ({ ...h, 'X-Agent-Key': key })
  const json = async (p, opts = {}) => {
    const r = await fetchImpl(base + p, { ...opts, headers: headers(opts.headers), signal: opts.signal || AbortSignal.timeout(8000) })
    const t = await r.text()
    let j = null
    try { j = JSON.parse(t) } catch { /* not JSON */ }
    if (!r.ok) throw new Error('media server agent: ' + ((j && j.error) || 'HTTP ' + r.status))
    return j
  }
  const post = (p, body) => json(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  let lastThumbWorkers = 0
  return {
    remote: true,
    base,
    up: name => base + '/up/' + name,
    /** Adds the agent key to a call to one of the agent's addresses (and leaves any other call alone). */
    authHeaders: (target, h = {}) => (String(target).startsWith(base + '/') ? headers(h) : h),
    async system(services = [], mounts = []) {
      const q = new URLSearchParams({ svc: services.join(','), mount: mounts.join(',') })
      const s = await json('/system?' + q)
      lastThumbWorkers = s.thumbWorkers || 0
      return s
    },
    ctl: (word, files = {}) => post('/ctl', { word, files }),
    ctlPending: async () => (await json('/ctl')).pending || '',
    captest: () => json('/captest'),
    async thumb(relayName) {
      const r = await fetchImpl(base + '/thumb/' + encodeURIComponent(relayName), { headers: headers(), signal: AbortSignal.timeout(5000) })
      if (r.status !== 200) return null
      return Buffer.from(await r.arrayBuffer())
    },
    thumbWorkers: () => lastThumbWorkers,
    stop() {},
    /** Make the agent's copy of one app's update folder match ours: what the Link directory hands to the apps. */
    async syncUpdates(localDir, app) {
      const mine = new Map()
      try { for (const f of fs.readdirSync(path.join(localDir, app))) { if (f.endsWith('.part')) continue; mine.set(f, fs.statSync(path.join(localDir, app, f)).size) } } catch { /* nothing yet */ }
      const theirs = new Map(((await json('/updates/' + encodeURIComponent(app))).files || []).map(f => [f.name, f.size]))
      // Installers first, then the lists that point at them, so the apps are never offered a file that is not there yet.
      const order = [...mine.keys()].sort((a, b) => (a.endsWith('.json') ? 1 : 0) - (b.endsWith('.json') ? 1 : 0))
      for (const f of order) {
        if (!f.endsWith('.json') && theirs.get(f) === mine.get(f)) continue
        const file = path.join(localDir, app, f)
        const r = await fetchImpl(base + '/updates/' + encodeURIComponent(app) + '/' + encodeURIComponent(f), {
          method: 'PUT', headers: headers({ 'Content-Type': 'application/octet-stream', 'Content-Length': String(mine.get(f)) }),
          body: fs.createReadStream(file), duplex: 'half', signal: AbortSignal.timeout(30 * 60000),
        })
        if (!r.ok) throw new Error(`could not copy ${f} to the media server (HTTP ${r.status})`)
      }
      for (const f of theirs.keys()) {
        if (mine.has(f)) continue
        await json('/updates/' + encodeURIComponent(app) + '/' + encodeURIComponent(f), { method: 'DELETE' })
      }
    },
  }
}

module.exports = { createLocalHost, createRemoteHost, CTL_WORDS, CTL_FILES }
