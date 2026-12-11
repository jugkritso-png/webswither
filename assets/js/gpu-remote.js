/* WebMix — วาดภาพ Program / Preview ในเธรดแยก (ระยะ 7 ขั้นที่ 3 · ทดลอง ปิดไว้เป็นค่าเริ่มต้น)
   ตัวแทน (proxy) ที่มีคำสั่งเหมือน gpu-core.js: หน้าเว็บจัดวางเหมือนเดิม แต่ส่งรายการคำสั่ง + เฟรมภาพ (VideoFrame)
   ไปให้ Worker วาดด้วย WebGL บน OffscreenCanvas แล้วส่งภาพที่วาดเสร็จ (ImageBitmap) กลับมาวางที่ canvas เดิม
   → งานส่งภาพขึ้นการ์ดจอ / วาด / คัดลอกภาพ ไม่กินเวลาของหน้าจอหลัก (คลิก / เลื่อน / เปิดหน้าต่าง ไม่ทำให้ภาพกระตุก)
   Worker ไม่ตอบ / ล้ม / ระบบไม่รองรับ → onFail แล้วหน้าเว็บกลับไปวาดเองทันที */
(function (WM) {
  'use strict';

  const WORKER_SRC = `'use strict';
let core = null, gl = null, canvas = null, pvw = null, pctx = null;
self.onmessage = ev => {
  const m = ev.data;
  if (m.init) {
    try {
      importScripts(m.core);
      canvas = new OffscreenCanvas(16, 16);
      gl = canvas.getContext('webgl', { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
      core = gl && self.WebMixGpuCore(gl, canvas);
      if (!core) throw new Error('webgl unavailable in worker');
      pvw = new OffscreenCanvas(16, 16); pctx = pvw.getContext('2d');
      self.postMessage({ ready: true, rendererName: core.rendererName, software: core.software });
    } catch (e) { self.postMessage({ fail: String(e && e.message || e) }); }
    return;
  }
  const out = { id: m.id }, transfer = [];
  try {
    const fr = m.frames;
    for (const c of m.cmds) {
      switch (c[0]) {
        case 'z': core.ensureSize(c[1], c[2]); break;
        case 'h': core.hq = c[1]; break;
        case 'b': core.begin(c[1], c[2]); break;
        case 'u': { const f = fr[c[2]]; core.upload(core.entry(c[1]), f, c[3], c[4]); f.close(); break; }
        case 'q': core.quad(core.entry(c[1]), c[2], c[3], c[4], c[5], c[6]); break;
        case 's': core.solid(c[1], c[2], c[3]); break;
        case 'd': core.drop(c[1]); break;
        case 'p': {
          if (pvw.width !== c[1] || pvw.height !== c[2]) { pvw.width = c[1]; pvw.height = c[2]; }
          pctx.drawImage(canvas, 0, 0, c[1], c[2], 0, 0, c[1], c[2]);
          out.pvw = pvw.transferToImageBitmap(); transfer.push(out.pvw);
          break;
        }
        case 'x': { const end = Date.now() + c[1]; while (Date.now() < end) { /* test hook: simulate a hung worker */ } break; }
        case 'g': out.pgm = canvas.transferToImageBitmap(); transfer.push(out.pgm); break;
      }
    }
    if (!core.ok) out.fail = 'webgl context lost';
  } catch (e) { out.fail = String(e && e.message || e); }
  for (const f of m.frames) { try { f.close(); } catch (e) {} }
  self.postMessage(out, transfer);
};`;

  const supported = () => typeof Worker === 'function' && typeof OffscreenCanvas === 'function' && typeof VideoFrame === 'function'
    && typeof OffscreenCanvas.prototype.transferToImageBitmap === 'function';

  // สร้างตัววาดในเธรดแยก → Promise<api | null>
  // opts.onPresent(kind 'pvw' | 'pgm', ImageBitmap) — วางภาพที่ได้ (ต้อง close เอง) · opts.onFail(reason)
  function createRemoteGpu(opts) {
    if (!supported()) return Promise.resolve(null);
    let worker, url;
    try {
      url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
      worker = new Worker(url);
    } catch (e) { if (url) URL.revokeObjectURL(url); return Promise.resolve(null); }

    const entries = new Map();
    let cmds = [], frames = [], nextId = 1, inflight = 0, sentAt = 0, dead = false, hq = true, size = [0, 0];
    let watchdog = 0;
    const kill = reason => {
      if (dead) return;
      dead = true;
      clearInterval(watchdog);
      for (const f of frames) { try { f.close(); } catch (e) {} }
      frames = []; cmds = [];
      try { worker.terminate(); } catch (e) {}
      URL.revokeObjectURL(url);
      opts.onFail && opts.onFail(reason);
    };

    const api = {
      remote: true,
      hq: true,
      canvas: null,
      rendererName: '', software: false,
      frames: 0, waits: 0, lastMs: 0,
      get ok() { return !dead; },
      // ยังรอภาพเฟรมก่อนอยู่ → ข้ามเฟรมนี้ (ไม่ส่งงานซ้อน, ภาพบนจอค้างเฟรมเดิม 1 เฟรม)
      get busy() { return inflight > 0; },
      ensureSize(w, h) { if (size[0] !== w || size[1] !== h) { size = [w, h]; cmds.push(['z', w, h]); } },
      begin(w, h) {
        if (api.hq !== hq) { hq = api.hq; cmds.push(['h', hq]); }
        cmds.push(['b', w, h]);
      },
      entry(key) {
        let e = entries.get(key);
        if (!e) { e = { key, w: 0, h: 0, stamp: null, frame: -1 }; entries.set(key, e); }
        return e;
      },
      upload(e, src, w, h) {
        if (dead || !w || !h) return false;
        let f;
        try { f = new VideoFrame(src, { timestamp: 0 }); } catch (err) { return false; }
        cmds.push(['u', e.key, frames.length, w, h]);
        frames.push(f);
        e.w = w; e.h = h;
        return true;
      },
      quad(e, r, uv, alpha = 1, key = null, cc = null) {
        if (r.w <= 0 || r.h <= 0 || alpha <= 0) return;
        cmds.push(['q', e.key, { x: r.x, y: r.y, w: r.w, h: r.h }, [uv[0], uv[1], uv[2], uv[3]], alpha,
          key ? { color: key.color, tolerance: key.tolerance } : null, cc ? { b: cc.b, c: cc.c, s: cc.s, t: cc.t } : null]);
      },
      solid(r, rgba, alpha = 1) {
        if (r.w <= 0 || r.h <= 0 || alpha <= 0) return;
        cmds.push(['s', { x: r.x, y: r.y, w: r.w, h: r.h }, [rgba[0], rgba[1], rgba[2], rgba[3]], alpha]);
      },
      drop(id) {
        for (const k of [...entries.keys()]) if (k.endsWith(':' + id)) entries.delete(k);
        cmds.push(['d', id]);
        if (!inflight) api.flush(false);
      },
      // จบส่วน Preview (พื้นที่ w×h มุมซ้ายบน) — ส่งกลับเป็นภาพแยก
      markPreview(w, h) { cmds.push(['p', w, h]); },
      // ส่งงานทั้งเฟรมไปวาด · program = ส่งภาพ Program กลับด้วย
      flush(program = true) {
        if (dead || !cmds.length) return;
        if (program) cmds.push(['g']);
        const msg = { id: nextId++, cmds, frames };
        try { worker.postMessage(msg, frames); } catch (e) { kill('post failed: ' + (e && e.message || e)); return; }
        cmds = []; frames = [];
        inflight++;
        sentAt = performance.now();
      },
      // ใช้ในชุดทดสอบ: ให้ Worker ค้าง ms มิลลิวินาทีในเฟรมถัดไป
      debugHang(ms) { cmds.push(['x', ms]); },
      // เลิกใช้ (ปิดสวิตช์)
      dispose() { if (!dead) { dead = true; clearInterval(watchdog); try { worker.terminate(); } catch (e) {} URL.revokeObjectURL(url); } }
    };

    worker.onerror = e => { e.preventDefault && e.preventDefault(); kill('worker error: ' + (e.message || 'unknown')); };
    worker.onmessage = ev => {
      const m = ev.data;
      if (m.fail && !m.id) return; // init failure handled by the ready promise
      if (m.ready) return;
      inflight = Math.max(0, inflight - 1);
      api.lastMs = performance.now() - sentAt;
      if (m.pvw) opts.onPresent('pvw', m.pvw);
      if (m.pgm) { api.frames++; opts.onPresent('pgm', m.pgm); }
      if (m.fail) kill(m.fail);
    };

    return new Promise(resolve => {
      const t = setTimeout(() => { kill('worker did not start'); resolve(null); }, 5000);
      const first = ev => {
        const m = ev.data;
        if (!m.ready && !m.fail) return;
        worker.removeEventListener('message', first);
        clearTimeout(t);
        if (m.fail) { dead = true; try { worker.terminate(); } catch (e) {} URL.revokeObjectURL(url); resolve(null); return; }
        api.rendererName = m.rendererName; api.software = m.software;
        // ไม่ได้ภาพกลับเกิน 2 วินาที = Worker ค้าง → กลับไปวาดในหน้าเว็บ
        watchdog = setInterval(() => { if (inflight && performance.now() - sentAt > 2000) kill('worker stalled'); }, 500);
        resolve(api);
      };
      worker.addEventListener('message', first);
      worker.postMessage({ init: true, core: new URL('assets/js/gpu-core.js', document.baseURI).href });
    });
  }

  Object.assign(WM, { createRemoteGpu, remoteGpuSupported: supported });
})(window.WebMix);
