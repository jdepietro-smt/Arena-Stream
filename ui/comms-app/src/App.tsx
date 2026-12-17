import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { CommsEngine, type ConnectionTestResult, type MusicSource, Channel, PeerInfo, httpBase } from './lib/comms'
import './kp.css'
import UpdateChip from './UpdateChip'
import './App.css'

/** LCD display colours: [css colour, "r, g, b" for glows]. */
const LCD_COLORS = {
  smt: ['#6ebe48', '110, 190, 72'],
  cyan: ['#5ef2ff', '94, 242, 255'],
  amber: ['#ffb938', '255, 185, 56'],
  green: ['#7dff9a', '125, 255, 154'],
  white: ['#e8f1ff', '232, 241, 255'],
  blue: ['#6fc3ff', '111, 195, 255'],
} as const

interface ServerInfo { auth: 'accounts' | 'open'; pin: boolean; groups: { id: string; name: string }[] }

/** Ask the server how to sign in, so the form matches (accounts vs. open join). */
function useServerInfo(url: string, backup = '') {
  const [info, setInfo] = useState<ServerInfo | null>(null)
  const [err, setErr] = useState('')
  useEffect(() => {
    setInfo(null); setErr('')
    const ctl = new AbortController()
    const t = setTimeout(() => {
      const ask = (u: string) => fetch(`${httpBase(u)}/info`, { signal: ctl.signal }).then(r => r.json())
      // The main server first; if it does not answer, the backup (so the form still works when the main one is down).
      ask(url).catch(e => { if (!backup.trim()) throw e; return ask(backup.trim()) })
        .then(setInfo)
        .catch(e => { if (!ctl.signal.aborted) setErr(`Can't reach the server (${(e as Error).message})`) })
    }, 350)
    return () => { clearTimeout(t); ctl.abort() }
  }, [url, backup])
  return { info, err }
}

interface Prefs {
  url: string; backupUrl: string; username: string; name: string; group: string; pin: string
  micId: string; spkId: string; echoCancel: boolean; muted: string[]; programUrl: string
  levels: Record<string, number>; density: 'compact' | 'comfortable'
  lcdColor: keyof typeof LCD_COLORS; lcdBright: number; night: boolean
  spatial: boolean; spread: number; pans: Record<string, number>
  speakAlerts: boolean; alertTones: boolean; micRelease: boolean
  musicSrcBy: Record<string, string>; musicLinkBy: Record<string, string>
  themeV2?: boolean // the display colour moved to cyan once; after that it is the user's choice
  hidden: string[]; order: string[] // my own panel: channels I took off it, and the order of the rest
}

/** My channels in my order, minus the ones I hid. New channels the server adds show up at the end. */
function arrange(all: Channel[], prefs: Pick<Prefs, 'hidden' | 'order'>) {
  const rank = (id: string) => { const i = prefs.order.indexOf(id); return i < 0 ? prefs.order.length : i }
  const ordered = all.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c.id) - rank(b.c.id) || a.i - b.i).map(x => x.c)
  return { ordered, shown: ordered.filter(c => !prefs.hidden.includes(c.id)) }
}

function loadPrefs(): Prefs {
  const d: Prefs = {
    // Served from the server's own dashboard (https://host/comms/app/)? Connect back to it.
    url: /^https?:$/.test(location.protocol) && !/^(localhost|127\.)/.test(location.hostname)
      ? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/comms`
      : 'ws://localhost:8900',
    backupUrl: '',
    username: '', name: '', group: '', pin: '',
    micId: '', spkId: '', echoCancel: true, muted: [], programUrl: '',
    levels: {}, density: typeof matchMedia !== 'undefined' && matchMedia('(pointer: coarse)').matches ? 'comfortable' : 'compact', lcdColor: 'smt', lcdBright: 1, night: false,
    spatial: false, spread: 0.7, pans: {}, speakAlerts: true, alertTones: true, micRelease: true, musicSrcBy: {}, musicLinkBy: {}, hidden: [], order: [],
  }
  try {
    const saved = JSON.parse(localStorage.getItem('arena-comms-prefs') ?? '{}')
    const out = { ...d, ...saved }
    if (!saved.themeV2) { if (out.lcdColor === 'amber') out.lcdColor = 'cyan'; out.themeV2 = true }
    return out
  } catch { return d }
}

const SESSION_KEY = 'arena-comms-session'
/** What lets a reload rejoin by itself: the server URL plus a session token (accounts) or just a flag (open mode). */
interface SavedSession { url: string; token?: string; open?: boolean }
function loadSession(): SavedSession | null {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null') } catch { return null }
}
function saveSession(s: SavedSession | null) {
  try { if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s)); else localStorage.removeItem(SESSION_KEY) } catch { /* private mode */ }
}
/** Errors after which a saved session must not be retried. */
const DEAD_SESSION = new Set(['bad-token', 'bad-login', 'account-disabled', 'signed-in-elsewhere', 'kicked', 'bad-pin', 'bad-name', 'bad-group'])

export default function App() {
  const engine = useMemo(() => new CommsEngine(), [])
  useSyncExternalStore(engine.subscribe, engine.getVersion)
  if (import.meta.env.DEV) (window as unknown as { __comms: CommsEngine }).__comms = engine
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs)
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [showSettings, setShowSettings] = useState(false)
  const [password, setPassword] = useState('')
  const { info, err: infoErr } = useServerInfo(prefs.url, prefs.backupUrl)

  const patch = (p: Partial<Prefs>) => setPrefs(prev => {
    const next = { ...prev, ...p }
    try { localStorage.setItem('arena-comms-prefs', JSON.stringify({ ...next, pin: '' })) } catch { /* private mode */ }
    return next
  })

  const refreshDevices = () =>
    navigator.mediaDevices.enumerateDevices().then(setDevices).catch(() => {})
  useEffect(() => {
    refreshDevices()
    navigator.mediaDevices.addEventListener('devicechange', refreshDevices)
    return () => navigator.mediaDevices.removeEventListener('devicechange', refreshDevices)
  }, [])
  useEffect(() => { if (showSettings) refreshDevices() }, [showSettings])

  // Remember which channels I muted between sessions.
  const mutedNow = engine.channels.filter(c => !engine.listen.has(c.id)).map(c => c.id).join(',')
  useEffect(() => {
    if (engine.status === 'connected') patch({ muted: mutedNow ? mutedNow.split(',') : [] })
  }, [mutedNow, engine.status]) // eslint-disable-line react-hooks/exhaustive-deps

  // Remember per-key listen levels.
  const levelsNow = JSON.stringify(engine.channelLevels())
  useEffect(() => {
    if (engine.status === 'connected') patch({ levels: JSON.parse(levelsNow) })
  }, [levelsNow, engine.status]) // eslint-disable-line react-hooks/exhaustive-deps

  // Panel look: LCD colour/brightness and night mode.
  useEffect(() => {
    const [css, rgb] = LCD_COLORS[prefs.lcdColor] ?? LCD_COLORS.smt
    const root = document.documentElement
    root.style.setProperty('--lcd', css)
    root.style.setProperty('--lcd-rgb', rgb)
    root.style.setProperty('--lcd-bright', String(prefs.lcdBright))
    document.body.classList.toggle('night', prefs.night)
  }, [prefs.lcdColor, prefs.lcdBright, prefs.night])

  // Spatial audio follows the saved settings.
  useEffect(() => {
    engine.setSpatial({ on: prefs.spatial, spread: prefs.spread, overrides: prefs.pans })
  }, [engine, prefs.spatial, prefs.spread, prefs.pans])

  // Release the microphone while idle (OS mic indicator off); it reopens on the first press.
  useEffect(() => {
    engine.micIdleRelease = prefs.micRelease
    engine.syncMic()
  }, [engine, prefs.micRelease])

  // Alert style (spoken cue / tones) follows the settings.
  useEffect(() => {
    engine.speakAlerts = prefs.speakAlerts
    engine.alertTones = prefs.alertTones
  }, [engine, prefs.speakAlerts, prefs.alertTones])

  // Safety: never leave a hot mic if the window loses focus mid-press.
  useEffect(() => {
    const off = () => engine.releaseAll()
    window.addEventListener('blur', off)
    return () => window.removeEventListener('blur', off)
  }, [engine])

  const join = (token?: string) => {
    if (!info) return
    const group = info.groups.find(g => g.id === prefs.group)?.id ?? info.groups[0]?.id
    void engine.join(
      { url: prefs.url.trim(), backupUrls: prefs.backupUrl.trim() ? [prefs.backupUrl.trim()] : [], auth: info.auth, username: prefs.username, password, token, name: prefs.name, group, pin: prefs.pin,
        micId: prefs.micId || undefined, echoCancel: prefs.echoCancel,
        programUrl: prefs.programUrl },
      prefs.muted, prefs.levels,
    )
    if (prefs.spkId) engine.setSpeaker(prefs.spkId)
    setTimeout(refreshDevices, 1500) // output devices and labels appear once the mic permission is granted
  }

  const inSession = engine.status === 'connected' || engine.status === 'reconnecting'
  // Tell the desktop app whether this PC is in a live session, so a software update never installs in the middle of one.
  useEffect(() => { (window as unknown as { comms?: { setLive?: (b: boolean) => void } }).comms?.setLive?.(inSession) }, [inSession])

  // Keep a phone's screen on while it is on the intercom (a sleeping phone drops the audio). Taken again when the page comes back to the front.
  useEffect(() => {
    if (!inSession) return
    type Lock = { released: boolean; release(): Promise<void> }
    const wl = (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<Lock> } }).wakeLock
    if (!wl) return
    let lock: Lock | null = null
    const take = () => { wl.request('screen').then(l => { lock = l }).catch(() => { /* refused: battery saver or not visible */ }) }
    take()
    const back = () => { if (document.visibilityState === 'visible' && (!lock || lock.released)) take() }
    document.addEventListener('visibilitychange', back)
    return () => { document.removeEventListener('visibilitychange', back); void lock?.release().catch(() => {}) }
  }, [inSession])

  // Stay signed in across reloads: keep the session while connected, rejoin by itself on load, forget it on
  // an explicit leave or when the server says it is no longer valid.
  const autoTried = useRef(false)
  useEffect(() => {
    if (autoTried.current || !info) return
    autoTried.current = true
    const s = loadSession()
    if (!s || s.url !== prefs.url.trim()) return
    if (info.auth === 'accounts' && s.token) join(s.token)
    else if (info.auth === 'open' && s.open && !info.pin && prefs.name) join()
  }, [info]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (engine.status === 'connected' && info) {
      const url = prefs.url.trim()
      if (info.auth === 'accounts') { if (engine.sessionToken) saveSession({ url, token: engine.sessionToken }) }
      else saveSession({ url, open: true })
    } else if (engine.status === 'error' && DEAD_SESSION.has(engine.errorCode)) {
      saveSession(null)
    }
  }, [engine.status, engine.sessionToken, engine.errorCode, info]) // eslint-disable-line react-hooks/exhaustive-deps
  const leave = () => { saveSession(null); engine.leave() }

  // After a reload the browser may hold audio back until the first click or key press.
  useEffect(() => {
    const go = () => engine.resumeAudio()
    window.addEventListener('pointerdown', go, true)
    window.addEventListener('keydown', go, true)
    return () => { window.removeEventListener('pointerdown', go, true); window.removeEventListener('keydown', go, true) }
  }, [engine])

  return (
    <div className="app" data-density={prefs.density}>
      <div className="titlebar">
        <div className="brand"><img src="logo.png" alt="" /><span>ARENA</span><b>COMMS</b></div>
        <div className="title-right"><UpdateChip />{!inSession && <StatusPill engine={engine} />}</div>
      </div>
      {inSession && engine.audioBlocked && <button className="audio-banner" onClick={() => engine.resumeAudio()}>Click here to turn on audio</button>}
      {!inSession && engine.status !== 'connecting'
        ? <Login prefs={prefs} patch={patch} devices={devices} info={info} infoErr={infoErr}
                 password={password} setPassword={setPassword}
                 error={engine.status === 'error' ? engine.error : ''} onJoin={() => join()} />
        : engine.status === 'connecting'
          ? <div className="center muted">Connecting…</div>
          : <Intercom engine={engine} name={engine.myName || prefs.name} prefs={prefs} patch={patch} devices={devices}
                      onAudio={() => setShowSettings(v => !v)} onLeave={leave}
                      onAdmin={engine.isAdmin ? () => window.open(`${httpBase(prefs.url)}/admin`, '_blank') : undefined} />}
      {showSettings && inSession &&
        <Settings engine={engine} prefs={prefs} patch={patch} devices={devices} onClose={() => setShowSettings(false)} />}
    </div>
  )
}

// ── Login ────────────────────────────────────────────────────────────────────
/** Chromium/Electron can route audio to a chosen output device; Firefox and Safari cannot. */
const canPickSpeaker = typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype

function Login({ prefs, patch, devices, info, infoErr, password, setPassword, error, onJoin }: {
  prefs: Prefs; patch: (p: Partial<Prefs>) => void; devices: MediaDeviceInfo[]
  info: ServerInfo | null; infoErr: string; password: string; setPassword: (v: string) => void
  error: string; onJoin: () => void
}) {
  const mics = devices.filter(d => d.kind === 'audioinput')
  const spks = devices.filter(d => d.kind === 'audiooutput')
  const accounts = info?.auth === 'accounts'
  const ok = !!info && prefs.url.trim() && (accounts ? prefs.username.trim() && password : prefs.name.trim())
  return (
    <form className="login chassis" onSubmit={e => { e.preventDefault(); if (ok) onJoin() }}>
      <h1 className="lcd">Join the intercom</h1>
      <label>Server<input value={prefs.url} onChange={e => patch({ url: e.target.value })} placeholder="ws://host:8900" /></label>
      <label>Backup server (optional)<input value={prefs.backupUrl} onChange={e => patch({ backupUrl: e.target.value })} placeholder="wss://other-host/comms or ws://192.168.1.20:8900" title="Used automatically if the main server cannot be reached; the intercom moves back when it returns." /></label>
      {infoErr && <div className="error">{infoErr}</div>}
      {!info && !infoErr && <div className="muted">Contacting server…</div>}
      {accounts && (
        <div className="row">
          <label>Username<input value={prefs.username} onChange={e => patch({ username: e.target.value })} autoFocus autoComplete="username" /></label>
          <label>Password<input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" /></label>
        </div>
      )}
      {info && !accounts && (
        <>
          <div className="row">
            <label>Your name<input value={prefs.name} onChange={e => patch({ name: e.target.value })} autoFocus /></label>
            <label>Role
              <select value={prefs.group} onChange={e => patch({ group: e.target.value })}>
                {info.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>
            </label>
          </div>
          {info.pin && <label>PIN<input type="password" value={prefs.pin} onChange={e => patch({ pin: e.target.value })} /></label>}
        </>
      )}
      <label>Microphone
        <select value={prefs.micId} onChange={e => patch({ micId: e.target.value })}>
          <option value="">System default</option>
          {mics.map(d => <option key={d.deviceId} value={d.deviceId}>{d.label || 'Microphone'}</option>)}
        </select>
      </label>
      <label>Speaker / headset
        <select value={prefs.spkId} disabled={!canPickSpeaker} onChange={e => patch({ spkId: e.target.value })}>
          <option value="">System default</option>
          {spks.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Speaker ${i + 1}`}</option>)}
        </select>
        {!canPickSpeaker && <span className="muted">This browser can only use the system default output. Use Chrome or the desktop app to pick one.</span>}
      </label>
      <label className="check">
        <input type="checkbox" checked={prefs.echoCancel} onChange={e => patch({ echoCancel: e.target.checked })} />
        Echo cancellation &amp; noise suppression <span className="muted">(turn off for headset-only use)</span>
      </label>
      <label>Program feed URL <span className="muted">(WHEP, optional — overrides the server's)</span>
        <input value={prefs.programUrl} onChange={e => patch({ programUrl: e.target.value })} placeholder="http://host:8889/stream/whep" />
      </label>
      {error && <div className="error">{error}</div>}
      <button className="btn primary big" disabled={!ok}>Join</button>
    </form>
  )
}

// ── Intercom surface ─────────────────────────────────────────────────────────
function Intercom({ engine, name, prefs, patch, devices, onAudio, onAdmin, onLeave }: {
  engine: CommsEngine; name: string; prefs: Prefs; patch: (p: Partial<Prefs>) => void; devices: MediaDeviceInfo[]
  onAudio: () => void; onAdmin?: () => void; onLeave: () => void
}) {
  const roster = engine.roster().filter(p => !p.gateway) // a gateway cannot be called
  const keyed = useRef(new Map<string, string>()) // keyboard code -> target
  const { ordered, shown } = arrange(engine.channels, prefs)
  const shownRef = useRef(shown); shownRef.current = shown // hotkeys follow my panel order
  const [editing, setEditing] = useState(false)
  const editable = engine.channels.length > 1

  const setOrder = (ids: string[]) => patch({ order: ids })
  const move = (id: string, d: -1 | 1) => {
    const ids = ordered.map(c => c.id), i = ids.indexOf(id), j = i + d
    if (j < 0 || j >= ids.length) return
    ;[ids[i], ids[j]] = [ids[j], ids[i]]
    setOrder(ids)
  }
  const setShown = (id: string, on: boolean) => {
    patch({ hidden: on ? prefs.hidden.filter(h => h !== id) : [...prefs.hidden, id], order: ordered.map(c => c.id) })
    engine.setListen(id, on) // a channel off my panel is not heard either
  }

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.repeat || (e.target as HTMLElement).matches('input,select,textarea')) return
      const n = /^Digit([1-9])$/.exec(e.code)
      const ch = n && shownRef.current[Number(n[1]) - 1]
      if (ch) { keyed.current.set(e.code, ch.id); engine.press(ch.id) }
    }
    const up = (e: KeyboardEvent) => {
      const t = keyed.current.get(e.code)
      if (t) { keyed.current.delete(e.code); engine.release(t) }
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up) }
  }, [engine])

  const dock = (
    <div className="dock">
      <div className="dock-mod">
        <Fader label="MIC" value={engine.micVolume} min={0} max={2} onChange={v => engine.setMicVolume(v)} readout={`${Math.round(engine.micVolume * 100)}`} />
        <LedMeter engine={engine} source="mic" title="Live level of your microphone: it moves when you talk. Keep it in the green." />
      </div>
      <div className="dock-mod">
        <Fader label="LISTEN" value={engine.masterVolume} min={0} max={1} onChange={v => engine.setMasterVolume(v)} readout={`${Math.round(engine.masterVolume * 100)}`} />
        <LedMeter engine={engine} source="out" title="Live level of what you are hearing from the intercom." />
      </div>
      <span className="grow" />
      {editable && <button className={`cap sm hw${editing ? ' on' : ''}`} onClick={() => setEditing(e => !e)} title="Choose which channels are on your panel, and their order">MY PANEL</button>}
      <button className="cap sm hw" onClick={onAudio}>AUDIO</button>
      {onAdmin && <button className="cap sm hw" onClick={onAdmin}>ADMIN</button>}
      <button className="cap sm hw leave" onClick={onLeave}>LEAVE</button>
    </div>
  )

  return (
    <div className="body">
      <section className="panel">
        <div className="lcd header-lcd">
          <div className="hl-left">
            <div className="hl-name">{name}</div>
          </div>
          <div className="hl-mid">
            <span className={`hl-state ${engine.status}`}>{engine.status === 'connected' ? 'ON LINE' : engine.status.toUpperCase()}</span>
            {engine.usingBackup && <span className="hl-state reconnecting" title={`The main server cannot be reached. Using ${engine.activeUrl}. It moves back by itself when the main server returns.`}>BACKUP SERVER</span>}
            <span>{engine.media.toUpperCase()}{engine.serverRttMs != null ? ` · ${engine.serverRttMs} ms` : ''}</span>
            <span className="dim" title="When this copy of the panel was built">v {__BUILD__}</span>
          </div>
          <Clock />
        </div>
        {engine.media === 'sfu' && <LinkLoss engine={engine} />}
        {engine.media === 'sfu' && engine.status === 'connected' && <ConnectionTest engine={engine} />}
        {engine.streams.length > 0 && (
          <div className="lcd stream-lcd" title="Arena stream health">
            <span className="sl-title">STREAMS</span>
            {engine.streams.map(st => <span key={st.id} className={`sl-chip ${st.state}`}>{st.name}</span>)}
          </div>
        )}
        {editing && (
          <div className="lcd panel-edit">
            <div className="pe-head"><span>MY PANEL</span><button className="cap hw" onClick={() => setEditing(false)}>DONE</button></div>
            <div className="pe-hint">Tick the channels you want on your panel. Unticked ones are hidden and muted.</div>
            {ordered.map((c, i) => {
              const on = !prefs.hidden.includes(c.id)
              return (
                <div key={c.id} className={`pe-row${on ? '' : ' off'}`}>
                  <label><input type="checkbox" checked={on} onChange={e => setShown(c.id, e.target.checked)} /> {c.name}</label>
                  <span className="pe-move">
                    <button className="cap hw" disabled={i === 0} onClick={() => move(c.id, -1)} aria-label={`Move ${c.name} up`}>▲</button>
                    <button className="cap hw" disabled={i === ordered.length - 1} onClick={() => move(c.id, 1)} aria-label={`Move ${c.name} down`}>▼</button>
                  </span>
                </div>
              )
            })}
          </div>
        )}
        {engine.canAllCall && <AllCall engine={engine} />}
        {engine.status === 'connected' && engine.channels.length === 0 && (
          <div className="lcd panel-empty" role="status">
            <div className="pe-head"><span>NO CHANNELS YET</span></div>
            <div className="pe-hint">You are signed in, but no channels are set up for you. A Comms admin gives you your channels; they appear here by themselves, with no need to sign in again. People can still call you on DIRECT.</div>
          </div>
        )}
        {engine.channels.length > 0 && shown.length === 0 && !editing && (
          <div className="lcd panel-empty" role="status">
            <div className="pe-head"><span>ALL CHANNELS HIDDEN</span><button className="cap hw" onClick={() => setEditing(true)}>MY PANEL</button></div>
            <div className="pe-hint">Every channel is off your panel. Open MY PANEL and tick the ones you want back.</div>
          </div>
        )}
        <div className="keys">
          {engine.program && <ProgramKey engine={engine} />}
          {shown.map((c, i) => (c.music
            ? <MusicKey key={c.id} ch={c} engine={engine} />
            : <ChannelKey key={c.id} ch={c} index={i} engine={engine} name={name} prefs={prefs} patch={patch} devices={devices} />))}
        </div>
        {dock}
      </section>
      <aside className="directory">
        <div className="lcd dir-head"><span>DIRECT</span><span>{roster.length + 1} ON LINE</span></div>
        <div className="dir-list">
          <div className="person me"><i className="led green on" /><div className="pname">{name}<em>YOU</em></div></div>
          {roster.map(p => <Person key={p.id} p={p} engine={engine} />)}
        </div>
      </aside>
    </div>
  )
}

/** Packet loss on the link to the media server, both ways, over the last few seconds (a lossy link is heard as missing words). */
function LinkLoss({ engine }: { engine: CommsEngine }) {
  const s = engine.linkNow
  if (!s.ok) return null
  const bad = s.tx > 2 || s.rx > 2 || s.conceal > 5
  return (
    <div className="lcd stream-lcd" title="Packet loss to and from the media server over the last 2 s; 'patched' is audio the player had to invent to cover lost packets">
      <span className="sl-title">LINK</span>
      <span className={`sl-chip ${bad ? 'down' : 'live'}`}>
        send loss {s.tx.toFixed(1)}% · hear loss {s.rx.toFixed(1)}% · patched {s.conceal.toFixed(0)}% · jitter {s.jitter.toFixed(0)} ms · buffer {engine.jitterTarget} ms
      </span>
    </div>
  )
}

/** 20-second check of the path to the media server, for qualifying a site's network before an event. */
function ConnectionTest({ engine }: { engine: CommsEngine }) {
  const [run, setRun] = useState<{ done: number; total: number } | null>(null)
  const [res, setRes] = useState<ConnectionTestResult | null>(null)
  const [err, setErr] = useState('')
  const start = async () => {
    setRes(null); setErr(''); setRun({ done: 0, total: 20 })
    try { setRes(await engine.runConnectionTest(20, (done, total) => setRun({ done, total }))) } catch (e) { setErr((e as Error).message) }
    setRun(null)
  }
  const label = { ready: 'READY FOR AN EVENT', risky: 'RISKY: EXPECT SOME DROPOUTS', poor: 'NOT USABLE YET' }
  return (
    <div className="lcd stream-lcd" style={{ flexWrap: 'wrap' }}>
      <span className="sl-title">TEST</span>
      <button className="btn sm" disabled={!!run} onClick={() => void start()}>{run ? `Testing… ${run.done}/${run.total} s` : 'Test my connection'}</button>
      {err && <span className="sl-chip down">{err}</span>}
      {res && <>
        <span className={`sl-chip ${res.verdict === 'ready' ? 'live' : 'down'}`}>{label[res.verdict]}</span>
        <span>delay {Math.round(res.rttAvgMs)} ms · lost {res.lossPct.toFixed(1)}% · jitter {Math.round(res.jitterMs)} ms · {res.via || '?'}</span>
        {res.notes.map(n => <div key={n} style={{ flexBasis: '100%', opacity: .8 }}>• {n}</div>)}
      </>}
    </div>
  )
}

function Clock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 1000); return () => clearInterval(t) }, [])
  return <div className="hl-clock">{now.toLocaleTimeString([], { hour12: false })}</div>
}

/** ALL CALL: lights everybody's call light, and while held talks on every channel I may talk on. Also shows an all-call aimed at me. */
function AllCall({ engine }: { engine: CommsEngine }) {
  const calling = engine.callActive('*')
  const out = engine.callOutState('*')
  const talking = engine.channels.some(c => c.canTalk && !c.music) && engine.talkSet.size > 0 && engine.channels.filter(c => c.canTalk && !c.music).every(c => engine.talkSet.has(c.id))
  return (
    <div className={`lcd allcall ${calling ? 'calling' : ''}`}>
      <span className="ac-title">ALL CALL</span>
      <span className="ac-state">
        {calling ? <span className="blink">ALL CALL ▸ {(engine.callerName('*') || 'SOMEONE').toUpperCase()}</span>
          : out ? <span className={out.state === 'answered' ? '' : 'dim'}>{out.state === 'answered' ? `SEEN ▸ ${(out.by || '').toUpperCase()}` : 'CALL SENT'}</span>
          : <span className="dim">HOLD TO TALK ON EVERY CHANNEL</span>}
      </span>
      {calling && <button className="cap sm" onClick={() => engine.ackCall('*')}><i className="led amber on blink" />ANSWER</button>}
      <button className="cap sm direct" title="Call light to everyone, and talk on all your channels while held"
        onPointerDown={e => { (e.target as HTMLElement).setPointerCapture(e.pointerId); engine.pressAll() }}
        onPointerUp={() => engine.releaseAllCall()}
        onPointerCancel={() => engine.releaseAllCall()}><i className={`led red ${talking ? 'on' : ''}`} />ALL</button>
    </div>
  )
}

/** One channel key: LCD legend, big illuminated TALK key, and LISTEN / LATCH / CALL keys with LEDs. */
function ChannelKey({ ch, index, engine, name, prefs, patch, devices }: {
  ch: Channel; index: number; engine: CommsEngine; name: string; prefs: Prefs; patch: (p: Partial<Prefs>) => void; devices: MediaDeviceInfo[]
}) {
  const listening = engine.listen.has(ch.id)
  const { canTalk, canListen } = ch
  const talking = engine.talkSet.has(ch.id)
  const latched = engine.latched.has(ch.id)
  const talkers = engine.talkersOn(ch.id, name)
  const calling = engine.callActive(ch.id)
  const caller = calling ? engine.callerName(ch.id) : ''
  const out = engine.callOutState(ch.id)
  const alert = engine.activeAlert(ch.id)
  const musicNow = ch.withMusic ? engine.musicSendersOn(ch.id) : []
  const carriesMusic = !!ch.withMusic && engine.media === 'sfu' // music needs the SFU
  return (
    <div className={`keymod ${talking ? 'talking' : ''} ${calling ? 'calling' : ''} ${alert && !calling ? `alert-${alert.level}` : ''} ${canTalk ? '' : 'rx-only'}`} style={{ ['--ch' as string]: ch.color }}>
      <button className={`cap listenkey ${listening && canListen ? 'on' : ''}`} disabled={!canListen || !!ch.announce} onClick={() => engine.setListen(ch.id, !listening)}>
        <i className={`led green ${listening && canListen ? 'on' : ''}`} />{!canListen ? 'NO RX' : ch.announce ? 'ALWAYS ON' : 'LISTEN'}
      </button>
      <div className="lcd legend">
        {engine.spatial.on && <span className="pantick" title={`Stereo position ${Math.round(engine.channelPan(ch.id) * 100)}`}><i style={{ left: `${(engine.channelPan(ch.id) + 1) * 50}%` }} /></span>}
        <div className="lg-top">
          <span className="lg-name">{ch.name}</span>
          {ch.ifb && <span className="lg-tag" title="Interrupt foldback: ducks the program feed for listeners">IFB</span>}
          {ch.announce && <span className="lg-tag" title="Stage announce: everyone hears it, it cannot be muted, and it ducks everything else">ANNOUNCE</span>}
        </div>
        {!!ch.groups?.length && <div className="lg-grp" title={`Groups on this channel: ${ch.groups.join(', ')}`}>{ch.groups.join(' · ')}</div>}
        <div className="lg-sub">
          {calling
            ? <span className="blink" title="Click to answer" style={{ cursor: 'pointer' }} onClick={() => engine.ackCall(ch.id)}>CALL ▸ {(caller || 'SOMEONE').toUpperCase()}</span>
            : out ? <span className={out.state === 'answered' ? '' : 'dim'}>{out.state === 'answered' ? `SEEN ▸ ${(out.by || '').toUpperCase()}` : 'CALL SENT'}</span>
            : alert ? <span className={`blink alert-text ${alert.level}`}>{alert.level === 'warn' ? '▲' : '●'} {alert.text.toUpperCase()}</span>
            : engine.musicError && ch.canMusic && carriesMusic ? <span className="alert-text warn">{engine.musicError.toUpperCase()}</span>
            : talkers.length ? talkers.map(t => <span key={t}>{t.toUpperCase()}</span>)
            : musicNow.length ? <span>♪ {musicNow.join(', ').toUpperCase()}</span>
            : <span className="dim">{canTalk ? 'READY' : 'LISTEN ONLY'}</span>}
        </div>
      </div>
      <div className="keyrow">
      <button
        className={`cap talkkey ${talking ? 'on' : ''}`}
        disabled={!canTalk}
        title={canTalk ? 'Hold to talk' : 'Listen only'}
        onPointerDown={e => { (e.target as HTMLElement).setPointerCapture(e.pointerId); navigator.vibrate?.(10); engine.press(ch.id) }}
        onPointerUp={() => engine.release(ch.id)}
        onPointerCancel={() => engine.release(ch.id)}
      ><i className={`led red ${talking ? 'on' : ''}`} />TALK</button>
      <Fader mini label={`${ch.name} level`} value={engine.channelLevel(ch.id)} min={0} max={1}
            onChange={v => engine.setChannelLevel(ch.id, v)} readout={`${Math.round(engine.channelLevel(ch.id) * 100)}`} />
      </div>
      <div className="subkeys">
        <button className="cap sm" disabled={!canTalk} onClick={() => engine.toggleLatch(ch.id)}>
          <i className={`led amber ${latched ? 'on' : ''}`} />LATCH
        </button>
        <button className="cap sm" disabled={!canTalk} onClick={() => engine.callChannel(ch.id)}>
          <i className={`led amber ${calling ? 'on blink' : out ? 'on' : ''}`} />CALL
        </button>
      </div>
      {carriesMusic && ch.canMusic && <MusicControls ch={ch} engine={engine} prefs={prefs} patch={patch} devices={devices} />}
    </div>
  )
}

/** Program feed key: LCD, LED meter, volume knob and a listen key. */
function ProgramKey({ engine }: { engine: CommsEngine }) {
  const st = engine.programState
  const state = st === 'live' ? 'LIVE' : st === 'connecting' ? 'CONNECTING' : st === 'error' ? 'OFFLINE' : 'OFF'
  return (
    <div className={`keymod program ${engine.ducked ? 'ducked' : ''}`} style={{ ['--ch' as string]: '#a78bfa' }}>
      <button className="cap listenkey" onClick={() => engine.toggleProgramMute()}>
        <i className={`led green ${engine.programMuted ? '' : 'on'}`} />{engine.programMuted ? 'MUTED' : 'LISTEN'}
      </button>
      <div className="lcd legend">
        <div className="lg-top">
          <span className="lg-num">▶</span>
          <span className="lg-name">{engine.program!.name}</span>
          <span className={`lg-tag ${st}`}>{state}</span>
        </div>
        <div className="lg-sub">
          {engine.ducked ? <span className="blink">DUCKED · IFB</span>
            : st === 'error' ? <span className="dim">{engine.programError.toUpperCase()}</span> : <span className="dim">PROGRAM FEED</span>}
        </div>
      </div>
      <div className="pgm-mid">
        <LedMeter engine={engine} source="program" />
        <Fader label="LEVEL" value={engine.programVolume} min={0} max={1} onChange={v => engine.setProgramVolume(v)} readout={`${Math.round(engine.programVolume * 100)}`} />
      </div>
    </div>
  )
}

/**
 * Sender controls for music on a channel: where the music comes from, the player link box with OPEN and START right
 * beside it, a level meter and STOP. Shown to people with Talk on a channel that carries music.
 */
function MusicControls({ ch, engine, prefs, patch, devices, meter }: {
  ch: Channel; engine: CommsEngine; prefs: Prefs; patch: (p: Partial<Prefs>) => void; devices: MediaDeviceInfo[]; meter?: boolean
}) {
  const sending = engine.musicSending(ch.id)
  const [opened, setOpened] = useState(false) // the link was opened by START; the next press shares its audio
  useEffect(() => { if (sending) setOpened(false) }, [sending])
  const canShare = typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  const inputs = devices.filter(d => d.kind === 'audioinput')
  // Default source: the channel's own stream when it has one, otherwise the computer's audio.
  const chosen = prefs.musicSrcBy[ch.id] ?? (ch.stream ? 'stream' : 'display')
  // The link box starts with the channel's player link (set in channel setup); the sender can change it.
  const link = prefs.musicLinkBy[ch.id] ?? ch.link ?? ''
  const validLink = /^https?:\/\//i.test(link.trim())
  const source = (): MusicSource => (chosen === 'stream' ? { kind: 'stream' } : chosen === 'display' ? { kind: 'display' } : { kind: 'device', deviceId: chosen })
  const showLinkRow = chosen === 'display' && !sending
  return (
    <div className="musiccontrols">
      <label className="musicsrc">
        <select value={chosen} disabled={sending} onChange={e => patch({ musicSrcBy: { ...prefs.musicSrcBy, [ch.id]: e.target.value } })} title="Where the music comes from">
          {ch.stream && <option value="stream">Channel stream</option>}
          {canShare && <option value="display">Computer / tab audio (share)</option>}
          {inputs.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Input ${i + 1}`}</option>)}
        </select>
      </label>
      {showLinkRow && (
        <div className="musiclink">
          <input value={link} onChange={e => patch({ musicLinkBy: { ...prefs.musicLinkBy, [ch.id]: e.target.value } })} spellCheck={false}
            placeholder="Paste a YouTube / Spotify link" title="OPEN shows the link in its own window. Play it there, then press START and pick that window with Share audio ticked." />
          <div className="musicbtns">
            {opened && validLink && (
              <button type="button" className="cap sm" title="Open the link in its own window again"
                onClick={() => window.open(link.trim(), 'arena-music-player', 'popup=yes,width=960,height=600')}>OPEN</button>
            )}
            <button type="button" className="cap sm"
              title={validLink && !opened ? 'Open the link in its own window and play it' : "Share that window's audio onto the channel"}
              onClick={() => {
                // The browser needs a separate click to share audio, so with a link: START opens it, GO LIVE shares it.
                if (validLink && !opened) { window.open(link.trim(), 'arena-music-player', 'popup=yes,width=960,height=600'); setOpened(true) }
                else void engine.startMusic(ch.id, source())
              }}><i className="led green" />{validLink && opened ? 'GO LIVE' : 'START'}</button>
          </div>
        </div>
      )}
      {meter && <div className="pgm-mid"><LedMeter engine={engine} source="music" channel={ch.id} /></div>}
      {!showLinkRow && (
        <div className="subkeys one">
          <button className={`cap sm ${sending ? 'on' : ''}`} onClick={() => (sending ? engine.stopMusic(ch.id) : void engine.startMusic(ch.id, source()))}>
            <i className={`led ${sending ? 'red on' : 'green'}`} />{sending ? 'STOP MUSIC' : 'START MUSIC'}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * A music-only channel (the Program feed). Just a listen switch and a volume knob; the music itself is started from the
 * channel's settings in the admin page (server player) or by the gateway.
 */
function MusicKey({ ch, engine }: { ch: Channel; engine: CommsEngine }) {
  const listening = engine.listen.has(ch.id)
  return (
    <div className={`keymod music ${engine.ducked && !ch.noDuck ? 'ducked' : ''}`} style={{ ['--ch' as string]: ch.color }}>
      <button className="cap listenkey" disabled={!ch.canListen} onClick={() => engine.setListen(ch.id, !listening)}>
        <i className={`led green ${listening ? 'on' : ''}`} />{listening ? 'LISTEN' : 'MUTED'}
      </button>
      <div className="lcd legend">
        <div className="lg-top">
          <span className="lg-num">♪</span>
          <span className="lg-name">{ch.name}</span>
        </div>
        {!!ch.groups?.length && <div className="lg-grp" title={`Groups on this channel: ${ch.groups.join(', ')}`}>{ch.groups.join(' · ')}</div>}
      </div>
      <div className="pgm-mid">
        <Fader label="LEVEL" value={engine.channelLevel(ch.id)} min={0} max={1}
          onChange={v => engine.setChannelLevel(ch.id, v)} readout={`${Math.round(engine.channelLevel(ch.id) * 100)}`} />
      </div>
    </div>
  )
}

function Person({ p, engine }: { p: PeerInfo; engine: CommsEngine }) {
  const target = `u:${p.id}`
  const direct = engine.talkSet.has(target)
  const calling = engine.callActive(target)
  const out = engine.callOutState(target)
  const names = p.talk.map(t => engine.channels.find(c => c.id === t)?.name ?? (t === `u:${engine.myId}` ? 'YOU' : 'DIRECT'))
  const linked = engine.peerLinked(p.id)
  const rtt = engine.peerRtt(p.id)
  return (
    <div className={`person ${names.length ? 'active' : ''} ${calling ? 'calling' : ''}`}>
      <i className={`led green ${linked ? 'on' : ''}`} title={linked ? 'audio link up' : 'waiting for link'} />
      <div className="pname">{p.name}<em>{p.role}</em>
        {names.length > 0 && <div className="ptalk">▸ {names.join(', ')}</div>}
      </div>
      {rtt != null && <span className="rtt">{rtt}ms</span>}
      <button className="cap sm" title={calling ? 'Click to answer this call' : 'Call light: get this person to look'} onClick={() => calling ? engine.ackCall(target) : engine.callUser(p.id)}>
        <i className={`led amber ${calling ? 'on blink' : out ? 'on' : ''}`} />{calling ? 'ANSWER' : out?.state === 'answered' ? 'SEEN' : 'CALL'}
      </button>
      <button className="cap sm direct"
        onPointerDown={e => { (e.target as HTMLElement).setPointerCapture(e.pointerId); engine.press(target) }}
        onPointerUp={() => engine.release(target)}
        onPointerCancel={() => engine.release(target)}><i className={`led red ${direct ? 'on' : ''}`} />DIRECT</button>
    </div>
  )
}

// ── Controls ─────────────────────────────────────────────────────────────────
/** Volume control drawn as a bar of LED segments: drag or click to set it. `mini` is the tall per-key version. */
function Fader({ label, value, min, max, onChange, readout, mini }: {
  label: string; value: number; min: number; max: number; onChange: (v: number) => void; readout: string; mini?: boolean
}) {
  const bar = useRef<HTMLDivElement>(null)
  const n = mini ? 14 : 30
  const frac = (value - min) / (max - min)
  const lit = Math.round(frac * n)
  const setFrom = (e: React.PointerEvent) => {
    const r = bar.current!.getBoundingClientRect()
    const f = mini ? 1 - (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width
    onChange(min + Math.min(1, Math.max(0, f)) * (max - min))
  }
  const step = (max - min) / 20
  return (
    <div className={`fader ${mini ? 'mini' : ''}`} title={`${label}: ${readout}`}>
      {!mini && <div className="fhead"><span className="kname">{label}</span><span className="kread">{readout}</span></div>}
      <div ref={bar} className="ledbar" role="slider" tabIndex={0} aria-label={label} aria-orientation={mini ? 'vertical' : 'horizontal'}
        aria-valuemin={min} aria-valuemax={max} aria-valuenow={+value.toFixed(2)}
        onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); setFrom(e) }}
        onPointerMove={e => { if (e.buttons) setFrom(e) }}
        onKeyDown={e => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowRight') { e.preventDefault(); onChange(Math.min(max, value + step)) }
          if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') { e.preventDefault(); onChange(Math.max(min, value - step)) }
        }}>
        {Array.from({ length: n }, (_, i) => <i key={i} className={i < lit ? 'on' : ''} />)}
      </div>
    </div>
  )
}

/** Segmented LED level bar for the microphone or the program feed. */
function LedMeter({ engine, source, channel, title }: { engine: CommsEngine; source: 'mic' | 'program' | 'music' | 'out'; channel?: string; title?: string }) {
  const bar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let raf = 0
    const tick = () => {
      const level = source === 'mic' ? engine.micLevel() : source === 'out' ? Math.min(1, Math.max(...engine.outLevels()) * 2) : source === 'music' ? engine.musicSendLevel(channel ?? '') : engine.programLevel()
      if (bar.current) bar.current.style.width = `${Math.round(level * 100)}%`
      raf = requestAnimationFrame(tick)
    }
    tick()
    return () => cancelAnimationFrame(raf)
  }, [engine, source, channel])
  return <div className="ledmeter" title={title}><div ref={bar} /></div>
}

function StatusPill({ engine }: { engine: CommsEngine }) {
  const s = engine.status
  const label = s === 'connected' ? `Connected · ${engine.media.toUpperCase()}` : s === 'reconnecting' ? 'Reconnecting…' : s === 'connecting' ? 'Connecting…' : s === 'error' ? 'Error' : 'Offline'
  return <span className={`pill ${s}`}>{label}</span>
}

function Settings({ engine, prefs, patch, devices, onClose }: {
  engine: CommsEngine; prefs: Prefs; patch: (p: Partial<Prefs>) => void; devices: MediaDeviceInfo[]; onClose: () => void
}) {
  const mics = devices.filter(d => d.kind === 'audioinput')
  const spks = devices.filter(d => d.kind === 'audiooutput')
  return (
    <div className="drawer">
      <div className="drawer-head"><h2 className="lcd">Audio</h2><button className="btn ghost" onClick={onClose}>Close</button></div>
      <label>Microphone
        <select value={prefs.micId} onChange={e => { patch({ micId: e.target.value }); void engine.setMic(e.target.value, prefs.echoCancel) }}>
          <option value="">System default</option>
          {mics.map(d => <option key={d.deviceId} value={d.deviceId}>{d.label || 'Microphone'}</option>)}
        </select>
      </label>
      <label>Speaker / headset
        <select value={prefs.spkId} disabled={!canPickSpeaker} onChange={e => { patch({ spkId: e.target.value }); engine.setSpeaker(e.target.value) }}>
          <option value="">System default</option>
          {spks.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Speaker ${i + 1}`}</option>)}
        </select>
        {!canPickSpeaker && <span className="muted">This browser can only use the system default output. Use Chrome or the desktop app to pick one.</span>}
      </label>
      <label>Mic gain
        <input type="range" min={0} max={2} step={0.05} value={engine.micVolume} onChange={e => engine.setMicVolume(+e.target.value)} />
      </label>
      <label>Listen volume
        <input type="range" min={0} max={1} step={0.01} value={engine.masterVolume} onChange={e => engine.setMasterVolume(+e.target.value)} />
      </label>
      <label>Program feed URL <span className="muted">(applies on next join)</span>
        <input value={prefs.programUrl} onChange={e => patch({ programUrl: e.target.value })} placeholder="http://host:8889/stream/whep" />
      </label>
      <label className="check">
        <input type="checkbox" checked={prefs.echoCancel}
          onChange={e => { patch({ echoCancel: e.target.checked }); void engine.setMic(prefs.micId, e.target.checked) }} />
        Echo cancellation &amp; noise suppression
      </label>
      <label className="check" title="Your microphone is only open while you are talking. The first press after idle starts the mic, so the very first syllable can be clipped.">
        <input type="checkbox" checked={prefs.micRelease} onChange={e => patch({ micRelease: e.target.checked })} />
        Only use the microphone while I am talking
      </label>
      <fieldset className="look">
        <legend>Arena alerts</legend>
        <label className="check"><input type="checkbox" checked={prefs.speakAlerts} onChange={e => patch({ speakAlerts: e.target.checked })} />Speak stream alerts ("Camera 2 feed lost")</label>
        <label className="check"><input type="checkbox" checked={prefs.alertTones} onChange={e => patch({ alertTones: e.target.checked })} />Play alert tones</label>
      </fieldset>
      <fieldset className="look">
        <legend>Spatial audio</legend>
        <label className="check"><input type="checkbox" checked={prefs.spatial} onChange={e => patch({ spatial: e.target.checked })} />Place each channel in the stereo field (best with headphones)</label>
        {prefs.spatial && <>
          <label>Spread: {Math.round(prefs.spread * 100)}%
            <input type="range" min={0.2} max={1} step={0.05} value={prefs.spread} onChange={e => patch({ spread: +e.target.value })} />
          </label>
          {engine.channels.filter(c => !c.music).map(c => (
            <label key={c.id} className="panrow">
              <span><i className="swatch-dot" style={{ background: c.color }} />{c.name}</span>
              <input type="range" min={-1} max={1} step={0.05} value={prefs.pans[c.id] ?? engine.autoPan(c.id)}
                onChange={e => patch({ pans: { ...prefs.pans, [c.id]: +e.target.value } })} aria-label={`${c.name} position`} />
            </label>
          ))}
          <button type="button" className="btn sm" onClick={() => patch({ pans: {} })}>Reset positions</button>
        </>}
      </fieldset>
      <fieldset className="look">
        <legend>Panel look</legend>
        <label>Key size
          <select value={prefs.density} onChange={e => patch({ density: e.target.value as Prefs['density'] })}>
            <option value="compact">Compact (more keys)</option>
            <option value="comfortable">Comfortable (bigger keys)</option>
          </select>
        </label>
        <label>Display colour
          <div className="swatches">
            {(Object.keys(LCD_COLORS) as (keyof typeof LCD_COLORS)[]).map(k => (
              <button key={k} type="button" className={`swatch ${prefs.lcdColor === k ? 'on' : ''}`} title={k}
                style={{ ['--sw' as string]: LCD_COLORS[k][0] }} onClick={() => patch({ lcdColor: k })} />
            ))}
          </div>
        </label>
        <label>Display brightness
          <input type="range" min={0.3} max={1} step={0.05} value={prefs.lcdBright} onChange={e => patch({ lcdBright: +e.target.value })} />
        </label>
        <label className="check"><input type="checkbox" checked={prefs.night} onChange={e => patch({ night: e.target.checked })} />Night mode (dim the whole panel)</label>
      </fieldset>
      <p className="muted small">Keys 1–9 hold-to-talk on that channel. LATCH keeps a channel open hands-free.</p>
    </div>
  )
}
