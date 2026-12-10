// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// เปิดคลิปเยอะ: วิดีโอ / Playlist ที่ไม่ได้ออกอากาศเล่นค้างได้ไม่เกิน 3 คลิป (ค่าเริ่มต้น “พักคลิปนอกจออัตโนมัติ”) ·
// ขึ้นจอแล้วเล่นต่อเอง · Playlist ไม่ค้างตัวถอดรหัสตอนอ่านความยาว · ปิดตัวเลือกแล้วเล่นทุกคลิปเหมือนเดิม
const { chromium } = require('playwright');
const fs = require('fs'); const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 200)); } return false; };

(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);

  const clip = fs.readFileSync(S + '/loud.webm').toString('base64');
  await p.evaluate(b64 => {
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)), w = window.webmix;
    w.addVideoFiles(Array.from({ length: 6 }, (_, i) => new File([bin], `Clip ${i + 1}.webm`, { type: 'video/webm' })));
    const pl = w.playlist.create({ name: 'PL' });
    w.playlist.addFiles(pl, [new File([bin], 'a.webm', { type: 'video/webm' }), new File([bin], 'b.webm', { type: 'video/webm' })]);
  }, clip);
  const vids = () => p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'media' || i.type === 'playlist').map(i => ({ id: i.id, name: i.name, paused: i.el.paused, auto: !!i._autoPaused, t: i.el.currentTime })));
  ok('7 clips loaded (6 videos + playlist)', await until(async () => (await vids()).length === 7 && (await vids()).every(v => v.t > 0 || !v.paused)), JSON.stringify(await vids()));
  await p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'media' || i.type === 'playlist').forEach(i => i.el.play().catch(() => {})));
  // Program / Preview = แหล่งอื่น (ไม่ใช่คลิป)
  await p.evaluate(() => { const w = window.webmix, bars = w.inputs.find(i => i.type === 'bars'), other = w.inputs.find(i => i.type === 'slate' || i.type === 'clock' || i.type === 'black'); w.setPreview(bars.id); w.cut(); w.setPreview(other.id); });
  ok('auto pause is on by default', await p.evaluate(() => window.webmix.settings.pauseAuto !== false && !window.webmix.settings.pauseOffAir));
  ok('off-air clips are trimmed to at most 3 playing', await until(async () => (await vids()).filter(v => !v.paused).length <= 3, 6000), JSON.stringify(await vids()));
  const v1 = await vids();
  ok('…the rest are paused (marked auto)', v1.filter(v => v.paused && v.auto).length >= 4, JSON.stringify(v1));
  ok('playlist counts as a clip too', await p.evaluate(() => window.webmix.inputs.find(i => i.type === 'playlist').el.paused) || v1.filter(v => !v.paused).length <= 3);

  // คลิปที่ถูกพัก ขึ้น Program → เล่นต่อจากเฟรมเดิม
  const parked = v1.find(v => v.paused && v.auto);
  await p.evaluate(id => { const w = window.webmix; w.setPreview(id); w.cut(); }, parked.id);
  ok('a parked clip resumes when it goes on air', await until(() => p.evaluate(id => { const i = window.webmix.inputs.find(x => x.id === id); return !i.el.paused && !i._autoPaused; }, parked.id), 3000));
  ok('…from the same frame', await p.evaluate(([id, t]) => window.webmix.inputs.find(x => x.id === id).el.currentTime >= t - 0.05, [parked.id, parked.t]));

  // Playlist: อ่านความยาวไม่ค้าง <video> · เก็บ URL แค่รายการปัจจุบัน + ถัดไป
  const pl = await p.evaluate(async () => {
    const w = window.webmix, inp = w.inputs.find(i => i.type === 'playlist');
    const before = document.querySelectorAll('video').length;
    await w.playlist.durations(inp);
    return { before, after: document.querySelectorAll('video').length, durs: inp.list.items.map(i => Math.round(i.dur)), urls: inp.urls.size };
  });
  ok('playlist reads durations without leaving videos behind', pl.after === pl.before && pl.durs.every(d => d > 5), JSON.stringify(pl));
  ok('playlist keeps at most 2 file URLs open', pl.urls <= 2, JSON.stringify(pl));

  // ปิดตัวเลือก → ไม่พักอีก
  await p.click('[data-action=settings]'); await p.waitForSelector('.set-modal'); await p.click('[data-mtab=general]');
  ok('setting is in General', await p.isChecked('[data-x=pauseAuto]'));
  await p.click('.set-sw:has([data-x=pauseAuto])'); await p.keyboard.press('Escape');
  await p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'media').forEach(i => { i._autoPaused = false; i.el.play().catch(() => {}); }));
  await p.waitForTimeout(2500);
  ok('turned off → off-air clips keep playing', (await vids()).filter(v => !v.paused).length >= 6, JSON.stringify(await vids()));
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
