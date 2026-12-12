// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js (ไม่อยู่ในชุดปกติ: npm test -- longrun · LONGRUN_MIN=นาที ค่าเริ่มต้น 10)
// ไลฟ์ยาว: สตรีมผ่าน Gateway ไปปลายทาง RTMP ต่อเนื่อง สลับภาพทุก 10 วินาที เปิด/ปิด Overlay พร้อมคลิปที่มีเสียง
// เก็บค่าทุก 30 วินาที: หน่วยความจำ (หลังเก็บขยะ) · จำนวน DOM · fps ของภาพ · สถานะไลฟ์ — แล้วตรวจว่าไม่รั่ว ไม่ช้าลง ไม่หลุด
// ไฟล์ที่ปลายทางได้: ยาวเท่าเวลาจริง และเสียงกับภาพไม่เหลื่อมกัน
// ก่อนไลฟ์: เพิ่ม/ลบแหล่งภาพซ้ำ (คลิปวิดีโอ รูป Title CG Playlist) LONGRUN_CHURN รอบ (ค่าเริ่มต้น 30) ระหว่าง Program วาดภาพ
// แล้วตรวจว่าจำนวน Input / canvas กราฟิก / texture บน GPU / blob URL / DOM / หน่วยความจำ JS ไม่โตตามจำนวนรอบ
// LONGRUN_CHURN=0 ข้ามส่วนนี้ · LONGRUN_CHURN_ONLY=1 ทำแค่ส่วนนี้ (ไม่ไลฟ์ — รันในเครื่องได้เร็ว)
const { chromium } = require('playwright');
const { spawn, spawnSync } = require('child_process');
const S = process.env.WORK;
const MIN = Math.max(2, +process.env.LONGRUN_MIN || 10);
const CHURN = Math.max(0, Math.round(process.env.LONGRUN_CHURN === undefined ? 30 : +process.env.LONGRUN_CHURN || 0));
const CHURN_ONLY = process.env.LONGRUN_CHURN_ONLY === '1';
const fs = require('fs');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
// ---- เพิ่ม/ลบแหล่งภาพซ้ำ: ลบผ่านปุ่มลบบนการ์ด + ยืนยัน (ทางเดียวกับผู้ใช้ รวมช่วง "เลิกทำ" 10 วินาที)
async function churn(p, cdp, clip) {
  const t0 = Date.now();
  // วาดด้วย GPU (ถ้าได้) ให้มี texture / canvas กราฟิกต่อแหล่งภาพจริง — จบแล้วคืนค่าเดิม
  const prevRenderer = await p.evaluate(() => { const w = window.webmix, prev = w.settings.renderer; w.setRenderer('gpu'); return prev; });
  const gpuOn = await p.evaluate(() => window.webmix.renderer.active === 'gpu');
  let peak = null;
  await p.evaluate(([v, i]) => { window.__clipBytes = Uint8Array.from(atob(v), c => c.charCodeAt(0)); window.__pngBytes = Uint8Array.from(atob(i), c => c.charCodeAt(0)); },
    [fs.readFileSync(S + '/clip.webm').toString('base64'), fs.readFileSync(S + '/logo.png').toString('base64')]);
  const snap = async () => {
    // หมดช่วงเลิกทำ (10 วินาที + ลบข้อมูลถาวร) ก่อน — ระหว่างนั้นแอปตั้งใจถือแหล่งที่ลบไว้
    await sleep(12500);
    await cdp.send('HeapProfiler.collectGarbage'); await sleep(300); await cdp.send('HeapProfiler.collectGarbage');
    const heap = (await cdp.send('Runtime.getHeapUsage')).usedSize / 1048576;
    return { heap, ...(await p.evaluate(() => ({ ...window.webmix.leakStats(), blobs: window.__blobUrls.size, dom: document.getElementsByTagName('*').length, media: document.getElementsByTagName('video').length }))) };
  };
  const cycle = async n => {
    const ids = await p.evaluate(async n => {
      const w = window.webmix, before = new Set(w.inputs.map(i => i.id));
      w.addVideoFiles([new File([window.__clipBytes], `churn${n}.webm`, { type: 'video/webm' })]);
      w.addImageFiles([new File([window.__pngBytes], `churn${n}.png`, { type: 'image/png' })]);
      w.addInput({ type: 'title', name: `CHURN TITLE ${n}`, title: { headline: 'ชื่อ ' + n, subtitle: 'ตำแหน่ง', color: '#ef4444', style: 'lower' } });
      w.addInput({ type: 'cg', name: `CHURN CG ${n}`, status: 'live', cg: { channel: 'churn' + n + Math.random().toString(36).slice(2, 10), design: window.WebMixCG.defaults() } });
      const pl = w.playlist.create({ name: `CHURN PL ${n}` });
      await w.playlist.addFiles(pl, [0, 1].map(k => new File([window.__clipBytes], `pl${n}-${k}.webm`, { type: 'video/webm' })));
      return w.inputs.filter(i => !before.has(i.id)).map(i => ({ id: i.id, type: i.type }));
    }, n);
    // ให้ทุกแหล่งถูกวาดจริง: คลิปขึ้น Program, Title/CG ซ้อนบน Overlay, รูปและ Playlist ผ่าน Preview แล้วตัดขึ้น Program
    const by = t => (ids.find(x => x.type === t) || {}).id;
    await p.waitForFunction(id => { const i = window.webmix.inputs.find(x => x.id === id); return i && i.el && i.el.readyState >= 2; }, by('media'), { timeout: 10000 }).catch(() => {});
    await p.evaluate(([m, t, c]) => { const w = window.webmix; w.setPreview(m); w.cut(); w.ovl[0].inputId = t; w.setChannel(0, true); w.ovl[1].inputId = c; w.setChannel(1, true); }, [by('media'), by('title'), by('cg')]);
    await sleep(500);
    for (const id of [by('image'), by('playlist')]) { await p.evaluate(id => { window.webmix.setPreview(id); window.webmix.cut(); }, id); await sleep(300); }
    peak = await p.evaluate(() => ({ ...window.webmix.leakStats(), blobs: window.__blobUrls.size }));
    await p.evaluate(id => { const w = window.webmix; w.setPreview(id); w.cut(); w.setChannel(0, false); w.setChannel(1, false); }, clip);
    await sleep(200);
    for (const { id } of ids) {
      const found = await p.evaluate(id => { const b = document.querySelector(`#inputs-grid .card[data-id="${id}"] [data-card=remove]`); if (b) b.click(); return !!b; }, id);
      if (!found) throw new Error('remove button not found for ' + id);
      await p.click('.modal-foot .btn-danger');
      await p.waitForFunction(id => !window.webmix.inputs.some(i => i.id === id), id, { timeout: 5000 });
    }
    return ids.length;
  };
  const inputs0 = await p.evaluate(() => window.webmix.inputs.length);
  const warmN = Math.min(3, CHURN);
  let added = 0, bad = 0;
  for (let n = 0; n < warmN; n++) { added += await cycle(n); if (await p.evaluate(() => window.webmix.inputs.length) !== inputs0) bad++; }
  const warm = await snap();
  const mid = [];
  for (let n = warmN; n < CHURN; n++) {
    added += await cycle(n);
    if (await p.evaluate(() => window.webmix.inputs.length) !== inputs0) bad++;
    if ((n + 1) % 10 === 0 && n + 1 < CHURN) { await cdp.send('HeapProfiler.collectGarbage'); mid.push(`${n + 1}: ${((await cdp.send('Runtime.getHeapUsage')).usedSize / 1048576).toFixed(1)}MB`); }
  }
  const end = await snap();
  await p.evaluate(v => window.webmix.setRenderer(v), prevRenderer);
  const cycles = CHURN - warmN;
  results.push(`INFO  churn ${CHURN} cycles (${added} sources added + removed) in ${((Date.now() - t0) / 1000).toFixed(0)} s · heap at ${mid.join(' ') || '-'}`);
  results.push(`INFO  churn warm ${JSON.stringify(warm, (k, v) => typeof v === 'number' ? +v.toFixed(2) : v)}`);
  results.push(`INFO  churn end  ${JSON.stringify(end, (k, v) => typeof v === 'number' ? +v.toFixed(2) : v)}`);
  results.push(`INFO  churn peak (sources on air, before removal) ${JSON.stringify(peak)} · renderer ${gpuOn ? 'gpu' : 'cpu'}`);
  // ตัวนับต้องเห็นของต่อแหล่งภาพจริงระหว่างรอบ ไม่อย่างนั้นการตรวจว่า "ไม่โต" ไม่มีความหมาย
  ok('churn: per-source caches are visible while sources are on air', peak && peak.inputs > warm.inputs && peak.blobs > warm.blobs && peak.thumbs > warm.thumbs && (!gpuOn || (peak.textures > warm.textures && peak.genCanvases > warm.genCanvases)), JSON.stringify(peak));
  ok('churn: every added source is removed again (input count back each cycle)', bad === 0 && end.inputs === inputs0, `${inputs0} → ${end.inputs} · ${bad} bad cycles`);
  if (!cycles) return;
  // แคชต่อแหล่งภาพ: หลังลบต้องคืนหมด — ยอมให้ต่างได้ไม่เกิน 2 (ของชั่วคราวที่ไม่เกี่ยวกับรอบ)
  for (const k of ['genCanvases', 'jsonStamps', 'thumbs', 'textures', 'vsBg', 'blobs', 'media']) {
    if (typeof end[k] !== 'number' || typeof warm[k] !== 'number') { ok(`churn: ${k} tracked`, false, 'missing'); continue; }
    ok(`churn: ${k} does not grow over ${cycles} cycles`, end[k] - warm[k] <= 2, `${warm[k]} → ${end[k]}`);
  }
  ok(`churn: DOM node count stays flat over ${cycles} cycles`, end.dom - warm.dom < 150, `${warm.dom} → ${end.dom}`);
  // JS heap หลังเก็บขยะ: ไม่เกิน max(8 MB, 20%) — รั่วทั้งแหล่ง (canvas / element / closure) ×${cycles} รอบ จะเกินนี้
  const grow = end.heap - warm.heap;
  ok(`churn: JS heap does not grow over ${cycles} cycles`, grow < Math.max(8, warm.heap * 0.2), `${warm.heap.toFixed(1)} → ${end.heap.toFixed(1)} MB (${(grow * 1024 / cycles).toFixed(0)} KB/cycle)`);
}

(async () => {
  const file = `${S}/longrun.flv`;
  const recv = spawn('ffmpeg', ['-loglevel', 'error', '-listen', '1', '-i', 'rtmp://127.0.0.1:19350/live/long', '-c', 'copy', '-y', file], { stdio: 'ignore' });
  const recvDone = new Promise(r => recv.on('exit', r));
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--enable-precise-memory-info'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  // blob URL ที่ยังไม่คืน (เฉพาะในหน้า — ใน Worker ไม่นับ)
  await ctx.addInitScript(() => {
    const live = new Set(), mk = URL.createObjectURL, rv = URL.revokeObjectURL;
    URL.createObjectURL = function (o) { const u = mk.call(URL, o); live.add(u); return u; };
    URL.revokeObjectURL = function (u) { live.delete(u); return rv.call(URL, u); };
    window.__blobUrls = live;
  });
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  const cdp = await ctx.newCDPSession(p);
  await p.goto('http://localhost:8765/index.html');
  await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); localStorage.setItem('webmix:settings', JSON.stringify({ gateway: 'ws://127.0.0.1:8089/?token=abc', rememberKey: true,
    destinations: [{ id: 'a', platform: 'custom', server: 'rtmp://127.0.0.1:19350/live', key: 'long', enabled: true }] })); });
  await p.reload(); await p.waitForTimeout(1500);
  // คลิปวิดีโอที่มีเสียง (วนซ้ำ) — ให้มีทั้งภาพและเสียงตลอดรายการ
  const fc = p.waitForEvent('filechooser'); await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("ไฟล์วิดีโอ")'); await (await fc).setFiles(S + '/loud.webm');
  await p.waitForTimeout(1000);
  const ids = await p.evaluate(() => window.webmix.inputs.filter(i => ['media', 'bars', 'slate', 'clock'].includes(i.type)).map(i => i.id));
  const clip = await p.evaluate(() => window.webmix.inputs.find(i => i.type === 'media').id);
  await p.evaluate(id => { window.webmix.setPreview(id); window.webmix.cut(); }, clip);

  if (CHURN) await churn(p, cdp, clip);
  if (CHURN_ONLY) {
    ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
    console.log(results.join('\n')); await b.close(); try { recv.kill('SIGKILL'); } catch (e) {}
    return;
  }

  await p.click('[data-action=stream]'); await p.click('.dest-start-all'); await p.click('.pf-desk [data-cd="0"]'); await p.click('.pf-desk [data-pf=go]'); await p.keyboard.press('Escape');
  const btn = async () => (await p.textContent('#btn-stream')).trim();
  const live0 = await (async () => { for (let i = 0; i < 40; i++) { if ((await btn()).includes('ON AIR 1/1')) return true; await sleep(500); } return false; })();
  ok('goes live through the gateway', live0, await btn());
  const t0 = Date.now();

  const samples = [];
  const sample = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const heap = (await cdp.send('Runtime.getHeapUsage')).usedSize;
    const pg = await p.evaluate(() => ({ ...window.webmix.perf(), js: (performance.memory?.usedJSHeapSize || 0) / 1048576, dom: document.getElementsByTagName('*').length, reconnects: window.webmix.liveStats.session?.reconnects || 0, kbps: window.webmix.streamer?.kbps || 0 }));
    samples.push({ min: (Date.now() - t0) / 60000, heap: heap / 1048576, btn: await btn(), ...pg });
  };
  // ระหว่างไลฟ์: สลับภาพทุก 10 วินาที (ตัดสลับกับ AUTO) · เปิด/ปิด Overlay 1 ทุก 20 วินาที
  let k = 0, nextSample = 0;
  while (Date.now() - t0 < MIN * 60000) {
    const el = Date.now() - t0;
    if (el >= nextSample) { await sample(); nextSample += 30000; }
    k++;
    await p.evaluate(([id, auto]) => { const w = window.webmix; w.setPreview(id); auto ? w.autoTransition() : w.cut(); }, [ids[k % ids.length], k % 2 === 0]);
    if (k % 2 === 0) await p.evaluate(id => window.webmix.toggleInputOverlay(id, 0), ids.find(i => i !== clip) || clip);
    await sleep(10000);
  }
  await sample();
  const elapsed = (Date.now() - t0) / 1000;
  results.push(`INFO  ${samples.map(s => `${s.min.toFixed(1)}m heap ${s.heap.toFixed(1)}MB js ${s.js.toFixed(1)}MB dom ${s.dom} fps ${s.fps.toFixed(1)} ${s.kbps}kbps ${s.btn}`).join('\n        ')}`);

  // หน่วยความจำ: เทียบหลังอุ่นเครื่อง (ตัวอย่างที่ 2) กับตอนจบ — โตได้ไม่เกิน 30 MB หรือ 30%
  const warm = samples[Math.min(2, samples.length - 1)], last = samples[samples.length - 1];
  const grow = last.heap - warm.heap, growJs = last.js - warm.js;
  ok(`JS memory does not keep growing over ${MIN} min`, grow < Math.max(30, warm.heap * 0.3) && growJs < Math.max(30, warm.js * 0.3), `isolate ${warm.heap.toFixed(1)} → ${last.heap.toFixed(1)} MB · page ${warm.js.toFixed(1)} → ${last.js.toFixed(1)} MB`);
  ok('DOM node count stays flat', last.dom - warm.dom < 400, `${warm.dom} → ${last.dom}`);
  const f0 = median(samples.slice(1, 4).map(s => s.fps)), fEnd = median(samples.slice(-3).map(s => s.fps));
  ok('render frame rate does not drop over time', fEnd >= f0 * 0.8, `${f0.toFixed(1)} → ${fEnd.toFixed(1)} fps`);
  ok('stayed ON AIR the whole time, no reconnects', samples.every(s => s.btn.includes('ON AIR 1/1')) && last.reconnects === 0, `${samples.filter(s => !s.btn.includes('ON AIR 1/1')).length} samples off-air · reconnects ${last.reconnects}`);

  await b.close();
  await Promise.race([recvDone, sleep(15000)]); try { recv.kill('SIGINT'); } catch (e) {}
  await Promise.race([recvDone, sleep(5000)]);
  // ความยาวของภาพ / เสียงที่ปลายทางได้ และเสียงเหลื่อมกับภาพไหม (เทียบเวลาของแพ็กเก็ตสุดท้าย)
  const last_pts = sel => { const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', sel, '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8', maxBuffer: 1 << 28 }); const t = (r.stdout || '').split('\n').map(Number).filter(Number.isFinite); return t.length ? { first: Math.min(...t.slice(0, 50)), last: Math.max(...t.slice(-200)), n: t.length } : null; };
  const v = last_pts('v'), a = last_pts('a');
  ok('destination received video for the whole show', v && v.last - v.first >= elapsed * 0.95, v ? `${(v.last - v.first).toFixed(1)} s of ${elapsed.toFixed(1)} s · ${(v.n / (v.last - v.first)).toFixed(1)} fps` : 'no video');
  ok('audio stays in sync with video to the end (< 0.3 s)', v && a && Math.abs((a.last - a.first) - (v.last - v.first)) < 0.3 && Math.abs(a.last - v.last) < 0.3, v && a ? `video ${v.first.toFixed(2)}–${v.last.toFixed(2)} · audio ${a.first.toFixed(2)}–${a.last.toFixed(2)}` : 'missing');
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n'));
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
