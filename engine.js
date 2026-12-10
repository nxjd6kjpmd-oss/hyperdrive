/* Hyperdrive engine (page side): the screen (WebGL2 + filters), sound (AudioWorklet
   with rate control), frame timing and input. The core itself runs in core-worker.js. */
(() => {
'use strict';

/* ---------- audio worklet (runs on the audio thread) ---------- */
const WORKLET = `
class HDOut extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 44100 * 2; this.L = new Float32Array(this.cap); this.R = new Float32Array(this.cap);
    this.w = 0; this.r = 0; this.fill = 0; this.target = 0.08 * 44100; this.inRate = 44100; this.t = 0; this.n = 0;
    this.port.onmessage = e => {
      const m = e.data;
      if (m.cfg) { this.target = m.cfg.latency * this.inRate; if (m.cfg.rate) this.inRate = m.cfg.rate; return; }
      if (m.flush) { this.w = this.r = this.fill = 0; this.t = 0; return; }
      const s = m.s, frames = s.length >> 1;
      for (let i = 0; i < frames; i++) {
        if (this.fill >= this.cap - 1) { this.r = (this.r + 1) % this.cap; this.fill--; }
        this.L[this.w] = s[i * 2]; this.R[this.w] = s[i * 2 + 1]; this.w = (this.w + 1) % this.cap; this.fill++;
      }
    };
  }
  process(_, outs) {
    const o = outs[0], L = o[0], R = o[1] || o[0];
    const adj = 1 + Math.max(-0.006, Math.min(0.006, (this.fill - this.target) / this.target * 0.006));
    const step = this.inRate / sampleRate * adj;
    for (let i = 0; i < L.length; i++) {
      if (this.fill < 2) { L[i] = R[i] = 0; continue; }
      const a = this.r, b = (this.r + 1) % this.cap, f = this.t;
      L[i] = this.L[a] + (this.L[b] - this.L[a]) * f; R[i] = this.R[a] + (this.R[b] - this.R[a]) * f;
      this.t += step;
      while (this.t >= 1 && this.fill > 1) { this.t -= 1; this.r = (this.r + 1) % this.cap; this.fill--; }
    }
    if (++this.n % 20 === 0) this.port.postMessage(this.fill / this.inRate);
    return true;
  }
}
registerProcessor('hd-out', HDOut);`;

/* ---------- video ---------- */
const VS = `#version 300 es
in vec2 p; out vec2 uv; uniform vec4 rect;
void main(){ uv = vec2(p.x, 1.0 - p.y); gl_Position = vec4(rect.xy + p * rect.zw, 0.0, 1.0); }`;
const FS_HEAD = `#version 300 es
precision highp float; in vec2 uv; out vec4 o; uniform sampler2D T; uniform vec2 TextureSize; uniform vec2 OutputSize;
#define FragColor o
#define Texture T
#define InputSize TextureSize
`;
const FRAG = {
  sharp: `void main(){ o = vec4(texture(T, uv).rgb, 1.0); }`,
  smooth: `void main(){ o = vec4(texture(T, uv).rgb, 1.0); }`,
  scanlines: `void main(){ vec3 c = texture(T, uv).rgb; float y = uv.y * TextureSize.y;
    c *= mix(0.62, 1.08, 0.5 - 0.5 * cos(6.2831853 * y)); o = vec4(c, 1.0); }`,
  crt: `vec2 warp(vec2 p){ p = p*2.0-1.0; p *= vec2(1.0+(p.y*p.y)*0.045, 1.0+(p.x*p.x)*0.06); return p*0.5+0.5; }
    void main(){ vec2 w = warp(uv);
      if(w.x<0.0||w.y<0.0||w.x>1.0||w.y>1.0){ o = vec4(0.0,0.0,0.0,1.0); return; }
      vec2 px = vec2(0.6/TextureSize.x, 0.0);
      vec3 c = texture(T,w).rgb*0.6 + texture(T,w-px).rgb*0.2 + texture(T,w+px).rgb*0.2;
      c = pow(c, vec3(2.2)); float y = w.y*TextureSize.y;
      c *= mix(0.45, 1.25, 0.5 - 0.5*cos(6.2831853*y));
      float m = mod(gl_FragCoord.x, 3.0);
      c *= m<1.0 ? vec3(1.15,0.85,0.85) : (m<2.0 ? vec3(0.85,1.15,0.85) : vec3(0.85,0.85,1.15));
      vec2 v = w*(1.0-w.yx); c = pow(c*pow(v.x*v.y*18.0, 0.22), vec3(1.0/2.2)); o = vec4(c*1.08, 1.0); }`,
  composite: `void main(){ float dx = 1.0/TextureSize.x;
    vec3 c = texture(T,uv).rgb*0.5 + texture(T,uv-vec2(dx,0.0)).rgb*0.25 + texture(T,uv+vec2(dx,0.0)).rgb*0.25;
    c *= mix(0.88, 1.03, 0.5 - 0.5*cos(6.2831853*uv.y*TextureSize.y)); o = vec4(c, 1.0); }`
};
const LINEAR = {smooth: 1, crt: 1};

class Video {
  constructor(canvas) {
    this.cv = canvas;
    const gl = this.gl = canvas.getContext('webgl2', {alpha: false, antialias: false, depth: false, preserveDrawingBuffer: false, powerPreference: 'high-performance'});
    if (!gl) throw new Error('This browser has no WebGL2, which Hyperdrive needs to draw the screen.');
    this.tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    this.progs = {}; this.w = 0; this.h = 0; this.tw = 0; this.th = 0; this.integer = false;
    this.setShader('sharp');
  }
  prog(name) {
    if (this.progs[name]) return this.progs[name];
    const gl = this.gl, mk = (t, s) => { const x = gl.createShader(t); gl.shaderSource(x, s); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x)); return x; };
    const p = gl.createProgram(); gl.attachShader(p, mk(gl.VERTEX_SHADER, VS)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, FS_HEAD + FRAG[name]));
    gl.bindAttribLocation(p, 0, 'p'); gl.linkProgram(p);
    return this.progs[name] = {p, rect: gl.getUniformLocation(p, 'rect'), ts: gl.getUniformLocation(p, 'TextureSize'), os: gl.getUniformLocation(p, 'OutputSize')};
  }
  setShader(name) {
    if (!FRAG[name]) name = 'sharp';
    this.shader = name;
    const gl = this.gl, f = LINEAR[name] ? gl.LINEAR : gl.NEAREST;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, f); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, f);
  }
  upload(mem, ptr, w, h, pitch) {
    const gl = this.gl; gl.bindTexture(gl.TEXTURE_2D, this.tex);
    const row = pitch >> 1;
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, row);
    const src = new Uint16Array(mem.buffer, ptr, row * (h - 1) + w);
    if (w !== this.tw || h !== this.th) { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB565, w, h, 0, gl.RGB, gl.UNSIGNED_SHORT_5_6_5, src); this.tw = w; this.th = h; }
    else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGB, gl.UNSIGNED_SHORT_5_6_5, src);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    this.w = w; this.h = h; this.dirty = true;
  }
  uploadPacked(px, w, h) {
    const gl = this.gl; gl.bindTexture(gl.TEXTURE_2D, this.tex);
    if (w !== this.tw || h !== this.th) { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB565, w, h, 0, gl.RGB, gl.UNSIGNED_SHORT_5_6_5, px); this.tw = w; this.th = h; }
    else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGB, gl.UNSIGNED_SHORT_5_6_5, px);
    this.w = w; this.h = h; this.dirty = true;
  }
  draw() {
    const gl = this.gl, cv = this.cv;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.max(1, Math.round(cv.clientWidth * dpr)), H = Math.max(1, Math.round(cv.clientHeight * dpr));
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    if (!this.tw) return;
    let dh = Math.min(H, W * 3 / 4);
    if (this.integer && dh >= this.th) dh = Math.floor(dh / this.th) * this.th;
    const dw = dh * 4 / 3;
    const pr = this.prog(this.shader);
    gl.useProgram(pr.p);
    gl.uniform4f(pr.rect, -dw / W, -dh / H, 2 * dw / W, 2 * dh / H);
    gl.uniform2f(pr.ts, this.tw, this.th); gl.uniform2f(pr.os, dw, dh);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    this.dirty = false;
  }
}

/* ---------- worker connection (one worker for the whole session) ---------- */
let WK = null, seq = 0;
const waiting = new Map(), progressCb = new Map();
function worker() {
  if (WK) return WK;
  WK = new Worker('core-worker.js');
  WK.onmessage = e => {
    const m = e.data;
    if (m.t === 'progress') { const f = progressCb.get(m.id); if (f) f(m.p); return; }
    const w = waiting.get(m.id); if (!w) return; waiting.delete(m.id); progressCb.delete(m.id);
    m.err ? w.rej(new Error(m.err)) : w.res(m.v);
  };
  WK.onerror = e => { for (const w of waiting.values()) w.rej(new Error(e.message || 'The emulator worker crashed.')); waiting.clear(); };
  return WK;
}
function call(op, a = [], transfer = [], onProgress) {
  return new Promise((res, rej) => { const id = ++seq; waiting.set(id, {res, rej}); if (onProgress) progressCb.set(id, onProgress); worker().postMessage({id, op, a}, transfer); });
}
const post = (op, a = [], transfer = []) => { worker().postMessage({id: 0, op, a}, transfer); };

class Engine {
  static coreUrl = new URL('core/hyperdrive-core.wasm', location.href).href;
  static async compile() { worker(); return true; }
  static opfs() { return call('opfs'); }
  static importDisc(m, onProgress) { return call('importDisc', [m], [], onProgress); }
  static readHead(m) { return call('readHead', [m]); }
  constructor(canvas) {
    this.video = new Video(canvas); this.btn = new Uint8Array(16);
    this.running = false; this.ff = false; this.ffSpeed = 2; this.ffAudio = 'mute'; this.rw = false; this.frames = 0;
    this.latency = 0.08; this.audioFill = 0; this.pending = false; this.rwReady = false; this.cd = false;
  }
  async boot({rom, path, files = {}, vars = {}, device = 1, sram = null, disc = null}) {
    const r = await call('boot', [{coreUrl: Engine.coreUrl, rom, path, files, vars, device, sram, disc}]);
    this.fps = r.fps; this.rate = r.rate; this.cd = r.cd; this.alive = true;
  }
  /* ----- audio ----- */
  async startAudio(ac) {
    if (!ac) return; this.ac = ac;
    try {
      if (!ac._hdMod) ac._hdMod = ac.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], {type: 'text/javascript'})));
      await ac._hdMod;
      this.node = new AudioWorkletNode(ac, 'hd-out', {outputChannelCount: [2]});
      this.node.port.onmessage = e => { this.audioFill = e.data; };
      this.node.connect(ac.destination);
      this.node.port.postMessage({cfg: {latency: this.latency, rate: this.rate || 44100}});
    } catch (e) { this.node = null; }
  }
  setLatency(sec) { this.latency = sec; this.node && this.node.port.postMessage({cfg: {latency: sec, rate: this.rate}}); }
  /* ----- loop: the page decides how many frames, the worker runs them ----- */
  start() {
    if (this.running) return; this.running = true; this.acc = 0; this.t0 = performance.now();
    if (this.ac && this.ac.state !== 'running') this.ac.resume().catch(() => {});
    if (this.node) this.node.port.postMessage({cfg: {latency: this.latency, rate: this.rate}});
    const tick = now => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(tick);
      const dt = Math.min(0.1, (now - this.t0) / 1000); this.t0 = now;
      this.step(dt);
    };
    this.raf = requestAnimationFrame(tick);
  }
  stop() { this.running = false; cancelAnimationFrame(this.raf); if (this.node) this.node.port.postMessage({flush: 1}); }
  step(dt) {
    if (!this.alive) return;
    let n;
    if (this.rw || this.ff) n = this.ff ? this.ffSpeed : 1;
    else {
      this.acc += dt * this.fps;
      const lead = this.node ? this.audioFill - this.latency : 0;
      if (lead < -this.latency * 0.6) this.acc += 0.5; else if (lead > this.latency * 0.8) this.acc -= 0.5;
      n = Math.min(3, Math.floor(this.acc));
      if (this.acc > 4) this.acc = 1;
    }
    if (this.video.dirty) this.video.draw();
    if (this.pending || n < 1) return;
    if (!this.rw && !this.ff) this.acc -= n;
    this.pending = true;
    const audio = this.rw ? 'mute' : this.ff ? (this.ffAudio === 'fast' ? 'fast' : 'mute') : 'on';
    call('run', [{n, audio, ffSpeed: this.ffSpeed}]).then(r => {
      this.pending = false;
      this.frames = r.frames; this.rwReady = r.rwReady;
      if (r.frame) { this.video.uploadPacked(new Uint16Array(r.frame.pix), r.frame.w, r.frame.h); this.lastFrame = r.frame; }
      if (r.audio && this.node && this.running) this.node.port.postMessage({s: r.audio}, [r.audio.buffer]);
      if (this.video.dirty && this.running) this.video.draw();
    }, e => { this.pending = false; this.running = false; if (this.onError) this.onError(e); });
  }
  /* ----- input (sent only when it changes) ----- */
  setButton(id, on) { const v = on ? 1 : 0; if (this.btn[id] === v) return; this.btn[id] = v; post('btn', [this.btn]); }
  clearButtons() { this.btn.fill(0); post('btn', [this.btn]); }
  /* ----- everything else is a message to the worker ----- */
  saveState() { return call('saveState'); }
  loadState(d) { return call('loadState', [d]); }
  getSram() { return call('getSram'); }
  sramWrite(list) { return call('sramWrite', [list]); }
  setVar(k, v) { post('setVar', [k, String(v)]); }
  reset() { post('reset'); }
  setPad(d) { post('setPad', [d]); }
  setRewind(on, every, mb) { post('setRewind', [on, every, mb]); }
  setRW(on) {
    if (on && !this.rwReady) return false;
    this.rw = on; call('setRW', [on]).then(ok => { if (on && !ok) this.rw = false; });
    if (this.node) this.node.port.postMessage({flush: 1});
    return true;
  }
  instruments() { return call('instruments'); }
  setInstrument(fp, regs) { post('setInstrument', [fp >>> 0, regs]); return true; }
  clearInstrument(fp) { post('clearInstrument', [fp >>> 0]); }
  clearInstruments() { post('clearInstruments'); }
  instrEnable(on) { post('instrEnable', [!!on]); }
  mem(ops) { return call('mem', [ops]); }
  brams() { return call('brams'); }
  async screenshot() {
    const f = await call('screenshot'); if (!f) return null;
    const px = new Uint16Array(f.pix), c = document.createElement('canvas'); c.width = f.w; c.height = f.h;
    const x = c.getContext('2d'), img = x.createImageData(f.w, f.h), d = img.data;
    for (let i = 0; i < px.length; i++) { const v = px[i], k = i * 4; d[k] = (v >> 11) * 255 / 31; d[k + 1] = ((v >> 5) & 63) * 255 / 63; d[k + 2] = (v & 31) * 255 / 31; d[k + 3] = 255; }
    x.putImageData(img, 0, 0);
    return await new Promise(r => c.toBlob(r, 'image/png'));
  }
  async destroy() {
    this.stop(); this.alive = false;
    try { this.node && this.node.disconnect(); } catch (e) {} this.node = null;
    try { return await call('unload'); } catch (e) { return {}; }
  }
}
window.HDEngine = Engine;
})();
