// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js (ใช้ได้ทั้ง Gateway Node และ Rust: GATEWAY_BIN)
// เฟรมเรต NTSC 29.97 ส่งถึงปลายทางเป็น 30000/1001 · เสียง AAC 48 kHz · คุณภาพไฟล์บันทึกแยกจากสตรีม
const { listenRtmp } = require('../lib');
const { chromium } = require('playwright');
const S = process.env.WORK;
const { spawnSync } = require('child_process');
const probe = (f, sel, e) => (spawnSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_entries', `stream=${e}`, '-of', 'csv=p=0', f], { encoding: 'utf8' }).stdout || '').trim();
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const rx = listenRtmp(1994, 'n', `${S}/ntsc.flv`);
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);
  // หน้าตั้งค่า: มี 29.97 / 59.94 และคุณภาพไฟล์บันทึก
  await p.click('[data-action=settings]'); await p.click('[data-mtab=output]');
  await p.evaluate(() => { const d = document.querySelector('.modal details.adv'); if (d) d.open = true; });
  const rates = await p.$$eval('.modal select[name=fps] option', o => o.map(x => x.value));
  ok('frame rates include 29.97 and 59.94', rates.includes('29.97') && rates.includes('59.94'), rates.join(','));
  await p.selectOption('.modal select[name=fps]', '29.97');
  await p.selectOption('.modal select[name=recQ]', 'high');
  await p.click('.modal-foot .btn-primary');
  await p.waitForTimeout(500);
  const st = await p.evaluate(() => ({ fps: window.webmix.settings.fps, recQ: window.webmix.settings.recQ, tag: document.querySelector('#pgm-format').textContent }));
  ok('29.97 fps and high recording quality saved', st.fps === 29.97 && st.recQ === 'high', JSON.stringify(st));
  ok('Program format shows 29.97', /29\.97/.test(st.tag), st.tag);
  // ไฟล์บันทึกใช้บิตเรต ×2 ของสตรีม
  // ไฟล์บันทึกใช้บิตเรต ×2 ของสตรีม — ดักค่าที่ส่งให้ MediaRecorder ตอนกดบันทึกจริง
  await p.evaluate(() => { const orig = window.MediaRecorder; window.__vbps = []; const W = function (s, o) { window.__vbps.push(o && o.videoBitsPerSecond); return new orig(s, o); }; W.isTypeSupported = t => orig.isTypeSupported(t); W.prototype = orig.prototype; window.MediaRecorder = W; });
  await p.click('#btn-rec'); await p.waitForTimeout(1500); await p.click('#btn-rec'); await p.waitForTimeout(800);
  const recBps = await p.evaluate(() => window.__vbps[0] || 0);
  await p.keyboard.press('Escape');
  const kbps = await p.evaluate(() => window.webmix.settings.videoKbps);
  ok('recording uses twice the stream bitrate', recBps === kbps * 2000, `${recBps} vs stream ${kbps * 1000}`);
  // สตรีมผ่าน Gateway
  await p.evaluate(() => { const s = window.webmix.settings; s.gateway = 'ws://127.0.0.1:8089/?token=abc';
    s.destinations.splice(0, s.destinations.length, { id: 'n', platform: 'custom', server: 'rtmp://127.0.0.1:1994/live', key: 'n', passphrase: '', latency: 500, enabled: true, orient: 'h' }); });
  await p.click('#btn-stream'); await p.click('.dest-start-all'); await p.click('.pf-desk [data-cd="0"]'); await p.click('.pf-desk [data-pf=go]');
  let live = 0;
  for (let i = 0; i < 60 && !live; i++) { await p.waitForTimeout(500); live = await p.evaluate(() => [...window.webmix.streamer.dests.values()].filter(d => d.state === 'live').length); }
  ok('stream goes live at 29.97', live === 1);
  await p.waitForTimeout(5000);
  await p.click('.dest-stop-all'); await p.click('.modal-foot .btn-danger >> nth=-1'); await p.waitForTimeout(2500);
  rx.kill('SIGINT'); await new Promise(r => setTimeout(r, 1500));
  const v = probe(`${S}/ntsc.flv`, 'v:0', 'codec_name,r_frame_rate'), a = probe(`${S}/ntsc.flv`, 'a:0', 'codec_name,sample_rate');
  ok('destination gets 30000/1001 fps video', /h264,30000\/1001/.test(v), v);
  ok('destination gets 48 kHz AAC', a === 'aac,48000', a);
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
