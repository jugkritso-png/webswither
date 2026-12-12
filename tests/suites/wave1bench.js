// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// วัดค่าฐานระลอก 1: (A) CG ใหญ่ ~2 MB บน Program (B) บันทึกโชว์อัตโนมัติ (C) เปิดโชว์ 15 คลิป (D) Playlist 200 รายการ
// ผลเขียนที่ $WORK/wave1bench.json — ตั้ง WAVE1_BASE=<ไฟล์ผลครั้งก่อน> เพื่อเทียบ
// เกณฑ์กันถดถอย (LIMITS) เฉพาะค่าที่ระลอก 1 แก้ไปแล้วและนิ่งพอ: จำนวนแถว/การ์ดที่สร้าง วิดีโอที่เล่นเองหลังเปิดโชว์
// จำนวนครั้งที่บันทึกอัตโนมัติ และเวลาจนรู้ความยาว Playlist ครบ — ไม่ตัดสินจากเวลาวาด CG (GL ซอฟต์แวร์บน CI ไม่นิ่ง)
// เกณฑ์ ≈ 2 เท่าของค่าปัจจุบัน และยังต่ำกว่าค่าก่อนแก้มาก · PERF_SLACK=1.5 คูณเกณฑ์ที่เป็นเวลา · WAVE1_LIMITS=0 ปิดการตัดสิน
const { chromium } = require('playwright');
const fs = require('fs'); const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
// [ค่า, ค่าฐานตอนนี้, เกณฑ์, ค่าก่อนแก้ (wave1 ก่อนปรับ — ไว้อ้างอิง), เป็นเวลา?]
// ค่าฐานจาก 4 รอบบนเครื่อง 4 cores: msAllDurations 2456–3612 · longTasks 2–8 · ค่าที่เป็นจำนวนเท่าเดิมทุกรอบ
const LIMITS = [
  ['playlist.rowsBuilt', 400, 800, 41400],
  ['playlist.msAllDurations', 3600, 10000, 22679, true],
  ['playlist.longTasks', 8, 30, 134, true],
  ['restore.cardsBuilt', 250, 500, 530],
  ['restore.playingAtLoad', 0, 2, 8],
  ['restore.playingAfter3s', 0, 2, 3],
  ['autosave.serializePer10s', 2, 4, 7]
];
const SLACK = Math.max(1, +process.env.PERF_SLACK || 1);
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 200)); } return false; };
const INIT = () => {
  window.__cards = 0; window.__rows = 0; window.__long = [];
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__long.push(e.duration); }).observe({ type: 'longtask', buffered: true }); } catch (e) {}
  new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) { if (n.classList.contains('card')) window.__cards++; if (n.classList.contains('pl-row')) window.__rows++; else window.__rows += n.querySelectorAll ? n.querySelectorAll('.pl-row').length : 0; } })
    .observe(document, { childList: true, subtree: true });
};
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1600, height: 1000 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  await ctx.addInitScript(INIT);
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(1000);
  const out = {};
  await p.evaluate(() => window.webmix.setRenderer('gpu'));

  // (A) CG ที่มีรูปฝัง ~2 MB อยู่บน Program
  await p.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 900; c.height = 700; const g = c.getContext('2d'), d = g.createImageData(900, 700);
    let s = 7; for (let i = 0; i < d.data.length; i++) { s = s * 16807 % 2147483647; d.data[i] = i % 4 === 3 ? 255 : s & 255; }
    g.putImageData(d, 0, 0);
    const src = c.toDataURL('image/jpeg', 0.98);
    const w = window.webmix;
    const design = window.WebMixCG.sanitize({ schemaVersion: 2, scenes: [{ id: 's1', name: 'S', elements: [
      { type: 'image', transform: { x: 100, y: 100, width: 600, height: 400 }, content: { src } },
      { type: 'text', transform: { x: 100, y: 700, width: 900, height: 120 }, content: { value: 'Lower third' } }] }], activeSceneId: 's1' });
    window.__cgBytes = src.length;
    const before = w.inputs.length;
    w.addInput ? w.addInput({ type: 'cg', name: 'CG big', status: 'live', cg: { channel: 'benchcgchannel01', design } }) : null;
    const inp = w.inputs[w.inputs.length - 1];
    if (w.inputs.length === before || inp.type !== 'cg') throw new Error('no cg input');
    w.setPreview(inp.id); w.cut();
  }).catch(e => errs.push('cg setup: ' + e.message));
  await p.waitForTimeout(2500);
  out.cgBytes = await p.evaluate(() => window.__cgBytes);
  await p.evaluate(() => { window.webmix.pstat.reset(); window.__long = []; });
  const samples = [];
  for (let i = 0; i < 6; i++) { await p.waitForTimeout(1000); samples.push(await p.evaluate(() => window.webmix.perf())); }
  const avg = k => samples.reduce((a, s) => a + (s[k] || 0), 0) / samples.length;
  out.cg = { pgmMs: avg('pgm'), totalMs: avg('total'), maxMs: Math.max(...samples.map(s => s.max || 0)), fps: avg('fps'), longTasks: await p.evaluate(() => window.__long.filter(d => d > 50).length) };

  // (B) บันทึกโชว์อัตโนมัติ: เวลาต่อรอบ (ไม่มีอะไรเปลี่ยน) และจำนวนครั้งที่รันใน 10 วินาที
  out.autosave = await p.evaluate(async () => {
    const sh = window.webmix.show; if (!sh) return null;
    const t0 = performance.now(); for (let i = 0; i < 5; i++) sh.autosave(); const per = (performance.now() - t0) / 5;
    let n = 0; const orig = sh.serialize; sh.serialize = function () { n++; return orig.apply(this, arguments); };
    await new Promise(r => setTimeout(r, 10000)); sh.serialize = orig;
    return { msPerRun: per, serializePer10s: n };
  });

  // (C) เปิดโชว์ที่มี 15 คลิป: วิดีโอที่เล่นอยู่ และจำนวนการ์ดที่สร้างระหว่างเปิด
  const clip = fs.readFileSync(S + '/clip.webm').toString('base64');
  await p.evaluate(b64 => { const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); window.webmix.addVideoFiles(Array.from({ length: 15 }, (_, i) => new File([bin], `C${i + 1}.webm`, { type: 'video/webm' }))); }, clip);
  await until(() => p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'media' && i.el.readyState >= 2).length >= 15));
  await p.waitForTimeout(2500);
  await p.evaluate(() => window.webmix.show.autosave(true));
  await p.reload();
  await until(() => p.evaluate(() => window.webmix && window.webmix.inputs.filter(i => i.type === 'media' && i.el.readyState >= 2).length >= 15), 20000);
  const playing = async () => p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'media' && !i.el.paused).length);
  out.restore = { playingAtLoad: await playing(), cardsBuilt: await p.evaluate(() => window.__cards) };
  await p.waitForTimeout(3000);
  out.restore.playingAfter3s = await playing();

  // (D) Playlist 200 รายการ: เวลาจนรู้ความยาวครบ และจำนวนแถวที่สร้างในหน้าจัดการ
  out.playlist = await p.evaluate(async b64 => {
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)), w = window.webmix;
    const pl = w.playlist.create({ name: 'PL200' });
    await w.playlist.addFiles(pl, Array.from({ length: 200 }, (_, i) => new File([bin], `p${i}.webm`, { type: 'video/webm' })));
    pl.list.items.forEach(it => { it.dur = 0; });
    window.__rows = 0; window.__long = [];
    const t0 = performance.now();
    w.playlist.edit(pl);
    await new Promise(r => { const tick = () => (pl.list.items.every(it => it.dur > 0) || performance.now() - t0 > 60000) ? r() : setTimeout(tick, 100); tick(); });
    const ms = performance.now() - t0;
    document.querySelector('.modal')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return { msAllDurations: ms, rowsBuilt: window.__rows, longTasks: window.__long.filter(d => d > 50).length };
  }, clip);
  for (const k of Object.keys(out)) if (out[k] && typeof out[k] === 'object') for (const f of Object.keys(out[k])) if (typeof out[k][f] === 'number') out[k][f] = Math.round(out[k][f] * 100) / 100;
  fs.writeFileSync(S + '/wave1bench.json', JSON.stringify(out, null, 2));
  let base = null; try { if (process.env.WAVE1_BASE) base = JSON.parse(fs.readFileSync(process.env.WAVE1_BASE, 'utf8')); } catch (e) {}
  for (const k of ['cg', 'autosave', 'restore', 'playlist']) ok(`${k} measured`, !!out[k], JSON.stringify(out[k]) + (base && base[k] ? '  | base ' + JSON.stringify(base[k]) : ''));
  if (process.env.WAVE1_LIMITS !== '0') {
    for (const [key, baseNow, lim, before, isTime] of LIMITS) {
      const [g, f] = key.split('.'), v = out[g] && out[g][f];
      const limit = isTime ? lim * SLACK : lim;
      ok(`${key} within limit`, typeof v === 'number' && v <= limit, `${v} (baseline ${baseNow} · limit ${limit} · before wave 1 ${before})`);
    }
  }
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
