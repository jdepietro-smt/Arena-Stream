import { Room, RoomEvent, Track, RemoteAudioTrack, LocalTrackPublication } from 'livekit-client'

// Arena Comms engine: signaling socket + WebRTC audio mesh + talk/listen routing.
//
// Audio graph:   mic -> micGain -+-> analyser (meter)
//                                +-> peerGain[a] -> dest[a] -> RTCPeerConnection[a]
//                                +-> peerGain[b] -> dest[b] -> RTCPeerConnection[b]
// A peer's gain is 1 only while I'm talking on a channel that peer listens to
// (or talking directly to them), so nothing but silence is ever sent otherwise.

export interface Channel { id: string; name: string; color: string; ifb?: boolean; announce?: boolean; music?: boolean; withMusic?: boolean; stream?: boolean; link?: string; noDuck?: boolean; duck?: number; gainDb?: number; talkGainDb?: number; canTalk: boolean; canListen: boolean; canMusic?: boolean
  /** The groups that may use this channel, shown under its name on the key. */
  groups?: string[] }
export type MediaMode = 'mesh' | 'sfu'
/** Where the music I send comes from: an input device (virtual cable / loopback) or shared tab/system audio. */
export type MusicSource = { kind: 'device'; deviceId: string } | { kind: 'display' } | { kind: 'stream' } | { kind: 'node'; node: AudioNode }
interface MusicTx {
  /** Capture sources have a MediaStream; the channel's stream URL is played through an audio element instead. */
  stream: MediaStream | null; el: HTMLAudioElement | null; src: AudioNode; gain: GainNode
  /** A node the caller feeds (the gateway's stereo mix): what `src` is fed from. */
  from?: AudioNode
  /** Watchdog for the channel stream (see startMusic). */
  watch?: ReturnType<typeof setInterval>
  dest: MediaStreamAudioDestinationNode; an: AnalyserNode; buf: Float32Array<ArrayBuffer>
}
export type StreamState = 'unknown' | 'live' | 'down' | 'stalled'
export interface ArenaStream { id: string; name: string; channel: string | null; state: StreamState }
export interface ArenaAlert { text: string; level: 'warn' | 'ok'; at: number; stream: string | null }
export type ProgramState = 'off' | 'connecting' | 'live' | 'error'
export interface PeerInfo { id: string; name: string; role: string; talk: string[]; listen: string[]; gateway?: boolean }
export interface ConnectionTestResult {
  verdict: 'ready' | 'risky' | 'poor'
  lossPct: number; rttAvgMs: number; rttMaxMs: number; jitterMs: number; via: string; packets: number; notes: string[]
}
export type Status = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'

export interface JoinOptions {
  url: string
  /** Other servers to fall over to, in order, when `url` cannot be reached (a standby server, or one inside the venue). */
  backupUrls?: string[]
  name: string
  /** 'accounts': sign in with username/password. 'open': pick a name and a group. */
  auth: 'accounts' | 'open'
  username?: string
  password?: string
  /** A session token from an earlier sign-in: rejoin without the password. */
  token?: string
  group?: string
  pin: string
  micId?: string
  echoCancel: boolean
  /** Gateway mode: no microphone/speakers; audio enters and leaves through per-channel buses (SFU only). */
  gateway?: boolean
  /** Gateway mode: this app's stable id, so the server can list it as online or offline. */
  gatewayId?: string
  /** Overrides the server-provided program feed (WHEP URL). */
  programUrl?: string
}

interface Peer {
  info: PeerInfo
  pc: RTCPeerConnection
  gain: GainNode
  dest: MediaStreamAudioDestinationNode
  voice: Voice | null
  initiator: boolean
  rttMs: number | null
  connState: RTCPeerConnectionState
}

type SinkCtx = { setSinkId?: (id: string) => Promise<void> }
type SinkAudio = HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }

/** One remote talker as heard here: source -> stereo pan -> level -> output bus. */
interface Voice {
  src: MediaStreamAudioSourceNode
  mono: GainNode
  pan: StereoPannerNode
  gain: GainNode
  hold: HTMLAudioElement // Chromium only feeds remote WebRTC audio to WebAudio if an element holds the stream
  ch: string             // SFU: the channel this track carries ('' = direct); mesh: unused
}

export interface SpatialConfig { on: boolean; spread: number; overrides: Record<string, number> }

const isUser = (t: string) => t.startsWith('u:')

/** Low-latency Opus: mono, 32 kbps, FEC + DTX, 10 ms minimum packet time. */
export function tuneOpus(sdp: string): string {
  const m = /a=rtpmap:(\d+) opus\/48000\/2/.exec(sdp)
  if (!m) return sdp
  const pt = m[1]
  const params = 'minptime=10;useinbandfec=1;usedtx=1;stereo=0;sprop-stereo=0;maxaveragebitrate=32000'
  const fmtp = new RegExp(`a=fmtp:${pt} [^\\r\\n]*`)
  if (fmtp.test(sdp)) return sdp.replace(fmtp, `a=fmtp:${pt} ${params}`)
  return sdp.replace(m[0], `${m[0]}\r\na=fmtp:${pt} ${params}`)
}

/** ws://host:8900 -> http://host:8900 (for /info and the admin page). */
export function httpBase(wsUrl: string): string {
  return wsUrl.trim().replace(/^ws(s?):/i, 'http$1:').replace(/\/+$/, '')
}

export class CommsEngine {
  status: Status = 'idle'
  error = ''
  myId = ''
  channels: Channel[] = []
  /** Gateway only: each group and the channels it can use. */
  groups: { id: string; name: string; channels: string[] }[] = []
  myName = ''
  myTitle = ''
  isAdmin = false
  listen = new Set<string>()
  held = new Set<string>()
  latched = new Set<string>()
  peers = new Map<string, Peer>()
  /** channel id -> {from, at} of the latest call signal */
  calls = new Map<string, { from: string; at: number; name?: string }>()
  /** Calls I have sent: key is a channel id or `u:<peer id>`; `by` is who has answered. */
  callOut = new Map<string, { at: number; by?: string; byAt?: number }>()
  /** Gateway only: called for every call signal that reaches this gateway (key = channel id, '*' for an all-call). */
  onCallSignal: ((key: string, from: string) => void) | null = null
  private callLights = false
  /** Gateway only: ask the server to send this gateway the call signals (it has hardware call lights to drive). */
  setCallLights(on: boolean) {
    this.callLights = on
    if (this.welcomed) this.send({ type: 'call-lights', on })
  }
  serverRttMs: number | null = null
  /** Session token for rejoining after a reload (accounts mode), and the code of the last error. */
  sessionToken: string | null = null
  errorCode = ''
  /** Who is sending on each music channel I may hear: channel id -> (peer id -> name). */
  musicSenders = new Map<string, Map<string, string>>()
  musicError = ''
  /** How many audio tracks this session has published (a count that keeps climbing means tracks are being re-published). */
  publishCount = 0
  /** Secret that lets the server relay a music channel's stream URL to me (sent at join). */
  private musicKey = ''
  private musicRx = new Map<string, { ch: string; src: MediaStreamAudioSourceNode; hold: HTMLAudioElement }>()
  private musicRxGain = new Map<string, GainNode>()
  private musicTx = new Map<string, MusicTx>()
  private musicPubs = new Map<string, LocalTrackPublication>()
  /** Arena stream health, pushed by the server's stream monitor. */
  streams: ArenaStream[] = []
  /** Latest alert per channel ('' = not tied to a channel). */
  private alerts = new Map<string, ArenaAlert>()
  speakAlerts = true
  alertTones = true
  media: MediaMode = 'mesh'
  program: { name: string; url: string } | null = null
  programState: ProgramState = 'off'
  programError = ''
  programVolume = 0.8
  programMuted = false
  /** True while an IFB channel I listen to has a talker: program is ducked. */
  ducked = false
  masterVolume = 1
  /** Spatial audio: spread channels across the stereo field (key order, or per-channel overrides). */
  spatial: SpatialConfig = { on: false, spread: 0.7, overrides: {} }
  /** Per-channel listen level (0..1, default 1): the knob on each key. */
  private chLevels = new Map<string, number>()
  micVolume = 1

  private version = 0
  private listeners = new Set<() => void>()
  private ws: WebSocket | null = null
  private opts: JoinOptions | null = null
  private ice: RTCIceServer[] = []
  private ctx: AudioContext | null = null
  private micStream: MediaStream | null = null
  private micSrc: MediaStreamAudioSourceNode | null = null
  private micGain: GainNode | null = null
  /** Release the microphone device while nobody is being talked to (see syncMic). */
  micIdleRelease = true
  private micIdleTimer: ReturnType<typeof setTimeout> | null = null
  private micOpening: Promise<void> | null = null
  private analyser: AnalyserNode | null = null
  private meterBuf: Float32Array<ArrayBuffer> | null = null
  private spkId = ''
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private statsTimer: ReturnType<typeof setInterval> | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private lastPong = 0
  /** Has the server accepted this join yet? Until it has, a closing socket means 'cannot reach it', not 'dropped'. */
  private welcomed = false
  private failedOpens = 0
  /** Listener jitter buffer (ms): grows when the link loses packets, shrinks back after a clean spell. */
  jitterTarget = 80
  private sfuRx = new Map<string, RTCRtpReceiver>()
  private tune = { txLost: 0, txSent: 0, lost: 0, received: 0, concealed: 0, samples: 0, cleanSince: 0, ready: false }
  private rejoinAttempts = 0
  /** Which of [url, ...backupUrls] is in use. 0 is the main server. */
  private urlIdx = 0
  private failbackTimer: ReturnType<typeof setInterval> | null = null
  private serverUrls(): string[] {
    const o = this.opts
    return o ? [o.url, ...(o.backupUrls ?? [])].map(u => u.trim()).filter(Boolean) : []
  }
  /** True while connected to a backup server because the main one cannot be reached. */
  get usingBackup(): boolean { return this.urlIdx > 0 && this.status !== 'idle' }
  /** The server this session is using. */
  get activeUrl(): string { const u = this.serverUrls(); return u[this.urlIdx % Math.max(1, u.length)] ?? '' }
  /** While on a backup, look for the main server every 30 s and move back as soon as it answers. */
  private armFailback() {
    if (this.failbackTimer) clearInterval(this.failbackTimer)
    this.failbackTimer = null
    if (this.urlIdx === 0 || this.serverUrls().length < 2) return
    this.failbackTimer = setInterval(() => {
      if (this.stopped || this.status !== 'connected' || this.urlIdx === 0) return
      let probe: WebSocket
      try { probe = new WebSocket(this.serverUrls()[0]) } catch { return }
      const giveUp = setTimeout(() => probe.close(), 4000)
      probe.onerror = () => {}
      probe.onopen = () => {
        clearTimeout(giveUp)
        probe.close()
        if (this.stopped || this.urlIdx === 0) return
        this.urlIdx = 0 // the main server is back: rejoin it
        this.ws?.close()
      }
    }, 30_000)
  }
  private mediaStall: ReturnType<typeof setTimeout> | null = null
  private wantMuted = new Set<string>()
  private stopped = true
  private room: Room | null = null
  private sfuGains = new Map<string, GainNode>()
  private rxBus = new Map<string, GainNode>()
  private txBus = new Map<string, GainNode>()
  private gwSrc = new Map<string, { src: MediaStreamAudioSourceNode; hold: HTMLAudioElement }>()
  private sfuPubs = new Map<string, LocalTrackPublication>()
  private sfuSync: Promise<void> = Promise.resolve()
  private sfuVoices = new Map<string, Voice>()
  private mix: GainNode | null = null
  private mixAn: [AnalyserNode, AnalyserNode] | null = null
  private mixBuf = new Float32Array(512)
  private duckLevel = 1
  private duckTimer: ReturnType<typeof setTimeout> | null = null
  private progPc: RTCPeerConnection | null = null
  private progLocation: string | null = null
  private progWanted = false
  private progRetry: ReturnType<typeof setTimeout> | null = null
  private progHold: HTMLAudioElement | null = null
  private progOut: SinkAudio | null = null
  private progSrc: MediaStreamAudioSourceNode | null = null
  private progGain: GainNode | null = null
  private progAnalyser: AnalyserNode | null = null
  private progBuf: Float32Array<ArrayBuffer> | null = null
  private progPackets = -1
  private progMovedAt = 0

  // ── external-store plumbing for React ──────────────────────────────────────
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }
  getVersion = () => this.version
  private emit() { this.version++; this.listeners.forEach(f => f()) }

  /** The audio context (gateways wire ports and devices straight into it). */
  get audioContext(): AudioContext | null { return this.ctx }

  /** Gateway: mix of everyone talking on this channel, as heard by the gateway. */
  channelRx(ch: string): GainNode {
    let g = this.rxBus.get(ch)
    if (!g) { g = this.ctx!.createGain(); this.rxBus.set(ch, g) }
    return g
  }

  /** Gateway: connect a port's input here; it is sent to the channel while the gateway is keyed (press/release). */
  channelTx(ch: string): GainNode {
    let g = this.txBus.get(ch)
    if (!g) { g = this.ctx!.createGain(); this.txBus.set(ch, g) }
    return g
  }

  get talkSet(): Set<string> { return new Set([...this.held, ...this.latched]) }
  get me(): { id: string } { return { id: this.myId } }

  // ── lifecycle ──────────────────────────────────────────────────────────────
  async join(opts: JoinOptions, mutedChannels: string[] = [], levels: Record<string, number> = {}) {
    this.leave()
    this.opts = opts
    this.stopped = false
    this.wantMuted = new Set(mutedChannels)
    this.chLevels = new Map(Object.entries(levels))
    this.status = 'connecting'
    this.error = ''
    this.errorCode = ''
    this.welcomed = false
    this.failedOpens = 0
    this.urlIdx = 0
    this.emit()
    try {
      await this.initAudio(opts.micId, opts.echoCancel)
    } catch (e) {
      this.fatal(`Microphone unavailable: ${(e as Error).message}`)
      return
    }
    this.openSocket()
  }

  leave() {
    this.stopped = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.teardownSession()
    this.ws?.close()
    this.ws = null
    if (this.failbackTimer) clearInterval(this.failbackTimer)
    this.failbackTimer = null
    this.stopProgram()
    this.progGain = null
    this.progAnalyser = null
    this.progOut = null
    this.stopAllMusic(false)
    this.musicSenders.clear()
    this.musicRxGain.clear()
    if (this.micIdleTimer) clearTimeout(this.micIdleTimer)
    this.micIdleTimer = null
    this.closeMic()
    this.ctx?.close().catch(() => {})
    this.ctx = null
    this.rxBus.clear()
    this.txBus.clear()
    this.mix = null
    this.mixAn = null
    this.streams = []
    this.alerts.clear()
    this.micGain = null
    this.analyser = null
    this.held.clear()
    this.latched.clear()
    this.status = 'idle'
    this.emit()
  }

  private fatal(message: string) {
    this.stopped = true
    this.teardownSession()
    this.ws?.close()
    this.ws = null
    this.status = 'error'
    this.error = message
    this.emit()
  }

  private teardownSession() {
    for (const id of [...this.peers.keys()]) this.dropPeer(id)
    this.pendingInfo.clear()
    void this.closeSfu()
    if (this.statsTimer) clearInterval(this.statsTimer)
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.statsTimer = this.pingTimer = null
    if (this.mediaStall) clearTimeout(this.mediaStall)
    this.mediaStall = null
  }

  // ── audio input / output ───────────────────────────────────────────────────
  private async initAudio(micId: string | undefined, echoCancel: boolean) {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
      if (this.spkId && !this.opts?.gateway) void (this.ctx as unknown as SinkCtx).setSinkId?.(this.spkId)?.catch?.(() => {})
    }
    // A page reload has no user gesture yet, so the browser may keep the context suspended; resume() would then
    // wait for the first click. Don't block joining on it: the UI asks for a click (see audioBlocked).
    this.ctx.onstatechange = () => this.emit()
    void this.ctx.resume().catch(() => {})
    if (this.opts?.gateway) {
      // Gateways take audio from ports, not a mic; keep a silent micGain so shared code paths still work.
      if (!this.micGain) this.micGain = this.ctx.createGain()
      return
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: micId ? { exact: micId } : undefined,
        echoCancellation: echoCancel,
        noiseSuppression: echoCancel,
        autoGainControl: false,
        channelCount: 1,
      },
    })
    this.micStream?.getTracks().forEach(t => t.stop())
    this.micSrc?.disconnect()
    this.micStream = stream
    if (!this.micGain) {
      this.micGain = this.ctx.createGain()
      this.micGain.gain.value = this.micVolume
      this.analyser = this.ctx.createAnalyser()
      this.analyser.fftSize = 512
      this.meterBuf = new Float32Array(this.analyser.fftSize)
      this.micGain.connect(this.analyser)
    }
    this.micSrc = this.ctx.createMediaStreamSource(stream)
    this.micSrc.connect(this.micGain)
  }

  async setMic(micId: string, echoCancel: boolean) {
    if (this.opts) { this.opts.micId = micId; this.opts.echoCancel = echoCancel }
    if (this.ctx) await this.initAudio(micId, echoCancel)
    this.syncMic()
  }

  /**
   * With micIdleRelease on, the microphone device is only open while I'm talking (held or latched,
   * on a channel or directly) plus a short linger so quick re-presses don't reopen it. Everything
   * downstream stays wired to micGain, so reopening just feeds it again. The cost is a small delay
   * on the first press after idle while the device starts. With it off, the mic stays open as before.
   */
  syncMic() {
    if (!this.ctx || this.opts?.gateway) return
    const timer = this.micIdleTimer
    if (!this.micIdleRelease || this.talkSet.size > 0) {
      if (timer) { clearTimeout(timer); this.micIdleTimer = null }
      if (!this.micStream) void this.openMic()
      return
    }
    if (this.micStream && !timer) {
      this.micIdleTimer = setTimeout(() => {
        this.micIdleTimer = null
        if (this.micIdleRelease && this.talkSet.size === 0) this.closeMic()
      }, 1200)
    }
  }

  private openMic(): Promise<void> {
    if (this.micOpening) return this.micOpening
    this.micOpening = this.initAudio(this.opts?.micId, this.opts?.echoCancel ?? true)
      .catch(e => {
        if (!this.ctx) { this.micStream?.getTracks().forEach(t => t.stop()); this.micStream = null } // left while opening
        else console.warn('[comms] could not reopen the microphone', e)
      })
      .finally(() => { this.micOpening = null })
    return this.micOpening
  }

  private closeMic() {
    this.micStream?.getTracks().forEach(t => t.stop())
    this.micStream = null
    this.micSrc?.disconnect()
    this.micSrc = null
  }

  setSpeaker(id: string) {
    this.spkId = id
    void (this.ctx as unknown as SinkCtx | null)?.setSinkId?.(id)?.catch?.(() => {})
    this.progOut?.setSinkId?.(id).catch(() => {})
  }

  setMasterVolume(v: number) {
    this.masterVolume = v
    this.applyVolumes()
    this.emit()
  }

  /** The admin's per-channel trim (dB set on the server), as a linear factor. */
  /** The admin's per-channel send trim (dB), applied to my voice on that channel before it leaves this app. */
  talkTrim(ch: string): number { return 10 ** ((this.channels.find(c => c.id === ch)?.talkGainDb ?? 0) / 20) }
  channelTrim(ch: string): number { return 10 ** ((this.channels.find(c => c.id === ch)?.gainDb ?? 0) / 20) }

  channelLevel(ch: string): number { return this.chLevels.get(ch) ?? (this.isMusic(ch) ? 0.6 : 1) }

  setChannelLevel(ch: string, v: number) {
    this.chLevels.set(ch, Math.min(1, Math.max(0, v)))
    this.applyVolumes()
    this.emit()
  }

  /** Levels by channel, for persisting between sessions. */
  channelLevels(): Record<string, number> { return Object.fromEntries(this.chLevels) }

  /**
   * Playback volume = master x channel level. SFU: every remote track is one channel, so it is exact.
   * Mesh: a peer's single stream carries whatever they are talking on, so use the loudest knob among the
   * channels they are talking on that I'm listening to (a direct call to me always plays at full level).
   */
  private peerLevel(info: PeerInfo): number {
    if (info.talk.includes(`u:${this.myId}`)) return 1
    const levels = info.talk.filter(t => !isUser(t) && this.listen.has(t)).map(t => this.channelLevel(t) * this.channelTrim(t))
    const base = levels.length ? Math.max(...levels) : 1
    return info.talk.some(t => this.channels.find(c => c.id === t)?.announce) ? base : base * this.announceDuck()
  }

  /** Someone is speaking on a stage-announce channel I hear: everything else drops to this level (1 when nobody is). */
  private announceDuck(): number {
    for (const p of this.roster()) for (const t of p.talk) if (this.channels.find(c => c.id === t)?.announce && this.listen.has(t)) return 0.2
    return 1
  }

  private applyVolumes() {
    const ctx = this.ctx
    if (ctx) {
      const t = ctx.currentTime
      for (const p of this.peers.values()) {
        if (!p.voice) continue
        p.voice.gain.gain.setTargetAtTime(this.masterVolume * this.peerLevel(p.info), t, 0.02)
        p.voice.pan.pan.setTargetAtTime(this.peerPan(p.info), t, 0.02)
      }
      for (const v of this.sfuVoices.values()) {
        const annDuck = v.ch && !this.channels.find(c => c.id === v.ch)?.announce ? this.announceDuck() : 1
        v.gain.gain.setTargetAtTime(this.masterVolume * (v.ch ? this.channelLevel(v.ch) * this.channelTrim(v.ch) * annDuck : 1), t, 0.02)
        v.pan.pan.setTargetAtTime(v.ch ? this.channelPan(v.ch) : 0, t, 0.02)
      }
    }
    if (this.progOut) this.progOut.volume = this.masterVolume
    this.applyMusicGain()
  }

  // ── spatial audio ──────────────────────────────────────────────────────────
  setSpatial(p: Partial<SpatialConfig>) {
    this.spatial = { ...this.spatial, ...p }
    this.applyVolumes()
    this.emit()
  }

  /** Stereo position −1 (left) … +1 (right) for a channel. */
  channelPan(ch: string): number {
    const { on, spread, overrides } = this.spatial
    if (!on) return 0
    const o = overrides[ch]
    if (typeof o === 'number') return Math.max(-1, Math.min(1, o))
    return this.autoPan(ch)
  }

  /** Default position: channels spread left→right in key order, within ±spread. */
  autoPan(ch: string): number {
    const ids = this.channels.filter(c => !c.music).map(c => c.id)
    const i = ids.indexOf(ch)
    if (i < 0 || ids.length < 2) return 0
    return -this.spatial.spread + 2 * this.spatial.spread * (i / (ids.length - 1))
  }

  /** Mesh: a peer's one stream sits where its loudest-knob active channel sits; direct calls are centred. */
  private peerPan(info: PeerInfo): number {
    if (info.talk.includes(`u:${this.myId}`)) return 0
    const chans = info.talk.filter(t => !isUser(t) && this.listen.has(t))
    if (!chans.length) return 0
    const best = chans.reduce((a, b) => (this.channelLevel(b) > this.channelLevel(a) ? b : a))
    return this.channelPan(best)
  }

  private ensureMix() {
    const ctx = this.ctx!
    if (this.mix) return
    this.mix = ctx.createGain()
    this.mix.connect(ctx.destination)
    const split = ctx.createChannelSplitter(2)
    this.mix.connect(split)
    const l = ctx.createAnalyser(); const r = ctx.createAnalyser()
    l.fftSize = r.fftSize = 512
    split.connect(l, 0); split.connect(r, 1)
    this.mixAn = [l, r]
  }

  private makeVoice(stream: MediaStream, ch = ''): Voice {
    const ctx = this.ctx!
    this.ensureMix()
    const hold = new Audio()
    hold.muted = true
    hold.srcObject = stream
    void hold.play().catch(() => {})
    const src = ctx.createMediaStreamSource(stream)
    // Voices are mono (Opus is upmixed to two identical channels). Fold to mono first, otherwise a hard pan
    // would sum both copies and play twice as loud; x1.414 makes a centred voice as loud as an unpanned one.
    const mono = ctx.createGain()
    mono.channelCount = 1; mono.channelCountMode = 'explicit'; mono.channelInterpretation = 'speakers'
    mono.gain.value = Math.SQRT2
    const pan = ctx.createStereoPanner()
    const gain = ctx.createGain()
    gain.gain.value = 0 // applyVolumes() raises it; avoids a click on first packets
    src.connect(mono).connect(pan).connect(gain).connect(this.mix!)
    return { src, mono, pan, gain, hold, ch }
  }

  private dropVoice(v: Voice) {
    v.src.disconnect(); v.mono.disconnect(); v.pan.disconnect(); v.gain.disconnect()
    v.hold.srcObject = null
  }

  /** Left/right peak of everything being played to the headset, 0..1 (for meters and tests). */
  outLevels(): [number, number] {
    if (!this.mixAn) return [0, 0]
    return this.mixAn.map(an => {
      an.getFloatTimeDomainData(this.mixBuf)
      let peak = 0
      for (const v of this.mixBuf) { const a = Math.abs(v); if (a > peak) peak = a }
      return peak
    }) as [number, number]
  }

  setMicVolume(v: number) {
    this.micVolume = v
    this.micGain?.gain.setTargetAtTime(v, this.ctx?.currentTime ?? 0, 0.01)
    this.emit()
  }

  /** RMS level 0..1 of the (post-gain) microphone, for a meter. */
  micLevel(): number {
    if (!this.analyser || !this.meterBuf) return 0
    this.analyser.getFloatTimeDomainData(this.meterBuf)
    let sum = 0
    for (const s of this.meterBuf) sum += s * s
    return Math.min(1, Math.sqrt(sum / this.meterBuf.length) * 3)
  }

  // ── signaling socket ───────────────────────────────────────────────────────
  private send(msg: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg))
  }

  private openSocket() {
    const o = this.opts!
    let ws: WebSocket
    const urls = this.serverUrls()
    try { ws = new WebSocket(urls[this.urlIdx % urls.length]) } catch (e) { return this.fatal(`Bad server URL: ${(e as Error).message}`) }
    this.ws = ws
    ws.onopen = () => this.send(o.auth === 'accounts'
      ? (o.token ? { type: 'join', token: o.token } : { type: 'join', username: o.username, password: o.password, ...(o.gateway ? { gateway: true, name: o.name, gatewayId: o.gatewayId } : {}) })
      : { type: 'join', name: o.name, group: o.group, pin: o.pin })
    ws.onmessage = ev => {
      try { this.onMessage(JSON.parse(ev.data as string)) } catch (e) { console.error('[comms] bad message', e) }
    }
    ws.onclose = ev => {
      if (this.ws !== ws) return
      this.teardownSession()
      if (this.stopped) return
      if (ev.reason === 'bad-pin' || ev.reason === 'bad-name' || ev.reason === 'full') return // fatal() already ran
      if (!this.welcomed) {
        // Never got in: say so plainly after a few tries instead of sitting on "Connecting…" or an empty intercom.
        // (A gateway never gives up: it starts unattended, possibly before the network is up.)
        if (urls.length > 1) this.urlIdx = (this.urlIdx + 1) % urls.length // try the other server next
        if (++this.failedOpens >= 3 * urls.length && !this.opts?.gateway) {
          this.errorCode = 'unreachable'
          return this.fatal("Can't reach the intercom server. Check the address and your network. If the address starts with a number, this computer must also trust the server's certificate (install the .crt file once). Your sign-in is kept: press Join to try again.")
        }
        this.status = this.opts?.gateway ? 'reconnecting' : 'connecting'
        this.emit()
        this.reconnectTimer = setTimeout(() => { if (!this.stopped) this.openSocket() }, Math.min(5000, 1200 * this.failedOpens))
        return
      }
      this.status = 'reconnecting'
      // One quick retry of the same server (most drops are a blip); if that fails too, try the other one.
      if (urls.length > 1 && this.rejoinAttempts >= 1) this.urlIdx = (this.urlIdx + 1) % urls.length
      this.emit()
      // First retry is quick (most drops are a blip); keep backing off to 5 s so a down server isn't hammered.
      const wait = Math.min(5000, 400 * 2 ** this.rejoinAttempts++)
      this.reconnectTimer = setTimeout(() => { if (!this.stopped) this.openSocket() }, wait)
    }
  }

  private onMessage(m: any) {
    switch (m.type) {
      case 'welcome': {
        this.myId = m.id
        this.welcomed = true
        if (this.opts?.gateway && this.callLights) this.send({ type: 'call-lights', on: true })
        this.failedOpens = 0
        if (m.session) { this.sessionToken = m.session; if (this.opts) this.opts.token = m.session } // renewed at every join
        this.channels = m.channels
        this.groups = m.groups ?? []
        this.myName = m.me.name
        this.streams = m.streams ?? []
        this.setMusicSenders(m.musicSenders)
        if (m.musicKey) this.musicKey = m.musicKey
        this.myTitle = m.me.title ?? ''
        this.isAdmin = !!m.me.admin
        this.ice = m.iceServers
        // Listen to everything the role may access except channels I muted before.
        this.listen = new Set((m.listen as string[]).filter(id => !this.wantMuted.has(id)))
        this.applyGwListen()
        this.status = 'connected'
        // Re-assert state after a reconnect: latched talk survives, held doesn't.
        this.held.clear()
        this.pushState()
        this.media = m.media === 'sfu' ? 'sfu' : 'mesh'
        if (this.opts?.gateway && this.media !== 'sfu') {
          this.fatal('Gateway needs the server in SFU media mode (each channel must be its own track)')
          break
        }
        if (this.media === 'sfu') {
          for (const info of m.peers as PeerInfo[]) this.pendingInfo.set(info.id, info)
          void this.connectSfu(m.livekit)
        } else {
          for (const info of m.peers as PeerInfo[]) this.createPeer(info, true)
        }
        const url = this.opts?.programUrl?.trim() || m.program?.whepUrl
        this.program = url && !this.opts?.gateway ? { name: m.program?.name ?? 'PGM', url } : null
        if (this.program && !this.progWanted) this.startProgram()
        this.updateDuck()
        this.statsTimer = setInterval(() => this.pollStats(), 2000)
        this.rejoinAttempts = 0
        this.armFailback()
        this.lastPong = Date.now()
        this.pingTimer = setInterval(() => {
          // A network that silently drops our packets never closes the socket: no answer for 9 s means the link is dead, so rejoin.
          if (Date.now() - this.lastPong > 9000) { this.ws?.close(); return }
          this.send({ type: 'ping', t: performance.now() })
        }, 3000)
        this.emit()
        break
      }
      case 'error':
        this.errorCode = m.code ?? ''
        this.fatal(m.message)
        break
      case 'peer-join':
        // The newcomer sends us an offer; we just track presence until it does.
        this.pendingInfo.set(m.peer.id, m.peer)
        this.emit()
        break
      case 'peer-leave':
        this.pendingInfo.delete(m.id)
        this.dropPeer(m.id)
        this.emit()
        break
      case 'groups':
        this.groups = m.groups ?? []
        this.emit()
        break
      case 'directory': {
        // An admin changed this user's channels/permissions: adopt the server's view.
        this.channels = m.channels
        this.listen = new Set(m.listen as string[])
        for (const c of this.channels) if (c.announce && c.canListen) this.listen.add(c.id)
        this.applyGwListen()
        this.applyRouting() // a changed talk trim takes effect now
        this.setMusicSenders(m.musicSenders)
        for (const ch of [...this.musicTx.keys()]) {
          const c = this.channels.find(x => x.id === ch)
          if (!(c?.music || c?.withMusic) || !c.canMusic) this.stopMusic(ch, false) // no longer allowed to start music here
        }
        for (const set of [this.held, this.latched]) {
          for (const t of [...set]) if (!isUser(t) && !this.channels.find(c => c.id === t)?.canTalk) set.delete(t)
        }
        this.applyRouting()
        this.applyVolumes()   // an admin may have changed a channel's gain
        if (this.media === 'sfu') void this.syncSfuTracks()
        this.emit()
        break
      }
      case 'peer-update': {
        const info = this.peers.get(m.id)?.info ?? this.pendingInfo.get(m.id)
        if (info) { info.name = m.name; info.role = m.role }
        this.emit()
        break
      }
      case 'music':
        this.markMusicSender(m.channel, m.id, m.name, !!m.on)
        this.emit()
        break
      case 'streams':
        this.streams = m.streams
        this.emit()
        break
      case 'alert':
        this.onAlert(m)
        break
      case 'peer-state': {
        const p = this.peers.get(m.id)
        const info = p?.info ?? this.pendingInfo.get(m.id)
        if (info) { info.talk = m.talk; info.listen = m.listen }
        this.applyRouting()
        this.emit()
        break
      }
      case 'signal':
        void this.onSignal(m.from, m.data)
        break
      case 'call':
        this.onCall(m.from, m.channel, m.fromName)
        break
      case 'call-ack':
        this.onCallAck(m.from, m.channel)
        break
      case 'pong':
        this.lastPong = Date.now()
        this.serverRttMs = Math.round(performance.now() - m.t)
        this.emit()
        break
    }
  }

  /** Presence for peers that have joined but whose offer hasn't arrived yet. */
  pendingInfo = new Map<string, PeerInfo>()

  /** All known remote participants, connected or not. */
  roster(): PeerInfo[] {
    const out = new Map<string, PeerInfo>(this.pendingInfo)
    for (const [id, p] of this.peers) out.set(id, p.info)
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  // ── WebRTC mesh ────────────────────────────────────────────────────────────
  private createPeer(info: PeerInfo, initiator: boolean): Peer {
    const ctx = this.ctx!
    this.pendingInfo.delete(info.id)
    const pc = new RTCPeerConnection({ iceServers: this.ice, bundlePolicy: 'max-bundle' })
    const gain = ctx.createGain()
    gain.gain.value = 0
    const dest = ctx.createMediaStreamDestination()
    this.micGain!.connect(gain)
    gain.connect(dest)
    pc.addTrack(dest.stream.getAudioTracks()[0], dest.stream)

    const peer: Peer = { info, pc, gain, dest, voice: null, initiator, rttMs: null, connState: pc.connectionState }
    this.peers.set(info.id, peer)

    pc.ontrack = e => {
      if (peer.voice) this.dropVoice(peer.voice)
      peer.voice = this.makeVoice(e.streams[0] ?? new MediaStream([e.track]))
      this.applyVolumes()
      // Keep the receive jitter buffer tight; SRT-style tuning knob for WebRTC.
      try { (e.receiver as any).jitterBufferTarget = 40 } catch { /* older Chromium */ }
    }
    pc.onicecandidate = e => {
      if (e.candidate) this.send({ type: 'signal', to: info.id, data: { candidate: e.candidate.toJSON() } })
    }
    pc.onconnectionstatechange = () => {
      peer.connState = pc.connectionState
      if (pc.connectionState === 'failed' && this.peers.get(info.id) === peer) {
        // Rebuild the link; only the original initiator re-offers so we never glare.
        const i = peer.info
        this.dropPeer(info.id)
        if (peer.initiator) this.createPeer(i, true)
        else this.pendingInfo.set(i.id, i)
      }
      this.emit()
    }

    if (initiator) void this.makeOffer(peer)
    this.applyRouting()
    return peer
  }

  private async makeOffer(p: Peer) {
    const offer = await p.pc.createOffer()
    await p.pc.setLocalDescription({ type: 'offer', sdp: tuneOpus(offer.sdp ?? '') })
    this.send({ type: 'signal', to: p.info.id, data: { sdp: p.pc.localDescription } })
  }

  private async onSignal(from: string, data: any) {
    let peer = this.peers.get(from)
    try {
      if (data.sdp?.type === 'offer') {
        const info = this.pendingInfo.get(from) ?? { id: from, name: '…', role: '', talk: [], listen: [] }
        if (peer) { this.dropPeer(from) }
        peer = this.createPeer(info, false)
        await peer.pc.setRemoteDescription(data.sdp)
        const answer = await peer.pc.createAnswer()
        await peer.pc.setLocalDescription({ type: 'answer', sdp: tuneOpus(answer.sdp ?? '') })
        this.send({ type: 'signal', to: from, data: { sdp: peer.pc.localDescription } })
      } else if (data.sdp?.type === 'answer' && peer) {
        await peer.pc.setRemoteDescription(data.sdp)
      } else if (data.candidate && peer) {
        await peer.pc.addIceCandidate(data.candidate)
      }
    } catch (e) {
      console.warn('[comms] signal error', e)
    }
  }

  private dropPeer(id: string) {
    const p = this.peers.get(id)
    if (!p) return
    this.peers.delete(id)
    p.pc.onconnectionstatechange = null
    p.pc.close()
    p.gain.disconnect()
    if (p.voice) this.dropVoice(p.voice)
  }

  private async pollStats() {
    for (const p of this.peers.values()) {
      try {
        const stats = await p.pc.getStats()
        stats.forEach(r => {
          if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated && r.currentRoundTripTime != null) {
            p.rttMs = Math.round(r.currentRoundTripTime * 1000)
          }
        })
      } catch { /* peer closed mid-poll */ }
    }
    await this.checkProgramStall()
    if (this.media === 'sfu') await this.linkTick()
    this.emit()
  }

  /**
   * Connection test: sends a quiet tone nobody is subscribed to on a temporary track for `seconds` (no silence
   * suppression, no redundancy, so the network's real behaviour shows) and reads delay, loss and jitter from the
   * media server's reports. Resolves with a verdict an operator can act on.
   */
  async runConnectionTest(seconds = 20, onProgress?: (done: number, total: number) => void): Promise<ConnectionTestResult> {
    const room = this.room, ctx = this.ctx
    if (!room || !ctx || room.state !== 'connected') throw new Error('Connect to the server first')
    const osc = ctx.createOscillator(), gain = ctx.createGain(), dest = ctx.createMediaStreamDestination()
    osc.frequency.value = 440; gain.gain.value = 0.15
    osc.connect(gain); gain.connect(dest); osc.start()
    const pub = await room.localParticipant.publishTrack(dest.stream.getAudioTracks()[0], {
      name: 'probe', source: Track.Source.Unknown, dtx: false, red: false, audioPreset: { maxBitrate: 32_000 },
    })
    const rtts: number[] = []
    let first: { lost: number; sent: number } | null = null, last = { lost: 0, sent: 0 }, jitter = 0, via = ''
    try {
      for (let i = 0; i < seconds; i++) {
        await new Promise(r => setTimeout(r, 1000))
        if (this.room !== room) throw new Error('The connection dropped during the test')
        const s = await this.linkStats()
        if (s) {
          if (!first) first = { lost: s.lost, sent: s.sent }
          last = { lost: s.lost, sent: s.sent }
          if (s.rttMs > 0) rtts.push(s.rttMs)
          jitter = Math.max(jitter, s.jitterMs); via = s.via || via
        }
        onProgress?.(i + 1, seconds)
      }
    } finally {
      osc.stop(); osc.disconnect(); gain.disconnect()
      if (pub.track) await room.localParticipant.unpublishTrack(pub.track, false).catch(() => {})
    }
    const lost = first ? last.lost - first.lost : 0
    const sent = first ? last.sent - first.sent : 0
    const lossPct = sent + lost > 0 ? (lost / (sent + lost)) * 100 : 0
    const rttAvg = rtts.length ? rtts.reduce((a, b) => a + b, 0) / rtts.length : 0
    const rttMax = rtts.length ? Math.max(...rtts) : 0
    const tcp = via.startsWith('tcp')
    const verdict: ConnectionTestResult['verdict'] =
      sent < 200 ? 'poor'
      : lossPct < 1 && rttAvg < 100 && jitter < 30 && !tcp ? 'ready'
      : lossPct < 3 && rttAvg < 200 ? 'risky' : 'poor'
    const notes: string[] = []
    if (sent < 200) notes.push('Almost no audio got through to the server. Check that UDP traffic is allowed out of this network.')
    if (lossPct >= 1) notes.push(`${lossPct.toFixed(1)}% of audio was lost on the way to the server.`)
    if (rttAvg >= 100) notes.push(`Delay to the server is ${Math.round(rttAvg)} ms on average.`)
    if (jitter >= 30) notes.push(`Delay varies by up to ${Math.round(jitter)} ms.`)
    if (tcp) notes.push('Audio is travelling over TCP, not UDP. Delay will spike when the network drops packets; ask IT to allow UDP port 7882 to the server.')
    return { verdict, lossPct, rttAvgMs: rttAvg, rttMaxMs: rttMax, jitterMs: jitter, via, packets: sent + lost, notes }
  }

  /** Drop the current connection and join again at once (after the network route changed, so it is made on the new route). */
  reconnect() {
    if (this.stopped || !this.ws) return
    this.rejoinAttempts = 0
    try { this.ws.close() } catch { /* already closing */ }
  }

  /** Per-stream view of what I send (for diagnosing loss): one row per outbound stream, plus the connection's own counters. */
  async linkDetail(): Promise<{ streams: { name: string; sent: number; lost: number; jitterMs: number; kbps: number }[]; pair: Record<string, number | string> } | null> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pc = (this.room as any)?.engine?.pcManager?.publisher
    let rep: RTCStatsReport | undefined
    try { rep = await pc?.getStats?.() } catch { return null }
    if (!rep) return null
    const names = new Map<string, string>()
    for (const [n, pub] of this.sfuPubs) { const id = pub.track?.mediaStreamTrack?.id; if (id) names.set(id, n) }
    const out = new Map<string, { name: string; sent: number; bytes: number; ssrc: string }>()
    const streams: { name: string; sent: number; lost: number; jitterMs: number; kbps: number }[] = []
    const remote: { local: string; lost: number; jitter: number }[] = []
    const pair: Record<string, number | string> = {}
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rep.forEach((r: any) => {
      if (r.type === 'outbound-rtp' && r.kind === 'audio') out.set(r.id, { name: names.get(r.trackIdentifier) ?? r.mid ?? r.ssrc, sent: r.packetsSent, bytes: r.bytesSent, ssrc: String(r.ssrc) })
      if (r.type === 'remote-inbound-rtp' && r.kind === 'audio') remote.push({ local: r.localId, lost: r.packetsLost, jitter: r.jitter })
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') {
        for (const k of ['bytesSent', 'packetsSent', 'packetsDiscardedOnSend', 'availableOutgoingBitrate', 'currentRoundTripTime', 'requestsReceived', 'consentRequestsSent']) if (r[k] != null) pair[k] = r[k]
      }
    })
    for (const r of remote) { const o = out.get(r.local); if (o) streams.push({ name: o.name, sent: o.sent, lost: r.lost, jitterMs: (r.jitter || 0) * 1000, kbps: o.bytes }) }
    return { streams, pair }
  }

  /** Link quality over the last interval, both ways (0 until the first measurement). Also what gets reported to the server. */
  linkNow = { tx: 0, rx: 0, conceal: 0, jitter: 0, ok: false }

  /** Measure the link every poll: report it to the server, and size the listener buffer to match (small while clean, deeper on loss). */
  private async linkTick() {
    const [a, b] = await Promise.all([this.linkStats(), this.rxStats()])
    if (!a || !b) return
    const t = this.tune
    const had = t.ready
    const dl = a.lost - t.txLost, ds = a.sent - t.txSent
    const rl = b.lost - t.lost, rr = b.received - t.received, cc = b.concealed - t.concealed, cs = b.samples - t.samples
    Object.assign(t, { txLost: a.lost, txSent: a.sent, lost: b.lost, received: b.received, concealed: b.concealed, samples: b.samples, ready: true })
    if (!had || dl < 0 || ds < 0 || rl < 0 || rr < 0 || cs <= 0) return // first sample, or counters restarted (new session)
    const tx = ds + dl > 0 ? (dl / (ds + dl)) * 100 : 0
    const rx = rr + rl > 0 ? (rl / (rr + rl)) * 100 : 0
    const conceal = (cc / cs) * 100
    this.linkNow = { tx, rx, conceal, jitter: b.jitterMs, ok: true }
    this.reportLink(this.linkNow)
    const now = Date.now()
    let next = this.jitterTarget
    if (rx > 3 || conceal > 5) { next = Math.min(200, next + 40); t.cleanSince = now }
    else if (rx > 0.5 || conceal > 1) t.cleanSince = now
    else if (now - t.cleanSince > 20_000 && next > 40) { next = Math.max(40, next - 20); t.cleanSince = now }
    if (next === this.jitterTarget) return
    this.jitterTarget = next
    for (const r of this.sfuRx.values()) try { (r as RTCRtpReceiver & { jitterBufferTarget?: number }).jitterBufferTarget = next } catch { /* older Chromium */ }
  }

  // ── SFU transport (LiveKit) ────────────────────────────────────────────────
  // One published audio track per channel (gain 0 unless I'm talking on it) plus
  // a `direct` track. The comms server decides which of them each listener is
  // subscribed to, so channel privacy is enforced server-side.
  private async connectSfu(lk: { url: string; token: string }) {
    const ctx = this.ctx
    if (!ctx || !this.micGain) return
    await this.closeSfu()
    const room = new Room({ adaptiveStream: false, dynacast: false, stopLocalTrackOnUnpublish: false })
    this.room = room
    room.on(RoomEvent.TrackSubscribed, (track, pub) => {
      if (track.kind !== Track.Kind.Audio) return
      if (this.opts?.gateway) {
        // Route into the channel's receive bus (mixing everyone talking there); direct calls are ignored.
        if (!pub.trackName.startsWith('ch:') || !track.sid) return
        const ms = new MediaStream([track.mediaStreamTrack])
        const hold = new Audio() // Chromium only feeds remote WebRTC audio to WebAudio if an element holds it
        hold.muted = true
        hold.srcObject = ms
        void hold.play().catch(() => {})
        const src = ctx.createMediaStreamSource(ms)
        src.connect(this.channelRx(pub.trackName.slice(3)))
        this.gwSrc.set(track.sid, { src, hold })
        return
      }
      if (pub.trackName.startsWith('music:')) { this.attachMusic(pub.trackName.slice(6), track as unknown as { sid?: string; mediaStreamTrack: MediaStreamTrack; receiver?: RTCRtpReceiver }); return }
      const sid = track.sid ?? String(this.sfuVoices.size)
      const ch = pub.trackName.startsWith('ch:') ? pub.trackName.slice(3) : ''
      this.sfuVoices.get(sid) && this.dropVoice(this.sfuVoices.get(sid)!)
      this.sfuVoices.set(sid, this.makeVoice(new MediaStream([track.mediaStreamTrack]), ch))
      this.applyVolumes()
      const rx = (track as RemoteAudioTrack).receiver as (RTCRtpReceiver & { jitterBufferTarget?: number }) | undefined
      // Through the media server the path is the internet: a deeper buffer rides out jitter and lost packets instead of stretching or breaking the audio.
      if (rx) { this.sfuRx.set(sid, rx); try { rx.jitterBufferTarget = this.jitterTarget } catch { /* older Chromium */ } }
    })
    room.on(RoomEvent.TrackUnsubscribed, track => {
      const g = track.sid ? this.gwSrc.get(track.sid) : undefined
      if (g) { g.src.disconnect(); g.hold.srcObject = null; this.gwSrc.delete(track.sid!); return }
      const mu = track.sid ? this.musicRx.get(track.sid) : undefined
      if (mu) { mu.src.disconnect(); mu.hold.srcObject = null; this.musicRx.delete(track.sid!); return }
      if (track.sid) this.sfuRx.delete(track.sid)
      const v = track.sid ? this.sfuVoices.get(track.sid) : undefined
      if (v) { this.dropVoice(v); this.sfuVoices.delete(track.sid!) }
    })
    // LiveKit retries the media path itself first; if that hasn't worked within 8 s, rejoin from scratch rather than sit silent.
    room.on(RoomEvent.Reconnecting, () => {
      if (this.mediaStall) clearTimeout(this.mediaStall)
      this.mediaStall = setTimeout(() => { if (this.room === room && !this.stopped) this.ws?.close() }, 8000)
    })
    room.on(RoomEvent.Reconnected, () => {
      if (this.mediaStall) clearTimeout(this.mediaStall)
      this.mediaStall = null
    })
    room.on(RoomEvent.Disconnected, () => {
      // Unexpected media loss: force a full re-join (fresh identity + token).
      if (this.room === room && !this.stopped) this.ws?.close()
    })
    try {
      await room.connect(lk.url, lk.token, { autoSubscribe: false })
      if (this.room !== room) return
      await this.syncSfuTracks()
      if (this.room !== room) return
      for (const ch of [...this.musicTx.keys()]) {
        // The server forgot my music state with the old session: publish again and re-announce.
        this.musicPubs.delete(ch)
        await this.publishMusic(ch)
        this.send({ type: 'music', channel: ch, on: true })
      }
      this.emit()
    } catch (e) {
      if (this.room === room) this.fatal(`Media server unavailable: ${(e as Error).message}`)
    }
  }

  /** Gateway only: the channels its ports send on. Only those get a published track (null = every channel it may talk on). */
  private gwTx: Set<string> | null = null

  /** Gateway only: the channels its ports are routed to. It listens to these and nothing else (plus a stage announce, which cannot
   *  be switched off), so the media relay does not forward every other arena's audio to it. Remembered across reconnects. */
  private gwListen: Set<string> | null = null
  setGatewayListen(ids: string[]) {
    this.gwListen = new Set(ids)
    this.applyGwListen()
  }
  private applyGwListen() {
    if (!this.opts?.gateway || !this.gwListen) return
    const want = new Set(this.channels.filter(c => c.canListen && (this.gwListen!.has(c.id) || c.announce)).map(c => c.id))
    if (want.size === this.listen.size && [...want].every(i => this.listen.has(i))) return
    this.listen = want
    if (this.welcomed) this.pushState() // tell the server, which decides what the relay forwards
    this.emit()
  }
  setGatewayTx(ids: string[]) {
    const next = new Set(ids)
    if (this.gwTx && this.gwTx.size === next.size && [...next].every(i => this.gwTx!.has(i))) return
    this.gwTx = next
    void this.syncSfuTracks()
  }

  /** Publish a track for every channel I may talk on (plus `direct`); retire the rest. Serialised. */
  private syncSfuTracks(): Promise<void> {
    this.sfuSync = this.sfuSync.then(async () => {
      const room = this.room
      const ctx = this.ctx
      if (!room || !ctx || !this.micGain || room.state !== 'connected') return
      const want = new Set(['direct', ...this.channels.filter(c => c.canTalk && !c.music && (!this.opts?.gateway || !this.gwTx || this.gwTx.has(c.id))).map(c => `ch:${c.id}`)])
      for (const [name, gain] of [...this.sfuGains]) {
        if (want.has(name)) continue
        const pub = this.sfuPubs.get(name)
        if (pub?.track) await room.localParticipant.unpublishTrack(pub.track, false).catch(() => {})
        gain.disconnect()
        this.sfuGains.delete(name)
        this.sfuPubs.delete(name)
      }
      for (const name of want) {
        if (this.sfuGains.has(name)) continue
        const gain = ctx.createGain()
        gain.gain.value = 0
        const dest = ctx.createMediaStreamDestination()
        if (!this.opts?.gateway) this.micGain.connect(gain)
        else if (name !== 'direct') this.channelTx(name.slice(3)).connect(gain)
        gain.connect(dest)
        this.sfuGains.set(name, gain)
        this.publishCount++
        this.sfuPubs.set(name, await room.localParticipant.publishTrack(dest.stream.getAudioTracks()[0], {
          // A gateway carries continuous feeds (program, music, tones), which silence suppression (DTX) mistakes for noise and makes drift in level.
        name, source: Track.Source.Unknown, dtx: !this.opts?.gateway, red: true, // RED repeats the previous frame in each packet, so a single lost packet costs nothing audible
          audioPreset: { maxBitrate: 32_000 },
        }))
      }
      if (this.room !== room) return
      this.send({ type: 'tracks' })
      this.applyRouting()
    }).catch(e => console.warn('[comms] track sync failed', e))
    return this.sfuSync
  }

  private async closeSfu() {
    const room = this.room
    this.room = null
    for (const g of this.sfuGains.values()) g.disconnect()
    this.sfuGains.clear()
    this.sfuPubs.clear()
    for (const g of this.gwSrc.values()) { g.src.disconnect(); g.hold.srcObject = null }
    this.gwSrc.clear()
    this.sfuVoices.forEach(v => this.dropVoice(v))
    this.sfuVoices.clear()
    this.sfuRx.clear()
    this.tune.ready = false // a new session restarts the counters
    for (const mu of this.musicRx.values()) { mu.src.disconnect(); mu.hold.srcObject = null }
    this.musicRx.clear()
    this.musicPubs.clear()
    await room?.disconnect().catch(() => {})
  }

  /** True when audio to/from this participant is flowing (SFU: everyone shares one link). */
  peerLinked(id: string): boolean {
    if (this.media === 'sfu') return this.room?.state === 'connected'
    return this.peers.get(id)?.connState === 'connected'
  }

  peerRtt(id: string): number | null { return this.peers.get(id)?.rttMs ?? null }

  // ── routing ────────────────────────────────────────────────────────────────
  private applyRouting() {
    if (!this.ctx) return
    this.syncMic()
    this.updateDuck()
    this.applyVolumes()
    const talk = this.talkSet
    if (this.media === 'sfu') {
      const t = this.ctx.currentTime
      for (const [name, g] of this.sfuGains) {
        const on = name === 'direct' ? [...talk].some(isUser) : talk.has(name.slice(3))
        g.gain.setTargetAtTime(on ? (name === 'direct' ? 1 : this.talkTrim(name.slice(3))) : 0, t, 0.008)
      }
      return
    }
    for (const p of this.peers.values()) {
      let on = talk.has(`u:${p.info.id}`), level = 1
      if (!on) for (const t of talk) if (!isUser(t) && p.info.listen.includes(t)) { level = on ? Math.max(level, this.talkTrim(t)) : this.talkTrim(t); on = true }
      p.gain.gain.setTargetAtTime(on ? level : 0, this.ctx.currentTime, 0.008)
    }
  }

  private pushState() {
    this.applyRouting()
    this.send({ type: 'state', talk: [...this.talkSet], listen: [...this.listen] })
  }

  // ── music channels ─────────────────────────────────────────────────────────
  // A music channel (admin: Channels, "Music channel") carries stereo music from whoever may talk on it to
  // everyone who may listen. Each is its own published track `music:<channel>`: 128 kbps stereo Opus with DTX
  // off (music must not be gated like speech). Received with the channel's own level knob and listen switch,
  // and ducked by IFB like the program feed.
  /** A music-only channel (no talking). */
  isMusic(ch: string): boolean { return !!this.channels.find(c => c.id === ch)?.music }

  /** A channel that can carry music: music-only, or a party line that also plays music (e.g. Program). */
  hasMusic(ch: string): boolean { const c = this.channels.find(x => x.id === ch); return !!(c?.music || c?.withMusic) }

  private setMusicSenders(list: { channel: string; id: string; name: string }[] | undefined) {
    this.musicSenders = new Map()
    for (const x of list ?? []) this.markMusicSender(x.channel, x.id, x.name, true)
  }

  private markMusicSender(ch: string, id: string, name: string, on: boolean) {
    let who = this.musicSenders.get(ch)
    if (!who) { who = new Map(); this.musicSenders.set(ch, who) }
    if (on) who.set(id, name); else who.delete(id)
    if (!who.size) this.musicSenders.delete(ch)
  }

  /** Names of everyone sending on this music channel right now. */
  musicSendersOn(ch: string): string[] { return [...(this.musicSenders.get(ch)?.values() ?? [])] }

  musicSending(ch: string): boolean { return this.musicTx.has(ch) }

  /** Quality of the send link to the media server, from the WebRTC stats (gateways use this for a health readout). */
  /** Tell the server how this station's link is doing (shown in the admin Online tab). */
  reportLink(l: { tx: number; rx: number; conceal: number; jitter: number }) { this.send({ type: 'link', ...l }) }

  /** Receive link from the media server: packets lost/received on the incoming voice tracks, and audio concealed by the jitter buffer. */
  async rxStats(): Promise<{ lost: number; received: number; jitterMs: number; concealed: number; samples: number } | null> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pc = (this.room as any)?.engine?.pcManager?.subscriber
    let rep: RTCStatsReport | undefined
    try { rep = await pc?.getStats?.() } catch { return null }
    if (!rep) return null
    let lost = 0, received = 0, jitterMs = 0, concealed = 0, samples = 0
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rep.forEach((r: any) => {
      if (r.type !== 'inbound-rtp' || r.kind !== 'audio') return
      lost += r.packetsLost || 0; received += r.packetsReceived || 0
      jitterMs = Math.max(jitterMs, (r.jitter || 0) * 1000)
      concealed += r.concealedSamples || 0; samples += r.totalSamplesReceived || 0
    })
    return { lost, received, jitterMs, concealed, samples }
  }

  async linkStats(): Promise<{ rttMs: number; lost: number; sent: number; jitterMs: number; via: string } | null> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pc = (this.room as any)?.engine?.pcManager?.publisher
    let rep: RTCStatsReport | undefined
    try { rep = await pc?.getStats?.() } catch { return null }
    if (!rep) return null
    let rttMs = 0, lost = 0, sent = 0, jitterMs = 0, via = ''
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rep.forEach((r: any) => {
      if (r.type === 'remote-inbound-rtp' && r.kind === 'audio') { rttMs = Math.max(rttMs, (r.roundTripTime || 0) * 1000); lost += r.packetsLost || 0; jitterMs = Math.max(jitterMs, (r.jitter || 0) * 1000) }
      if (r.type === 'outbound-rtp' && r.kind === 'audio') sent += r.packetsSent || 0
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') { const l = (rep as unknown as Map<string, { protocol?: string; candidateType?: string }>).get(r.localCandidateId); if (l) via = `${l.protocol ?? ''} ${l.candidateType ?? ''}`.trim() }
    })
    return { rttMs, lost, sent, jitterMs, via }
  }

  private attachMusic(ch: string, track: { sid?: string; mediaStreamTrack: MediaStreamTrack; receiver?: RTCRtpReceiver }) {
    // Music has no talk-back to protect, so it gets the deepest cushion.
    if (track.receiver) try { (track.receiver as RTCRtpReceiver & { jitterBufferTarget?: number }).jitterBufferTarget = 200 } catch { /* older Chromium */ }
    const ctx = this.ctx
    if (!ctx || !track.sid) return
    this.ensureMix()
    let gain = this.musicRxGain.get(ch)
    if (!gain) {
      gain = ctx.createGain()
      gain.gain.value = 0
      gain.connect(this.mix!)
      this.musicRxGain.set(ch, gain)
    }
    const stream = new MediaStream([track.mediaStreamTrack])
    const hold = new Audio() // Chromium only feeds remote WebRTC audio to WebAudio if an element holds it
    hold.muted = true
    hold.srcObject = stream
    void hold.play().catch(() => {})
    const src = ctx.createMediaStreamSource(stream)
    src.connect(gain)
    this.musicRx.set(track.sid, { ch, src, hold })
    this.applyMusicGain()
  }

  private applyMusicGain() {
    const ctx = this.ctx
    if (!ctx) return
    for (const [ch, gain] of this.musicRxGain) {
      const c = this.channels.find(x => x.id === ch)
      // Music ducks under IFB talkers unless the channel opts out, to its own depth if set (else the IFB's).
      const ducking = this.ducked && !c?.noDuck
      const target = this.listen.has(ch) ? this.channelLevel(ch) * this.channelTrim(ch) * this.masterVolume * (ducking ? (c?.duck ?? this.duckLevel) : 1) : 0
      gain.gain.setTargetAtTime(target, ctx.currentTime, ducking ? 0.03 : 0.2)
    }
  }

  async startMusic(ch: string, source: MusicSource) {
    const ctx = this.ctx
    const c = this.channels.find(x => x.id === ch)
    // A gateway sends music only from a stereo mix it builds itself (kind 'node').
    if (!(c?.music || c?.withMusic) || !c.canMusic || !ctx || (this.opts?.gateway && source.kind !== 'node')) return
    this.stopMusic(ch, false)
    this.musicError = ''
    let stream: MediaStream | null = null
    let el: HTMLAudioElement | null = null
    let src: AudioNode
    let from: AudioNode | undefined
    try {
      if (source.kind === 'node') {
        from = source.node
        src = ctx.createGain() // a private tap, so stopping the music does not disconnect the caller's node from anything else
        from.connect(src)
      } else if (source.kind === 'stream') {
        // The channel's stream URL, relayed by the server (same origin: no CORS trouble, URL never reaches the browser).
        el = new Audio()
        el.crossOrigin = 'anonymous'
        el.src = `${httpBase(this.opts!.url)}/music/${encodeURIComponent(ch)}?k=${encodeURIComponent(this.musicKey)}`
        await el.play() // allowed: this runs from the START click
        src = ctx.createMediaElementSource(el)
      } else if (source.kind === 'display') {
        const shared = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        } as DisplayMediaStreamOptions)
        shared.getVideoTracks().forEach(t => { t.stop(); shared.removeTrack(t) }) // only the audio is wanted
        stream = shared
        if (!shared.getAudioTracks().length) throw new Error('No audio was shared. Choose a tab or screen and tick "Share audio".')
        src = ctx.createMediaStreamSource(shared)
      } else {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: source.deviceId ? { exact: source.deviceId } : undefined,
            echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2, sampleRate: 48000,
          },
        })
        src = ctx.createMediaStreamSource(stream)
      }
    } catch (e) {
      stream?.getTracks().forEach(t => t.stop())
      if (el) { el.pause(); el.removeAttribute('src'); el.load() }
      const err = e as Error
      let why = err.name === 'NotAllowedError' ? 'blocked by the browser' : 'is the stream URL live?'
      if (source.kind === 'stream' && err.name !== 'NotAllowedError') {
        // Ask the relay what is wrong so the key can say it plainly.
        try {
          const ac = new AbortController()
          const r = await fetch(`${httpBase(this.opts!.url)}/music/${encodeURIComponent(ch)}?k=${encodeURIComponent(this.musicKey)}`, { signal: ac.signal })
          ac.abort()
          if (r.status === 415) why = 'that link is a web page, not an audio stream'
          else if (r.status === 502) why = 'the server could not reach it'
          else if (r.status === 404) why = 'no stream is set for this channel'
        } catch { /* keep the generic hint */ }
      }
      this.musicError = source.kind === 'stream' ? `Could not play the channel stream (${why})` : err.message || 'Could not open the music source'
      this.emit()
      return
    }
    const gain = ctx.createGain()
    const dest = ctx.createMediaStreamDestination()
    dest.channelCount = 2
    dest.channelCountMode = 'explicit'
    const an = ctx.createAnalyser()
    an.fftSize = 1024
    src.connect(gain)
    gain.connect(dest)
    gain.connect(an)
    this.musicTx.set(ch, { stream, el, src, gain, dest, an, buf: new Float32Array(an.fftSize), from })
    // Sharing stopped from the browser's own bar: switch the music off.
    stream?.getAudioTracks()[0]?.addEventListener('ended', () => { if (this.musicTx.get(ch)?.stream === stream) this.stopMusic(ch) })
    if (el) {
      const url = el.src
      // A file that finishes ends the music instead of leaving a silent key on air.
      el.addEventListener('ended', () => { if (this.musicTx.get(ch)?.el === el) { this.musicError = 'The stream ended'; this.stopMusic(ch) } })
      // A live stream that drops usually does not error, it just freezes. Watch the playback clock: when it stops
      // advancing, reconnect to the stream; give up (and say so) after a few failed attempts.
      let last = el.currentTime
      let frozen = 0
      let attempts = 0
      const tx = this.musicTx.get(ch)!
      tx.watch = setInterval(() => {
        if (this.musicTx.get(ch)?.el !== el) return
        if (el.currentTime > last + 0.2) { last = el.currentTime; frozen = 0; attempts = 0; return }
        frozen += 2
        if (frozen < 6 && !el.error) return
        frozen = 0
        if (++attempts > 4) { this.musicError = 'The stream stopped (connection lost)'; this.stopMusic(ch); return }
        el.src = url // ask the server for the stream again
        void el.play().catch(() => {})
      }, 2000)
    }
    await this.publishMusic(ch)
    this.send({ type: 'music', channel: ch, on: true })
    this.emit()
  }

  private async publishMusic(ch: string) {
    const room = this.room
    const tx = this.musicTx.get(ch)
    if (!room || room.state !== 'connected' || !tx) return
    try {
      // LiveKit stops local tracks when its connection closes, so after a reconnect the old output
      // track is dead: feed a fresh one from the same source.
      if (tx.dest.stream.getAudioTracks()[0]?.readyState === 'ended' && this.ctx) {
        tx.gain.disconnect(tx.dest)
        tx.dest = this.ctx.createMediaStreamDestination()
        tx.dest.channelCount = 2
        tx.dest.channelCountMode = 'explicit'
        tx.gain.connect(tx.dest)
      }
      const old = this.musicPubs.get(ch)
      if (old?.track) await room.localParticipant.unpublishTrack(old.track, false).catch(() => {})
      this.publishCount++
      this.musicPubs.set(ch, await room.localParticipant.publishTrack(tx.dest.stream.getAudioTracks()[0], {
        name: `music:${ch}`, source: Track.Source.Unknown, dtx: false, red: false, forceStereo: true,
        audioPreset: { maxBitrate: 128_000 },
      }))
      this.send({ type: 'tracks' })
    } catch (e) {
      this.musicError = `Could not publish the music: ${(e as Error).message}`
      this.stopMusic(ch)
    }
  }

  stopMusic(ch: string, notify = true) {
    const tx = this.musicTx.get(ch)
    this.musicTx.delete(ch)
    if (tx && notify) this.send({ type: 'music', channel: ch, on: false })
    if (tx) {
      try { tx.from?.disconnect(tx.src) } catch { /* already apart */ }
      tx.src.disconnect()
      tx.gain.disconnect()
      if (tx.watch) clearInterval(tx.watch)
      tx.stream?.getTracks().forEach(t => t.stop())
      if (tx.el) { tx.el.pause(); tx.el.removeAttribute('src'); tx.el.load() }
    }
    const pub = this.musicPubs.get(ch)
    this.musicPubs.delete(ch)
    if (pub?.track && this.room) void this.room.localParticipant.unpublishTrack(pub.track, false).catch(() => {})
    if (notify) this.emit()
  }

  stopAllMusic(notify = true) { for (const ch of [...this.musicTx.keys()]) this.stopMusic(ch, notify) }

  /** True while the browser is holding audio back until the user clicks (autoplay policy). */
  get audioBlocked(): boolean { return !!this.ctx && this.ctx.state === 'suspended' }

  resumeAudio() { if (this.ctx?.state === 'suspended') void this.ctx.resume().catch(() => {}) }

  /** RMS level 0..1 of the music I am sending on a channel, for a meter. */
  musicSendLevel(ch: string): number {
    const tx = this.musicTx.get(ch)
    if (!tx) return 0
    tx.an.getFloatTimeDomainData(tx.buf)
    let sum = 0
    for (const v of tx.buf) sum += v * v
    return Math.min(1, Math.sqrt(sum / tx.buf.length) * 2.5)
  }

  // ── program feed (WHEP) + IFB ducking ──────────────────────────────────────
  private ensureProgGraph() {
    const ctx = this.ctx!
    if (this.progGain) return
    this.progGain = ctx.createGain()
    this.progGain.gain.value = this.programMuted ? 0 : this.programVolume
    this.progAnalyser = ctx.createAnalyser()
    this.progAnalyser.fftSize = 512
    this.progBuf = new Float32Array(this.progAnalyser.fftSize)
    const dest = ctx.createMediaStreamDestination()
    this.progGain.connect(this.progAnalyser)
    this.progGain.connect(dest)
    // Played through an element so the headset can be chosen with setSinkId.
    this.progOut = new Audio() as SinkAudio
    this.progOut.srcObject = dest.stream
    this.progOut.volume = this.masterVolume
    if (this.spkId) this.progOut.setSinkId?.(this.spkId).catch(() => {})
    void this.progOut.play().catch(() => {})
  }

  /** Feed a program MediaStream into the ducked/metered output path. */
  attachProgramStream(stream: MediaStream) {
    this.ensureProgGraph()
    // Chromium only delivers remote WebRTC audio to WebAudio if an element holds the stream.
    this.progHold ??= new Audio()
    this.progHold.muted = true
    this.progHold.srcObject = stream
    void this.progHold.play().catch(() => {})
    this.progSrc?.disconnect()
    this.progSrc = this.ctx!.createMediaStreamSource(stream)
    this.progSrc.connect(this.progGain!)
    this.programState = 'live'
    this.programError = ''
    this.progPackets = -1
    this.progMovedAt = Date.now()
    this.emit()
  }

  private startProgram() {
    this.progWanted = true
    void this.connectProgram()
  }

  private async connectProgram() {
    const prog = this.program
    if (!prog || !this.ctx || this.progPc || !this.progWanted) return
    this.ensureProgGraph()
    this.programState = 'connecting'
    this.emit()
    const pc = new RTCPeerConnection({ iceServers: this.ice })
    this.progPc = pc
    pc.addTransceiver('audio', { direction: 'recvonly' })
    pc.ontrack = e => this.attachProgramStream(e.streams[0] ?? new MediaStream([e.track]))
    pc.onconnectionstatechange = () => {
      if (this.progPc === pc && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) {
        this.progFail('Program feed lost')
      }
    }
    try {
      await pc.setLocalDescription(await pc.createOffer())
      await new Promise<void>(resolve => {
        if (pc.iceGatheringState === 'complete') return resolve()
        const t = setTimeout(resolve, 2000)
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve() }
        }
      })
      const r = await fetch(prog.url, {
        method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: pc.localDescription!.sdp,
      })
      if (this.progPc !== pc) return
      if (!r.ok) throw new Error(`WHEP ${r.status}${r.status === 404 ? ' (stream not live)' : ''}`)
      const loc = r.headers.get('Location')
      this.progLocation = loc ? new URL(loc, prog.url).toString() : null
      await pc.setRemoteDescription({ type: 'answer', sdp: await r.text() })
    } catch (e) {
      if (this.progPc === pc) this.progFail((e as Error).message)
    }
  }

  /** ICE can take ~15 s to notice a dead feed; no audio packets for 5 s means it's gone. */
  private async checkProgramStall() {
    const pc = this.progPc
    if (!pc || this.programState !== 'live') return
    try {
      const stats = await pc.getStats()
      stats.forEach(r => {
        if (r.type === 'inbound-rtp' && r.kind === 'audio' && r.packetsReceived !== this.progPackets) {
          this.progPackets = r.packetsReceived
          this.progMovedAt = Date.now()
        }
      })
    } catch { return }
    if (this.progPc === pc && Date.now() - this.progMovedAt > 5000) this.progFail('Program feed stalled')
  }

  private progFail(message: string) {
    this.closeProgPc()
    this.programState = 'error'
    this.programError = message
    this.emit()
    if (this.progWanted) {
      this.progRetry = setTimeout(() => { this.progRetry = null; void this.connectProgram() }, 3000)
    }
  }

  private closeProgPc() {
    const pc = this.progPc
    this.progPc = null
    if (pc) { pc.onconnectionstatechange = null; pc.close() }
    if (this.progLocation) {
      fetch(this.progLocation, { method: 'DELETE', keepalive: true }).catch(() => {})
      this.progLocation = null
    }
    this.progSrc?.disconnect()
    this.progSrc = null
    if (this.progHold) this.progHold.srcObject = null
  }

  stopProgram() {
    this.progWanted = false
    if (this.progRetry) clearTimeout(this.progRetry)
    this.progRetry = null
    if (this.duckTimer) clearTimeout(this.duckTimer)
    this.duckTimer = null
    this.ducked = false
    this.duckLevel = 1
    this.closeProgPc()
    this.programState = 'off'
    this.programError = ''
  }

  private applyProgramGain() {
    this.applyMusicGain()
    if (!this.progGain || !this.ctx) return
    const target = this.programMuted ? 0 : this.programVolume * (this.ducked ? this.duckLevel : 1)
    // Fast attack so the IFB cuts through immediately; slower release avoids pumping.
    this.progGain.gain.setTargetAtTime(target, this.ctx.currentTime, this.ducked ? 0.03 : 0.2)
  }

  /** Duck the program while anyone talks on an IFB channel I'm listening to. */
  private updateDuck() {
    let level = 1
    let want = false
    for (const p of this.roster()) {
      for (const t of p.talk) {
        const c = this.channels.find(x => x.id === t)
        if ((c?.ifb || c?.announce) && this.listen.has(c.id)) { want = true; level = Math.min(level, c.duck ?? 0.15) }
      }
    }
    if (want) {
      if (this.duckTimer) { clearTimeout(this.duckTimer); this.duckTimer = null }
      const changed = !this.ducked || this.duckLevel !== level
      this.ducked = true
      this.duckLevel = level
      if (changed) { this.applyProgramGain(); this.emit() }
    } else if (this.ducked && !this.duckTimer) {
      // 400 ms hold so program doesn't swell back between words.
      this.duckTimer = setTimeout(() => {
        this.duckTimer = null
        this.ducked = false
        this.duckLevel = 1
        this.applyProgramGain()
        this.emit()
      }, 400)
    }
  }

  setProgramVolume(v: number) { this.programVolume = v; this.applyProgramGain(); this.emit() }
  toggleProgramMute() { this.programMuted = !this.programMuted; this.applyProgramGain(); this.emit() }

  programLevel(): number {
    if (!this.progAnalyser || !this.progBuf) return 0
    this.progAnalyser.getFloatTimeDomainData(this.progBuf)
    let sum = 0
    for (const x of this.progBuf) sum += x * x
    return Math.min(1, Math.sqrt(sum / this.progBuf.length) * 3)
  }

  // ── user actions ───────────────────────────────────────────────────────────
  private mayTalk(target: string) {
    if (isUser(target)) return true
    const c = this.channels.find(x => x.id === target)
    return !!c?.canTalk && !c.music // music channels carry music, not talk
  }

  press(target: string) { if (!this.mayTalk(target)) return; this.ackCall(target); this.held.add(target); this.pushState(); this.emit() }
  release(target: string) { this.held.delete(target); this.pushState(); this.emit() }
  releaseAll() { if (this.held.size) { this.held.clear(); this.pushState(); this.emit() } }

  toggleLatch(target: string) {
    if (!this.mayTalk(target)) return
    if (!this.latched.delete(target)) this.latched.add(target)
    this.pushState()
    this.emit()
  }

  /** Gateway only: change the name the server shows for this connection, without reconnecting. */
  rename(name: string) {
    this.myName = name
    this.send({ type: 'rename', name })
    this.emit()
  }

  setListen(ch: string, on: boolean) {
    if (!on && this.channels.find(c => c.id === ch)?.announce) return // a stage announce cannot be muted
    if (on && !this.channels.find(c => c.id === ch)?.canListen) return
    if (on) this.listen.add(ch); else this.listen.delete(ch)
    this.pushState()
    this.emit()
  }

  callChannel(ch: string) {
    this.send({ type: 'call', channel: ch })
    this.markCallOut(ch)
  }
  /** All-call: a call light to everyone who can hear me on any channel I may talk on. */
  callAll() {
    this.send({ type: 'call', all: true })
    this.markCallOut('*')
  }
  get canAllCall(): boolean { return this.channels.some(c => c.canTalk && !c.music) }
  private allHeld = new Set<string>()
  /** Hold to talk on every channel I may talk on, and light everybody's call light. */
  pressAll() {
    this.callAll()
    for (const c of this.channels) if (c.canTalk && !c.music && !this.held.has(c.id)) { this.allHeld.add(c.id); this.held.add(c.id) }
    this.pushState()
    this.emit()
  }
  releaseAllCall() {
    for (const id of this.allHeld) this.held.delete(id)
    this.allHeld.clear()
    this.pushState()
    this.emit()
  }
  callUser(peerId: string) {
    this.send({ type: 'call', to: peerId })
    this.markCallOut(`u:${peerId}`)
  }
  private markCallOut(key: string) {
    this.callOut.set(key, { at: Date.now() })
    this.emit()
    setTimeout(() => this.emit(), 10_100)
  }
  /** A call stays lit until somebody deals with it (or two minutes pass). */
  callActive(key: string): boolean {
    const c = this.calls.get(key)
    return !!c && Date.now() - c.at < 120_000
  }
  /** Who is calling on this key, for the legend. */
  callerName(key: string): string { const c = this.calls.get(key); return c ? (this.roster().find(p => p.id === c.from)?.name ?? c.name ?? '') : '' }
  /** What my own call on this key is doing: 'sent' for 10 s, or 'answered' (with the name) for 6 s after someone saw it. */
  callOutState(key: string): { state: 'sent' | 'answered'; by?: string } | null {
    const o = this.callOut.get(key)
    if (!o) return null
    if (o.by && Date.now() - (o.byAt ?? 0) < 6000) return { state: 'answered', by: o.by }
    return Date.now() - o.at < 10_000 && !o.by ? { state: 'sent' } : null
  }
  /** Mark a call as seen and tell the caller. Talking on the channel (or directly to the caller) does this too. */
  ackCall(key: string) {
    const c = this.calls.get(key)
    if (!c) return
    this.calls.delete(key)
    this.send({ type: 'call-ack', to: c.from, channel: key.startsWith('u:') ? null : key })
    this.emit()
  }
  private onCallAck(from: string, channel: string | null) {
    const key = channel ?? `u:${from}`
    const o = this.callOut.get(key)
    if (!o) return
    o.by = this.roster().find(p => p.id === from)?.name ?? 'Someone'
    o.byAt = Date.now()
    this.emit()
    setTimeout(() => this.emit(), 6100)
  }

  /** The alert currently showing on a channel's key (they fade after 8 s). */
  activeAlert(ch: string): ArenaAlert | null {
    const a = this.alerts.get(ch)
    return a && Date.now() - a.at < 8000 ? a : null
  }

  private onAlert(m: { text: string; level: 'warn' | 'ok'; channel: string | null; stream: string | null }) {
    this.alerts.set(m.channel ?? '', { text: m.text, level: m.level, at: Date.now(), stream: m.stream })
    if (!this.opts?.gateway) {
      if (this.alertTones) this.alertTone(m.level)
      if (this.speakAlerts && typeof speechSynthesis !== 'undefined') {
        speechSynthesis.cancel() // never queue stale news behind fresh news
        const u = new SpeechSynthesisUtterance(m.text)
        u.volume = this.masterVolume
        speechSynthesis.speak(u)
      }
    }
    this.emit()
    setTimeout(() => this.emit(), 8100) // let the key stop flashing
  }

  /** Descending pair = something broke; ascending pair = it's back. */
  private alertTone(level: 'warn' | 'ok') {
    const ctx = this.ctx
    if (!ctx) return
    const notes = level === 'warn' ? [660, 440] : [440, 660]
    const t = ctx.currentTime
    notes.forEach((f, i) => {
      const osc = ctx.createOscillator(); const g = ctx.createGain()
      osc.type = 'sine'; osc.frequency.value = f
      g.gain.setValueAtTime(0, t + i * 0.16)
      g.gain.linearRampToValueAtTime(0.18 * this.masterVolume, t + i * 0.16 + 0.01)
      g.gain.linearRampToValueAtTime(0, t + i * 0.16 + 0.14)
      osc.connect(g).connect(ctx.destination)
      osc.start(t + i * 0.16); osc.stop(t + i * 0.16 + 0.16)
    })
  }

  private onCall(from: string, channel: string | null, fromName?: string) {
    const key = channel ?? `u:${from}`
    if (this.opts?.gateway) { this.onCallSignal?.(key, from); return }
    const call = { from, at: Date.now(), name: fromName }
    this.calls.set(key, call)
    this.beep()
    // Nobody has answered: remind twice more, 6 s apart.
    for (const n of [1, 2]) setTimeout(() => { if (this.calls.get(key) === call) this.beep() }, n * 6000)
    this.emit()
    setTimeout(() => this.emit(), 120_100) // let an unanswered call light go out
  }

  private beep() {
    const ctx = this.ctx
    if (!ctx || this.opts?.gateway) return // a gateway's destination is a multichannel interface, not speakers
    const t = ctx.currentTime
    for (let i = 0; i < 3; i++) {
      const osc = ctx.createOscillator()
      const g = ctx.createGain()
      osc.frequency.value = 880
      g.gain.setValueAtTime(0, t + i * 0.25)
      g.gain.linearRampToValueAtTime(0.2 * this.masterVolume, t + i * 0.25 + 0.01)
      g.gain.linearRampToValueAtTime(0, t + i * 0.25 + 0.15)
      osc.connect(g).connect(ctx.destination)
      osc.start(t + i * 0.25)
      osc.stop(t + i * 0.25 + 0.2)
    }
  }

  /** Who is currently talking on a channel (names), including me. */
  talkersOn(ch: string, myName: string): string[] {
    const out: string[] = []
    if (this.talkSet.has(ch)) out.push(`${myName} (you)`)
    for (const p of this.roster()) if (p.talk.includes(ch)) out.push(p.name)
    return out
  }
}
