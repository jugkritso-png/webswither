/* WebMix — เอาต์พุตภายนอก (แบบหน้า Outputs ของ vMix)
   8 ช่อง แต่ละช่อง: แหล่งภาพ (Program / Preview / Clean Feed / กราฟิกอย่างเดียว / แหล่งภาพรายตัว) · ความละเอียด · เฟรมเรต
   · เสียง (Program / เสียงของแหล่งภาพ / ไม่มี) · พื้นหลังโปร่งใส · ปลายทาง: จอภายนอกเต็มจอ, NDI, OMT (แอปเดสก์ท็อป)
   ส่ง NDI / OMT ตรงจากแอป ไม่ผ่าน Gateway และไม่ต้องเริ่มไลฟ์ */
(function (WM) {
  'use strict';

  const COUNT = 8;
  const SOURCES = [['program', 'Program'], ['preview', 'Preview'], ['clean', 'Clean Feed — Program ไม่มี Overlay / กราฟิก'], ['gfx', 'กราฟิกอย่างเดียว (Overlay / ตัวอักษร)'], ['input', 'แหล่งภาพ…']];
  const RES = [['main', 'ตามเอาต์พุตหลัก'], ['1080', '1080p'], ['720', '720p']];
  const AUDIO = [['program', 'เสียง Program'], ['source', 'เสียงของแหล่งภาพนั้น'], ['none', 'ไม่มีเสียง']];
  // แหล่งที่มีพื้นหลังโปร่งใสได้
  const GRAPHIC_TYPES = new Set(['title', 'timer', 'score', 'ticker', 'visualizer', 'chat', 'captions', 'widget', 'transparent']);

  WM.createExtOut = function (S) {
    const { desktop, esc } = S;
    const native = !!(desktop && desktop.outStart);
    // Android: ส่ง OMT ได้ (libomt ที่สร้างเองมากับแอป) · NDI ไม่มีไลบรารีสำหรับ Android · ไม่มีจอภายนอกแบบหน้าต่าง
    const mobile = !!(desktop && desktop.mobile);
    const ndiOk = native && !mobile;
    const rt = new Map();
    let statusAt = 0, status = {}, tapReady = null;

    const defaults = i => ({
      id: `o${i + 1}`, on: false, auto: false, src: i === 0 ? 'program' : 'clean', input: '', res: 'main', half: false,
      audio: 'program', alpha: false, display: false, monitor: '', ndi: false, ndiName: `WebMix Output ${i + 1}`, omt: false, omtName: `WebMix Output ${i + 1}`
    });
    function list() {
      const cur = Array.isArray(S.settings.outputs) ? S.settings.outputs : [];
      S.settings.outputs = Array.from({ length: COUNT }, (_, i) => ({ ...defaults(i), ...(cur[i] && typeof cur[i] === 'object' ? cur[i] : {}), id: `o${i + 1}` }));
      return S.settings.outputs;
    }
    const R = o => { let r = rt.get(o.id); if (!r) { r = { canvas: null, ctx: null, buf: null, busy: false, key: '', win: null, proc: null, sink: null, tapNode: null, err: '', sent: 0, fps: 0, fpsN: 0, fpsAt: 0, due: 0 }; rt.set(o.id, r); } return r; };
    const canAlpha = o => o.src === 'gfx' || (o.src === 'input' && GRAPHIC_TYPES.has(S.byId(o.input)?.type));
    const ndiOn = o => ndiOk && o.ndi, omtOn = o => native && o.omt;
    const wantsNet = o => ndiOn(o) || omtOn(o);
    const active = o => o.on && (o.display || wantsNet(o));
    function sizeOf(o) {
      const { W, H } = S.size();
      if (o.res === 'main') return { w: W & ~1, h: H & ~1 };
      const p = o.res === '1080' ? 1080 : 720, land = W >= H;
      return land ? { w: Math.round(p * 16 / 9) & ~1, h: p } : { w: p, h: Math.round(p * 16 / 9) & ~1 };
    }
    const label = o => {
      const src = o.src === 'input' ? (S.byId(o.input)?.name || 'แหล่งภาพ (ยังไม่เลือก)') : SOURCES.find(s => s[0] === o.src)[1].split(' — ')[0];
      const t = [o.display && 'จอ', ndiOn(o) && 'NDI', omtOn(o) && 'OMT'].filter(Boolean).join(' + ');
      return `${src}${t ? ' → ' + t : ''}`;
    };

    /* ---- แปลงภาพด้วย GPU: UYVY 4:2:2 (BT.709 ช่วงจำกัด) หรือ BGRA (มีช่องโปร่งใส) ---- */
    const pk = { gl: null, uyvy: null, bgra: null, tex: null };
    function packer() {
      if (pk.gl) return pk.gl;
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2', { antialias: false, depth: false, stencil: false, alpha: true, premultipliedAlpha: false, preserveDrawingBuffer: false });
      if (!gl) return null;
      const sh = (type, src) => { const x = gl.createShader(type); gl.shaderSource(x, src); gl.compileShader(x); return x; };
      const VS = '#version 300 es\nvoid main(){vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));gl_Position=vec4(p*2.0-1.0,0.0,1.0);}';
      const prog = fs => { const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p); return gl.getProgramParameter(p, gl.LINK_STATUS) ? p : null; };
      pk.uyvy = prog(`#version 300 es
precision highp float;uniform sampler2D s;out vec4 o;
void main(){ivec2 q=ivec2(gl_FragCoord.xy);vec3 a=texelFetch(s,ivec2(q.x*2,q.y),0).rgb,b=texelFetch(s,ivec2(q.x*2+1,q.y),0).rgb,c=(a+b)*0.5;
const vec3 Y=vec3(0.1826,0.6142,0.0620);
o=vec4(0.50196+dot(c,vec3(-0.1006,-0.3386,0.4392)),0.06275+dot(a,Y),0.50196+dot(c,vec3(0.4392,-0.3989,-0.0403)),0.06275+dot(b,Y));}`);
      pk.bgra = prog(`#version 300 es
precision highp float;uniform sampler2D s;out vec4 o;
void main(){o=texelFetch(s,ivec2(gl_FragCoord.xy),0).bgra;}`);
      if (!pk.uyvy || !pk.bgra) return null;
      pk.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, pk.tex);
      for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      pk.gl = gl;
      return gl;
    }
    function convert(gl, src, ow, h, bgra) {
      if (gl.canvas.width !== ow || gl.canvas.height !== h) { gl.canvas.width = ow; gl.canvas.height = h; }
      gl.useProgram(bgra ? pk.bgra : pk.uyvy);
      gl.bindTexture(gl.TEXTURE_2D, pk.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      if (WM.readback) WM.readback.count('upload');
      gl.viewport(0, 0, ow, h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    // แบบรอ: คืนจำนวนไบต์ที่เขียนลง buf (หรือ 0 ถ้าแปลงไม่ได้)
    function pack(src, w, h, bgra, r) {
      const gl = packer();
      if (!gl) return 0;
      const ow = bgra ? w : w >> 1, n = ow * h * 4;
      if (!r.buf || r.buf.length !== n) r.buf = new Uint8Array(n);
      convert(gl, src, ow, h, bgra);
      gl.readPixels(0, 0, ow, h, gl.RGBA, gl.UNSIGNED_BYTE, r.buf);
      if (WM.readback) WM.readback.count('readPixels');
      return n;
    }
    /* แบบไม่รอ (PBO + fence): สั่งอ่านภาพเข้าบัฟเฟอร์บน GPU แล้วไปต่อทันที — เฟรมถัดไปค่อยหยิบผลที่เสร็จแล้ว
       เธรดหลักไม่ต้องหยุดรอ GPU (ช้ากว่าภาพจริง 1 เฟรม) · ไม่มี fence → ใช้แบบรอ */
    const asyncOk = () => S.settings.asyncRead !== false && !!packer() && typeof pk.gl.fenceSync === 'function';
    function packAsync(src, w, h, bgra, r) {
      const gl = pk.gl, ow = bgra ? w : w >> 1, n = ow * h * 4;
      let pb = r.pbo;
      if (!pb) pb = r.pbo = { b: [gl.createBuffer(), gl.createBuffer()], n: [0, 0], s: [null, null], m: [null, null], i: 0 };
      const i = pb.i;
      // ยังอ่านเฟรมเก่าในช่องนี้ไม่เสร็จ (GPU ช้ากว่า 2 เฟรม) → ข้าม ไม่ลบ fence ที่รออยู่ทิ้ง (เดิมภาพหยุดส่งเมื่อ GPU ช้า)
      if (pb.s[i]) return;
      convert(gl, src, ow, h, bgra);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb.b[i]);
      if (pb.n[i] !== n) { gl.bufferData(gl.PIXEL_PACK_BUFFER, n, gl.STREAM_READ); pb.n[i] = n; }
      gl.readPixels(0, 0, ow, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      if (WM.readback) WM.readback.count('readPixels');
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      pb.s[i] = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      pb.m[i] = { w, h, bgra };
      pb.i = i ^ 1;
      gl.flush();
    }
    // หยิบเฟรมที่อ่านเสร็จแล้ว (เก่าสุดก่อน) ลง r.buf · คืน {w,h,bgra} หรือ null
    function collect(r) {
      const pb = r.pbo, gl = pk.gl;
      if (!pb || !gl) return null;
      for (const i of [pb.i, pb.i ^ 1]) {
        const sy = pb.s[i];
        if (!sy) continue;
        const st = gl.clientWaitSync(sy, 0, 0);
        if (st === gl.TIMEOUT_EXPIRED) return null;
        gl.deleteSync(sy); pb.s[i] = null;
        if (st === gl.WAIT_FAILED) continue;
        if (!r.buf || r.buf.length !== pb.n[i]) r.buf = new Uint8Array(pb.n[i]);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb.b[i]);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, r.buf);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        return pb.m[i];
      }
      return null;
    }
    function dropPbo(r) {
      const pb = r.pbo, gl = pk.gl;
      r.pbo = null;
      if (!pb || !gl) return;
      for (const sy of pb.s) if (sy) gl.deleteSync(sy);
      for (const b of pb.b) gl.deleteBuffer(b);
    }

    /* ---- วาดภาพของเอาต์พุต ---- */
    const canvasOf = r => { if (!r.canvas) { r.canvas = document.createElement('canvas'); r.ctx = r.canvas.getContext('2d', { alpha: true }); } return r.canvas; };
    function draw(o, r, w, h) {
      const c = canvasOf(r), g = r.ctx;
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      const alpha = o.alpha && canAlpha(o);
      g.imageSmoothingQuality = S.settings.hqScale !== false ? 'high' : 'low';
      g.save();
      try {
        switch (o.src) {
          case 'program': g.drawImage(S.pgmCanvas, 0, 0, w, h); break;
          case 'preview': S.drawSource(g, S.byId(S.state.previewId), w, h); S.drawOverlayChannels(g, w, h, true); S.drawOverlays(g, w, h); break;
          case 'clean': S.drawProgramBase(g, w, h); break;
          case 'gfx':
            g.clearRect(0, 0, w, h);
            if (!alpha) { g.fillStyle = '#000'; g.fillRect(0, 0, w, h); }
            S.drawOverlayChannels(g, w, h, false); S.drawOverlays(g, w, h);
            break;
          case 'input': {
            const inp = S.byId(o.input);
            if (alpha && inp && GRAPHIC_TYPES.has(inp.type)) { g.clearRect(0, 0, w, h); if (inp.type !== 'transparent') S.drawGraphic(g, inp, w, h); }
            else S.drawSource(g, inp || null, w, h);
            break;
          }
        }
      } catch (e) { /* แหล่งภาพยังไม่พร้อม — ใช้ภาพเดิม */ }
      g.restore();
      return c;
    }

    /* ---- เสียง ---- */
    function audioNode(o) {
      if (o.audio === 'none') return null;
      if (o.audio === 'source' && o.src === 'input') { const ch = S.audio.channels.find(c => c.inputId === o.input); return ch ? ch.fader : null; }
      return S.audio.post || null;
    }
    function tap(o, r) {
      const want = o.on && wantsNet(o) ? (S.audio.ensure(), audioNode(o)) : null;
      if (r.tapNode === want) return;
      if (r.proc) {
        try { r.tapNode.disconnect(r.proc); } catch (e) { /* ถูกตัดแล้ว */ }
        r.proc.disconnect(); r.sink.disconnect(); r.proc.onaudioprocess = null; if (r.proc.port) r.proc.port.onmessage = null; r.proc = r.sink = null;
      }
      r.tapNode = want;
      if (!want || !S.audio.ctx) return;
      const ctx = S.audio.ctx;
      const send = out => { if (r.key) desktop.outAudio(o.id, out, ctx.sampleRate).catch(() => {}); };
      const hook = proc => {
        r.proc = proc;
        r.sink = ctx.createGain(); r.sink.gain.value = 0;
        want.connect(proc); proc.connect(r.sink); r.sink.connect(ctx.destination);
      };
      // AudioWorklet (เธรดเสียงแยก) — ไม่มี / โหลดไม่ได้ → ScriptProcessor แบบเดิม
      if (ctx.audioWorklet && typeof AudioWorkletNode === 'function') {
        if (!tapReady) tapReady = ctx.audioWorklet.addModule('assets/js/tap-worklet.js').then(() => true, e => { console.warn('tap worklet', e); return false; });
        tapReady.then(okw => {
          if (r.tapNode !== want || r.proc) return;
          if (okw) { const nd = new AudioWorkletNode(ctx, 'webmix-out-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] }); nd.port.onmessage = e => send(e.data); hook(nd); }
          else legacy();
        });
        return;
      }
      legacy();
      function legacy() {
      hook(ctx.createScriptProcessor(1024, 2, 2));
      r.proc.onaudioprocess = e => {
        if (!r.key) return;
        const ib = e.inputBuffer, n = ib.length, L = ib.getChannelData(0), Rr = ib.numberOfChannels > 1 ? ib.getChannelData(1) : L;
        const out = new Float32Array(n * 2);
        for (let i = 0; i < n; i++) { out[2 * i] = L[i]; out[2 * i + 1] = Rr[i]; }
        send(out);
      };
      }
    }

    /* ---- เริ่ม / หยุด ปลายทาง ---- */
    async function apply(o) {
      const r = R(o);
      // NDI / OMT
      const key = o.on && wantsNet(o) ? `${ndiOn(o) ? o.ndiName : ''}|${omtOn(o) ? o.omtName : ''}|${S.fps()}` : '';
      if (key !== r.key) {
        r.key = '';
        r.err = '';
        try {
          if (key) { await desktop.outStart(o.id, ndiOn(o) ? o.ndiName.trim() || `WebMix ${o.id}` : null, omtOn(o) ? o.omtName.trim() || `WebMix ${o.id}` : null, S.fps()); r.key = key; }
          else if (native) await desktop.outStop(o.id);
        } catch (e) { r.err = String(e && e.message || e); S.toast(`Output ${o.id.slice(1)}: ${r.err}`, 'error', 7000); }
      }
      tap(o, r);
      if (!o.on && S.gpuOut) S.gpuOut.drop(o.id);
      // จอภายนอก
      const wantWin = o.on && o.display;
      if (wantWin && !(r.win && !r.win.closed)) {
        if (o.monitor) { try { localStorage.setItem(`webmix:output-monitor:${o.id}`, JSON.stringify({ name: o.monitor })); } catch (e) { /* ไม่มีที่เก็บ */ } }
        const { w, h } = sizeOf(o);
        draw(o, r, w, h);
        r.win = S.openWindow({ canvas: r.canvas, title: `WebMix — Output ${o.id.slice(1)}`, winName: `webmix-output-${o.id}`, monKey: `webmix:output-monitor:${o.id}` }) || null;
      } else if (!wantWin && r.win) { try { r.win.close(); } catch (e) { /* ปิดไปแล้ว */ } r.win = null; }
      S.save();
      S.onChange();
    }
    function applyAll() { for (const o of list()) apply(o); }

    /* ---- ทุกเฟรมที่วาด ---- */
    const send = (o, r, f) => {
      r.busy = true; f.refs++;
      desktop.outFrame(o.id, f.data, f.w, f.h, f.bgra ? 'bgra-alpha' : 'uyvy').then(() => { r.sent++; }, () => {}).finally(() => { r.busy = false; f.refs--; });
    };
    /* ช่องที่ใช้การ์ดจอได้ (S.gpuOut ในหน้าหลัก) · คืน false = ใช้ Canvas 2D แบบเดิม
       Program ขนาดเท่าต้นฉบับ: ใช้ภาพ Program ที่อ่านกลับแล้วร่วมกับ NDI ตรง / ช่องอื่น (อ่านครั้งเดียวต่อเฟรม)
       แหล่งอื่น (Program ย่อขยาย / Clean / Preview / กราฟิก / แหล่งภาพ) ตอน Program วาดด้วย GPU: วาดด้วย texture ชุดเดียวกับ Program */
    function gpuTick(o, r, w, h, bgra, win, net) {
      const gx = S.gpuOut;
      if (!gx) return false;
      try {
        if (o.src === 'program' && !bgra && S.pgmCanvas.width === w && S.pgmCanvas.height === h && gx.canProgram()) {
          if (win) draw(o, r, w, h);
          if (r.pbo) dropPbo(r);
          const f = net && gx.program(w, h);
          if (f) send(o, r, f);
          return true;
        }
        // Program วาดด้วย CPU: เฉพาะกราฟิกอย่างเดียว (ไม่ใช้ภาพ Program) ที่วาดบนการ์ดจอได้ — ไม่ต้องส่ง canvas 2D ขึ้น WebGL
        const pgmGpu = gx.ready();
        if (!pgmGpu && !(o.src === 'gfx' && gx.canGfx && gx.canGfx())) return false;
        if (!win && !net) return true;
        const e = gx.render(o, w, h, bgra);
        if (!e) return false;
        if (win && !(pgmGpu && gx.show(e, canvasOf(r), w, h))) draw(o, r, w, h);
        if (r.pbo) dropPbo(r);
        const f = net && gx.pack(o, e, w, h, bgra);
        if (f) send(o, r, f);
        return true;
      } catch (e) {
        console.warn('[webmix] GPU output failed — using Canvas 2D', e);
        return false;
      }
    }
    /* ส่ง NDI / OMT ไม่เกินเฟรมเรตของช่อง (เฟรมเรตเอาต์พุตหลัก · ครึ่งหนึ่งถ้าตั้งไว้) — ลูปวาดเร็วกว่า (เช่นจอ 60 Hz ส่งออก 30)
       → เฟรมส่วนเกินไม่ต้องวาด / แปลง / อ่านภาพกลับ · นับเวลาสะสมตามเป้า (แบบ rafLoop) ยอมคลาด ¼ เฟรม · ช้าไปเกิน 1 เฟรม → ตั้งจังหวะใหม่ */
    function due(o, r, now) {
      const iv = 1000 / Math.max(1, +S.fps() || 30) * (o.half ? 2 : 1);
      if (now < r.due - iv * 0.25) return false;
      r.due = now - r.due > iv ? now + iv : r.due + iv;
      return true;
    }
    function tick(now, frameNo) {
      for (const o of S.settings.outputs || []) {
        if (!active(o)) continue;
        const r = R(o);
        if (o.display && r.win && r.win.closed) { r.win = null; o.display = false; S.save(); apply(o); continue; }
        if (o.half && frameNo % 2) continue;
        const { w, h } = sizeOf(o);
        if (!r.fpsAt) r.fpsAt = now;
        r.fpsN++;
        if (now - r.fpsAt >= 1000) { r.fps = r.fpsN * 1000 / (now - r.fpsAt || 1000); r.fpsN = 0; r.fpsAt = now; }
        const bgra = o.alpha && canAlpha(o), win = !!(o.display && r.win);
        if (!r.key && r.pbo) dropPbo(r);
        const net = !!r.key && !r.busy && due(o, r, now);
        if (gpuTick(o, r, w, h, bgra, win, net)) continue;
        if (!net && !win) continue;
        // Program ขนาดเท่าต้นฉบับ ไม่มีจอ → ใช้ภาพ Program โดยตรง ไม่ต้องคัดลอกอีกรอบ
        const c = o.src === 'program' && !win && S.pgmCanvas.width === w && S.pgmCanvas.height === h ? S.pgmCanvas : draw(o, r, w, h);
        if (!net) continue;
        if (asyncOk()) {
          const got = collect(r);
          if (got) { r.busy = true; desktop.outFrame(o.id, r.buf, got.w, got.h, got.bgra ? 'bgra-alpha' : 'uyvy').then(() => { r.sent++; }, () => {}).finally(() => { r.busy = false; }); }
          try { packAsync(c, w, h, bgra, r); } catch (e) { dropPbo(r); }
          continue;
        }
        if (r.pbo) dropPbo(r);
        let n;
        try { n = pack(c, w, h, bgra, r); } catch (e) { n = 0; }
        if (!n) continue;
        r.busy = true;
        desktop.outFrame(o.id, r.buf, w, h, bgra ? 'bgra-alpha' : 'uyvy').then(() => { r.sent++; }, () => {}).finally(() => { r.busy = false; });
      }
      if (native && now - statusAt > 2000 && (S.settings.outputs || []).some(o => o.on && wantsNet(o))) {
        statusAt = now;
        desktop.outStatus().then(s => { status = s || {}; S.onChange(); }, () => {});
      }
    }

    function statusText(o) {
      if (!o.on) return 'ปิดอยู่';
      if (!active(o)) return 'ยังไม่ได้เลือกปลายทาง';
      const r = R(o), st = status[o.id] || {}, parts = [];
      if (r.err) return `⚠ ${r.err}`;
      if (ndiOn(o)) parts.push(`NDI ${st.ndi > 0 ? `ผู้รับ ${st.ndi} เครื่อง` : 'ยังไม่มีเครื่องรับ'}`);
      // Android ไม่ประกาศชื่อในวง LAN → บอกที่อยู่ให้เครื่องรับต่อตรง
      if (omtOn(o)) parts.push(`OMT ${st.omt > 0 ? `ผู้รับ ${st.omt} เครื่อง` : 'ยังไม่มีเครื่องรับ'}${st.omtUrl ? ` · ต่อที่ ${st.omtUrl}` : ''}`);
      if (o.display) parts.push(r.win && !r.win.closed ? 'จอเปิดอยู่' : 'จอ: รอเปิดหน้าต่าง');
      const { w, h } = sizeOf(o);
      parts.push(`${w}×${h} · ${Math.round(r.fps || 0)} fps`);
      return parts.join(' · ');
    }
    const summary = () => {
      const on = (S.settings.outputs || []).filter(active);
      const rx = on.reduce((a, o) => a + Math.max(0, (status[o.id] || {}).ndi || 0) + Math.max(0, (status[o.id] || {}).omt || 0), 0);
      return { count: on.length, text: on.length ? `${on.length} ช่องทำงาน${rx ? ` · ผู้รับ ${rx}` : ''}` : '' };
    };

    /* ---- หน้าตั้งค่า ---- */
    function paneHtml() {
      const outs = list();
      const opts = (arr, v) => arr.map(([k, n]) => `<option value="${k}" ${v === k ? 'selected' : ''}>${esc(n)}</option>`).join('');
      const inputs = S.inputs();
      return `<div class="modal-pane" data-mpane="outputs">
        <p class="modal-text">ส่งภาพแต่ละแบบออกไปจอภายนอก, NDI หรือ OMT ได้พร้อมกันสูงสุด ${COUNT} ช่อง — ทำงานทันทีโดยไม่ต้องเริ่มไลฟ์${!native ? ' · <b>NDI / OMT ใช้ได้ในแอป WebMix Pro</b>' : mobile ? ' · <b>บน Android ส่งได้เฉพาะ OMT</b> — เครื่องรับ (vMix, OBS ฯลฯ) ต่อตรงด้วยที่อยู่ omt://IP:พอร์ต ที่แสดงในแต่ละช่อง เพราะมือถือยังไม่ประกาศชื่อให้ค้นหาเจอเอง' : ''}</p>
        <p class="note">ทุกช่องที่เปิดใช้กำลังเครื่องเพิ่ม (ดูช่อง “เครื่อง” ในแถบสถานะ) · ช่องที่เลือกแหล่งเดียวกันหลายปลายทางคิดแรงเครื่องครั้งเดียว</p>
        ${outs.map((o, i) => `<details class="eo-card" data-o="${i}" ${o.on ? 'open' : ''}>
          <summary><label class="eo-on" title="เปิด / ปิด"><input type="checkbox" data-f="on" ${o.on ? 'checked' : ''}></label><b>Output ${i + 1}</b> <span class="eo-label">${esc(label(o))}</span> <span class="eo-st">${esc(statusText(o))}</span></summary>
          <div class="field-row">
            <label class="field"><span>แหล่งภาพ</span><select class="select" data-f="src">${opts(SOURCES, o.src)}</select></label>
            <label class="field" ${o.src === 'input' ? '' : 'hidden'} data-show="input"><span>แหล่ง</span><select class="select" data-f="input"><option value="">— เลือก —</option>${inputs.map(x => `<option value="${esc(x.id)}" ${o.input === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>
          </div>
          <div class="field-row">
            <label class="field"><span>ความละเอียด</span><select class="select" data-f="res">${opts(RES, o.res)}</select></label>
            <label class="field"><span>เฟรมเรต</span><select class="select" data-f="half"><option value="0" ${o.half ? '' : 'selected'}>ตามเอาต์พุตหลัก</option><option value="1" ${o.half ? 'selected' : ''}>ครึ่งหนึ่ง (จอมอนิเตอร์)</option></select></label>
            <label class="field"><span>เสียง (NDI / OMT)</span><select class="select" data-f="audio">${opts(AUDIO, o.audio)}</select></label>
          </div>
          <label class="check" ${canAlpha(o) ? '' : 'hidden'} data-show="alpha"><input type="checkbox" data-f="alpha" ${o.alpha ? 'checked' : ''}> พื้นหลังโปร่งใส (alpha) — ส่ง NDI / OMT แบบ BGRA ให้ระบบอื่นนำไปซ้อนได้</label>
          <div class="eo-targets">
            <label class="check"><input type="checkbox" data-f="display" ${o.display ? 'checked' : ''} ${desktop && desktop.mobile ? 'disabled' : ''}> จอภายนอก (เต็มจอ)</label>
            ${native && !mobile ? `<select class="select eo-mon" data-f="monitor"><option value="">เลือกจอในหน้าต่าง</option>${o.monitor ? `<option value="${esc(o.monitor)}" selected>${esc(o.monitor)}</option>` : ''}</select>` : '<span></span>'}
            <label class="check"><input type="checkbox" data-f="ndi" ${o.ndi ? 'checked' : ''} ${ndiOk ? '' : 'disabled'}> NDI</label><input class="input eo-name" data-f="ndiName" value="${esc(o.ndiName)}" ${ndiOk ? '' : 'disabled'} aria-label="ชื่อ NDI">
            <label class="check"><input type="checkbox" data-f="omt" ${o.omt ? 'checked' : ''} ${native ? '' : 'disabled'}> OMT</label><input class="input eo-name" data-f="omtName" value="${esc(o.omtName)}" ${native ? '' : 'disabled'} aria-label="ชื่อ OMT">
          </div>
          <label class="check"><input type="checkbox" data-f="auto" ${o.auto ? 'checked' : ''}> เริ่มเองเมื่อเปิดแอป</label>
        </details>`).join('')}
      </div>`;
    }
    function bindPane(modal) {
      const pane = modal.querySelector('[data-mpane=outputs]');
      if (!pane) return;
      const outs = list();
      const refresh = () => {
        for (const card of pane.querySelectorAll('.eo-card')) {
          const o = outs[+card.dataset.o];
          card.querySelector('.eo-label').textContent = label(o);
          card.querySelector('.eo-st').textContent = statusText(o);
          card.querySelector('[data-show=input]').hidden = o.src !== 'input';
          card.querySelector('[data-show=alpha]').hidden = !canAlpha(o);
        }
      };
      pane.addEventListener('click', e => { if (e.target.closest('.eo-on')) e.stopPropagation(); });
      const onField = e => {
        const el = e.target.closest('[data-f]'), card = e.target.closest('.eo-card');
        if (!el || !card) return;
        const o = outs[+card.dataset.o], f = el.dataset.f;
        o[f] = el.type === 'checkbox' ? el.checked : f === 'half' ? el.value === '1' : el.value;
        if ((f === 'display' || f === 'ndi' || f === 'omt') && o[f] && !o.on) { o.on = true; card.querySelector('[data-f=on]').checked = true; }
        if (f === 'monitor') { try { localStorage.setItem(`webmix:output-monitor:${o.id}`, JSON.stringify({ name: o.monitor })); } catch (x) { /* ไม่มีที่เก็บ */ } }
        S.save();
        if (e.type === 'change') apply(o);
        refresh();
      };
      pane.addEventListener('change', onField);
      pane.addEventListener('input', e => { if (e.target.matches('.eo-name')) { const o = outs[+e.target.closest('.eo-card').dataset.o]; o[e.target.dataset.f] = e.target.value; S.save(); } });
      if (native && !mobile && desktop.monitors) {
        desktop.monitors().then(ms => {
          for (const sel of pane.querySelectorAll('.eo-mon')) {
            const v = sel.value;
            sel.innerHTML = '<option value="">เลือกจอในหน้าต่าง</option>' + ms.map(m => `<option value="${esc(m.name)}" ${m.name === v ? 'selected' : ''}>จอ ${m.index + 1}${m.primary ? ' (หลัก)' : ''} · ${Math.round(m.width / (m.scale || 1))}×${Math.round(m.height / (m.scale || 1))}${m.name ? ' · ' + esc(m.name) : ''}</option>`).join('');
          }
        }, () => {});
      }
      const t = setInterval(() => { if (!document.body.contains(pane)) { clearInterval(t); return; } refresh(); }, 1000);
    }

    // เปิดแอป: ช่องที่ตั้ง “เริ่มเอง” ทำงานต่อ · ช่องอื่นปิด
    function init() {
      for (const o of list()) if (!o.auto) o.on = false;
      S.save();
      applyAll();
    }

    return { list, init, apply, applyAll, tick, paneHtml, bindPane, summary, statusText, sizeOf, rt, COUNT };
  };
})(window.WebMix = window.WebMix || {});
