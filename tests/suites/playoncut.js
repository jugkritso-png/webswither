// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// CUT / AUTO / T-Bar: คลิปวิดีโอที่หยุดอยู่บน Preview เล่นเองเมื่อขึ้น Program โดยเริ่มจากเฟรมที่ Preview แสดงอยู่
// ถึงจุด Out / จบคลิปแล้ว → เริ่มจาก In · ปิดได้ในตั้งค่า (ทั่วไป)
const { chromium } = require('playwright');
const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 200)); } return false; };
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html');
  await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); });
  await p.reload(); await p.waitForTimeout(800);
  const fc = p.waitForEvent('filechooser'); await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("ไฟล์วิดีโอ")'); await (await fc).setFiles(`${S}/clip.webm`);
  await until(() => p.evaluate(() => window.webmix.inputs.some(i => i.type === 'media' && i.el && i.el.videoWidth)), 10000);
  const clip = () => p.evaluate(() => { const v = window.webmix.inputs.find(i => i.type === 'media').el; return { paused: v.paused, t: v.currentTime, d: v.duration }; });
  // หยุดคลิปไว้ที่ 1.5 วินาทีบน Preview (Program เป็นแหล่งอื่น)
  const cue = t => p.evaluate(async t => {
    const w = window.webmix, inp = w.inputs.find(i => i.type === 'media'), v = inp.el;
    if (w.state.programId === inp.id) { const other = w.inputs.find(i => i.id !== inp.id); w.setPreview(other.id); w.cut(); }
    v.pause(); v.currentTime = t; await new Promise(r => v.addEventListener('seeked', r, { once: true }));
    w.setPreview(inp.id);
  }, t);

  await cue(1.5);
  ok('clip is paused on Preview before the cut', (await clip()).paused);
  await p.evaluate(() => window.webmix.cut());
  ok('CUT → paused clip starts playing on Program', await until(async () => !(await clip()).paused, 3000));
  const c1 = await clip();
  ok('…from the frame Preview was showing (not rewound)', c1.t >= 1.45, `t=${c1.t.toFixed(2)}`);

  // จบคลิปแล้ว → เริ่มใหม่จาก In
  await p.evaluate(() => { window.webmix.inputs.find(i => i.type === 'media').el.loop = false; });
  const d = (await clip()).d;
  await cue(d);
  await p.evaluate(() => window.webmix.cut());
  ok('clip parked at its end restarts from the beginning', await until(async () => { const c = await clip(); return !c.paused && c.t < Math.min(1, d - 0.2); }, 3000), JSON.stringify(await clip()));

  // AUTO (ทรานซิชัน) ก็เล่นเองเหมือน CUT
  await cue(1.0);
  await p.evaluate(() => window.webmix.autoTransition());
  ok('AUTO → clip starts playing as the transition begins', await until(async () => !(await clip()).paused, 1500));
  await p.waitForTimeout(1500);

  // ปิดในตั้งค่า → CUT แล้วยังหยุดอยู่ (ตั้งภาพนิ่งรอไว้ได้)
  await p.click('[data-action=settings]'); await p.waitForSelector('.set-modal');
  await p.click('[data-mtab=general]');
  ok('setting is on by default', await p.isChecked('[data-x=playOnCut]'));
  await p.click('.set-sw:has([data-x=playOnCut])');
  ok('setting can be turned off', await p.evaluate(() => window.webmix.settings.playOnCut === false));
  await p.keyboard.press('Escape');
  await cue(1.5);
  await p.evaluate(() => window.webmix.cut());
  await p.waitForTimeout(800);
  const c3 = await clip();
  ok('turned off → CUT leaves the clip paused where it was', c3.paused && Math.abs(c3.t - 1.5) < 0.05, JSON.stringify(c3));

  // พักวิดีโอที่ไม่ได้ออกอากาศ (ค่าเริ่มต้นปิด) — ยังปิด “เล่นเองเมื่อขึ้น Program” อยู่ ก็ต้องเล่นต่อเมื่อกลับขึ้น Program
  await p.click('[data-action=settings]'); await p.waitForSelector('.set-modal'); await p.click('[data-mtab=general]');
  ok('pause-off-air is off by default', !(await p.isChecked('[data-x=pauseOffAir]')));
  await p.click('.set-sw:has([data-x=pauseOffAir])');
  await p.keyboard.press('Escape');
  const off = () => p.evaluate(() => { const w = window.webmix, inp = w.inputs.find(i => i.type === 'media'), other = w.inputs.find(i => i.id !== inp.id); w.setPreview(other.id); w.cut(); w.setPreview(other.id); });
  await p.evaluate(() => window.webmix.inputs.find(i => i.type === 'media').el.play());
  await off();
  ok('clip taken off air keeps playing for a moment', !(await clip()).paused);
  ok('…then pauses by itself after ~1 s', await until(async () => (await clip()).paused, 3000));
  const tp = (await clip()).t;
  await p.evaluate(() => { const w = window.webmix; w.setPreview(w.inputs.find(i => i.type === 'media').id); w.cut(); });
  ok('cut back to Program → resumes from the same frame', await until(async () => { const c = await clip(); return !c.paused && c.t >= tp - 0.05; }, 3000), JSON.stringify(await clip()));
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
