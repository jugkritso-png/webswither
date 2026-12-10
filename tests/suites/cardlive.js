// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// การ์ดวิดีโอแบบภาพสด: element วิดีโอจริงอยู่ในการ์ด (ไม่วาดลง canvas ทุกเฟรม) · ปรับสีด้วย CSS filter · ทางสำรองกลับเป็น canvas
// การ์ดถูกวาดใหม่ / ซ่อน → วิดีโอกลับที่ซ่อนและยังเล่นต่อ · Program ยังได้ภาพ
const { chromium } = require('playwright');
const fs = require('fs'); const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 150)); } return false; };
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const p = await (await b.newContext({ viewport: { width: 1500, height: 950 } })).newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);
  const clip = fs.readFileSync(S + '/clip.webm').toString('base64');
  await p.evaluate(b64 => { const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); window.webmix.addVideoFiles([1, 2].map(i => new File([bin], `V${i}.webm`, { type: 'video/webm' }))); }, clip);
  await until(() => p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'media' && i.el.readyState >= 2).length === 2));
  await p.evaluate(() => { const m = window.webmix.inputs.filter(i => i.type === 'media'); m.forEach(i => { i.el.loop = true; i.el.play(); }); window.webmix.setPreview(m[0].id); window.webmix.cut(); });
  const st = () => p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'media').map(i => ({ inCard: !!i.el.closest('.card-thumb'), inPool: !!i.el.closest('#media-pool'), paused: i.el.paused, filter: i.el.style.filter, n: i._thumbN || 0 })));
  ok('video element is shown live inside its card', await until(async () => (await st()).every(s => s.inCard)), JSON.stringify(await st()));
  const n0 = (await st())[0].n; await p.waitForTimeout(1000);
  ok('card canvas is not redrawn while live', (await st())[0].n - n0 <= 1, `${(await st())[0].n - n0}`);
  const f0 = await p.evaluate(() => window.webmix.perf().frameNo); await p.waitForTimeout(500);
  ok('program keeps rendering', (await p.evaluate(() => window.webmix.perf().frameNo)) - f0 >= 5);
  ok('program shows the video', await p.evaluate(() => { const c = document.querySelector('#pgm-canvas'), t = document.createElement('canvas'); t.width = 64; t.height = 36; t.getContext('2d').drawImage(c, 0, 0, 64, 36); const d = t.getContext('2d').getImageData(0, 0, 64, 36).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2]; return s > 64 * 36 * 30; }));
  await p.evaluate(() => window.webmix.renderInputs());
  ok('re-rendering cards keeps videos playing', (await st()).every(s => !s.paused), JSON.stringify(await st()));
  ok('…and puts them back in the cards', await until(async () => (await st()).every(s => s.inCard)));
  await p.evaluate(() => { const i = window.webmix.inputs.find(x => x.type === 'media'); i.color = { b: 1.2, c: 1, s: 0.5, t: 0 }; });
  ok('colour adjust uses a CSS filter', await until(async () => /saturate\(0\.5\)/.test((await st())[0].filter)), (await st())[0].filter);
  await p.evaluate(() => { const i = window.webmix.inputs.find(x => x.type === 'media'); i.color = { b: 1, c: 1, s: 1, t: 0.5 }; });
  ok('colour temperature → falls back to canvas', await until(async () => (await st())[0].inPool && !(await st())[0].paused));
  await p.evaluate(() => { const i = window.webmix.inputs.find(x => x.type === 'media'); i.color = null; });
  await p.evaluate(() => { window.webmix.settings.cardLive = false; });
  ok('setting off → all back to canvas, still playing', await until(async () => (await st()).every(s => s.inPool && !s.paused)), JSON.stringify(await st()));
  const n1 = (await st())[0].n; await p.waitForTimeout(800);
  ok('…canvas thumbnails update again', (await st())[0].n - n1 >= 3, `${(await st())[0].n - n1}`);
  await p.evaluate(() => { window.webmix.settings.cardLive = true; document.querySelector('#inputs-grid').closest('section, .panel, aside, div').style.display = 'none'; });
  ok('hidden cards → videos go back to the pool and keep playing', await until(async () => (await st()).every(s => s.inPool && !s.paused)), JSON.stringify(await st()));
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
