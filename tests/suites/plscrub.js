// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// Playlist: ลากแถบเลื่อนตำแหน่งคลิป (H.264 1080p) ต้องไม่ทำให้ภาพค้าง / เฟรมตกหนัก · ปล่อยแล้วเล่นต่อทันที
// · กดเล่นในหน้าแก้ Playlist ตอนที่ไม่ได้ออกอากาศ ต้องเล่นต่อ (ระบบพักคลิปนอกจอต้องไม่หยุดมันเอง)
const { chromium } = require('playwright');
const fs = require('fs'); const S = process.env.WORK;
const { spawnSync } = require('child_process');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 200)); } return false; };

(async () => {
  const f = `${S}/scrub1080.mp4`;
  if (!fs.existsSync(f)) spawnSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-f', 'lavfi', '-i', 'sine=f=440', '-t', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-g', '90', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', '-y', f]);
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);
  const b64 = fs.readFileSync(f).toString('base64');
  await p.evaluate(async b64 => {
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)), w = window.webmix;
    const pl = w.playlist.create({ name: 'PL' });
    await w.playlist.addFiles(pl, ['a', 'b'].map(n => new File([bin], `${n}.mp4`, { type: 'video/mp4' })));
    window.__pl = pl;
  }, b64);
  // เครื่อง CI ถอดรหัส 1080p ช้า — ให้เวลาเริ่มเล่นนานขึ้น
  ok('playlist plays', await until(() => p.evaluate(() => window.__pl.status === 'live' && !window.__pl.el.paused && window.__pl.el.currentTime > 0.3), 25000));
  await p.evaluate(() => { const w = window.webmix; w.setPreview(window.__pl.id); w.cut(); });
  await p.waitForTimeout(1500);

  // นับการสั่ง seek จริง และเฟรมที่วาดระหว่างลาก
  await p.evaluate(() => {
    window.__seeks = 0;
    for (const v of window.__pl.els) {
      const d = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
      Object.defineProperty(v, 'currentTime', { configurable: true, get() { return d.get.call(this); }, set(x) { window.__seeks++; d.set.call(this, x); } });
    }
  });
  const track = await p.$('#pgm-transport .tp-track, .tp-track');
  const box = await track.boundingBox();
  const gaps = p.evaluate(() => new Promise(res => { let last = performance.now(), max = 0, n = 0; const end = last + 2600; const t = () => { const now = performance.now(); max = Math.max(max, now - last); last = now; n++; if (now < end) requestAnimationFrame(t); else res({ max: Math.round(max), n }); }; requestAnimationFrame(t); }));
  await p.mouse.move(box.x + box.width * 0.1, box.y + box.height / 2);
  await p.mouse.down();
  for (let i = 0; i <= 60; i++) { await p.mouse.move(box.x + box.width * (0.1 + 0.8 * i / 60), box.y + box.height / 2); await p.waitForTimeout(16); }
  await p.mouse.up();
  const g = await gaps;
  const seeks = await p.evaluate(() => window.__seeks);
  ok('scrubbing does not pile up seeks', seeks <= 30, `${seeks} seeks for 61 moves`);
  ok('studio keeps drawing while scrubbing', g.max < 250, `longest frame gap ${g.max} ms over ${g.n} frames`);
  const at = await p.evaluate(() => window.__pl.el.currentTime);
  ok('lands where released', Math.abs(at - 27) < 2.5, `${at.toFixed(2)} s (expected ~27)`);
  const t0 = await p.evaluate(() => window.__pl.el.currentTime);
  await p.waitForTimeout(1500);
  const t1 = await p.evaluate(() => ({ t: window.__pl.el.currentTime, seeking: window.__pl.el.seeking, paused: window.__pl.el.paused, i: window.__pl.list.index }));
  ok('keeps playing after release (no freeze)', (t1.t > t0 + 0.5 || t1.i !== 0) && !t1.seeking && !t1.paused, JSON.stringify(t1));

  // หน้าแก้ Playlist ตอนไม่ได้ออกอากาศ + ตั้ง “พักทุกคลิปที่ไม่ได้ออกอากาศ”
  await p.evaluate(() => { const w = window.webmix; w.settings.pauseOffAir = true; const c = w.inputs.find(i => i.type !== 'playlist'); w.setPreview(c.id); w.cut(); });
  await until(() => p.evaluate(() => window.__pl.el.paused), 5000);
  await p.evaluate(() => { window.webmix.playlist.edit(window.__pl); });
  await p.waitForSelector('[data-pl=toggle]');
  const press = async () => { await p.click('[data-pl=toggle]'); await p.waitForTimeout(300); return p.evaluate(() => window.__pl.list.playing && !window.__pl.el.paused); };
  let playing = await press();
  if (!playing) playing = await press();
  const e0 = await p.evaluate(() => window.__pl.el.currentTime);
  await p.waitForTimeout(3000);
  const e1 = await p.evaluate(() => ({ t: window.__pl.el.currentTime, paused: window.__pl.el.paused, label: document.querySelector('[data-pl=toggle]').textContent }));
  ok('play in the editor keeps playing while off-air', playing && !e1.paused && e1.t > e0 + 1, JSON.stringify({ playing, e0, ...e1 }));
  await p.keyboard.press('Escape'); await p.waitForTimeout(400);
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
