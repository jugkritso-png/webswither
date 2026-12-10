// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// Playlist ไร้รอยต่อ: เปลี่ยนคลิปแล้ว Program ต้องไม่ขึ้น NO SIGNAL / จอดำคั่นแม้แต่เฟรมเดียว (CPU และ GPU)
// · เลือกรายการเองก็ไม่กระพริบ · คลิปเดียววนซ้ำก็ต่อเนื่อง · เสียงอยู่ช่องมิกเซอร์เดียว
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

  const clip = fs.readFileSync(S + '/clip.webm').toString('base64');
  await p.evaluate(async b64 => {
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)), w = window.webmix;
    const pl = w.playlist.create({ name: 'PL' });
    await w.playlist.addFiles(pl, ['a', 'b', 'c'].map(n => new File([bin], `${n}.webm`, { type: 'video/webm' })));
    window.__pl = pl;
  }, clip);
  ok('playlist starts playing', await until(() => p.evaluate(() => window.__pl.status === 'live' && !window.__pl.el.paused)));
  ok('one mixer channel for the playlist', await p.evaluate(() => window.webmix.audio.channels.filter(c => c.inputId === window.__pl.id).length === 1));
  await p.evaluate(() => { const w = window.webmix; w.setPreview(window.__pl.id); w.cut(); });

  // ทุกเฟรมที่วาด: Program ต้องมีภาพวิดีโอจริง (สถานะ live + ตัวที่เล่นอยู่มีเฟรม)
  const watch = ms => p.evaluate(ms => new Promise(res => {
    const pl = window.__pl, start = performance.now(), bad = [], idx = new Set();
    const tick = () => {
      const v = pl.el;
      if (!(pl.status === 'live' && v && v.readyState >= 2 && v.videoWidth)) bad.push({ t: Math.round(performance.now() - start), st: pl.status, rs: v && v.readyState, i: pl.list.index });
      idx.add(pl.list.index);
      if (performance.now() - start < ms) requestAnimationFrame(tick); else res({ bad, idx: [...idx] });
    };
    requestAnimationFrame(tick);
  }), ms);
  const w1 = await watch(9500);
  ok('auto-advances through the clips', w1.idx.length >= 3, JSON.stringify(w1.idx));
  ok('no NO SIGNAL frame between clips', w1.bad.length === 0, JSON.stringify(w1.bad.slice(0, 5)));
  ok('next clip is prepared in the standby player', await p.evaluate(() => { const pl = window.__pl; return !!pl.pre && pl.pre.el !== pl.el && pl.pre.el.readyState >= 2; }));

  // เลือกรายการเอง (ยังไม่ได้เตรียม) — ภาพเดิมค้างไว้จนตัวใหม่พร้อม
  const manual = p.evaluate(() => new Promise(res => {
    const pl = window.__pl, bad = []; let n = 0;
    const target = (pl.list.index + 2) % 3;
    window.webmix.playlist.go(pl, target, true);
    const tick = () => { const v = pl.el; if (!(pl.status === 'live' && v.readyState >= 2 && v.videoWidth)) bad.push(v.readyState); if (++n < 60) requestAnimationFrame(tick); else res({ bad, at: pl.list.index, target }); };
    requestAnimationFrame(tick);
  }));
  const m = await manual;
  ok('jumping to another item does not flash NO SIGNAL', m.bad.length === 0 && m.at === m.target, JSON.stringify(m));

  // คลิปเดียว วนซ้ำ
  await p.evaluate(() => { const pl = window.__pl; while (pl.list.items.length > 1) window.webmix.playlist.remove(pl, pl.list.items.length - 1); pl.list.loop = true; });
  await p.waitForTimeout(500);
  const w2 = await watch(6000);
  ok('single clip loops seamlessly', w2.bad.length === 0, JSON.stringify(w2.bad.slice(0, 5)));

  // GPU renderer
  const gpuOn = await p.evaluate(() => { window.webmix.setRenderer('gpu'); return window.webmix.renderer.active === 'gpu'; });
  if (gpuOn) {
    await p.evaluate(async b64 => { const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); await window.webmix.playlist.addFiles(window.__pl, [new File([bin], 'd.webm', { type: 'video/webm' })]); }, clip);
    const w3 = await watch(9000);
    ok('GPU renderer: no NO SIGNAL between clips', w3.bad.length === 0 && w3.idx.length >= 2, JSON.stringify(w3));
  }
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
