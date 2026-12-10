/* Hyperdrive core worker: runs Genesis Plus GX (WebAssembly) off the main thread.
   Owns the core, an in-memory + OPFS-backed WASI filesystem (discs stream straight
   from the browser's private file storage), save states, rewind and the instrument hook.
   The page sends input and "run N frames"; the worker answers with pixels and audio. */
'use strict';
let MOD = null;
const enc = new TextEncoder(), dec = new TextDecoder();

/* ---------- WASI: small files in memory, disc files through sync access handles ---------- */
function makeWasi(files, handles, getMem) {
  const fds = new Map(); let nextFd = 4;
  const dv = () => new DataView(getMem().buffer), u8 = () => new Uint8Array(getMem().buffer);
  const norm = p => '/' + p.replace(/^\.?\/+/, '');
  const ok = 0, EBADF = 8, ENOENT = 44, EINVAL = 28;
  const lookup = path => handles.get(path) || handles.get(path.toLowerCase()) || null;
  const size = h => h.disc ? h.disc.size : files.get(h.path).length;
  return {
    fd_prestat_get(fd, p) { if (fd !== 3) return EBADF; const d = dv(); d.setUint8(p, 0); d.setUint32(p + 4, 1, true); return ok; },
    fd_prestat_dir_name(fd, p) { if (fd !== 3) return EBADF; u8()[p] = 47; return ok; },
    fd_fdstat_get(fd, p) { const d = dv(); d.setUint8(p, fd <= 2 ? 2 : fd === 3 ? 3 : 4); d.setUint16(p + 2, 0, true); d.setBigUint64(p + 8, 0xffffffffffffffffn, true); d.setBigUint64(p + 16, 0xffffffffffffffffn, true); return ok; },
    fd_fdstat_set_flags() { return ok; },
    path_open(dirfd, dirflags, pp, pl, oflags, rb, ri, fdflags, outp) {
      const path = norm(dec.decode(u8().subarray(pp, pp + pl)));
      const disc = lookup(path);
      if (disc) { const fd = nextFd++; fds.set(fd, {path, pos: 0, disc}); dv().setUint32(outp, fd, true); return ok; }
      let f = files.get(path);
      if (!f) { if (!(oflags & 1)) return ENOENT; f = new Uint8Array(0); files.set(path, f); }
      if (oflags & 8) files.set(path, new Uint8Array(0));
      const fd = nextFd++; fds.set(fd, {path, pos: 0}); dv().setUint32(outp, fd, true); return ok;
    },
    fd_read(fd, iovs, n, outp) {
      const h = fds.get(fd); if (!h) { dv().setUint32(outp, 0, true); return fd === 0 ? ok : EBADF; }
      const d = dv(); let total = 0;
      for (let i = 0; i < n; i++) {
        const ptr = d.getUint32(iovs + i * 8, true), len = d.getUint32(iovs + i * 8 + 4, true);
        let got;
        if (h.disc) {
          const want = Math.max(0, Math.min(len, h.disc.size - h.pos));
          got = want ? (h.disc.h ? h.disc.h.read(new Uint8Array(getMem().buffer, ptr, want), {at: h.pos}) : (u8().set(h.disc.data.subarray(h.pos, h.pos + want), ptr), want)) : 0;
        } else {
          const f = files.get(h.path), chunk = f.subarray(h.pos, Math.min(f.length, h.pos + len));
          u8().set(chunk, ptr); got = chunk.length;
        }
        h.pos += got; total += got;
        if (got < len) break;
      }
      d.setUint32(outp, total, true); return ok;
    },
    fd_write(fd, iovs, n, outp) {
      const d = dv(), m = u8(); let total = 0; const h = fds.get(fd);
      for (let i = 0; i < n; i++) {
        const ptr = d.getUint32(iovs + i * 8, true), len = d.getUint32(iovs + i * 8 + 4, true);
        const data = m.slice(ptr, ptr + len); total += len;
        if (fd <= 2) { if (self.HD_DEBUG) console.log('[core]', dec.decode(data).trim()); continue; }
        if (h && !h.disc) {
          let f = files.get(h.path);
          if (h.pos + len > f.length) { const g = new Uint8Array(h.pos + len); g.set(f); f = g; files.set(h.path, f); }
          f.set(data, h.pos); h.pos += len;
        }
      }
      d.setUint32(outp, total, true); return h || fd <= 2 ? ok : EBADF;
    },
    fd_seek(fd, off, whence, outp) {
      const h = fds.get(fd); if (!h) return EBADF;
      const o = Number(off), np = whence === 0 ? o : whence === 1 ? h.pos + o : size(h) + o;
      if (np < 0) return EINVAL; h.pos = np; dv().setBigUint64(outp, BigInt(np), true); return ok;
    },
    fd_tell(fd, outp) { const h = fds.get(fd); if (!h) return EBADF; dv().setBigUint64(outp, BigInt(h.pos), true); return ok; },
    fd_close(fd) { fds.delete(fd); return ok; },
    proc_exit(c) { throw new Error('core exited (' + c + ')'); }
  };
}

/* ---------- rewind: XOR deltas, zero-run compressed ---------- */
function pack(cur, prev) {
  const a = new Uint32Array(cur.buffer, cur.byteOffset, cur.length >> 2), b = new Uint32Array(prev.buffer, prev.byteOffset, prev.length >> 2);
  const out = []; let i = 0; const n = a.length;
  while (i < n) {
    let z = 0; while (i < n && a[i] === b[i]) { z++; i++; }
    const s = i; while (i < n && a[i] !== b[i] && i - s < 65535) i++;
    const lit = new Uint32Array(i - s); for (let k = s; k < i; k++) lit[k - s] = a[k] ^ b[k];
    out.push(z, lit);
  }
  return out;
}
function unpack(delta, state) {
  const a = new Uint32Array(state.buffer, state.byteOffset, state.length >> 2); let i = 0;
  for (let k = 0; k < delta.length; k += 2) { i += delta[k]; const lit = delta[k + 1]; for (let j = 0; j < lit.length; j++) a[i + j] ^= lit[j]; i += lit.length; }
}
const deltaBytes = d => { let n = 0; for (let k = 1; k < d.length; k += 2) n += d[k].byteLength + 8; return n; };

/* ---------- OPFS helpers ---------- */
async function discDir(id, create) {
  const root = await navigator.storage.getDirectory();
  const discs = await root.getDirectoryHandle('discs', {create: true});
  return discs.getDirectoryHandle(id, {create});
}

/* ---------- the core ---------- */
const C = {E: null, mem: null, files: new Map(), handles: new Map(), btn: new Uint8Array(16), frames: 0, last: null,
  chunks: [], rwOn: true, rwEvery: 4, rwBudget: 32 << 20, rwRing: [], rwBytes: 0, rwPrev: null, rwCount: 0, rw: false, rwTick: 0, rwCur: null};
const str = s => { const b = enc.encode(s + '\0'), p = C.E.malloc(b.length); new Uint8Array(C.mem.buffer, p, b.length).set(b); return p; };
function setVar(k, v) { const kp = str(k), vp = str(String(v)); C.E.hd_set_var(kp, vp); C.E.free(kp); C.E.free(vp); }

async function closeHandles() { for (const d of new Set(C.handles.values())) try { d.h && d.h.close(); } catch (e) {} C.handles.clear(); }
async function boot(m) {
  await closeHandles(); C.files = new Map(); C.frames = 0; C.last = null; C.chunks = []; C.rw = false;
  if (!MOD) MOD = await WebAssembly.compile(await (await fetch(m.coreUrl)).arrayBuffer());
  for (const [p, d] of Object.entries(m.files || {})) C.files.set(p, new Uint8Array(d));
  if (m.rom) C.files.set(m.path, new Uint8Array(m.rom));
  if (m.disc) {
    for (const f of m.disc.files) {
      let entry;
      if (f.data) entry = {data: new Uint8Array(f.data), size: f.data.byteLength};
      else {
        const dir = await discDir(m.disc.id, false), fh = await dir.getFileHandle(f.name);
        const h = await fh.createSyncAccessHandle(); entry = {h, size: h.getSize()};
      }
      C.handles.set('/disc/' + f.name, entry); C.handles.set(('/disc/' + f.name).toLowerCase(), entry);
    }
  }
  const env = {
    js_video: (ptr, w, h, pitch) => { C.last = [ptr, w, h, pitch]; C.newFrame = true; },
    js_audio: (ptr, n) => { if (C.audioOn) C.chunks.push(new Int16Array(C.mem.buffer, ptr, n * 2).slice()); return n; },
    js_input: (port, dev, idx, id) => (port === 0 && dev === 1 && id < 16 ? C.btn[id] : 0)
  };
  const inst = await WebAssembly.instantiate(MOD, {wasi_snapshot_preview1: makeWasi(C.files, C.handles, () => C.mem), env});
  C.E = inst.exports; C.mem = C.E.memory;
  if (C.E._initialize) C.E._initialize();
  for (const [k, v] of Object.entries(m.vars || {})) setVar(k, v);
  C.E.hd_init();
  if (!C.E.hd_load(str(m.path))) throw new Error(m.disc ? 'The emulator could not start this disc.' : 'The emulator could not load this ROM.');
  C.E.retro_set_controller_port_device(0, m.device || 1);
  if (m.sram) setSram(new Uint8Array(m.sram));
  C.stSize = C.E.retro_serialize_size(); C.stPtr = C.E.malloc(C.stSize);
  C.shPtr = C.E.hd_instr_shadow(); C.shLen = (C.E.hd_instr_shadow_size() + 3) & ~3;
  C.rwRing = []; C.rwBytes = 0; C.rwPrev = null; C.rwCount = 0;
  return {fps: C.E.hd_fps(), rate: C.E.hd_rate() || 44100, cd: !!m.disc};
}
function saveState() {
  C.E.retro_serialize(C.stPtr, C.stSize);
  const out = new Uint8Array(C.stSize + C.shLen);
  out.set(new Uint8Array(C.mem.buffer, C.stPtr, C.stSize));
  out.set(new Uint8Array(C.mem.buffer, C.shPtr, C.shLen), C.stSize);
  return out;
}
function applyState(d) {
  const core = d.subarray(0, Math.min(d.length, C.stSize));
  new Uint8Array(C.mem.buffer, C.stPtr, C.stSize).fill(0).set(core);
  const ok = C.E.retro_unserialize(C.stPtr, core.length);
  if (d.length === C.stSize + C.shLen) { new Uint8Array(C.mem.buffer, C.shPtr, C.shLen).set(d.subarray(C.stSize)); C.E.hd_instr_after_load(); }
  return !!ok;
}
function getSram() { const p = C.E.retro_get_memory_data(0), n = C.E.retro_get_memory_size(0); return p && n ? new Uint8Array(C.mem.buffer, p, n).slice() : null; }
function setSram(d) { const p = C.E.retro_get_memory_data(0); if (p) new Uint8Array(C.mem.buffer, p, 0x10000).set(d.subarray(0, 0x10000)); }
function capture() {
  if (!C.rwOn || ++C.rwCount % C.rwEvery) return;
  const cur = saveState();
  if (C.rwPrev) { const d = pack(C.rwPrev, cur), sz = deltaBytes(d); C.rwRing.push([d, sz]); C.rwBytes += sz; while (C.rwBytes > C.rwBudget && C.rwRing.length) C.rwBytes -= C.rwRing.shift()[1]; }
  C.rwPrev = cur;
}
function rewindStep() { const e = C.rwRing.pop(); if (!e) return; C.rwBytes -= e[1]; unpack(e[0], C.rwCur); applyState(C.rwCur); }
function packedFrame() {
  if (!C.last) return null;
  const [ptr, w, h, pitch] = C.last, row = pitch >> 1, src = new Uint16Array(C.mem.buffer, ptr, row * (h - 1) + w), out = new Uint16Array(w * h);
  for (let y = 0; y < h; y++) out.set(src.subarray(y * row, y * row + w), y * w);
  return {w, h, pix: out.buffer};
}
function run(m) {
  C.newFrame = false;
  if (C.rw) {
    C.audioOn = false;
    if ((C.rwTick = (C.rwTick + 1) % 2) === 0) rewindStep();
    C.E.retro_run(); C.frames++; C.chunks.length = 0;
  } else {
    C.audioOn = m.audio !== 'mute';
    for (let i = 0; i < m.n; i++) { C.E.retro_run(); C.frames++; capture(); }
  }
  // audio: decimate for "sped up" fast-forward, convert to float
  let audio = null;
  if (C.chunks.length) {
    const dec = m.audio === 'fast' ? m.ffSpeed : 1, n = C.chunks.reduce((a, c) => a + c.length, 0);
    const out = new Float32Array(Math.ceil(n / dec / 2) * 2); let o = 0, idx = 0;
    for (const c of C.chunks) for (let i = 0; i < c.length; i += 2, idx++) if (idx % dec === 0) { out[o++] = c[i] / 32768; out[o++] = c[i + 1] / 32768; }
    audio = out.subarray(0, o).slice(); C.chunks.length = 0;
  }
  const f = C.newFrame ? packedFrame() : null;
  return {frame: f, audio, frames: C.frames, rwReady: !!C.rwPrev && C.rwRing.length > 0};
}
/* ---------- memory access for codes / level select ---------- */
function ram() { const p = C.E.retro_get_memory_data(2), n = C.E.retro_get_memory_size(2); return p && n ? new Uint8Array(C.mem.buffer, p, n) : null; }
const r16 = (r, a) => { a &= 0xFFFE; return r[a] | (r[a + 1] << 8); };
const w16 = (r, a, v) => { a &= 0xFFFE; r[a] = v & 0xFF; r[a + 1] = (v >> 8) & 0xFF; };
function memOps(ops) {
  const r = ram(); if (!r) return ops.map(() => 0);
  let skip = false;   // set by a failed if16/if32 guard: the rest of the batch is not applied
  return ops.map(([op, a, v]) => {
    if (skip) return null;
    switch (op) {
      case 'if16': if (r16(r, a) !== v) skip = true; return !skip;
      case 'if32': if ((((r16(r, a) << 16) | r16(r, a + 2)) >>> 0) !== (v >>> 0)) skip = true; return !skip;
      case 'blk': { const o = new Uint8Array(v); for (let i = 0; i < v; i++) o[i] = r[((a + i) & 0xFFFF) ^ 1]; return o; }
      case 'find32': { const out = [], hi = (v >>> 16) & 0xFFFF, lo = v & 0xFFFF; for (let x = 0; x < 0x10000; x += 2) if (r16(r, x) === hi && r16(r, x + 2) === lo) out.push(0xFF0000 + x); return out; }
      case 'r8': return r[(a & 0xFFFF) ^ 1];
      case 'w8': r[(a & 0xFFFF) ^ 1] = v & 0xFF; return 0;
      case 'r16': return r16(r, a);
      case 'w16': w16(r, a, v); return 0;
      case 'r32': return ((r16(r, a) << 16) | r16(r, a + 2)) >>> 0;
      case 'w32': w16(r, a, (v >>> 16) & 0xFFFF); w16(r, a + 2, v & 0xFFFF); return 0;
      default: return 0;
    }
  });
}
function instruments() {
  const E = C.E, n = E.hd_instr_count(), p = E.hd_instr_table(), sz = E.hd_instr_entry_size(), dv = new DataView(C.mem.buffer), out = [];
  for (let i = 0; i < n; i++) { const b = p + i * sz; out.push({fp: dv.getUint32(b, true) >>> 0, keyons: dv.getUint32(b + 4, true), ch: dv.getUint32(b + 8, true), regs: new Uint8Array(C.mem.buffer, b + 12, 30).slice()}); }
  return out;
}
function brams() {
  try { C.E.hd_bram_save(); } catch (e) {}
  const out = {}; for (const [p, d] of C.files) if (/\.brm$/i.test(p)) out[p.split('/').pop()] = d.slice();
  return out;
}

/* ---------- disc import into OPFS ---------- */
async function importDisc(m, progress) {
  const dir = await discDir(m.id, true); let done = 0;
  const total = m.items.reduce((a, it) => a + it.size, 0);
  for (const it of m.items) {
    const fh = await dir.getFileHandle(it.name, {create: true}), h = await fh.createSyncAccessHandle();
    try {
      h.truncate(0); let at = 0;
      const stream = it.deflate ? it.blob.stream().pipeThrough(new DecompressionStream('deflate-raw')) : it.blob.stream();
      const rd = stream.getReader();
      for (;;) {
        const {value, done: end} = await rd.read(); if (end) break;
        h.write(value, {at}); at += value.length; done += it.deflate ? value.length * (it.size / Math.max(1, it.usize)) : value.length;
        progress(Math.min(1, done / total));
      }
      h.flush();
    } finally { h.close(); }
  }
  return true;
}
async function readHead(m) { // first bytes of a stored disc file, for title/region detection
  const dir = await discDir(m.id, false), fh = await dir.getFileHandle(m.name), h = await fh.createSyncAccessHandle();
  try { const b = new Uint8Array(Math.min(m.len, h.getSize())); h.read(b, {at: m.at || 0}); return b; } finally { h.close(); }
}

/* ---------- messages ---------- */
const OPS = {
  boot, run,
  btn: s => { C.btn.set(s); },
  saveState, loadState: d => { const ok = d.length === C.stSize || d.length === C.stSize + C.shLen ? applyState(d) : false; C.rwPrev = null; return ok; },
  getSram, setSram: d => setSram(d),
  sramWrite: list => { const p = C.E.retro_get_memory_data(0); if (!p) return false; const s = new Uint8Array(C.mem.buffer, p, 0x10000); for (const [off, b] of list) s[off & 0xFFFF] = b; return true; },
  setVar: (k, v) => setVar(k, v), reset: () => { C.E.retro_reset(); C.rwPrev = null; },
  setPad: d => C.E.retro_set_controller_port_device(0, d),
  setRewind: (on, every, mb) => { C.rwOn = on; C.rwEvery = every; C.rwBudget = mb << 20; if (!on) { C.rwRing = []; C.rwBytes = 0; C.rwPrev = null; } },
  setRW: on => {
    if (on && (!C.rwOn || !C.rwPrev)) return false;
    C.rw = on; C.rwTick = 0;
    if (on) C.rwCur = C.rwPrev.slice(); else { C.rwPrev = C.rwCur || C.rwPrev; C.rwCount = 0; }
    return true;
  },
  instruments, setInstrument: (fp, regs) => { new Uint8Array(C.mem.buffer, C.E.hd_instr_buf(), 30).set(regs); return !!C.E.hd_instr_set(fp >>> 0); },
  clearInstrument: fp => C.E.hd_instr_clear(fp >>> 0), clearInstruments: () => C.E.hd_instr_clear_all(), instrEnable: on => C.E.hd_instr_enable(on ? 1 : 0),
  mem: memOps, screenshot: () => packedFrame(), brams,
  unload: async () => { const b = C.E ? brams() : {}; await closeHandles(); C.E = null; return b; },
  importDisc: (m, id) => importDisc(m, p => postMessage({t: 'progress', id, p})), readHead,
  opfs: async () => { try { const d = await discDir('__probe', true); const fh = await d.getFileHandle('p', {create: true}); const h = await fh.createSyncAccessHandle(); h.close(); const root = await navigator.storage.getDirectory(); await (await root.getDirectoryHandle('discs')).removeEntry('__probe', {recursive: true}); return true; } catch (e) { return false; } }
};
onmessage = async e => {
  const {id, op, a = []} = e.data;
  try {
    const v = await (op === 'importDisc' ? OPS.importDisc(a[0], id) : OPS[op](...a));
    const tr = [];
    if (v && v.frame && v.frame.pix) tr.push(v.frame.pix);
    if (v && v.audio) tr.push(v.audio.buffer);
    if (v && v.pix) tr.push(v.pix);
    if (v instanceof Uint8Array) tr.push(v.buffer);
    postMessage({t: 'ret', id, v}, tr);
  } catch (err) { postMessage({t: 'ret', id, err: String(err && err.message || err)}); }
};
