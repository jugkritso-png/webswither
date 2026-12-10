/* ตรวจความสามารถของเบราว์เซอร์ / webview สำหรับระยะ 7 (วาด Program ในเธรดแยก + WebGPU)
   ไม่เปลี่ยนการทำงานของแอป — แค่ทดลองแล้วรายงานผล: ใช้ใน self-test ของแอปเดสก์ท็อป (CI ทุกระบบ) และชุดทดสอบ
   WebMix.renderProbe() → { ok, checks: [{ name, ok, detail }] } · ok = ใช้การวาดในเธรดแยกได้ครบทุกข้อที่จำเป็น */
(function (WM) {
  'use strict';
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const withTimeout = (p, ms, what) => Promise.race([p, wait(ms).then(() => { throw new Error(`${what} did not answer within ${ms / 1000} s`); })]);

  // Worker: รับ OffscreenCanvas → วาดสีด้วย WebGL2 ทุก 33 ms · รับ VideoFrame → อัปโหลดเป็นเท็กซ์เจอร์ แล้วตอบขนาดกลับ
  // ฉากทดสอบเดียวกันทั้งหน้าเว็บและ Worker: ภาพ + ครอป + คีย์เขียว + ปรับสี + สีทึบครึ่งหนึ่ง → อ่านสี 4 จุด
  function scene(core, gl, bitmap) {
    if (!core) return null;
    core.hq = true;
    core.begin(64, 36);
    const e = core.entry('t:probe');
    if (!core.upload(e, bitmap, bitmap.width, bitmap.height)) return null;
    core.quad(e, { x: 0, y: 0, w: 64, h: 36 }, [0, 0, 1, 1], 1, { color: 'green', tolerance: 60 }, { b: 1.1, c: 1.05, s: 0.9, t: 0.2 });
    core.solid({ x: 32, y: 0, w: 32, h: 18 }, [0, 0, 1, 1], 0.5);
    const px = new Uint8Array(4), out = [];
    for (const [x, y] of [[8, 9], [40, 9], [8, 27], [56, 27]]) { gl.readPixels(x, 35 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); out.push(px[0], px[1], px[2]); }
    return out;
  }
  const WORKER_SRC = scene.toString() + `
    let gl = null, timer = 0, n = 0, ms = 0;
    onmessage = e => {
      const m = e.data;
      if (m.canvas) {
        gl = m.canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: false });
        if (!gl) { postMessage({ type: 'gl', ok: false }); return; }
        postMessage({ type: 'gl', ok: true, ver: gl.getParameter(gl.VERSION) });
        timer = setInterval(() => {
          const t0 = performance.now();
          gl.clearColor(m.color[0], m.color[1], m.color[2], 1); gl.clear(gl.COLOR_BUFFER_BIT);
          n++; ms += performance.now() - t0;
        }, 33);
      } else if (m.frame) {
        let ok = false, err = '';
        try {
          const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, m.frame);
          ok = gl.getError() === 0; gl.deleteTexture(tex);
        } catch (x) { err = String(x && x.message || x); }
        const w = m.frame.displayWidth; m.frame.close();
        postMessage({ type: 'frame', ok, w, err });
      } else if (m.core) {
        // same gpu-core.js as the page, run inside the worker
        let out = null, err = '';
        try {
          importScripts(m.core);
          const c = new OffscreenCanvas(64, 36);
          const g = c.getContext('webgl', { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
          out = self.WebMixGpuCore && g ? scene(self.WebMixGpuCore(g, c), g, m.bitmap) : null;
          if (!out) err = 'no core';
        } catch (x) { err = String(x && x.message || x); }
        m.bitmap.close && m.bitmap.close();
        postMessage({ type: 'core', out, err });
      } else if (m.stats) {
        postMessage({ type: 'stats', n, ms: n ? ms / n : 0 });
      } else if (m.stop) { clearInterval(timer); }
    };`;

  async function renderProbe() {
    const checks = [];
    const add = (name, ok, detail = '', need = true) => checks.push({ name, ok: !!ok, detail: String(detail), need });
    const hasOff = typeof OffscreenCanvas === 'function' && typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function';
    add('offscreen', hasOff, hasOff ? 'OffscreenCanvas available' : 'no OffscreenCanvas / transferControlToOffscreen');
    const gens = [typeof MediaStreamTrackGenerator === 'function' && 'MediaStreamTrackGenerator', typeof VideoTrackGenerator === 'function' && 'VideoTrackGenerator'].filter(Boolean);
    add('track-generator', gens.length > 0, gens.join(', ') || 'none (captureStream is used instead)', false);
    add('videoframe', typeof VideoFrame === 'function', typeof VideoFrame === 'function' ? 'VideoFrame available' : 'no VideoFrame');

    let worker = null, url = '';
    if (hasOff) {
      const canvas = document.createElement('canvas');
      canvas.width = 320; canvas.height = 180;
      canvas.style.cssText = 'position:fixed;left:-9999px;top:0;width:320px;height:180px';
      document.body.appendChild(canvas);
      try {
        // captureStream ต้องขอก่อนโอน canvas (หลังโอนแล้วเรียกไม่ได้ในบางระบบ)
        const stream = typeof canvas.captureStream === 'function' ? canvas.captureStream(30) : null;
        const off = canvas.transferControlToOffscreen();
        url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
        worker = new Worker(url);
        const reply = type => new Promise(res => { const h = e => { if (e.data.type === type) { worker.removeEventListener('message', h); res(e.data); } }; worker.addEventListener('message', h); });
        const color = [0.1, 0.8, 0.3];
        const glMsg = reply('gl');
        worker.postMessage({ canvas: off, color }, [off]);
        const g = await withTimeout(glMsg, 5000, 'Worker');
        add('worker-webgl2', g.ok, g.ok ? g.ver : 'worker could not create WebGL2 on OffscreenCanvas');
        // ภาพจาก Worker ต้องไหลออกทาง captureStream ของ canvas เดิม (ทางเดียวกับการสตรีม / บันทึก)
        if (g.ok && stream) {
          const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.srcObject = stream;
          await v.play().catch(() => {});
          let px = null;
          for (let i = 0; i < 30 && !px; i++) {
            await wait(100);
            if (v.videoWidth) {
              const c = document.createElement('canvas'); c.width = 16; c.height = 16;
              const x = c.getContext('2d'); x.drawImage(v, 0, 0, 16, 16);
              const d = x.getImageData(8, 8, 1, 1).data;
              if (d[0] || d[1] || d[2]) px = [d[0], d[1], d[2]];
            }
          }
          const match = px && Math.abs(px[0] - 26) < 40 && Math.abs(px[1] - 204) < 40 && Math.abs(px[2] - 77) < 40;
          add('capture-from-worker', match, px ? `got rgb(${px.join(',')}) from captureStream` : 'captureStream got no picture from the worker');
          v.srcObject = null;
          stream.getTracks().forEach(t => t.stop());
        } else add('capture-from-worker', false, stream ? 'skipped (no WebGL2 in worker)' : 'no captureStream');
        // ส่วนอื่นของแอป (NDI, รีเพลย์, มัลติวิว) อ่านภาพจาก canvas ที่โอนให้ Worker แล้วได้ไหม
        if (g.ok) {
          let px = null;
          try {
            const t = document.createElement('canvas'); t.width = 16; t.height = 16;
            const x = t.getContext('2d'); x.drawImage(canvas, 0, 0, 16, 16);
            const d = x.getImageData(8, 8, 1, 1).data; px = [d[0], d[1], d[2]];
          } catch (e) { px = String(e.message || e); }
          const good = Array.isArray(px) && Math.abs(px[1] - 204) < 40;
          add('placeholder-read', good, Array.isArray(px) ? `page reads rgb(${px.join(',')})` : px);
        }
        // แกนวาดภาพ gpu-core.js ใน Worker ให้ภาพเหมือนในหน้าเว็บ
        if (g.ok && window.WebMixGpuCore && typeof createImageBitmap === 'function') {
          try {
            const src = document.createElement('canvas'); src.width = 32; src.height = 18;
            const x = src.getContext('2d');
            x.fillStyle = '#d02020'; x.fillRect(0, 0, 16, 18); x.fillStyle = '#20e020'; x.fillRect(16, 0, 8, 18); x.fillStyle = '#2040d0'; x.fillRect(24, 0, 8, 18);
            const mc = document.createElement('canvas'); mc.width = 64; mc.height = 36;
            const mg = mc.getContext('webgl', { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
            const mine = mg ? scene(window.WebMixGpuCore(mg, mc), mg, await createImageBitmap(src)) : null;
            const coreUrl = new URL('assets/js/gpu-core.js', document.baseURI).href;
            const bm = await createImageBitmap(src);
            const cr = reply('core');
            worker.postMessage({ core: coreUrl, bitmap: bm }, [bm]);
            const r = await withTimeout(cr, 5000, 'Worker');
            const diff = mine && r.out ? Math.max(...mine.map((v, i) => Math.abs(v - r.out[i]))) : -1;
            add('core-in-worker', diff >= 0 && diff <= 3, r.out ? `max difference from page ${diff} levels` : (r.err || 'no result'));
          } catch (e) { add('core-in-worker', false, e.message || e); }
        }
        // VideoFrame จากแคนวาสต้นทาง → โอนเข้า Worker → อัปโหลดเป็นเท็กซ์เจอร์ได้ (แทนกล้อง / วิดีโอ)
        if (g.ok && typeof VideoFrame === 'function') {
          try {
            const src = document.createElement('canvas'); src.width = 64; src.height = 36;
            src.getContext('2d').fillRect(0, 0, 64, 36);
            const f = new VideoFrame(src, { timestamp: 0 });
            const fr = reply('frame');
            worker.postMessage({ frame: f }, [f]);
            const r = await withTimeout(fr, 3000, 'Worker');
            add('frame-transfer', r.ok && r.w === 64, r.ok ? `VideoFrame ${r.w}px transferred and uploaded as a texture` : (r.err || 'texture upload failed'));
          } catch (e) { add('frame-transfer', false, e.message || e); }
        } else add('frame-transfer', false, 'skipped');
        // Worker วาดต่อเนื่องได้จริง (ตัวจับเวลาใน Worker ไม่ถูกหน่วง)
        if (g.ok) {
          const s0 = await withTimeout((worker.postMessage({ stats: 1 }), reply('stats')), 2000, 'Worker');
          await wait(1000);
          const s1 = await withTimeout((worker.postMessage({ stats: 1 }), reply('stats')), 2000, 'Worker');
          const fps = s1.n - s0.n;
          add('worker-fps', fps >= 20, `${fps} frames/s · ${s1.ms.toFixed(2)} ms per frame`, false);
        }
      } catch (e) {
        add('worker-webgl2', false, e.message || e);
      } finally {
        try { worker && worker.postMessage({ stop: 1 }); } catch (e) {}
        try { worker && worker.terminate(); } catch (e) {}
        if (url) URL.revokeObjectURL(url);
        canvas.remove();
      }
    }

    // WebGPU (ขั้นที่ 5) — รายงานอย่างเดียว ไม่ใช่เงื่อนไขของการวาดในเธรดแยก
    if (navigator.gpu) {
      try {
        const a = await withTimeout(navigator.gpu.requestAdapter(), 5000, 'WebGPU');
        const info = a && (a.info || (a.requestAdapterInfo ? await a.requestAdapterInfo() : null));
        add('webgpu', !!a, a ? `WebGPU · ${[info && info.vendor, info && info.architecture].filter(Boolean).join(' ') || 'unknown GPU'}` : 'navigator.gpu present but no usable adapter', false);
      } catch (e) { add('webgpu', false, e.message || e, false); }
    } else add('webgpu', false, 'no WebGPU', false);

    return { ok: checks.every(c => c.ok || !c.need), checks };
  }

  WM.renderProbe = renderProbe;
})(window.WebMix = window.WebMix || {});
