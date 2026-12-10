// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ระยะ 7: ตัวตรวจความสามารถ (วาดในเธรดแยก / captureStream จาก Worker / VideoFrame / WebGPU) ทำงานได้และไม่มีข้อผิดพลาด
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);
  const fps0 = await p.evaluate(() => window.webmix.perf().fps);
  const r = await p.evaluate(() => window.WebMix.renderProbe());
  const by = n => r.checks.find(c => c.name === n) || {};
  console.log(r.checks.map(c => `  ${c.ok ? '✓' : '·'} ${c.name}: ${c.detail}`).join('\n'));
  ok('probe reports every check', ['offscreen', 'videoframe', 'worker-webgl2', 'capture-from-worker', 'frame-transfer', 'webgpu', 'track-generator'].every(n => by(n).name), r.checks.map(c => c.name).join(','));
  ok('Chromium: worker WebGL2 on OffscreenCanvas', by('worker-webgl2').ok, by('worker-webgl2').detail);
  ok('Chromium: captureStream carries worker frames', by('capture-from-worker').ok, by('capture-from-worker').detail);
  ok('Chromium: VideoFrame transfers into worker', by('frame-transfer').ok, by('frame-transfer').detail);
  ok('Chromium: page reads the worker-owned canvas', by('placeholder-read').ok, by('placeholder-read').detail);
  ok('Chromium: gpu-core gives the same picture in a worker', by('core-in-worker').ok, by('core-in-worker').detail);
  ok('overall: worker rendering usable', r.ok);
  ok('probe leaves no canvas behind', await p.evaluate(() => [...document.querySelectorAll('canvas')].every(c => c.style.left !== '-9999px')));
  await p.waitForTimeout(1500);
  const fps1 = await p.evaluate(() => window.webmix.perf().fps);
  ok('studio keeps rendering after probe', fps1 > 0, `${fps0} → ${fps1}`);
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
