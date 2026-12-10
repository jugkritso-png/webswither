// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// LiveLan: ปลายทาง lan:// → HLS ให้เบราว์เซอร์ในวง LAN เปิดดู · Gateway Rust (GATEWAY_BIN) เท่านั้นที่ส่งได้จริง
// Gateway Node (บนเซิร์ฟเวอร์) ต้องบอกว่าใช้ได้เฉพาะแอปเดสก์ท็อป
const { chromium } = require('playwright');
const fs = require('fs');
const { spawnSync } = require('child_process');
const S = process.env.WORK;
const RUST = !!process.env.GATEWAY_BIN;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const get = async url => { try { const r = await fetch(url, { cache: 'no-store' }); return { status: r.status, type: r.headers.get('content-type') || '', body: Buffer.from(await r.arrayBuffer()) }; } catch (e) { return { status: 0, type: '', body: Buffer.alloc(0), err: e.message }; } };
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);

  // หน้าตั้งค่า: มีตัวเลือก LiveLan · แถวซ่อนช่องคีย์และบอกวิธีใช้
  await p.click('[data-action=settings]'); await p.click('[data-mtab=stream]').catch(() => {});
  await p.waitForTimeout(300);
  const hasOpt = await p.$$eval('.dest-row [data-f=platform] option', o => o.some(x => x.value === 'lan'));
  ok('settings offer LiveLan destination', hasOpt);
  const sel = await p.$('.dest-row [data-f=platform]');
  if (sel) {
    await sel.selectOption('lan'); await p.waitForTimeout(200);
    const row = await p.evaluate(() => { const r = document.querySelector('.dest-row'); return { lan: r.classList.contains('is-lan'), net: r.classList.contains('is-net'), keyHidden: getComputedStyle(r.querySelector('[data-f=key]')).display === 'none', note: getComputedStyle(r.querySelector('.dest-lan-note')).display !== 'none', server: r.querySelector('[data-f=server]').value }; });
    ok('LiveLan row hides key and shows its note', row.lan && row.net && row.keyHidden && row.note && row.server === 'WebMix Program', JSON.stringify(row));
  }
  await p.keyboard.press('Escape'); await p.waitForTimeout(300);
  const url = await p.evaluate(() => { const s = window.webmix.settings; s.gateway = 'ws://127.0.0.1:8089/?token=abc';
    s.destinations.splice(0, s.destinations.length, { id: 'lan7test', platform: 'lan', server: 'Main <Hall>', key: '', passphrase: '', latency: 500, enabled: true, orient: 'h' });
    return window.webmix.destUrl ? window.webmix.destUrl(s.destinations[0]) : ''; });
  if (url) ok('destination URL is lan://<key>?name=', url === 'lan://lan7test?name=Main%20%3CHall%3E', url);

  await p.click('#btn-stream'); await p.click('.dest-start-all'); await p.click('.pf-desk [data-cd="0"]'); await p.click('.pf-desk [data-pf=go]');
  let st = null;
  for (let i = 0; i < 60; i++) {
    await p.waitForTimeout(500);
    st = await p.evaluate(() => { const d = window.webmix.streamer.dests.get('lan7test'); return d && { state: d.state, message: d.message }; });
    if (st && (st.state === 'live' || st.state === 'error')) break;
  }
  if (!RUST) {
    ok('server gateway says LiveLan is desktop-only', st && st.state === 'error' && /เดสก์ท็อป/.test(st.message), JSON.stringify(st));
  } else {
    ok('LiveLan destination goes live', st && st.state === 'live', JSON.stringify(st));
    const link = (/https?:\/\/\S+/.exec(st?.message || '') || [])[0] || '';
    ok('status gives viewer link /v/<key>/', /^http:\/\/[\d.]+:\d+\/v\/lan7test\/$/.test(link), link);
    // หน้าต่างไลฟ์: ปุ่ม "ลิงก์ดู" → ลิงก์ + QR
    await p.waitForTimeout(1200);
    const btn = await p.$('[data-lan-show="lan7test"]');
    ok('live dialog has viewer-link button', !!btn);
    if (btn) {
      await btn.click(); await p.waitForTimeout(400);
      const v = await p.evaluate(() => document.querySelector('.lan-link')?.value || '');
      ok('link dialog shows the same link', v === link, v);
      await p.click('.modal:last-of-type .modal-foot .btn-primary').catch(() => p.keyboard.press('Escape'));
      await p.waitForTimeout(300);
    }
    // ใช้ 127.0.0.1 แทน IP ในวง LAN (ฟังทุกการ์ด)
    const base = link.replace(/^http:\/\/[^/]+/, m => 'http://127.0.0.1:' + m.split(':').pop());
    const page = await get(base);
    ok('viewer page served', page.status === 200 && /text\/html/.test(page.type) && /hls\.js/.test(page.body) && /Main &lt;Hall&gt;/.test(page.body), `${page.status} ${page.type}`);
    const js = await get(base + 'hls.js');
    ok('bundled hls.js served', js.status === 200 && js.body.length > 100000 && /javascript/.test(js.type), `${js.status} ${js.body.length}`);
    let m3u8 = { status: 0, body: Buffer.alloc(0) };
    for (let i = 0; i < 20; i++) { m3u8 = await get(base + 'index.m3u8'); if (m3u8.status === 200 && /\.ts/.test(m3u8.body)) break; await p.waitForTimeout(500); }
    const segs = String(m3u8.body).split('\n').filter(l => /\.ts$/.test(l.trim()));
    ok('playlist lists segments', m3u8.status === 200 && /#EXTM3U/.test(m3u8.body) && segs.length > 0 && !/#EXT-X-ENDLIST/.test(m3u8.body), `${m3u8.status} segs=${segs.length}`);
    if (segs.length) {
      const seg = await get(base + segs[segs.length - 1].trim());
      fs.writeFileSync(`${S}/lan.ts`, seg.body);
      const info = (spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', `${S}/lan.ts`], { encoding: 'utf8' }).stdout || '').trim().split('\n').filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).sort().join(',');
      ok('segment is H.264 + AAC', seg.status === 200 && info === 'aac,h264', `${seg.status} ${info}`);
    }
    const bad = await get(base.replace('lan7test', 'zzzzzzzz') + 'index.m3u8');
    ok('other keys get nothing', bad.status === 404, String(bad.status));
    const trav = await get(base + '..%2f..%2fetc%2fpasswd');
    ok('path traversal refused', trav.status === 404, String(trav.status));
    // หน้าดูในเบราว์เซอร์อีกเครื่อง: โหลด hls.js และเริ่มเชื่อมต่อ ไม่มีข้อผิดพลาด
    const vp = await ctx.newPage(); const verrs = []; vp.on('pageerror', e => verrs.push(e.message));
    await vp.goto(base);
    let vs = {};
    for (let i = 0; i < 20; i++) { await vp.waitForTimeout(500); vs = await vp.evaluate(() => { const v = document.getElementById('v'); return { hls: typeof window.Hls, st: document.getElementById('st').textContent, t: v.currentTime, w: v.videoWidth }; }); if (vs.st === 'LIVE' && vs.t > 0.5) break; }
    ok('viewer page plays the stream', vs.hls === 'function' && vs.st === 'LIVE' && vs.t > 0.5 && vs.w > 0 && verrs.length === 0, JSON.stringify(vs) + JSON.stringify(verrs));
    // ไลฟ์ต่อเนื่อง: ไฟล์เก่าถูกลบ เพลย์ลิสต์เลื่อนไป และยังไม่ error
    const seq = b => +((/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(String(b)) || [])[1] || 0);
    const s0 = seq((await get(base + 'index.m3u8')).body);
    await p.waitForTimeout(16000);
    const later = await get(base + 'index.m3u8');
    const st2 = await p.evaluate(() => window.webmix.streamer.dests.get('lan7test')?.state);
    ok('long run keeps going (playlist rolls, still live)', later.status === 200 && seq(later.body) > s0 && st2 === 'live', `seq ${s0}→${seq(later.body)} ${st2}`);
    // หยุดแล้วเริ่มใหม่ทันที (รอบเก่าปิดช้า) → รอบใหม่ยังส่งภาพได้
    await p.evaluate(() => { const b = document.querySelector('[data-dest-toggle="lan7test"]'); b && b.click(); });
    await p.waitForTimeout(150);
    await p.evaluate(() => { const b = document.querySelector('[data-dest-toggle="lan7test"][data-on="1"]'); b && b.click(); });
    let again = null;
    for (let i = 0; i < 30; i++) { await p.waitForTimeout(500); const r = await get(base + 'index.m3u8'); const s = await p.evaluate(() => window.webmix.streamer.dests.get('lan7test')?.state); if (r.status === 200 && s === 'live') { again = s; break; } }
    await p.waitForTimeout(5000);
    const st3 = await p.evaluate(() => { const d = window.webmix.streamer.dests.get('lan7test'); return d && d.state + ' ' + d.message; });
    ok('restart right away still serves', again === 'live' && /^live/.test(st3) && (await get(base + 'index.m3u8')).status === 200, st3);
    // หยุด → ลิงก์เดิมไม่ส่งภาพแล้ว · หน้าดูขึ้น "รอสัญญาณ"
    await p.click('.dest-stop-all'); await p.click('.modal-foot .btn-danger >> nth=-1'); await p.waitForTimeout(3500);
    const after = await get(base + 'index.m3u8');
    ok('stopping removes the stream', after.status === 404, String(after.status));
    await vp.close();
  }
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
