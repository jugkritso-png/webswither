// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// วัดประสิทธิภาพ (สถานการณ์มาตรฐาน): วิดีโอ 8 คลิป + Playlist + กราฟิก 3 ชั้น + เอาต์พุตภายนอก NDI 2 ช่อง (แอปเดสก์ท็อปจำลอง)
// วัดทั้งตัววาด CPU และ GPU: เวลาวาดต่อเฟรมแยกส่วน (Program / การ์ด / ส่งออก), สูงสุด, เฟรมตก, เธรดหลักไม่ว่าง, หน่วยความจำ JS
// ผลเขียนที่ $WORK/perfbench.json — ตั้ง PERF_BASE=<ไฟล์ผลครั้งก่อน> เพื่อเทียบ (แสดง % ที่เปลี่ยน)
// เกณฑ์กันถดถอย (LIMITS): เฉพาะค่าที่นิ่งพอ — เวลาวาดต่อเฟรม (เฉลี่ย / p95 ของทุกเฟรม) ด้วยตัววาด CPU
// ไม่ตัดสินจาก fps / ตัววาด GPU (บนเครื่อง CI เป็น GL ซอฟต์แวร์ ขึ้นกับจำนวน core และงานอื่นบนเครื่องมาก)
// ค่าฐานวัดบนเครื่อง 4 cores ไม่มีการ์ดจอ (เท่ากับ GitHub runner) หลายรอบ ใช้ค่าแย่สุด แล้วตั้งเกณฑ์ ~2 เท่า
// เครื่องช้ากว่ามาก: PERF_SLACK=1.5 (คูณเกณฑ์) · ปิดการตัดสิน: PERF_LIMITS=0 (ยังวัดและแสดงผลเหมือนเดิม)
const { chromium } = require('playwright');
const fs = require('fs'); const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
// ค่าฐาน (ms) และเกณฑ์: เกินได้ไม่เกิน max(ฐาน × factor, ฐาน + floor) × PERF_SLACK
// ค่าฐาน = ค่าแย่สุดจาก 4 รอบ (ธ.ค. 2026, 4 cores / 16 GB, Chromium headless GL ซอฟต์แวร์, มีงานอื่นบนเครื่องด้วย):
//   total 30.8–41.8 · p95 ของทุกเฟรม 39.3–48.2 · out (ส่งออก NDI 2 ช่อง) 20.0–25.1
const LIMITS = {
  'cpu.total': { base: 42, factor: 2, floor: 20 },
  'cpu.p95': { base: 48, factor: 2, floor: 30 },
  'cpu.out': { base: 25, factor: 2, floor: 15 }
};
const SLACK = Math.max(1, +process.env.PERF_SLACK || 1);
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 200)); } return false; };

const MOCK = () => {
  const cmds = {
    desktop_info: () => ({ version: '1.0.0', os: 'linux', arch: 'x86_64', gateway: { url: 'ws://localhost:8089/?token=abc', srt: true }, gatewayError: null,
      ffmpeg: { path: '/usr/bin/ffmpeg', version: 'ffmpeg 6.1' }, recDir: '/tmp', tempDir: '/tmp', selftest: false }),
    monitors: () => [], window_state: () => null, window_fullscreen: () => true, sys_usage: () => null,
    out_start: () => null, out_stop: () => null, out_status: () => ({}),
    out_frame: () => { window.__frames = (window.__frames || 0) + 1; return true; },
    out_audio: () => null
  };
  window.__TAURI__ = { core: { invoke: async (cmd, args, opts) => { if (!cmds[cmd]) throw new Error('unknown command ' + cmd); return cmds[cmd](args, (opts && opts.headers) || {}); } } };
};

(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--enable-gpu-rasterization'] });
  const ctx = await b.newContext({ viewport: { width: 1600, height: 1000 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  await ctx.addInitScript(MOCK);
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(1000);

  const clip = fs.readFileSync(S + '/clip.webm').toString('base64');
  await p.evaluate(async b64 => {
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)), w = window.webmix;
    w.addVideoFiles(Array.from({ length: 8 }, (_, i) => new File([bin], `Clip ${i + 1}.webm`, { type: 'video/webm' })));
    const pl = w.playlist.create({ name: 'PL' });
    await w.playlist.addFiles(pl, ['a', 'b'].map(n => new File([bin], `${n}.webm`, { type: 'video/webm' })));
  }, clip);
  await until(() => p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'media' && i.el.readyState >= 2).length === 8));
  await p.evaluate(() => {
    const w = window.webmix, media = w.inputs.filter(i => i.type === 'media');
    media.forEach(i => { i.el.loop = true; i.el.play().catch(() => {}); });
    w.setPreview(media[0].id); w.cut(); w.setPreview(media[1].id);
    // กราฟิก 3 ชั้น: ป้ายชื่อ + นาฬิกา + แถบสี (มุม)
    w.overlays.title.on = true;
    w.ovl[0].inputId = w.inputs.find(i => i.type === 'clock').id; w.setChannel(0, true);
    w.ovl[1].inputId = w.inputs.find(i => i.type === 'bars').id; w.setChannel(1, true);
    const x = w.extout, l = x.list();
    Object.assign(l[0], { on: true, src: 'program', ndi: true, ndiName: 'PGM' });
    Object.assign(l[1], { on: true, src: 'gfx', alpha: true, ndi: true, ndiName: 'GFX', audio: 'none' });
    x.apply(l[0]); x.apply(l[1]);
  });
  ok('outputs sending', await until(() => p.evaluate(() => (window.__frames || 0) > 20)));

  // เวลาวาดของทุกเฟรม (ไม่ใช่ค่าเฉลี่ยรายวินาที) → p95 · งานยาว (> 50 ms) บนเธรดหลัก
  await p.evaluate(() => {
    const ps = window.webmix.pstat, add = ps.add;
    window.__frameMs = []; window.__long = [];
    ps.add = function (seg) { if (window.__frameMs.length < 50000) window.__frameMs.push(seg.total); return add.call(this, seg); };
    try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__long.push(e.duration); }).observe({ type: 'longtask' }); } catch (e) { /* ไม่มี long task */ }
  });
  const measure = async label => {
    await p.waitForTimeout(2500);
    await p.evaluate(() => { window.webmix.pstat.reset(); window.__frameMs.length = 0; window.__long.length = 0; });
    const samples = [];
    for (let i = 0; i < 8; i++) { await p.waitForTimeout(1000); samples.push(await p.evaluate(() => window.webmix.perf())); }
    const avg = k => samples.reduce((a, s) => a + (s[k] || 0), 0) / samples.length;
    const mem = await p.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize / 1048576 : 0);
    const fr = await p.evaluate(() => {
      const a = [...window.__frameMs].sort((x, y) => x - y), q = f => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * f))] : 0;
      return { frames: a.length, p50: q(0.5), p95: q(0.95), longTasks: window.__long.length, longMs: window.__long.reduce((x, y) => x + y, 0) };
    });
    const r = { label, fps: avg('fps'), total: avg('total'), pgm: avg('pgm'), thumbs: avg('thumbs'), out: avg('out'), max: Math.max(...samples.map(s => s.max || 0)),
      ...fr, dropped: samples[samples.length - 1].dropped, busy: avg('busy'), memMB: mem, renderer: await p.evaluate(() => window.webmix.renderer.active) };
    for (const k of Object.keys(r)) if (typeof r[k] === 'number') r[k] = Math.round(r[k] * 100) / 100;
    return r;
  };
  const out = {};
  await p.evaluate(() => window.webmix.setRenderer('cpu'));
  out.cpu = await measure('cpu');
  const gpu = await p.evaluate(() => { window.webmix.setRenderer('gpu'); return window.webmix.renderer.active === 'gpu'; });
  if (gpu) out.gpu = await measure('gpu');
  fs.writeFileSync(S + '/perfbench.json', JSON.stringify(out, null, 2));

  let base = null;
  try { if (process.env.PERF_BASE) base = JSON.parse(fs.readFileSync(process.env.PERF_BASE, 'utf8')); } catch (e) { /* ไม่มีผลเดิม */ }
  for (const [k, r] of Object.entries(out)) {
    const cmp = base && base[k] ? ' | เทียบเดิม: ' + ['total', 'pgm', 'thumbs', 'out', 'max', 'busy'].map(f => `${f} ${base[k][f] ? ((r[f] - base[k][f]) / base[k][f] * 100).toFixed(0) : '–'}%`).join(' ') : '';
    ok(`${k}: measured`, r.fps > 0 && r.total > 0, JSON.stringify(r) + cmp);
  }
  // กันถดถอย: ตัววาด CPU เท่านั้น (ดูหัวไฟล์)
  if (process.env.PERF_LIMITS !== '0') {
    for (const [key, l] of Object.entries(LIMITS)) {
      const [mode, f] = key.split('.'), v = out[mode] && out[mode][f];
      if (typeof v !== 'number') { ok(`${key} measured for limit`, false, 'missing'); continue; }
      const limit = Math.max(l.base * l.factor, l.base + l.floor) * SLACK;
      ok(`${key} within limit`, v <= limit, `${v.toFixed(1)} ms (baseline ${l.base} ms · limit ${limit.toFixed(1)} ms)`);
    }
  }
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
