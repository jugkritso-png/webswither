// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ย่อภาพคุณภาพสูง: ภาพเส้นละเอียด 1 พิกเซล (ขาว/ดำสลับ) ขนาด 4K ย่อลง Program 720p → ต้องได้สีเทาเรียบ ไม่เป็นลายเส้น (aliasing)
// GPU: เฉลี่ย 4 จุด · CPU: imageSmoothingQuality 'high' · ปิดในตั้งค่า → กลับเป็นแบบเดิม
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
  const p = await (await b.newContext({ viewport: { width: 1400, height: 900 } })).newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);
  // ภาพเส้นละเอียด 3840×2160 (ขาว 1 พิกเซล ดำ 2 พิกเซล — ย่อ 3 เท่าแบบธรรมดาจะได้ลายเส้นชัด)
  const url = await p.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 3840; c.height = 2160; const g = c.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, 3840, 2160); g.fillStyle = '#fff';
    for (let x = 0; x < 3840; x += 3) g.fillRect(x, 0, 1, 2160);
    for (let y = 0; y < 2160; y += 3) g.fillRect(0, y, 3840, 1);
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    return URL.createObjectURL(blob);
  });
  const fc = p.waitForEvent('filechooser'); await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("ภาพนิ่ง")');
  const buf = Buffer.from(await p.evaluate(async u => Array.from(new Uint8Array(await (await fetch(u)).arrayBuffer())), url));
  await (await fc).setFiles({ name: 'fine.png', mimeType: 'image/png', buffer: buf });
  await p.waitForTimeout(800);
  await p.evaluate(() => { const w = window.webmix, i = w.inputs.find(x => x.type === 'image' && /fine/.test(x.name)); w.setPreview(i.id); w.cut(); });
  // ความแปรปรวนของความสว่างในแถวกลางจอ (เส้นละเอียดย่อดี → เทาเรียบ ค่าต่ำ)
  const spread = () => p.evaluate(() => {
    const c = document.querySelector('#pgm-canvas'), t = document.createElement('canvas'); t.width = c.width; t.height = c.height;
    const g = t.getContext('2d'); g.drawImage(c, 0, 0); const d = g.getImageData(0, Math.floor(c.height / 2), c.width, 40).data;
    let s = 0, s2 = 0, n = 0; for (let i = 0; i < d.length; i += 4) { s += d[i]; s2 += d[i] * d[i]; n++; }
    const m = s / n; return { mean: Math.round(m), sd: Math.round(Math.sqrt(s2 / n - m * m)) };
  });
  // พื้นที่ขาว = 1 − (2/3)² ≈ 56% → ย่อดีต้องได้เทาเฉลี่ย ~142 เรียบทั้งแถว
  const fair = x => Math.abs(x.mean - 142) < 25 && x.sd < 20;
  await p.evaluate(() => { window.webmix.setRenderer('gpu'); window.webmix.settings.hqScale = true; }); await p.waitForTimeout(1200);
  const hq = await spread();
  await p.evaluate(() => { window.webmix.settings.hqScale = false; }); await p.waitForTimeout(1200);
  const lo = await spread();
  const active = await p.evaluate(() => window.webmix.renderer.active);
  ok('GPU: high-quality downscale averages fine detail (no aliasing)', active === 'gpu' && fair(hq), JSON.stringify({ hq, active }));
  ok('GPU: switched off → plain sampling as before (aliases)', !fair(lo), JSON.stringify(lo));
  // ตัววาด CPU ใช้ imageSmoothingQuality ของเบราว์เซอร์
  await p.evaluate(() => { window.webmix.setRenderer('cpu'); window.webmix.settings.hqScale = true; }); await p.waitForTimeout(500);
  ok('CPU: Program canvas uses high smoothing quality', await p.evaluate(() => document.querySelector('#pgm-canvas').getContext('2d').imageSmoothingQuality === 'high'));
  await p.evaluate(() => { window.webmix.settings.hqScale = false; }); await p.waitForTimeout(300);
  ok('CPU: …and low when switched off', await p.evaluate(() => document.querySelector('#pgm-canvas').getContext('2d').imageSmoothingQuality === 'low'));
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
