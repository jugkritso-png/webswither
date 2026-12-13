// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ทดสอบประสิทธิภาพเครื่องนี้ (ตั้งค่า → ระบบและอัปเดต · assets/js/benchmark.js) แบบย่อเวลา (BENCH_MEASURE_SEC, ค่าเริ่ม 1 วินาทีต่อสถานการณ์)
// ตรวจ: ปุ่มในตั้งค่าโหลดโมดูลเมื่อกด · รูปแบบผล JSON · โชว์กลับเหมือนเดิมทุกอย่าง (แหล่งภาพ / Program / Preview / ตัววาด / Overlay / เอาต์พุตภายนอก)
// · ไม่ยอมทดสอบระหว่างไลฟ์ / บันทึก · เริ่มบันทึกกลางคัน / กดหยุด → หยุดและคืนโชว์ · เว็บข้าม NDI · แอปเดสก์ท็อป (จำลอง) ส่ง NDI 2 ช่องจริง
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 150)); } return false; };
const SHORT = { warmSec: 0.4, measureSec: Math.max(1, +process.env.BENCH_MEASURE_SEC || 1), autoStart: true };

const MOCK = () => {
  window.__out = { started: {}, frames: 0, saved: [] };
  const cmds = {
    desktop_info: () => ({ version: '9.9.9', os: 'linux', arch: 'x86_64', gateway: { url: 'ws://localhost:8089/?token=abc', srt: true }, gatewayError: null,
      ffmpeg: { path: '/usr/bin/ffmpeg', version: 'ffmpeg 6.1' }, recDir: '/tmp', tempDir: '/tmp', selftest: false, encoder: 'h264_nvenc' }),
    monitors: () => [], window_state: () => null, window_fullscreen: () => true, sys_usage: () => null, set_live: () => null,
    out_start: a => { window.__out.started[a.id] = a; return null; }, out_stop: a => { delete window.__out.started[a.id]; return null; }, out_status: () => ({}),
    out_frame: () => { window.__out.frames++; return true; }, out_audio: () => null,
    save_as: (body, h) => { window.__out.saved.push(decodeURIComponent(h['x-name'] || '')); return { path: '/tmp/x.json', dir: '/tmp' }; }
  };
  window.__TAURI__ = { core: { invoke: async (cmd, args, opts) => { if (!cmds[cmd]) throw new Error('unknown command ' + cmd); return cmds[cmd](args, (opts && opts.headers) || {}); } } };
};

// สถานะโชว์ที่ต้องกลับมาเหมือนเดิมทุกค่า
const SNAP = () => {
  const w = window.webmix;
  return JSON.stringify({
    ids: w.inputs.map(i => i.id), pgm: w.state.programId, pvw: w.state.previewId,
    renderer: w.settings.renderer === undefined ? '<unset>' : w.settings.renderer, hasRenderer: 'renderer' in w.settings, active: w.renderer.active,
    ovl: w.ovl.map(c => ({ ...c })), title: w.overlays.title.on, pip: w.overlays.pip.on, key: w.overlays.key.on,
    outputs: w.extout ? w.extout.list() : null, showReady: w.show.ready
  });
};

async function setup(p) {
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload();
  await p.waitForFunction(() => !!window.webmix && window.webmix.show.ready, null, { timeout: 15000 });
  await p.waitForTimeout(800);
  // โชว์ของผู้ใช้: Program / Preview, Overlay ช่อง 2 เปิด (ค่าเฉพาะ: effect wipe), ป้ายชื่อเปิด, ตัววาดตั้งเป็น CPU
  return p.evaluate(() => {
    const w = window.webmix, gens = w.inputs.filter(i => ['bars', 'clock', 'black', 'slate'].includes(i.type));
    const clock = w.addInput({ type: 'clock', name: 'MY CLOCK', text: 'X' });
    w.state.programId = gens[0] ? gens[0].id : clock.id; w.state.previewId = clock.id;
    w.ovl[1].inputId = clock.id; w.ovl[1].effect = 'wipe'; w.setChannel(1, true);
    w.overlays.title.on = true;
    w.setRenderer('cpu');
    return w.inputs.length;
  }).then(n => p.waitForTimeout(1200).then(() => n)); // ให้ Overlay จางเข้าเสร็จก่อนจำสถานะ
}

async function runShort(p, label) {
  const before = await p.evaluate(SNAP);
  const n0 = await p.evaluate(() => window.webmix.inputs.length);
  const pending = p.evaluate(o => window.webmix.openBenchmark(o).then(r => (window.__res = r, true)), SHORT);
  // ระหว่างทดสอบ: แหล่งภาพทดสอบ 5 ชิ้นอยู่ใน Program / Overlay จริง และโชว์ไม่ถูกบันทึกอัตโนมัติ
  const mid = await until(() => p.evaluate(n0 => {
    const w = window.webmix, pg = w.inputs.find(i => i.id === w.state.programId);
    return w.inputs.length === n0 + 5 && pg && /^BENCH/.test(pg.name) && w.show.ready === false && !!document.querySelector('.bm-run');
  }, n0), 10000);
  ok(`${label}: temporary sources on Program while running, autosave paused, progress shown`, mid);
  const gfxOn = await until(() => p.evaluate(() => window.webmix.ovl.slice(0, 3).every(c => c.on && /^BENCH GFX/.test((window.webmix.inputs.find(i => i.id === c.inputId) || {}).name || ''))), 20000);
  ok(`${label}: 3 graphics layers go on air in the graphics scenario`, gfxOn);
  await pending;
  const res = await p.evaluate(() => window.__res);
  const after = await p.evaluate(SNAP);
  ok(`${label}: show restored exactly (inputs, Program / Preview, renderer setting, overlays, outputs)`, before === after, before === after ? '' : `\n  before ${before}\n  after  ${after}`);
  return res;
}

function checkShape(res, label, desktop) {
  const e = res && res.env;
  ok(`${label}: result header + environment`, res && res.tool === 'webmix-benchmark' && res.schema === 1 && res.completed === true && !res.aborted && !res.restoreErrors && typeof res.durationSec === 'number' &&
    e && typeof e.userAgent === 'string' && 'renderer' in e.gpu && typeof e.gpu.software === 'boolean' && e.cores > 0 && 'deviceMemoryGB' in e &&
    e.output.width > 0 && e.output.fps > 0 && e.rendererSetting === 'cpu' && 'webCodecsH264' in e.hwEncoder && e.extOutputs.available === desktop &&
    (desktop ? e.version === '9.9.9' && e.hwEncoder.desktopEncoder === 'h264_nvenc' && e.app === 'desktop' : e.app === 'web'), JSON.stringify(e));
  const ids = (res.scenarios || []).map(s => s.id).join(',');
  ok(`${label}: 6 scenarios in fixed order`, ids === 'cpu.plain,cpu.gfx3,cpu.ext2,gpu.plain,gpu.gfx3,gpu.ext2', ids);
  const KEYS = ['fps', 'framesPerSec', 'frames', 'mean', 'p50', 'p95', 'max', 'pgm', 'thumbs', 'out', 'dropped', 'longTasks', 'longMs', 'readbacksPerFrame', 'targetFps'];
  const measured = res.scenarios.filter(s => s.status === 'ok');
  const good = measured.every(s => KEYS.every(k => typeof s.metrics[k] === 'number') && s.metrics.frames > 0 && s.metrics.fps > 0 && s.metrics.p95 >= s.metrics.p50 &&
    ['ok', 'heavy', 'overload'].includes(s.verdict) && s.metrics.rendererActive === s.renderer && 'heapMB' in s.metrics);
  ok(`${label}: CPU scenarios measured with every metric + verdict`, good && ['cpu.plain', 'cpu.gfx3'].every(id => measured.some(s => s.id === id)), JSON.stringify(measured.map(s => [s.id, s.verdict, s.metrics])));
  const skipped = res.scenarios.filter(s => s.status === 'skipped');
  ok(`${label}: skipped scenarios carry a reason`, skipped.every(s => typeof s.reason === 'string' && s.reason && !s.metrics), JSON.stringify(skipped.map(s => [s.id, s.reason])));
  const ext = res.scenarios.find(s => s.id === 'cpu.ext2');
  ok(`${label}: NDI scenario ${desktop ? 'runs in the desktop app' : 'skipped in the browser'}`, desktop ? ext.status === 'ok' && ext.metrics.out > 0 : ext.status === 'skipped', JSON.stringify(ext));
  ok(`${label}: summary`, ['ok', 'heavy', 'overload'].includes(res.summary.verdict) && ['cpu', 'gpu'].includes(res.summary.recommendedRenderer) && typeof res.summary.text === 'string', JSON.stringify(res.summary));
}

(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });

  /* ---------------- เว็บ ---------------- */
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'http://localhost:8765' });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await setup(p);
  ok('benchmark module is not loaded at startup', await p.evaluate(() => !document.querySelector('script[src*="benchmark.js"]') && typeof window.WebMix.openBenchmark === 'function'));

  // ปุ่มในตั้งค่า → ระบบและอัปเดต → หน้าต่างอธิบายก่อนเริ่ม (ยกเลิกได้ โชว์ไม่เปลี่ยน)
  const s0 = await p.evaluate(SNAP);
  await p.click('[data-action="settings"]');
  await p.click('[data-mtab="system"]');
  const btn = p.locator('[data-x-act="bench"]');
  ok('Settings → System has the benchmark entry', (await btn.textContent()).includes('ทดสอบประสิทธิภาพเครื่องนี้'));
  await btn.click();
  const intro = await until(() => p.evaluate(() => [...document.querySelectorAll('.modal')].some(m => /เริ่มทดสอบ/.test(m.textContent) && /CPU · กราฟิก 3 ชั้น/.test(m.textContent) && /แอปเดสก์ท็อปเท่านั้น/.test(m.textContent))));
  ok('entry loads the module on demand and explains the test (NDI skipped in browser)', intro && await p.evaluate(() => !!document.querySelector('script[src*="benchmark.js"]')));
  await p.locator('.modal-foot button[data-label="ยกเลิก"]').last().click();
  ok('cancel at the intro leaves the show untouched', (await p.evaluate(SNAP)) === s0);
  await p.keyboard.press('Escape'); // ปิดหน้าตั้งค่า
  await until(() => p.evaluate(() => !document.querySelector('.modal-backdrop')), 3000);

  // ไม่ยอมทดสอบระหว่างบันทึก / ไลฟ์
  for (const [what, set, unset, word] of [['recording', 'rec.active = true', 'rec.active = false', 'กำลังบันทึก'], ['streaming', 'streamer.active = true', 'streamer.active = false', 'กำลังไลฟ์']]) {
    const r = await p.evaluate(async ([set, word]) => {
      const w = window.webmix; new Function('w', 'w.' + set)(w);
      const n = w.inputs.length, res = await w.openBenchmark({ autoStart: true });
      const m = [...document.querySelectorAll('.modal')].pop();
      const shown = !!m && m.textContent.includes(word) && m.textContent.includes('ทดสอบไม่ได้ระหว่างไลฟ์หรือบันทึก');
      m && m.querySelector('[data-close]').click();
      return { res, shown, same: w.inputs.length === n };
    }, [set, word]);
    await p.evaluate(unset => new Function('w', 'w.' + unset)(window.webmix), unset);
    ok(`refuses while ${what} and says why`, r.res && r.res.refused === (what === 'recording' ? 'rec' : 'live') && r.shown && r.same, JSON.stringify(r));
  }

  // รอบเต็ม (ย่อเวลา)
  const res = await runShort(p, 'browser');
  checkShape(res, 'browser', false);
  const gpuSc = res.scenarios.filter(s => s.renderer === 'gpu');
  const gpuOk = await p.evaluate(() => { const g = window.webmix.localGpu; return !!(g && g.ok && !g.software); });
  ok('GPU scenarios: measured only with a real GPU, otherwise skipped', gpuOk ? gpuSc.some(s => s.status === 'ok') : gpuSc.every(s => s.status === 'skipped'), JSON.stringify(gpuSc.map(s => [s.id, s.status, s.reason])));

  // หน้าต่างผล: ตาราง + คำตัดสิน + คัดลอก JSON + บันทึกไฟล์
  const view = await p.evaluate(() => {
    const m = [...document.querySelectorAll('.modal')].find(x => x.querySelector('.bm-table'));
    return m && { rows: m.querySelectorAll('.bm-table tbody tr').length, verdicts: [...m.querySelectorAll('.bm-v')].map(x => x.textContent), sum: m.querySelector('.bm-sum').textContent };
  });
  ok('results dialog: one row per scenario with a Thai verdict', view && view.rows === 6 && view.verdicts.every(v => ['ลื่น', 'หนัก', 'เกินกำลัง', 'ข้าม', 'ผิดพลาด'].includes(v)) && view.verdicts.filter(v => v === 'ข้าม').length >= 2, JSON.stringify(view));
  await p.click('[data-bm="copy"]');
  const clip = await until(async () => { try { const t = await p.evaluate(() => navigator.clipboard.readText()); return JSON.parse(t).startedAt === res.startedAt; } catch (e) { return false; } }, 5000);
  ok('copy JSON puts the full result on the clipboard', clip);
  const [dl] = await Promise.all([p.waitForEvent('download', { timeout: 10000 }), p.click('[data-bm="save"]')]);
  let saved = null; try { saved = JSON.parse(require('fs').readFileSync(await dl.path(), 'utf8')); } catch (e) { /* ไม่ได้ไฟล์ */ }
  ok('save .json downloads the result', /^webmix-benchmark-\d{8}-\d{6}\.json$/.test(dl.suggestedFilename()) && saved && saved.startedAt === res.startedAt && saved.scenarios.length === 6, dl.suggestedFilename());
  await p.locator('.modal-foot button[data-label="ปิด"]').last().click();

  // เริ่มบันทึกกลางคัน → หยุดทันทีและคืนโชว์ · กดหยุดทดสอบ → เหมือนกัน
  for (const [label, act] of [['recording starts mid-run', 'rec'], ['user presses stop', 'stop']]) {
    const before = await p.evaluate(SNAP);
    const pending = p.evaluate(o => window.webmix.openBenchmark(o), { ...SHORT, measureSec: 6 });
    await until(() => p.evaluate(() => /^BENCH/.test((window.webmix.inputs.find(i => i.id === window.webmix.state.programId) || {}).name || '')), 8000);
    await p.waitForTimeout(600);
    if (act === 'rec') await p.evaluate(() => { Object.assign(window.webmix.rec, { active: true, start: Date.now(), sink: { kind: 'memory', label: 'test' } }); });
    else await p.locator('.modal-foot button[data-label="หยุดทดสอบ"]').last().click();
    const r = await pending;
    if (act === 'rec') await p.evaluate(() => { Object.assign(window.webmix.rec, { active: false, sink: null }); });
    const after = await p.evaluate(SNAP);
    ok(`${label}: aborts and restores the show`, r && r.aborted === (act === 'rec' ? 'rec' : 'cancelled') && r.completed === false && !r.restoreErrors && before === after && r.scenarios.every(s => s.status !== 'ok' || s.metrics),
      JSON.stringify({ aborted: r && r.aborted, errors: r && r.restoreErrors, same: before === after }));
    await p.evaluate(() => [...document.querySelectorAll('.modal [data-close]')].forEach(x => x.click()));
  }
  const stored = await p.evaluate(() => { window.webmix.show.autosave(true); return JSON.parse(localStorage.getItem('webmix:show')).inputs.filter(i => /^BENCH/.test(i.name)).length; });
  ok('no temporary source ends up in the saved show', stored === 0);
  ok('browser: no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  await ctx.close();

  /* ---------------- แอปเดสก์ท็อป (จำลอง) ---------------- */
  const dctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await dctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  await dctx.addInitScript(MOCK);
  const d = await dctx.newPage(); const derrs = []; d.on('pageerror', e => derrs.push(e.message));
  await setup(d);
  // ผู้ใช้เปิด NDI ไว้ 1 ช่อง (ช่อง 1) — ทดสอบต้องใช้ช่องอื่นและไม่ไปยุ่งกับช่องนี้
  await d.evaluate(() => { const x = window.webmix.extout, o = x.list()[0]; Object.assign(o, { on: true, src: 'program', ndi: true, ndiName: 'MY NDI' }); return x.apply(o); });
  await until(() => d.evaluate(() => !!window.__out.started.o1));
  const dres = await runShort(d, 'desktop');
  checkShape(dres, 'desktop', true);
  const outs = await d.evaluate(() => ({ started: Object.keys(window.__out.started), mine: window.__out.started.o1 && window.__out.started.o1.ndi, frames: window.__out.frames }));
  ok('desktop: benchmark NDI senders stopped afterwards, the user\'s own output keeps running', outs.started.join() === 'o1' && outs.mine === 'MY NDI' && outs.frames > 0, JSON.stringify(outs));
  await d.click('[data-bm="save"]');
  ok('desktop: save uses the native Save As', await until(() => d.evaluate(() => window.__out.saved.some(n => /^webmix-benchmark-.*\.json$/.test(n))), 5000));
  ok('desktop: no page errors', derrs.length === 0, JSON.stringify(derrs.slice(0, 3)));

  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
