// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ระยะ 7 ขั้นที่ 3: สวิตช์ทดลอง “วาดภาพในเธรดแยก” — ภาพเหมือนวาดในหน้าเว็บ, เฟรมเดินต่อ, Worker ค้าง → กลับแบบเดิมเอง
const { chromium } = require('playwright');
const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 200)); } return false; };
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);
  await p.evaluate(() => window.webmix.setRenderer('gpu'));

  const sample = sel => p.evaluate(sel => {
    const c = document.querySelector(sel), g = c.getContext('2d'), out = [];
    for (let j = 0; j < 14; j++) for (let i = 0; i < 24; i++) out.push(Array.from(g.getImageData(Math.floor((i + 0.5) * c.width / 24), Math.floor((j + 0.5) * c.height / 14), 1, 1).data.slice(0, 3)));
    return out;
  }, sel);
  const diff = (a, c) => { let bad = 0; a.forEach((px, i) => { if (Math.max(...px.map((v, k) => Math.abs(v - c[i][k]))) > 28) bad++; }); return bad; };

  for (const [label, file] of [['ภาพนิ่ง', 'logo.png'], ['ภาพนิ่ง', 'green.png'], ['ไฟล์วิดีโอ', 'clip.webm']]) {
    const fc = p.waitForEvent('filechooser'); await p.click('[data-action=add-menu]'); await p.click(`.menu button:has-text("${label}")`); await (await fc).setFiles(`${S}/${file}`);
    await p.waitForTimeout(600);
  }
  await p.evaluate(async () => { const v = window.webmix.inputs.find(i => i.type === 'media').el; v.pause(); v.currentTime = 1; await new Promise(r => { v.onseeked = r; setTimeout(r, 2000); }); });
  await p.evaluate(() => { const w = window.webmix, f = t => w.inputs.filter(i => i.type === t).map(i => i.id); w.ids = { bars: f('bars')[0], logo: f('image')[0], green: f('image')[1], clip: f('media')[0] }; });
  const scenes = [
    ['color bars', () => { const w = window.webmix; w.state.programId = w.ids.bars; w.state.previewId = w.ids.logo; }],
    ['video frame', () => { const w = window.webmix; w.state.programId = w.ids.clip; }],
    ['overlay + chroma key', () => {
      const w = window.webmix, g = w.inputs.find(i => i.id === w.ids.green);
      g.layout = { x: 0.5, y: 0.5, scale: 0.6, crop: { l: 0, r: 0, t: 0, b: 0 }, opacity: 1, key: 'green', tolerance: 80, border: false };
      w.toggleInputOverlay(w.ids.green, 0); w.ovl[0].anim = 1;
    }]
  ];

  // ภาพจากการวาดในหน้าเว็บ (ค่าอ้างอิง)
  const ref = [];
  for (const [, fn] of scenes) { await p.evaluate(fn); await p.waitForTimeout(400); ref.push({ pgm: await sample('#pgm-canvas'), pvw: await sample('#pvw-canvas') }); }
  await p.evaluate(() => { const w = window.webmix; w.toggleInputOverlay(w.ids.green, 0); w.ovl[0].anim = 0; });

  // อัตราเฟรมของการวาดในหน้าเว็บ (ค่าอ้างอิง) — ฉากเดียวกับที่วัดเธรดแยกด้านล่าง
  await p.waitForTimeout(500);
  const pageFps = await p.evaluate(async () => { const a = window.webmix.perf().frameNo, t = performance.now(); await new Promise(r => setTimeout(r, 3000)); return (window.webmix.perf().frameNo - a) * 1000 / (performance.now() - t); });

  // เปิดสวิตช์จากหน้าตั้งค่า
  await p.click('[data-action=settings]');
  const sw = await p.$('.modal [data-x=workerRender]');
  ok('settings show the experimental switch', !!sw);
  if (sw) await p.evaluate(() => { const c = document.querySelector('.modal [data-x=workerRender]'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); });
  await p.keyboard.press('Escape');
  ok('worker renderer takes over', await until(() => p.evaluate(() => !!(window.webmix.gpu && window.webmix.gpu.remote))));
  ok('setting is saved', await p.evaluate(() => window.webmix.settings.workerRender === true));
  ok('status bar says background thread', await until(() => p.evaluate(() => /เธรดแยก|background/.test(document.querySelector('#st-engine').textContent))), await p.textContent('#st-engine'));
  const f0 = await p.evaluate(() => window.webmix.gpu.frames);
  await p.waitForTimeout(1500);
  const f1 = await p.evaluate(() => window.webmix.gpu.frames);
  ok('worker returns Program frames', f1 - f0 > 10, `${f1 - f0} frames in 1.5s`);
  // ส่งงานซ้อนได้ 2 เฟรม → เฟรมเรตต้องใกล้การวาดในหน้าเว็บ (ไม่ต่ำกว่า 70% — เผื่อเครื่อง CI ที่งานหนัก)
  const wk = await p.evaluate(async () => { const g = window.webmix.gpu, a = g.frames, w0 = g.waits, t = performance.now(); await new Promise(r => setTimeout(r, 3000)); return { fps: (g.frames - a) * 1000 / (performance.now() - t), waits: g.waits - w0, ms: g.lastMs, wms: g.workerMs }; });
  ok('worker frame rate at least 70% of page rendering', wk.fps >= pageFps * 0.7, `worker ${wk.fps.toFixed(1)} fps vs page ${pageFps.toFixed(1)} fps · ${wk.waits} skipped · round trip ${wk.ms.toFixed(1)} ms · worker ${(wk.wms || 0).toFixed(1)} ms/frame`);

  for (let i = 0; i < scenes.length; i++) {
    await p.evaluate(scenes[i][1]); await p.waitForTimeout(500);
    const d = diff(ref[i].pgm, await sample('#pgm-canvas'));
    ok(`same picture as page rendering: ${scenes[i][0]}`, d <= 14, `${d}/336 points differ`);
    if (i === 0) { const dp = diff(ref[i].pvw, await sample('#pvw-canvas')); ok('preview monitor matches', dp <= 14, `${dp}/336`); }
  }

  // วิดีโอเล่น → Program เปลี่ยนตาม
  await p.evaluate(() => { const w = window.webmix; w.toggleInputOverlay(w.ids.green, 0); w.ovl[0].anim = 0; w.state.programId = w.ids.clip; const v = w.inputs.find(i => i.id === w.ids.clip).el; v.loop = true; v.play(); });
  await p.waitForTimeout(400);
  const a = await sample('#pgm-canvas'); await p.waitForTimeout(700); const c = await sample('#pgm-canvas');
  ok('playing video updates Program', diff(a, c) > 5, `${diff(a, c)} points changed`);

  // ลบแหล่งภาพระหว่างวาด ไม่ล้ม
  await p.evaluate(() => { const w = window.webmix; w.state.programId = w.ids.bars; });
  await p.waitForTimeout(300);
  const capt = await p.evaluate(() => new Promise(res => {
    const v = document.createElement('video'); v.muted = true; v.srcObject = document.querySelector('#pgm-canvas').captureStream(30); v.play();
    let n = 0; const tick = () => { if (++n > 15) res(v.videoWidth > 0); else v.requestVideoFrameCallback(tick); };
    v.requestVideoFrameCallback(tick);
    setTimeout(() => res(false), 4000);
  }));
  ok('captureStream of Program gets frames (record / stream path)', capt);

  // Worker ค้าง → กลับไปวาดในหน้าเว็บเองภายในไม่กี่วินาที
  await p.evaluate(() => window.webmix.gpu.debugHang(8000));
  ok('hung worker → falls back to page rendering', await until(() => p.evaluate(() => window.webmix.gpu === window.webmix.localGpu), 6000));
  ok('fallback tells the user', await until(() => p.evaluate(() => /เธรดแยกหยุดทำงาน|Background-thread rendering stopped/.test(document.querySelector('#toasts').textContent)), 2000));
  await p.evaluate(() => { const w = window.webmix; w.state.programId = w.ids.bars; });
  await p.waitForTimeout(500);
  const d2 = diff(ref[0].pgm, await sample('#pgm-canvas'));
  ok('picture continues after fallback', d2 <= 14, `${d2}/336`);

  // เปิดใหม่ แล้วปิดสวิตช์ → กลับแบบเดิม
  await p.evaluate(() => window.webmix.workerRender.apply());
  ok('switch can start again', await until(() => p.evaluate(() => !!window.webmix.gpu.remote)));
  await p.evaluate(() => { window.webmix.settings.workerRender = false; return window.webmix.workerRender.apply(); });
  ok('switch off → page rendering', await p.evaluate(() => window.webmix.gpu === window.webmix.localGpu && !window.webmix.workerRender.remote));
  const f2 = await p.evaluate(() => window.webmix.perf().frameNo); await p.waitForTimeout(600);
  ok('studio keeps rendering', await p.evaluate(() => window.webmix.perf().frameNo) > f2 + 5);
  // เปิดตอนเริ่มโปรแกรม (ค่าที่บันทึกไว้)
  await p.evaluate(() => { const w = window.webmix; w.settings.workerRender = true; w.settings.renderer = 'gpu'; });
  await p.evaluate(() => { const k = Object.keys(localStorage).find(k => /settings/.test(k)); const s = JSON.parse(localStorage.getItem(k)); s.workerRender = true; s.renderer = 'gpu'; localStorage.setItem(k, JSON.stringify(s)); });
  await p.reload(); await p.waitForTimeout(800);
  ok('saved switch starts worker rendering on launch', await until(() => p.evaluate(() => !!(window.webmix.gpu && window.webmix.gpu.remote))));
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
