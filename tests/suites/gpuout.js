// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// เอาต์พุตเสริม + NDI ตรงเมื่อ Program วาดด้วย GPU: นับการอ่านภาพกลับต่อเฟรม (WebMix.readback) และ fps
// · ภาพของแต่ละช่อง (Program / Clean Feed / Preview 720p / กราฟิก / แหล่งภาพ) ต้องตรงกับที่วาดด้วย CPU
// · NDI ตรง (Program) กับเอาต์พุต Program ขนาดเดียวกันใช้ภาพที่อ่านกลับครั้งเดียวร่วมกัน · ไม่มีผู้ใช้ภาพ → ไม่อ่านกลับเลย
const { chromium } = require('playwright');
const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 200)); } return false; };

const MOCK = () => {
  const bytes = a => a instanceof Uint8Array ? a : new Uint8Array(a);
  const O = window.__out = { started: {}, frames: {}, pf: { n: 0 } };
  const keep = (f, b, h) => Object.assign(f, { n: f.n + 1, w: +h['x-w'], h: +h['x-h'], fmt: h['x-fmt'] || 'uyvy', len: b.length, data: f.copy ? b.slice() : null });
  const cmds = {
    desktop_info: () => ({ version: '1.0.0', os: 'linux', arch: 'x86_64', gateway: { url: 'ws://localhost:8089/?token=abc', srt: true }, gatewayError: null,
      ffmpeg: { path: '/usr/bin/ffmpeg', version: 'ffmpeg 6.1' }, recDir: '/tmp', tempDir: '/tmp', selftest: false }),
    monitors: () => [], window_state: () => null, sys_usage: () => null, set_live: () => null,
    out_start: a => { O.started[a.id] = a; return null; },
    out_stop: ({ id }) => { delete O.started[id]; return null; },
    out_frame: (body, h) => { const f = O.frames[h['x-id']] = O.frames[h['x-id']] || { n: 0 }; keep(f, bytes(body), h); return true; },
    out_audio: () => null, out_status: () => ({}),
    program_feed: ({ on }) => { O.feedOn = on; return null; },
    program_frame: (body, h) => { keep(O.pf, bytes(body), h); return true; },
    program_audio: () => null
  };
  window.__TAURI__ = { core: { invoke: async (cmd, args, opts) => { if (!cmds[cmd]) throw new Error('unknown command ' + cmd); return cmds[cmd](args, (opts && opts.headers) || {}); } } };
};

(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  await ctx.addInitScript(MOCK);
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(1000);
  ok('readback counter is exposed', await p.evaluate(() => typeof window.WebMix.readback?.snap === 'function'));

  // ฉาก: Program = Color Bars · Preview = ภาพฉากเขียว · Overlay 1 = ภาพฉากเขียวคีย์ออก (เหลือกล่องแดง) ครึ่งจอมุมขวา
  const fc = p.waitForEvent('filechooser'); await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("ภาพนิ่ง")'); await (await fc).setFiles(`${S}/green.png`);
  await p.waitForTimeout(800);
  await p.evaluate(() => {
    const w = window.webmix, bars = w.inputs.find(i => i.type === 'bars'), g = w.inputs.find(i => i.type === 'image');
    w.state.programId = bars.id; w.setPreview(g.id);
    w.ovl[0].inputId = g.id; w.ovl[0].effect = 'cut';
    g.layout = { x: 0.7, y: 0.35, scale: 0.5, crop: { l: 0, r: 0, t: 0, b: 0 }, key: 'green', tolerance: 80, opacity: 1, border: false };
    w.setChannel(0, true);
  });
  const outs = [
    { src: 'program', res: 'main', name: 'PGM' },
    { src: 'clean', res: 'main', name: 'Clean' },
    { src: 'preview', res: '720', name: 'PVW' },
    { src: 'gfx', res: '720', name: 'GFX' },
    { src: 'input', res: '720', name: 'IN' }
  ];
  await p.evaluate(outs => {
    const x = window.webmix.extout, bars = window.webmix.inputs.find(i => i.type === 'bars');
    outs.forEach((d, i) => { const o = x.list()[i]; Object.assign(o, { on: true, src: d.src, input: d.src === 'input' ? bars.id : '', res: d.res, ndi: true, ndiName: d.name, audio: 'none' }); x.apply(o); });
  }, outs);
  // NDI ตรงของ Program (ผ่าน Gateway ในแอป)
  await p.evaluate(async () => {
    const w = window.webmix;
    w.settings.destinations.push({ id: 'ndi1', platform: 'ndi', name: 'WebMix Program', enabled: true });
    w.streamer.dests.set('ndi1', { state: 'live', message: '', kbps: 0 });
    await w.pfeedStart();
  });
  ok('all outputs + direct feed send frames', await until(() => p.evaluate(n => { const O = window.__out; return O.pf.n > 5 && Array.from({ length: n }, (_, i) => O.frames['o' + (i + 1)]).every(f => f && f.n > 5); }, outs.length)),
    await p.evaluate(() => JSON.stringify(Object.fromEntries(Object.entries(window.__out.frames).map(([k, f]) => [k, f.n])))));

  // ---- วัด: อ่านภาพกลับต่อเฟรม + fps ทั้งแบบ CPU และ GPU ----
  const measure = async mode => {
    await p.evaluate(m => window.webmix.setRenderer(m), mode);
    await p.waitForTimeout(800);
    await p.evaluate(() => window.WebMix.readback.reset());
    const n0 = await p.evaluate(() => window.__out.pf.n);
    await p.waitForTimeout(2500);
    return p.evaluate(n0 => ({ ...window.WebMix.readback.snap(), fps: Math.round(window.webmix.perf().fps), renderer: window.webmix.renderer.active, feed: window.__out.pf.n - n0 }), n0);
  };
  // Program วาดด้วย CPU: เอาต์พุตกราฟิกเดิมวาด Canvas 2D แล้วส่งขึ้น WebGL (upload) · ตอนนี้วาดบนการ์ดจอในหน้าเว็บ
  // (ปกติเฉพาะการ์ดจอจริง — เครื่องทดสอบเป็น GL ซอฟต์แวร์ จึงบังคับด้วย gfx = 'always')
  await p.evaluate(() => { window.webmix.gpuOut.gfx = false; });
  const cpu2d = await measure('cpu');
  await p.evaluate(() => { window.webmix.gpuOut.gfx = 'always'; });
  const cpu = await measure('cpu');
  const gpu = await measure('gpu');
  const fmt = m => `${m.renderer}: ${m.perFrame.toFixed(2)} readbacks/frame ${JSON.stringify(Object.fromEntries(Object.entries(m.avg).map(([k, v]) => [k, +v.toFixed(2)])))} · ${m.fps} fps · feed ${m.feed} frames/2.5s`;
  console.log('BENCH ' + fmt(cpu2d) + ' (graphics output via Canvas 2D)');
  console.log('BENCH ' + fmt(cpu));
  console.log('BENCH ' + fmt(gpu));
  ok('GPU renderer active for the GPU run', gpu.renderer === 'gpu');
  ok('readbacks measured', gpu.frames > 10 && cpu.frames > 10, `${fmt(cpu)} | ${fmt(gpu)}`);
  // GPU: ไม่มีการส่ง canvas ข้ามบริบท WebGL เลย · NDI ตรง + เอาต์พุต Program ขนาดเดียวกันอ่านภาพกลับครั้งเดียวร่วมกัน
  ok('GPU: no cross-context canvas uploads', gpu.avg.upload === 0, JSON.stringify(gpu.avg));
  ok('GPU: Program read back once for feed + Program output (≤ 1 per output)', gpu.avg.readPixels <= outs.length + 0.01, JSON.stringify(gpu.avg));
  ok('CPU: graphics output drawn on the GPU → one canvas upload less per frame', cpu.avg.upload <= cpu2d.avg.upload - 0.99, `${cpu2d.avg.upload.toFixed(2)} → ${cpu.avg.upload.toFixed(2)} uploads/frame`);
  ok('CPU: Program shared between feed and Program output too', cpu.avg.readPixels <= outs.length + 0.01, JSON.stringify(cpu.avg));
  ok('direct feed keeps flowing on both renderers', cpu.feed > 10 && gpu.feed > 10, `${cpu.feed} / ${gpu.feed}`);

  // ---- ภาพของแต่ละช่อง: GPU ต้องตรงกับ CPU (เทียบค่า Y ของ UYVY เป็นตาราง 16×9 จุด) ----
  const grab = async mode => {
    await p.evaluate(m => window.webmix.setRenderer(m), mode);
    await p.waitForTimeout(600);
    await p.evaluate(() => { for (const f of Object.values(window.__out.frames)) f.copy = true; window.__out.pf.copy = true; });
    await p.waitForTimeout(600);
    return p.evaluate(() => {
      const luma = f => { const out = []; for (let j = 0; j < 9; j++) for (let i = 0; i < 16; i++) { const x = Math.floor((i + 0.5) * f.w / 16) & ~1, y = Math.floor((j + 0.5) * f.h / 9); out.push(f.data[(y * f.w + x) * 2 + 1]); } return out; };
      const r = { pf: { w: window.__out.pf.w, h: window.__out.pf.h, y: luma(window.__out.pf) } };
      for (const [k, f] of Object.entries(window.__out.frames)) { r[k] = { w: f.w, h: f.h, y: luma(f) }; f.copy = false; }
      window.__out.pf.copy = false;
      return r;
    });
  };
  // กราฟิกบน GPU ตอน Program วาดด้วย CPU = ภาพเดิมแบบ Canvas 2D
  await p.evaluate(() => { window.webmix.gpuOut.gfx = false; });
  const A2d = await grab('cpu');
  await p.evaluate(() => { window.webmix.gpuOut.gfx = 'always'; });
  const A = await grab('cpu'), B = await grab('gpu');
  {
    const a = A2d.o4, g = A.o4, bad = a.y.filter((v, i) => Math.abs(v - g.y[i]) > 8).length;
    ok('CPU renderer: graphics output on GPU = Canvas 2D picture', a.w === g.w && a.h === g.h && bad === 0 && a.y.some(v => v > 40), `${bad}/${a.y.length} points differ · max |Δ| ${Math.max(...a.y.map((v, i) => Math.abs(v - g.y[i])))}`);
  }
  for (const k of ['pf', ...outs.map((_, i) => 'o' + (i + 1))]) {
    const a = A[k], g = B[k];
    const bad = a.y.filter((v, i) => Math.abs(v - g.y[i]) > 24).length;
    ok(`GPU = CPU picture: ${k === 'pf' ? 'direct feed' : outs[+k.slice(1) - 1].src}`, a.w === g.w && a.h === g.h && bad <= Math.ceil(a.y.length * 0.04), `${bad}/${a.y.length} points differ · ${a.w}×${a.h} vs ${g.w}×${g.h}`);
  }

  // ---- ตัววาด CPU + มีเอาต์พุต + เครื่องมีการ์ดจอจริง → แนะนำครั้งเดียว · ไม่ขึ้นระหว่างไลฟ์ · ไม่สลับเอง ----
  const HINT = 'ตัววาดภาพตั้งเป็น CPU';
  const hintShown = () => p.evaluate(t => [...document.querySelectorAll('#toasts .toast')].some(e => e.textContent.includes(t)), HINT);
  await p.evaluate(() => { const w = window.webmix; localStorage.removeItem('webmix:hint-gpu-out'); w.localGpu.software = false; w.setRenderer('cpu'); w.streamer.active = true; });
  await p.waitForTimeout(1800);
  ok('GPU hint: not shown while live', !(await hintShown()));
  ok('GPU hint: never switches the renderer by itself', await p.evaluate(() => window.webmix.settings.renderer === 'cpu' && window.webmix.renderer.active === 'cpu'));
  await p.evaluate(() => { window.webmix.streamer.active = false; });
  ok('GPU hint: shown once outputs run on CPU with a real GPU', await until(hintShown, 4000));
  await p.click('#toasts .toast:has-text("ตัววาดภาพตั้งเป็น CPU") .toast-action');
  ok('GPU hint: action switches to automatic (GPU)', await p.evaluate(() => window.webmix.settings.renderer === 'auto' && window.webmix.renderer.active === 'gpu'));
  await p.evaluate(() => { document.querySelectorAll('#toasts .toast').forEach(e => e.remove()); window.webmix.setRenderer('cpu'); });
  await p.waitForTimeout(1800);
  ok('GPU hint: only once', !(await hintShown()));
  await p.evaluate(() => { const w = window.webmix; w.localGpu.software = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(w.localGpu.rendererName); });

  // ---- ไม่มีผู้ใช้ภาพบน CPU → ไม่อ่านภาพกลับเลย ----
  await p.evaluate(() => { const w = window.webmix; for (const o of w.extout.list()) if (o.on) { o.on = false; w.extout.apply(o); } w.streamer.dests.delete('ndi1'); });
  await p.waitForTimeout(1600);
  await p.evaluate(() => { window.webmix.ovl[0].on = false; window.webmix.setChannel(0, false); window.WebMix.readback.reset(); });
  await p.waitForTimeout(1200);
  const idle = await p.evaluate(() => window.WebMix.readback.snap());
  ok('no consumer → zero readbacks per frame', idle.perFrame === 0, JSON.stringify(idle.avg));
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
