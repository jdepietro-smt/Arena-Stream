// Arena browser deinterlacer. Browsers show interlaced WebRTC video (1080i from Arena Link) with both fields
// woven into one picture, so anything that moves is combed, which looks like ghosting or motion blur. This turns a
// received MediaStream into one that shows each field on its own, at field rate (59.94 a second for 1080i59.94),
// with motion-adaptive line filling: still parts of the picture keep full resolution, moving parts are rebuilt from
// one field. Progressive video passes through untouched.
//
//   const d = ArenaDeint.wrap(stream, { mode: 'auto' | 'on' | 'off', tff: true })
//   video.srcObject = d.stream   ...   d.stop()
//
// 'auto' watches the picture for combing and switches on when it sees it; 'on' is for streams known to be
// interlaced. tff: top field first (1080i and 720-line formats); false for 480i/576i. Without WebGL2 the original
// stream is returned unchanged.
// The same file is in the Portal (portal/public/deint.js) and ArenaHub (frontend/src/utils/arena-deint.js); keep the two the same.
;(function (root) {
  const VS = `#version 300 es
in vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }`
  const FS = `#version 300 es
precision mediump float;
uniform sampler2D cur; uniform sampler2D prev;
uniform int field; uniform int on; uniform int W; uniform int H;
out vec4 o;
float L(vec4 c) { return dot(c.rgb, vec3(0.299, 0.587, 0.114)); }
void main() {
  int x = int(gl_FragCoord.x);
  int y = H - 1 - int(gl_FragCoord.y);
  vec4 c = texelFetch(cur, ivec2(x, y), 0);
  if (on == 0 || (y & 1) == field) { o = c; return; }
  // A line of the other field: rebuild it from this field's lines above and below where the picture moves.
  vec4 a = texelFetch(cur, ivec2(x, max(y - 1, 0)), 0);
  vec4 b = texelFetch(cur, ivec2(x, min(y + 1, H - 1)), 0);
  vec4 m = (a + b) * 0.5;
  // Motion: anything nearby (this line, the lines above and below, two pixels either side) changed since the last frame.
  float mv = 0.0;
  for (int dx = -2; dx <= 2; dx += 2) {
    int xx = clamp(x + dx, 0, W - 1);
    for (int dy = -1; dy <= 1; dy++) {
      ivec2 q = ivec2(xx, clamp(y + dy, 0, H - 1));
      mv = max(mv, abs(L(texelFetch(cur, q, 0)) - L(texelFetch(prev, q, 0))));
    }
  }
  // Where it moves, the woven line is from another moment: use the rebuilt one unless the two already agree.
  float t = smoothstep(0.01, 0.03, mv) * smoothstep(0.01, 0.04, abs(L(c) - L(m)));
  o = mix(c, m, t);
}`

  function compile(gl, type, src) {
    const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s))
    return s
  }

  // Combing in a sample of the picture: columns where line-to-line differences alternate in sign over several
  // lines in a row (thin horizontal lines in graphics give one spike, not a run).
  function combScore(px, w, h) {
    let hits = 0
    for (let x = 0; x < w; x += 2) {
      let run = 0, last = 0
      for (let y = 1; y < h - 1; y++) {
        const i = (y * w + x) * 4
        const l = j => px[j] * 0.299 + px[j + 1] * 0.587 + px[j + 2] * 0.114
        const d = l(i) - (l(i - w * 4) + l(i + w * 4)) / 2
        const s = d > 10 ? 1 : d < -10 ? -1 : 0
        if (s !== 0 && s === -last) { run++; if (run === 6) hits += 6; else if (run > 6) hits++ } else run = s ? 1 : 0
        last = s
      }
    }
    return hits
  }

  function wrap(stream, opts = {}) {
    const mode = opts.mode || 'auto'
    const tff = opts.tff !== false
    const passthrough = { stream, stop() {}, get interlaced() { return false } }
    const track = stream && stream.getVideoTracks()[0]
    // Frames come straight from the track (MediaStreamTrackProcessor: Chrome, Edge), or else from a hidden video's
    // frame callbacks (Safari, Firefox).
    const useProc = typeof MediaStreamTrackProcessor !== 'undefined'
    if (!track || mode === 'off' || typeof HTMLVideoElement === 'undefined' || (!useProc && !('requestVideoFrameCallback' in HTMLVideoElement.prototype))) return passthrough
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: false, desynchronized: true })
    if (!gl || !canvas.captureStream) return passthrough
    let prog
    try {
      prog = gl.createProgram()
      gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS)); gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS))
      gl.linkProgram(prog)
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog))
    } catch (e) { console.warn('deinterlace off:', e.message); return passthrough }
    gl.useProgram(prog)
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    const loc = gl.getAttribLocation(prog, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
    const tex = [gl.createTexture(), gl.createTexture()]
    for (const t of tex) {
      gl.bindTexture(gl.TEXTURE_2D, t)
      for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v)
    }
    const U = n => gl.getUniformLocation(prog, n)
    const uCur = U('cur'), uPrev = U('prev'), uField = U('field'), uOn = U('on'), uW = U('W'), uH = U('H')
    gl.uniform1i(uCur, 0); gl.uniform1i(uPrev, 1)

    // What people see is the canvas, as a stream of its own.
    const out = canvas.captureStream()
    const outStream = new MediaStream([...out.getVideoTracks(), ...stream.getAudioTracks()])

    const probe = document.createElement('canvas'); probe.width = 256; probe.height = 96
    const pg = probe.getContext('2d', { willReadFrequently: true })
    let on = mode === 'on', stopped = false, frames = 0, combed = 0, curIdx = 0, have = 0, raf = 0
    const draw = field => {
      gl.uniform1i(uField, field); gl.uniform1i(uOn, on ? 1 : 0)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    }
    const onFrame = (src, w, h) => {
      if (stopped) return
      if (w && h) {
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; gl.viewport(0, 0, w, h); have = 0 }
        curIdx ^= 1
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex[curIdx])
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src)
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tex[have ? curIdx ^ 1 : curIdx])
        have = 1
        gl.uniform1i(uW, w); gl.uniform1i(uH, h)
        const first = tff ? 0 : 1
        draw(first)
        cancelAnimationFrame(raf)
        if (on) raf = requestAnimationFrame(() => { if (!stopped) draw(first ^ 1) })   // the second field, one refresh later
        // Auto: look for combing in a different part of the picture every few frames.
        if (mode === 'auto' && !on && ++frames % 6 === 0) {
          const cell = (frames / 6) % 16, sx = Math.floor((cell % 4) * (w - 256) / 3), sy = Math.floor(Math.floor(cell / 4) * (h - 96) / 3)
          try {
            pg.drawImage(src, sx, sy, 256, 96, 0, 0, 256, 96)
            if (combScore(pg.getImageData(0, 0, 256, 96).data, 256, 96) > 60 && ++combed >= 3) on = true
          } catch (e) { /* not drawable yet */ }
        }
      }
    }
    let reader = null, vid = null
    if (useProc) {
      reader = new MediaStreamTrackProcessor({ track }).readable.getReader()
      ;(async () => {
        while (!stopped) {
          let r
          try { r = await reader.read() } catch (e) { break }
          if (r.done) break
          const f = r.value
          try { onFrame(f, f.displayWidth, f.displayHeight) } finally { f.close() }
        }
      })()
    } else {
      // A hidden video on top of everything (a covered one may stop reporting frames).
      vid = document.createElement('video')
      vid.muted = true; vid.playsInline = true; vid.srcObject = new MediaStream([track])
      vid.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none;z-index:2147483647'
      document.body.appendChild(vid)
      vid.play().catch(() => {})
      const tick = () => { if (stopped) return; onFrame(vid, vid.videoWidth, vid.videoHeight); vid.requestVideoFrameCallback(tick) }
      vid.requestVideoFrameCallback(tick)
    }
    const stop = () => {
      if (stopped) return
      stopped = true; cancelAnimationFrame(raf)
      for (const t of out.getVideoTracks()) t.stop()
      if (reader) reader.cancel().catch(() => {})
      if (vid) { vid.srcObject = null; vid.remove() }
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
    track.addEventListener('ended', stop)
    return { stream: outStream, stop, get interlaced() { return on } }
  }

  // Interlaced formats as the Portal names them, e.g. "1920x1080i@59.94"; 720-line and up are top field first.
  function modeFor(format) {
    const m = /^(\d+)x(\d+)([ip])/.exec(String(format || ''))
    if (!m) return { mode: 'auto', tff: true }
    return m[3] === 'i' ? { mode: 'on', tff: +m[2] >= 720 } : { mode: 'off' }
  }

  root.ArenaDeint = { wrap, modeFor, combScore }
})(typeof window !== 'undefined' ? window : globalThis)
