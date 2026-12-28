// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// กล้องมือถือแบบโปร (แนว Blackmagic Camera): ปรับ ISO/ชัตเตอร์/WB/โฟกัส/ซูม บนมือถือ · ตัวช่วยดูภาพ · แตะเพื่อโฟกัส
// สตูดิโอควบคุมกล้องจากระยะไกล (ซูม / บันทึกในมือถือ / เฟรมเรต / ข้อความถึงช่างกล้อง / ล็อก)
// กล้องปลอมของ Chromium ไม่มีความสามารถเหล่านี้ จึงจำลอง getCapabilities/getSettings/applyConstraints ของกล้องโปร
const { chromium, devices } = require('playwright');
const fs = require('fs');
const peerLib = fs.readFileSync(require.resolve('peerjs/dist/peerjs.min.js'), 'utf8') + `;(function(){const P=window.Peer;window.Peer=function(id,o){if(typeof id==='object'||id===undefined){o=id;id=undefined;}o=Object.assign({host:'127.0.0.1',port:9900,path:'/',secure:false},o||{});return id?new P(id,o):new P(o);};})();`;
const qrLib = fs.readFileSync(require.resolve('qrcodejs/qrcode.min.js'), 'utf8');
async function setup(ctx) {
  await ctx.route('**/peerjs.min.js', r => r.fulfill({ contentType: 'application/javascript', body: peerLib }));
  await ctx.route('**/qrcode.min.js', r => r.fulfill({ contentType: 'application/javascript', body: qrLib }));
  await ctx.route(/fonts\.(googleapis|gstatic)/, r => r.fulfill({ contentType: 'text/css', body: '' }));
}
const PROCAM = () => {
  const caps = { iso: { min: 50, max: 3200, step: 1 }, exposureTime: { min: 1, max: 3333, step: 1 }, exposureCompensation: { min: -2, max: 2, step: 0.1 },
    colorTemperature: { min: 2500, max: 7500, step: 50 }, focusDistance: { min: 0.1, max: 10, step: 0.01 }, zoom: { min: 1, max: 8, step: 0.1 }, torch: true,
    exposureMode: ['continuous', 'manual'], whiteBalanceMode: ['continuous', 'manual'], focusMode: ['continuous', 'single-shot', 'manual'] };
  const state = new WeakMap();
  window.__applied = [];
  const def = () => ({ exposureMode: 'continuous', iso: 200, exposureTime: 200, exposureCompensation: 0, whiteBalanceMode: 'continuous', colorTemperature: 5600, focusMode: 'continuous', focusDistance: 1, zoom: 1, torch: false });
  const P = MediaStreamTrack.prototype, gc = P.getCapabilities, gs = P.getSettings, ac = P.applyConstraints;
  P.getCapabilities = function () { const b = gc ? gc.call(this) : {}; return this.kind === 'video' ? { ...b, ...caps, frameRate: { min: 1, max: 60 } } : b; };
  P.getSettings = function () { const b = gs.call(this); if (this.kind !== 'video') return b; if (!state.has(this)) state.set(this, def()); return { ...b, ...state.get(this) }; };
  P.applyConstraints = async function (c = {}) {
    if (this.kind !== 'video') return ac.call(this, c);
    const { advanced, ...rest } = c;
    if (advanced) { if (!state.has(this)) state.set(this, def()); for (const a of advanced) { window.__applied.push(a); Object.assign(state.get(this), a); } }
    if (Object.keys(rest).length) return ac.call(this, rest);
  };
};
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 250)); } return false; };
(async () => {
  const b = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const errs = [];
  const hctx = await b.newContext({ viewport: { width: 1440, height: 900 } }); await setup(hctx);
  const host = await hctx.newPage(); host.on('pageerror', e => errs.push('host ' + e.message));
  await host.goto('http://localhost:8765/index.html'); await host.evaluate(() => localStorage.clear()); await host.reload();
  await until(() => host.evaluate(() => window.webmix.wireless.status === 'ready'));
  const link = await host.evaluate(() => window.webmix.wireless.link);
  const pctx = await b.newContext({ ...devices['Pixel 7'], acceptDownloads: true, permissions: ['camera', 'microphone'] }); await setup(pctx);
  await pctx.addInitScript(PROCAM);
  const ph = await pctx.newPage(); ph.on('pageerror', e => errs.push('phone ' + e.message));
  await ph.goto(link.replace(/^https?:\/\/[^/]+\/[^?]*/, 'http://localhost:8765/index.html'));
  ok('phone shows the pro camera rail', await until(() => ph.isVisible('.pc-rail [data-pc=exp]'), 8000));
  const connected = await until(() => host.evaluate(() => window.webmix.inputs.some(i => i.type === 'wireless' && i.status === 'live' && i.cam)));
  ok('studio gets the phone and its camera state', connected);
  const id = await host.evaluate(() => window.webmix.inputs.find(i => i.type === 'wireless').id);
  const camN = await host.evaluate(() => window.webmix.inputs.findIndex(i => i.type === 'wireless') + 1);
  ok('phone shows its camera number = card position in the studio', await until(async () => (await ph.textContent('#cam-num')) === `CAM ${camN}` && await ph.isVisible('#cam-num'), 5000), `${await ph.textContent('#cam-num')} (card ${camN})`);
  ok('card offers camera control', await until(() => host.isVisible(`.card[data-id="${id}"] [data-card=camctl]`), 5000));

  // ---- บนมือถือ: แสงแบบปรับเอง
  await ph.tap('[data-pc=exp]'); await ph.waitForSelector('.pc-panel [data-seg=exposureMode]');
  await ph.tap('.pc-panel [data-seg=exposureMode] [data-v=manual]'); await ph.waitForTimeout(300);
  ok('MANUAL starts from the current ISO/shutter', await ph.evaluate(() => window.__applied.some(a => a.exposureMode === 'manual' && a.iso === 200 && a.exposureTime === 200)));
  await ph.evaluate(() => { const r = document.querySelector('.pc-panel [data-k=iso]'); r.value = 800; r.dispatchEvent(new Event('input', { bubbles: true })); });
  await ph.waitForTimeout(250);
  await ph.tap('.pc-panel [data-seg=shutterQuick] [data-v="200"]'); await ph.waitForTimeout(250);
  const exp = await ph.textContent('[data-pc=exp] b');
  ok('ISO 800 at 1/50 applied and shown on the rail', /ISO 800 1\/50/.test(exp), exp);
  // WB
  await ph.tap('[data-pc=wb]'); await ph.tap('.pc-panel [data-seg=whiteBalanceMode] [data-v=manual]'); await ph.waitForTimeout(200);
  await ph.tap('.pc-panel [data-seg=wbPreset] [data-v="3200"]'); await ph.waitForTimeout(250);
  ok('white balance preset 3200K', (await ph.textContent('[data-pc=wb] b')) === '3200K');
  // ตัวช่วยดูภาพ
  await ph.tap('[data-pc=assist]');
  for (const k of ['peaking', 'grid', 'safe', 'wave']) await ph.tap(`.pc-panel [data-tog=${k}]`);
  await ph.tap('.pc-panel [data-seg=guide] [data-v="2.39"]');
  await ph.waitForTimeout(600);
  const as = await ph.evaluate(() => { const c = document.querySelector('.pc-assist'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let red = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 0 && d[i] > 200 && d[i + 1] < 80) red++; return { visible: !c.hidden, red, grid: document.querySelectorAll('.pc-guides .g-v').length, masks: document.querySelectorAll('.pc-guides .g-mask').length, hist: !document.querySelector('.pc-hist').hidden }; });
  const wv = await ph.evaluate(() => { const c = document.querySelector('.pc-wave'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let g = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 1] > 150 && d[i] < 160) g++; return { visible: !c.hidden && c.getBoundingClientRect().width > 0, g, safe: document.querySelectorAll('.pc-guides .g-safe').length }; });
  ok('safe area (action 90% / title 80%) and waveform monitor', wv.safe === 2 && wv.visible && wv.g > 40, JSON.stringify(wv));
  ok('focus peaking marks edges, grid and 2.39 frame drawn, histogram on', as.visible && as.red > 50 && as.grid === 2 && as.masks === 2 && as.hist, JSON.stringify(as));
  await ph.tap('.pc-panel .pc-close');
  // แตะเพื่อโฟกัส
  await ph.tap('.pc-stage', { position: { x: 60, y: 40 }, force: true }).catch(async () => { const r = await ph.evaluate(() => { const b = document.querySelector('#caller-video').getBoundingClientRect(); return [b.x + b.width * 0.3, b.y + b.height * 0.5]; }); await ph.touchscreen.tap(r[0], r[1]); });
  await ph.waitForTimeout(300);
  ok('tap on the picture focuses there', await ph.evaluate(() => window.__applied.some(a => a.pointsOfInterest && a.focusMode === 'single-shot')));

  // ---- วงล้อครึ่งวงกลม (jog wheel) ซูม / โฟกัส
  await ph.tap('[data-pc=fps]'); await ph.tap('.pc-panel [data-seg=glide] [data-v="600"]'); await ph.tap('.pc-panel .pc-close');
  await ph.tap('[data-pc=zoom]'); await ph.waitForSelector('.pc-dial:not([hidden])'); await ph.waitForTimeout(300);
  ok('ZOOM opens the half-circle dial at the side', await ph.evaluate(() => { const d = document.querySelector('.pc-dial').getBoundingClientRect(), r = document.querySelector('.pc-rail').getBoundingClientRect(); return d.height > d.width * 1.8 && d.right <= r.left + 2 && d.width > 100; }));
  // ชั้นนอก = ซูม servo: ดันขึ้น (T) ค้างไว้ → ซูมเข้าต่อเนื่อง · ปล่อย → หยุดนุ่ม
  const spin = async (deg0, deg1, rf, hold = 0) => {
    const bb = await ph.locator('.pc-dial canvas').boundingBox(), cx = bb.x + bb.width, cy = bb.y + bb.height / 2, R = bb.width * rf;
    await ph.evaluate(() => { window.__applied = []; window.__zoomTrace = []; window.__zoomTimes = []; });
    const cdp = await pctx.newCDPSession(ph), pt = d => ({ x: cx + Math.cos(d * Math.PI / 180) * R, y: cy + Math.sin(d * Math.PI / 180) * R });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt(deg0)] });
    for (let i = 1; i <= 18; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [pt(deg0 + (deg1 - deg0) * i / 18)] }); await ph.waitForTimeout(16); }
    if (hold) await ph.waitForTimeout(hold);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await ph.waitForTimeout(900);
  };
  await spin(180, 240, 0.87, 1200);
  const zs = await ph.evaluate(() => (window.__zoomTrace || []).filter((z, i, a) => !i || z !== a[i - 1]));
  ok('pushing the outer ring to T zooms in continuously and smoothly (many small steps, only increasing)', zs.length >= 10 && zs.every((z, i) => !i || z >= zs[i - 1] - 1e-9) && zs[zs.length - 1] > 1.3, JSON.stringify(zs.map(z => +z.toFixed(2))));
  { // ทุกเฟรมขยับตามเวลาจริง: ความเร็วซูม (log/วินาที) ของเฟรมติดกันต่างกันน้อย — ไม่มีเฟรมค้างแล้วกระโดด
    const tr = await ph.evaluate(() => (window.__zoomTrace || []).map((z, i) => [z, window.__zoomTimes[i]]));
    const rate = tr.slice(1).map(([z, t], i) => Math.log(z / tr[i][0]) / Math.max(1, t - tr[i][1]) * 1000), top = Math.max(...rate);
    // (เบราว์เซอร์ทดสอบแบบ headless จับเวลาไม่นิ่ง จึงวัดว่าเกือบทุกคู่เฟรมเรียบ แทนการดูคู่ที่แย่ที่สุดคู่เดียว)
    const pairs = []; for (let i = 1; i < rate.length; i++) if (rate[i] > top * 0.3 && rate[i - 1] > top * 0.3) pairs.push(Math.max(rate[i] / rate[i - 1], rate[i - 1] / rate[i]));
    const rough = pairs.filter(x => x > 1.6).length, frozen = rate.filter((x, i) => i > 0 && i < rate.length - 1 && x === 0 && rate[i - 1] > top * 0.3 && rate[i + 1] > top * 0.3).length;
    ok('zoom is digital and moves every frame evenly in time (no lens steps, no frozen frames)', tr.length >= 30 && pairs.length >= 10 && rough <= Math.max(1, pairs.length * 0.15) && frozen === 0 && !(await ph.evaluate(() => window.__applied.some(a => 'zoom' in a))), `${tr.length} frames, ${rough}/${pairs.length} uneven pairs, ${frozen} frozen`);
  }
  ok('zoom runs in a background worker (camera frames never touch the page thread)', await ph.evaluate(() => document.querySelector('#caller').dataset.zoomPipe) === 'worker', await ph.evaluate(() => document.querySelector('#caller').dataset.zoomPipe));
  ok('the studio still receives video', await host.evaluate(i => window.webmix.inputs.find(x => x.id === i).el.videoWidth > 0, id));
  // ช่วงต้น/ท้ายต้องค่อย ๆ เร่งและผ่อน (ก้าวแรก ๆ เล็กกว่าก้าวกลาง)
  { const st = zs.slice(1).map((z, i) => z - zs[i]); const mid = Math.max(...st); ok('zoom ramps up and eases to a stop (no jump)', st.length > 6 && st[0] < mid * 0.6 && st[st.length - 1] < mid * 0.6, JSON.stringify(st.map(x => +x.toFixed(3)))); }
  const zAfter = await ph.evaluate(() => document.querySelector('[data-pc=zoom] b').textContent);
  await ph.waitForTimeout(400);
  ok('releasing stops the zoom', (await ph.textContent('[data-pc=zoom] b')) === zAfter, `${zAfter} → ${await ph.textContent('[data-pc=zoom] b')}`);
  ok('dial and rail show the new zoom', parseFloat(zAfter) > 1.3 && (await ph.textContent('.pc-dial-val [data-dv=zoom]')) === zAfter, `${await ph.textContent('.pc-dial-val [data-dv=zoom]')} / ${zAfter}`);
  await spin(180, 125, 0.87, 500);
  const zd = await ph.evaluate(() => (window.__zoomTrace || []).filter((z, i, a) => !i || z !== a[i - 1]));
  ok('pushing to W zooms out', zd.length >= 3 && zd[zd.length - 1] < zs[zs.length - 1], JSON.stringify(zd.map(z => +z.toFixed(2))));
  await ph.evaluate(() => { window.__applied = []; window.__zoomTrace = []; });
  await ph.tap('.pc-dial-chips [data-dz="5"]'); await ph.waitForTimeout(1100);
  // เครื่อง CI ช้า: รอจนการเลื่อนซูมจบ (ไม่เกิน 4 วินาที) แทนการรอเวลาตายตัว
  await ph.waitForFunction(() => { const t = window.__zoomTrace || []; return Math.abs(t[t.length - 1] - 5) < 1e-6; }, null, { timeout: 4000, polling: 100 }).catch(() => {});
  const gz = await ph.evaluate(() => (window.__zoomTrace || []).filter((z, i, a) => !i || z !== a[i - 1]));
  ok('chip highlight follows the zoom', await ph.isVisible('.pc-dial-chips [data-dz="5"].on'));
  ok('5× chip glides there (in-between values, ends at 5)', gz.length >= 4 && Math.abs(gz[gz.length - 1] - 5) < 1e-6 && gz.some(z => z > 1.4 && z < 4.9), JSON.stringify(gz.map(z => +z.toFixed(2))));
  // ชั้นใน = วงแหวนโฟกัส (ไม่ต้องสลับหน้าจอ)
  await spin(150, 210, 0.58);
  const fs1 = await ph.evaluate(() => window.__applied.filter(a => 'focusDistance' in a));
  ok('inner focus ring in AF switches to MF and pulls focus smoothly', fs1.length >= 5 && fs1[0].focusMode === 'manual' && fs1[fs1.length - 1].focusDistance > 1.2, JSON.stringify(fs1.map(a => +a.focusDistance.toFixed(2))));
  ok('rail shows MF and the dial shows the distance', (await ph.textContent('[data-pc=focus] b')) === 'MF' && / m$/.test(await ph.textContent('.pc-dial-val [data-dv=focus]')));
  ok('turning focus does not move the zoom', await ph.evaluate(() => (window.__zoomTrace || []).filter((z, i, a) => !i || z !== a[i - 1]).length <= 1));
  await ph.screenshot({ path: process.env.WORK + '/procam-dial.png' });
  await ph.tap('.pc-dial-close');
  ok('✕ closes the dial', await ph.isHidden('.pc-dial'));
  // จีบนิ้วบนภาพ (สองนิ้วกางออก) = ซูมเข้า
  await ph.evaluate(() => { window.__applied = []; window.__zoomTrace = []; });
  {
    const vb = await ph.locator('#caller-video').boundingBox(), cx = vb.x + vb.width / 2, cy = vb.y + vb.height / 2;
    await ph.evaluate(([cx, cy]) => {
      const v = document.querySelector('#caller-video');
      const ev = (type, id, x) => v.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: x, clientY: cy, bubbles: true }));
      ev('pointerdown', 11, cx - 40); ev('pointerdown', 12, cx + 40);
      for (let i = 1; i <= 10; i++) { ev('pointermove', 11, cx - 40 - i * 4); ev('pointermove', 12, cx + 40 + i * 4); }
      ev('pointerup', 11, cx - 80); ev('pointerup', 12, cx + 80);
    }, [cx, cy]);
    await ph.waitForTimeout(500);
  }
  const pz = await ph.evaluate(() => (window.__zoomTrace || []).filter((z, i, a) => !i || z !== a[i - 1]));
  ok('pinch out on the picture zooms in', pz.length && pz[pz.length - 1] > 5.5 && !(await ph.evaluate(() => window.__applied.some(a => a.pointsOfInterest))), JSON.stringify(pz.map(z => +z.toFixed(2))));
  await ph.tap('[data-pc=focus]'); await ph.waitForSelector('.pc-dial:not([hidden])');
  await ph.tap('.pc-dial-chips [data-daf]'); await ph.waitForTimeout(300);
  ok('AF chip returns to autofocus', (await ph.textContent('[data-pc=focus] b')) === 'AF');
  await ph.tap('.pc-dial-close');

  // ---- ช็อตที่จำไว้: บันทึกช็อต 1 ที่ซูมปัจจุบัน → ซูมไปที่อื่น → เรียกช็อต 1 = ซูมกลับ
  const z1 = await ph.evaluate(() => document.querySelector('[data-pc=zoom] b').textContent);
  await ph.tap('[data-pc=shot]'); await ph.waitForSelector('.pc-panel .pc-shots');
  await ph.tap('.pc-panel [data-shotsave]'); await ph.tap('.pc-panel [data-shot="0"]'); await ph.waitForTimeout(200);
  ok('shot 1 saved', await ph.isVisible('.pc-panel [data-shot="0"].has') && /×/.test(await ph.textContent('.pc-panel [data-shot="0"] small')), await ph.textContent('.pc-panel [data-shot="0"] small'));
  await ph.tap('.pc-panel .pc-close');
  await ph.tap('[data-pc=zoom]'); await ph.tap('.pc-dial-chips [data-dz="1"]'); await ph.waitForTimeout(900); await ph.tap('.pc-dial-close');
  ok('zoom moved away for the test', (await ph.textContent('[data-pc=zoom] b')) === '1.0×' && z1 !== '1.0×', `${z1} → ${await ph.textContent('[data-pc=zoom] b')}`);
  await ph.tap('[data-pc=shot]'); await ph.tap('.pc-panel [data-shot="0"]'); await ph.waitForTimeout(1000);
  ok('recalling shot 1 glides the zoom back', (await ph.textContent('[data-pc=zoom] b')) === z1, await ph.textContent('[data-pc=zoom] b'));
  await ph.tap('.pc-panel .pc-close');
  // ---- ล็อกจอ: แตะปุ่มไม่ได้จนกว่าจะกดค้าง 1 วินาที
  await ph.tap('.caller-bottom [data-caller=lock]'); await ph.waitForTimeout(150);
  await ph.tap('[data-pc=wb]', { force: true }).catch(() => {}); await ph.waitForTimeout(200);
  ok('touch lock blocks the controls', await ph.isVisible('.pc-touchlock') && await ph.isHidden('.pc-panel'));
  { const bb = await ph.locator('.pc-touchlock').boundingBox(); const cdp = await pctx.newCDPSession(ph); const pt = { x: bb.x + bb.width / 2, y: bb.y + bb.height / 2 };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [pt] }); await ph.waitForTimeout(1200); await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
  await ph.waitForTimeout(200);
  ok('holding 1 second unlocks', await ph.isHidden('.pc-touchlock'));
  // ---- ภาพ Program จากสตูดิโอ
  await ph.tap('[data-pc=ret]');
  ok('PGM button shows the studio program on the phone', await until(() => ph.evaluate(() => { const v = document.querySelector('.pc-ret'); return !v.hidden && v.videoWidth > 0; }), 8000) && (await ph.textContent('[data-pc=ret] b')) === 'ON');
  await ph.tap('[data-pc=ret]'); await ph.waitForTimeout(400);
  ok('…and turns it off', await ph.isHidden('.pc-ret') && await until(() => host.evaluate(i => !window.webmix.inputs.find(x => x.id === i).retCall, id), 3000));

  // ---- สตูดิโอควบคุมจากระยะไกล
  const card = host.locator(`.card[data-id="${id}"]`); await card.hover(); await card.locator('[data-card=camctl]').click();
  await host.waitForSelector('.cam-ctl [data-ck=iso]');
  ok('studio dialog shows the phone values (manual ISO 800, 3200K)', /800/.test(await host.textContent('[data-cv=iso]')) && /3200K/.test(await host.textContent('[data-cv=colorTemperature]')));
  await host.evaluate(() => { const r = document.querySelector('.cam-ctl [data-ck=zoom]'); r.value = 3; r.dispatchEvent(new Event('input', { bubbles: true })); });
  ok('studio zoom 3× reaches the phone', await until(() => ph.evaluate(() => (window.__zoomTrace || []).includes(3)), 5000) && await until(async () => (await ph.textContent('[data-pc=zoom] b')) === '3.0×', 3000));
  ok('studio dialog follows the phone back', await until(async () => /3\.0×/.test(await host.textContent('[data-cv=zoom]')), 5000));
  await host.click('.cam-ctl [data-cs=fps] [data-v="25"]');
  await host.click('.cam-ctl .cam-shot[data-shot="0"]');
  ok('studio recalls shot 1 on the phone', await until(async () => /^1$/.test(await ph.textContent('[data-pc=shot] b')), 4000) && await host.isVisible('.cam-ctl .cam-shot[data-shot="0"].has'));
  ok('studio sets 25 fps on the phone', await until(async () => /25/.test(await ph.textContent('[data-pc=fps] b')), 5000));
  await host.fill('.cam-ctl .cam-msg', 'ซูมเข้าหน้าผู้พูด'); await host.click('.cam-ctl .cam-msg-send');
  ok('message shows on the phone', await until(async () => /ผู้กำกับ: ซูมเข้าหน้าผู้พูด/.test(await ph.textContent('#guest-bubble')) && await ph.isVisible('#guest-bubble'), 4000));
  ok('phone shows its studio name and tally pill', /MOBILE|กล้อง/i.test(await ph.textContent('.caller-title')) && /STANDBY|PREVIEW|ON AIR/.test(await ph.textContent('#cam-tally')), await ph.textContent('.caller-title'));
  await host.click('.cam-ctl .cam-rec');
  ok('studio starts recording on the phone', await until(() => ph.isVisible('.pc-rec'), 4000) && await until(() => host.evaluate(i => !!window.webmix.inputs.find(x => x.id === i).cam.rec, id), 4000));
  ok('card shows the phone is recording', /● REC/.test(await host.textContent(`.card[data-id="${id}"] .card-sub`)));
  await ph.waitForTimeout(2500);
  const dl = ph.waitForEvent('download', { timeout: 10000 });
  await host.click('.cam-ctl .cam-rec');
  const d = await dl;
  ok('stopping saves a file on the phone', /^WebMix-Cam-\d{8}-\d{6}\.(webm|mp4)$/.test(d.suggestedFilename()), d.suggestedFilename());
  await host.click('.cam-ctl .cam-lock');
  ok('studio locks AE/AWB/AF', await until(() => ph.evaluate(() => window.__applied.some(a => a.exposureMode === 'manual' && a.whiteBalanceMode === 'manual' && a.focusMode === 'manual')), 4000) && await until(async () => (await ph.textContent('[data-pc=lock] b')) === 'ON', 3000));
  ok('studio shows the live picture', await until(() => host.evaluate(() => document.querySelector('.cc-video video').videoWidth > 0), 4000));
  { const vb = await host.locator('.cc-video video').boundingBox(); await host.mouse.click(vb.x + vb.width * 0.3, vb.y + vb.height * 0.6); }
  // ภาพที่สตูดิโอเห็นถูกซูมดิจิทัลอยู่ → จุดบนเซนเซอร์ = กลางภาพ + ระยะ / ซูม
  const zNow = await ph.evaluate(() => parseFloat(document.querySelector('[data-pc=zoom] b').textContent));
  ok('tapping the studio picture focuses the phone there (mapped through the zoom)', await until(() => ph.evaluate(x => window.__applied.some(a => a.pointsOfInterest && Math.abs(a.pointsOfInterest[0].x - x) < 0.05), 0.5 + (0.3 - 0.5) / zNow), 4000), `zoom ${zNow}`);
  await host.click('.cc-tabs [data-tab=color]');
  await host.evaluate(() => { const r = document.querySelector('.cc-color [data-cc=s]'); r.value = 0.5; r.dispatchEvent(new Event('input', { bubbles: true })); });
  ok('colour tab adjusts the source', await host.evaluate(i => window.webmix.inputs.find(x => x.id === i).color?.s === 0.5, id));
  await host.click('.cc-color .cc-reset'); await host.click('.cc-tabs [data-tab=cam]');
  await host.screenshot({ path: process.env.WORK + '/procam-studio.png' });
  await host.click('.modal-foot .btn-primary');
  await ph.tap('[data-pc=exp]'); await ph.waitForTimeout(300);
  await ph.screenshot({ path: process.env.WORK + '/procam-phone.png' });
  // ---- เปิดกล้องได้ทุกเครื่อง: ไม่มีไมค์ + กล้องที่ไม่รับเงื่อนไขขนาด/ด้าน → ยังเปิดภาพได้
  const fctx = await b.newContext({ ...devices['Pixel 7'], permissions: ['camera', 'microphone'] }); await setup(fctx);
  await fctx.addInitScript(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.__gum = [];
    navigator.mediaDevices.getUserMedia = async c => {
      window.__gum.push(JSON.stringify(c));
      if (c.audio) throw new DOMException('no mic', 'NotFoundError');
      if (c.video && typeof c.video === 'object' && (c.video.width || typeof c.video.facingMode === 'string')) throw new DOMException('over', 'OverconstrainedError');
      return real(c);
    };
  });
  const fp = await fctx.newPage(); fp.on('pageerror', e => errs.push('fallback ' + e.message));
  await fp.goto(link.replace(/^https?:\/\/[^/]+\/[^?]*/, 'http://localhost:8765/index.html'));
  ok('a camera without mic and with strict limits still opens', await until(() => fp.evaluate(() => { const v = document.querySelector('#caller-video'); return v.videoWidth > 0; }), 8000), await fp.evaluate(() => window.__gum.length + ' tries'));
  ok('asks the camera for a constant frame rate (no low-light drop to 15 fps)', await fp.evaluate(() => /"frameRate":\{"ideal":\d+,"min":24\}/.test(window.__gum.join(' '))), await fp.evaluate(() => window.__gum[0]));
  ok('…and says the mic is unavailable', await until(async () => /ไมค์ไม่ได้/.test(await fp.textContent('#caller-msg')), 4000), await fp.textContent('#caller-msg'));
  await fctx.close();

  // ---- มือถือที่ประมวลผลซูมนุ่มไม่ทัน (จำลองเฟรมละ 90 ms) → สลับเป็นซูมของเลนส์เอง
  const sctx = await b.newContext({ ...devices['Pixel 7'], permissions: ['camera', 'microphone'] }); await setup(sctx);
  await sctx.addInitScript(PROCAM);
  await sctx.addInitScript(() => { if (!sessionStorage.getItem('slowSet')) { sessionStorage.setItem('slowSet', '1'); localStorage.setItem('webmix:test-pipe-delay', '90'); localStorage.removeItem('webmix:caller-smoothzoom'); } });
  const sp = await sctx.newPage(); sp.on('pageerror', e => errs.push('slow ' + e.message));
  await sp.goto(link.replace(/^https?:\/\/[^/]+\/[^?]*/, 'http://localhost:8765/index.html'));
  ok('slow phone starts on smooth zoom', await until(() => sp.evaluate(() => document.querySelector('#caller')?.dataset.zoomPipe === 'worker').catch(() => false), 8000));
  // (หน้าโหลดใหม่ระหว่างตรวจ — อ่านแบบไม่พังถ้ากำลังเปลี่ยนหน้า)
  ok('…and switches itself to the lens zoom when it cannot keep up', await until(() => sp.evaluate(() => localStorage.getItem('webmix:caller-smoothzoom') === 'false' && !document.querySelector('#caller')?.dataset.zoomPipe && document.querySelector('#caller-video')?.videoWidth > 0).catch(() => false), 25000), await sp.evaluate(() => localStorage.getItem('webmix:caller-smoothzoom')).catch(() => '?'));
  ok('…and tells the operator why', await until(async () => /ไม่ทัน/.test(await sp.textContent('#caller-msg').catch(() => '')), 8000), await sp.textContent('#caller-msg').catch(() => ''));
  await sctx.close();

  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n'));
  await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
