// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ระลอก 3: U9 (รู้ว่าจอ Preview มองไม่เห็นด้วย IntersectionObserver) · M10 (Stinger กรอกลับต้นรอไว้หลังจบ)
const { chromium } = require('playwright');
const fs = require('fs'); const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 150)); } return false; };
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const p = await (await b.newContext({ viewport: { width: 1500, height: 950 } })).newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);
  // U9
  ok('Preview visible → drawn', await until(() => p.evaluate(() => window.webmix.previewNeeded())));
  await p.evaluate(() => { document.getElementById('pvw-canvas').style.display = 'none'; });
  ok('Preview hidden → skipped (observer, no layout read in the loop)', await until(() => p.evaluate(() => !window.webmix.previewNeeded())));
  await p.evaluate(() => { document.getElementById('pvw-canvas').style.display = ''; });
  ok('Preview shown again → drawn', await until(() => p.evaluate(() => window.webmix.previewNeeded())));
  // M10
  const clip = fs.readFileSync(S + '/clip.webm').toString('base64');
  await p.evaluate(async b64 => {
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const st = window.webmix.stinger, v = document.createElement('video'); v.muted = true; v.preload = 'auto';
    v.src = URL.createObjectURL(new Blob([bin], { type: 'video/webm' }));
    await new Promise(r => { v.onloadeddata = r; setTimeout(r, 4000); });
    st.el = v; st.ready = true; v.currentTime = 1.2;
    await new Promise(r => setTimeout(r, 300));
    window.webmix.tr.stinger = true;
  }, clip);
  const t0 = await p.evaluate(() => window.webmix.stinger.el.currentTime);
  ok('stinger left mid-way before stop', t0 > 0.5, String(t0));
  await p.evaluate(() => window.webmix.cut());
  ok('stopping the stinger rewinds it to the start, ready for the next AUTO', await until(() => p.evaluate(() => window.webmix.stinger.el.currentTime === 0 && window.webmix.stinger.el.paused)));
  ok('no page errors', !errs.length, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
