// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// CG Studio: ไทม์ไลน์คีย์เฟรม — นาฬิกาจับเวลา · auto-key · ลากคีย์ · easing · ลบ/ย้อน · Preset · เล่น/วน · Take แล้วแอนิเมชันเล่นในสตูดิโอ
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
  const cg = await popup; cg.on('pageerror', e => errs.push('cg ' + e.message));
  await cg.waitForLoadState();
  await until(() => cg.evaluate(() => document.querySelector('.connection').classList.contains('is-connected')));
  await cg.click('[data-left-tab=templates]'); await cg.click('[data-template=lower-third]'); await cg.click('[data-left-tab=layers]');

  ok('timeline tab is open with ruler and one row per layer', await cg.evaluate(() => !document.querySelector('#kf-panel').hidden && document.querySelectorAll('#kf-ruler .kf-tick:not(.minor)').length >= 6 && document.querySelectorAll('#kf-rows .is-layer').length === document.querySelectorAll('#element-tree .element-row').length));
  // เลือกชิ้นแรกจากไทม์ไลน์ → แถวคุณสมบัติ 7 แถว
  await cg.click('#kf-rows .is-layer .kf-name');
  ok('selecting a layer shows its 7 animatable properties', (await cg.locator('#kf-rows .is-prop').count()) === 7);
  const seekTo = async ms => { const r = await cg.locator('#kf-ruler').boundingBox(); const D = await cg.evaluate(() => +document.querySelector('#kf-duration').value * 1000); await cg.mouse.click(r.x + r.width * ms / D, r.y + r.height / 2); };
  const posX = () => cg.evaluate(() => +document.querySelector('#pos-x').value);
  const keys = prop => cg.evaluate(p => [...document.querySelectorAll(`[data-kf-key="${p}"]`)].map(k => +k.dataset.t), prop);
  const x0 = await posX();

  // ⏱ Position X → คีย์แรกที่ 0 · ไปที่ 1 วิ แก้ X → คีย์ที่สองอัตโนมัติ
  await cg.click('[data-kf-watch="x"]');
  ok('stopwatch creates the first key at the playhead', JSON.stringify(await keys('x')) === '[0]' && await cg.evaluate(() => document.querySelector('#pos-x').classList.contains('is-keyed')));
  await seekTo(1000);
  ok('clicking the ruler moves the playhead (snapped to frames)', /00:01\.0/.test(await cg.textContent('#kf-time')), await cg.textContent('#kf-time'));
  await cg.fill('#pos-x', String(x0 + 400)); await cg.press('#pos-x', 'Enter'); await cg.waitForTimeout(200);
  const k2 = await keys('x');
  ok('editing a keyed value adds a key at the playhead (auto-key)', k2.length === 2 && Math.abs(k2[1] - 1000) < 40, JSON.stringify(k2));
  await seekTo(500);
  const mid = await posX();
  ok('in-between frames are interpolated', mid > x0 + 20 && mid < x0 + 380, `${x0} → ${mid} → ${x0 + 400}`);
  const canvasMoves = await cg.evaluate(() => { const c = document.querySelector('#preview'); return c.toDataURL().length; });
  await seekTo(0); const atZero = await cg.evaluate(() => document.querySelector('#preview').toDataURL().length);
  ok('canvas preview follows the playhead', canvasMoves !== atZero);

  // ลากคีย์ที่ 1 วิ ไป ~1.5 วิ
  const key = cg.locator('[data-kf-key="x"]').nth(1), kb = await key.boundingBox(), rr = await cg.locator('#kf-ruler').boundingBox();
  await cg.mouse.move(kb.x + kb.width / 2, kb.y + kb.height / 2); await cg.mouse.down();
  await cg.mouse.move(kb.x + rr.width * 500 / 3000, kb.y + kb.height / 2, { steps: 6 }); await cg.mouse.up(); await cg.waitForTimeout(150);
  const k3 = await keys('x');
  ok('dragging a key re-times it', Math.abs(k3[1] - 1500) < 70, JSON.stringify(k3));
  ok('dragged key stays selected (easing editable)', await cg.evaluate(() => !document.querySelector('#kf-ease').disabled && !!document.querySelector('.kf-key.is-selected')));
  await cg.selectOption('#kf-ease', 'hold');
  ok('easing can be set per key (Hold shown in amber)', await cg.evaluate(() => document.querySelector('.kf-key.is-selected')?.classList.contains('is-hold')));
  await cg.locator('#preview').evaluate(el => el.blur()); await cg.evaluate(() => document.activeElement.blur());
  await cg.keyboard.press('Delete'); await cg.waitForTimeout(150);
  ok('Delete removes the selected key (not the layer)', (await keys('x')).length === 1 && (await cg.locator('#kf-rows .is-layer').count()) >= 4);
  await cg.click('#undo'); await cg.waitForTimeout(150);
  ok('undo brings the key back', (await keys('x')).length === 2);
  ok('clicking a key jumps the playhead to it', await (async () => { await cg.locator('[data-kf-key="x"]').nth(1).click(); const k = (await keys('x'))[1]; const t = await cg.textContent('#kf-time'); return Math.abs(parseFloat(t.slice(3)) * 1000 - k) < 15; })());
  await cg.locator('[data-kf-key="x"]').nth(1).click(); await cg.click('[data-kf-here="x"]');
  ok('◆ at the playhead toggles a key off', (await keys('x')).length === 1);

  // Preset บนชิ้นอื่น
  await cg.click('#kf-rows .is-layer >> nth=2 >> .kf-name'); await seekTo(0);
  await cg.selectOption('#kf-preset', 'fly-left');
  ok('preset "fly in from left" adds X and opacity keys', (await keys('x')).length === 2 && (await keys('opacity')).length === 2, JSON.stringify([await keys('x'), await keys('opacity')]));
  ok('layer row summarises its keys', await cg.evaluate(() => document.querySelectorAll('#kf-rows .is-layer.is-selected .kf-key.is-sum').length >= 2));
  await cg.click('#kf-addkey');
  ok('"key all" keys every property', (await cg.evaluate(() => document.querySelectorAll('[data-kf-watch].is-on').length)) === 7);

  // เล่น / หยุด / ความยาว / วน
  await cg.click('#kf-start'); await cg.click('#kf-play'); await cg.waitForTimeout(500);
  const tPlay = await cg.textContent('#kf-time');
  ok('play runs the timeline', tPlay !== '00:00.00' && await cg.evaluate(() => document.querySelector('#kf-play').classList.contains('is-on')), tPlay);
  await cg.keyboard.press('Space'); await cg.waitForTimeout(100);
  const tA = await cg.textContent('#kf-time'); await cg.waitForTimeout(300);
  ok('Space pauses', tA === await cg.textContent('#kf-time') && !(await cg.evaluate(() => document.querySelector('#kf-play').classList.contains('is-on'))));
  await cg.fill('#kf-duration', '1'); await cg.press('#kf-duration', 'Enter'); await cg.check('#kf-loop');
  await cg.click('#kf-start'); await cg.click('#kf-play'); await cg.waitForTimeout(1500);
  ok('loop keeps playing past the end', await cg.evaluate(() => document.querySelector('#kf-play').classList.contains('is-on')));
  await cg.click('#kf-play'); await cg.uncheck('#kf-loop'); await cg.click('#kf-start'); await cg.click('#kf-play'); await cg.waitForTimeout(1500);
  ok('without loop it stops at the end', !(await cg.evaluate(() => document.querySelector('#kf-play').classList.contains('is-on'))) && (await cg.textContent('#kf-time')) === '00:01.00', await cg.textContent('#kf-time'));
  await cg.fill('#kf-duration', '3'); await cg.press('#kf-duration', 'Enter'); await cg.click('#kf-start');
  await cg.screenshot({ path: S + '/cgkeyframes.png' });

  // สตูดิโอได้คีย์เฟรมไปด้วย · Take แล้วแอนิเมชันเริ่มนับจากตอนขึ้นจอ
  ok('studio receives keyframes', await until(() => p.evaluate(() => { const i = window.webmix.inputs.find(x => x.type === 'cg'); return i && i.cg.design.scenes.some(s => s.elements.some(e => e.anim?.opacity)); })));
  await cg.selectOption('#transition-in', 'cut').catch(() => {});
  await cg.click('#take');
  ok('Take starts the animation clock in the studio', await until(() => p.evaluate(() => { const i = window.webmix.inputs.find(x => x.type === 'cg'); return !!i.cg.onAirAt && window.WebMixCG.animating(i.cg.design, i.cg.onAirSceneId, performance.now() - i.cg.onAirAt); })));
  ok('animation settles after it ends', await until(() => p.evaluate(() => { const i = window.webmix.inputs.find(x => x.type === 'cg'); return !window.WebMixCG.animating(i.cg.design, i.cg.onAirSceneId, performance.now() - i.cg.onAirAt); }), 5000));

  // ข้อมูลไม่ถูกต้องถูกกรองทิ้ง
  ok('sanitizer clamps and sorts keys, drops junk', await cg.evaluate(() => {
    const d = window.WebMixCG.sanitize({ schemaVersion: 2, scenes: [{ elements: [{ type: 'shape', anim: { x: [{ t: 900, v: 10 }, { t: 100, v: 'x' }, { t: 100, v: 5, e: 'bogus' }, { t: -5, v: 1 }], evil: [{ t: 1, v: 1 }], opacity: [{ t: 0, v: 500 }] } }], timeline: { duration: 999999, loop: 1 } }] });
    const a = d.scenes[0].elements[0].anim;
    return JSON.stringify(a.x) === '[{"t":0,"v":1,"e":"ease"},{"t":100,"v":5,"e":"ease"},{"t":900,"v":10,"e":"ease"}]' && !a.evil && a.opacity[0].v === 100 && d.scenes[0].timeline.duration === 60000 && d.scenes[0].timeline.loop === true;
  }));
  ok('icons are one SVG line set (no text glyphs)', await cg.evaluate(() => document.querySelectorAll('svg.ic').length > 20 && !/[↶↷＋⏮⏱◆⌫↖▭▧≋🔒◉○⧉]/u.test(document.body.innerText)));
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
