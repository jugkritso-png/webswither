// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// CG Studio: ชิ้นงานแบบงานถ่ายทอดสด — นาฬิกา (รูปแบบ/เขตเวลา) · ตัวจับเวลา (นับถอยหลัง/ขึ้น · เตือน · ข้อความจบ) · ป้าย LIVE · แถบความคืบหน้า (คีย์เฟรมได้)
// · รูปวงรี · ตัวเลื่อนขึ้นแบบเครดิต · เทมเพลต Clock + LIVE / Countdown · Take แล้วนับเวลาจริงในสตูดิโอ
const { chromium } = require('playwright');
const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 150)); } return false; };
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => localStorage.clear()); await p.reload(); await p.waitForTimeout(800);
  const popup = ctx.waitForEvent('page');
  await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("CG Studio"), .add-big button:has-text("CG Studio")');
  const cg = await popup; cg.on('pageerror', e => errs.push('cg ' + e.message)); cg.on('dialog', d => d.accept());
  await cg.waitForLoadState();
  await until(() => cg.evaluate(() => document.querySelector('.connection').classList.contains('is-connected')));

  // ตัวจัดรูปแบบ (เวลาคงที่ 2026-12-24 14:05:09 UTC)
  const fmt = await cg.evaluate(() => {
    const T = Date.UTC(2026, 11, 24, 14, 5, 9), c = f => window.WebMixCG.clockText({ format: f, tz: 0 }, T);
    return [c('HH:mm'), c('HH:mm:ss'), c('h:mm a'), c('date'), c('day-date'), window.WebMixCG.clockText({ format: 'HH:mm', tz: 420 }, T), window.WebMixCG.clockText({ format: 'HH:mm', tz: -300 }, T)];
  });
  ok('clock formats (24h, seconds, 12h, date, weekday)', JSON.stringify(fmt.slice(0, 5)) === JSON.stringify(['14:05', '14:05:09', '2:05 PM', '24 Dec 2026', 'Thu 24 Dec 2026']), JSON.stringify(fmt));
  ok('clock time zones (UTC+7 / UTC−5)', fmt[5] === '21:05' && fmt[6] === '09:05', fmt.slice(5).join(' '));
  const tmr = await cg.evaluate(() => { const s = (c, ms) => window.WebMixCG.timerState(c, ms).text, d = { mode: 'down', seconds: 300, format: 'auto', endText: '' };
    return [s(d, undefined), s(d, 1000), s(d, 299500), s(d, 300000), s({ ...d, endText: 'LIVE' }, 301000), s({ mode: 'up', seconds: 0, format: 'auto' }, 65400), s({ mode: 'up', seconds: 10, format: 'ss' }, 99000), s({ ...d, seconds: 4000 }, 0)]; });
  ok('timer counts down / up, ends, clamps, shows hours', JSON.stringify(tmr) === JSON.stringify(['05:00', '04:59', '00:01', '00:00', 'LIVE', '01:05', '10', '01:06:40']), JSON.stringify(tmr));

  // เพิ่มทุกชนิดจากแผงซ้าย
  const before = await cg.locator('#element-tree .element-row').count();
  for (const t of ['clock', 'timer', 'badge', 'progress']) await cg.click(`[data-add="${t}"]`);
  ok('Clock / Timer / Badge / Progress buttons add elements', (await cg.locator('#element-tree .element-row').count()) === before + 4);
  ok('each new type has its own icon and inspector', await cg.evaluate(() => document.querySelectorAll('#element-tree .layer-icon svg').length >= 4 && !document.querySelector('#progress-properties').hidden && document.querySelector('#text-properties').hidden));
  ok('progress gets an animatable Progress row in the timeline', (await cg.locator('[data-kf-watch="progress"]').count()) === 1);

  // ตัวจับเวลา: ตั้ง 2:30 จากแผง Properties
  await cg.click('#element-tree .element-row:has-text("ตัวจับเวลา")');
  ok('timer inspector shows mode / minutes / seconds', await cg.evaluate(() => !document.querySelector('#timer-properties').hidden && document.querySelector('#text-content-field').hidden && document.querySelector('#timer-min').value === '1'));
  await cg.fill('#timer-min', '2'); await cg.press('#timer-min', 'Enter'); await cg.fill('#timer-sec', '30'); await cg.press('#timer-sec', 'Enter');
  ok('timer duration is saved', await until(() => p.evaluate(() => window.webmix.inputs.find(i => i.type === 'cg')?.cg.design.scenes.some(s => s.elements.some(e => e.type === 'timer' && e.content.seconds === 150)))));
  ok('timer has no Progress row (only real properties)', (await cg.locator('[data-kf-watch="progress"]').count()) === 0);

  // แถบความคืบหน้า: คีย์เฟรม 0 → 100
  await cg.click('#element-tree .element-row:has-text("แถบความคืบหน้า")');
  await cg.click('#kf-start'); await cg.click('[data-kf-watch="progress"]'); await cg.fill('#progress-value', '0'); await cg.press('#progress-value', 'Enter');
  const r = await cg.locator('#kf-ruler').boundingBox(); await cg.mouse.click(r.x + r.width * 2 / 3, r.y + r.height / 2);
  await cg.fill('#progress-value', '100'); await cg.press('#progress-value', 'Enter'); await cg.waitForTimeout(150);
  ok('progress value animates with keyframes', (await cg.locator('[data-kf-key="progress"]').count()) === 2);

  // วาดจริง: แถบ 50% · วงรี (มุมโปร่ง) · ป้ายมีจุด · ตัวเลื่อนขึ้น · ตัวจับเวลาเปลี่ยนเป็นสีเตือน
  const px = await cg.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 1920; c.height = 1080; const g = c.getContext('2d');
    const one = el => { g.clearRect(0, 0, 1920, 1080); window.WebMixCG.draw(g, { schemaVersion: 2, scenes: [{ id: 's', elements: [el] }], activeSceneId: 's' }, 1920, 1080, { time: el.__t }); };
    const at = (x, y) => [...g.getImageData(x, y, 1, 1).data];
    one({ type: 'progress', transform: { x: 100, y: 100, width: 1000, height: 40, progress: 50 }, style: { fill: '#0000ff', fill2: '#ff0000', radius: 0 } });
    const bar = at(300, 120), track = at(800, 120);
    one({ type: 'shape', transform: { x: 100, y: 100, width: 400, height: 400 }, style: { kind: 'ellipse', fill: '#00ff00' } });
    const corner = at(110, 110), centre = at(300, 300);
    one({ type: 'badge', transform: { x: 100, y: 100, width: 200, height: 60 }, style: { fill: '#ff0000', dot: true, dotColor: '#ffffff', blink: false, fontSize: 30 }, content: { value: 'LIVE' } });
    const dot = at(130, 130);
    const realNow = Date.now; Date.now = () => 13500; // หยุดเวลาให้เครดิตเต็มจอ (เลื่อนขึ้น 1080 px ที่ 80 px/s)
    one({ type: 'ticker', transform: { x: 0, y: 0, width: 1920, height: 1080 }, style: { direction: 'up', color: '#ffffff', fontSize: 60, tickerSpeed: 80 }, content: { value: Array(40).fill('CREDIT LINE').join('\n') } });
    let rollInk = 0; const d = g.getImageData(0, 0, 1920, 1080).data; for (let i = 3; i < d.length; i += 4000) if (d[i] > 0) rollInk++;
    Date.now = realNow;
    one({ type: 'timer', transform: { x: 0, y: 0, width: 1920, height: 1080 }, style: { color: '#ffffff', warnAt: 10, warnColor: '#ff0000', fontSize: 400, align: 'center', vAlign: 'middle' }, content: { mode: 'down', seconds: 12 }, __t: 5000 });
    let red = 0; const e = g.getImageData(0, 0, 1920, 1080).data; for (let i = 0; i < e.length; i += 400) if (e[i + 3] > 200 && e[i] > 200 && e[i + 1] < 60) red++;
    return { bar, track, corner, centre, dot, rollInk, red };
  });
  ok('progress bar fills to its value', px.bar[0] > 200 && px.bar[2] < 60 && px.track[2] > 200 && px.track[0] < 60, JSON.stringify([px.bar, px.track]));
  ok('ellipse shape leaves the corners empty', px.corner[3] === 0 && px.centre[1] > 200);
  ok('badge draws its signal dot', px.dot[0] > 200 && px.dot[1] > 200 && px.dot[2] > 200, JSON.stringify(px.dot));
  ok('roll ticker draws credit lines', px.rollInk > 20, String(px.rollInk));
  ok('timer turns the warning colour in the last seconds', px.red > 50, String(px.red));
  ok('sanitizer keeps only valid settings', await cg.evaluate(() => {
    const d = window.WebMixCG.sanitize({ schemaVersion: 2, scenes: [{ elements: [
      { type: 'clock', content: { format: 'evil', tz: 99999 } }, { type: 'timer', content: { mode: 'x', seconds: -5, format: 'zz' } },
      { type: 'badge', style: { fill: 'url(x)' } }, { type: 'progress', transform: { progress: 500 } }, { type: 'text', anim: { progress: [{ t: 0, v: 5 }] } }] }] });
    const [c, t, bd, pr, tx] = d.scenes[0].elements;
    return c.content.format === 'HH:mm' && c.content.tz === 840 && t.content.mode === 'down' && t.content.seconds === 0 && t.content.format === 'auto' && bd.style.fill === '#e11d2e' && pr.transform.progress === 100 && !tx.anim;
  }));

  // เทมเพลตใหม่ + Take: นาฬิกา/ตัวจับเวลาวาดใหม่ทุกเฟรมในสตูดิโอ
  await cg.click('[data-left-tab=templates]'); await cg.click('[data-template=countdown]'); await cg.waitForTimeout(200);
  ok('Countdown template: title, timer and time bar', await cg.evaluate(() => { const rows = [...document.querySelectorAll('#element-tree .layer-name')].map(n => n.textContent).join('|'); return /ตัวนับถอยหลัง/.test(rows) && /แถบเวลา/.test(rows); }));
  await cg.screenshot({ path: S + '/cgelements.png' });
  await cg.click('#take');
  ok('on air, the countdown keeps the studio redrawing', await until(() => p.evaluate(() => { const i = window.webmix.inputs.find(x => x.type === 'cg'); const sc = i.cg.design.scenes.find(s => s.id === i.cg.onAirSceneId); return !!i.cg.onAirAt && sc.elements.some(window.WebMixCG.isLive); })));
  ok('countdown runs from Take time', await until(() => p.evaluate(() => { const i = window.webmix.inputs.find(x => x.type === 'cg'); const el = i.cg.design.scenes.find(s => s.id === i.cg.onAirSceneId).elements.find(e => e.type === 'timer'); return window.WebMixCG.timerState(el.content, performance.now() - i.cg.onAirAt).text === '04:59'; }), 4000));
  await cg.click('[data-template=clock-bug]'); await cg.waitForTimeout(200);
  ok('Clock + LIVE template: clock and blinking LIVE badge', await until(() => p.evaluate(() => { const d = window.webmix.inputs.find(x => x.type === 'cg').cg.design; const els = d.scenes.find(s => s.id === d.activeSceneId).elements; return els.some(e => e.type === 'clock') && els.some(e => e.type === 'badge' && e.style.blink); })));
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
