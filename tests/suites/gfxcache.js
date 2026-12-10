// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// แคชกราฟิกนิ่ง (ตัววาด 2D): ภาพเหมือนวาดตรงทุกพิกเซล · แก้ข้อความแล้วภาพเปลี่ยนตาม · ภาพย่อนิ่งไม่ถูกวาดซ้ำ
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch();
  const p = await (await b.newContext({ viewport: { width: 1400, height: 900 } })).newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);
  await p.evaluate(() => { const w = window.webmix; w.setRenderer('cpu'); w.setPreview(w.inputs.find(i => i.type === 'black').id); w.cut(); Object.assign(w.settings.title, { headline: 'Cache Test', subtitle: 'Static lower third' }); w.overlays.title.on = true; w.overlays.title.anim = 1; });
  const grab = () => p.evaluate(() => { const c = document.querySelector('#pgm-canvas'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let h = 0; for (let i = 0; i < d.length; i += 97) h = (h * 31 + d[i]) >>> 0; return h; });
  await p.waitForTimeout(600);
  const cached = await grab();
  await p.evaluate(() => { window.webmix.settings.gfxCache = false; }); await p.waitForTimeout(400);
  const direct = await grab();
  ok('cached title looks exactly like drawing it directly', cached === direct, `${cached} vs ${direct}`);
  await p.evaluate(() => { window.webmix.settings.gfxCache = true; }); await p.waitForTimeout(300);
  await p.evaluate(() => { window.webmix.settings.title.headline = 'Changed Name'; }); await p.waitForTimeout(400);
  const changed = await grab();
  await p.evaluate(() => { window.webmix.settings.gfxCache = false; }); await p.waitForTimeout(400);
  ok('editing the text redraws the cached graphic', changed !== cached && changed === await grab());
  await p.evaluate(() => { window.webmix.settings.gfxCache = true; });
  // ภาพย่อแถบสี (นิ่ง) ไม่ถูกวาดซ้ำทุก 100 ms
  const n = () => p.evaluate(() => window.webmix.inputs.find(i => i.type === 'bars')._thumbN || 0);
  const a = await n(); await p.waitForTimeout(1500);
  ok('static card (colour bars) is not redrawn', (await n()) - a <= 1, `${(await n()) - a}`);
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
