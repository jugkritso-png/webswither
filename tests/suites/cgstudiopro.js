// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// CG Studio มาตรฐานสตูดิโอ: แอนิเมชันขาออก (จุด Out · Clear เล่นขาออกก่อนเอาออก · Clear ซ้ำ = ออกทันที) · ดูดแนว + เส้นช่วย
// · ลูกศรขยับ · ปุ่มจัดชิด · Ctrl+C / Ctrl+V / Ctrl+D · เส้นขอบตัวอักษร
const { chromium } = require('playwright');
const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 120)); } return false; };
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
  const sel = () => cg.evaluate(() => { const v = id => +document.querySelector(id).value; return { x: v('#pos-x'), y: v('#pos-y'), w: v('#pos-w'), h: v('#pos-h') }; });
  const count = () => cg.locator('#element-tree .element-row').count();

  // ลูกศร / จัดชิด
  await cg.click('[data-add="shape"]'); const s0 = await sel();
  await cg.locator('#preview').click({ position: { x: 5, y: 5 } }); await cg.click('#element-tree .element-row >> nth=0');
  await cg.keyboard.press('ArrowRight'); await cg.keyboard.press('Shift+ArrowDown');
  let s1 = await sel(); ok('arrow keys nudge 1 px, Shift+arrow 10 px', s1.x === s0.x + 1 && s1.y === s0.y + 10, JSON.stringify([s0, s1]));
  await cg.click('[data-align=center]'); await cg.click('[data-align=bottom]');
  s1 = await sel(); ok('align buttons centre / bottom in the frame', s1.x === Math.round((1920 - s1.w) / 2) && s1.y === 1080 - s1.h, JSON.stringify(s1));
  await cg.click('[data-align=left]'); await cg.click('[data-align=top]'); s1 = await sel(); ok('align left / top', s1.x === 0 && s1.y === 0);

  // ดูดแนวกึ่งกลางเฟรม + เส้นช่วย · Alt ปิด
  await cg.click('[data-align=center]'); await cg.click('[data-align=middle]');
  const box = await cg.locator('#selection-box').boundingBox(), st = await cg.locator('#preview').boundingBox(), k = st.width / 1920;
  await cg.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await cg.mouse.down();
  await cg.mouse.move(box.x + box.width / 2 + 40 * k, box.y + box.height / 2 + 3 * k, { steps: 4 });
  await cg.mouse.move(box.x + box.width / 2 + 4 * k, box.y + box.height / 2 + 3 * k, { steps: 4 });
  const guides = await cg.locator('#snap-guides i').count();
  await cg.mouse.up(); s1 = await sel();
  ok('dragging near the centre snaps back to it', s1.x === Math.round((1920 - s1.w) / 2) && s1.y === Math.round((1080 - s1.h) / 2), JSON.stringify(s1));
  ok('snap shows guide lines while dragging, hides after', guides >= 1 && (await cg.locator('#snap-guides i').count()) === 0, String(guides));
  const b2 = await cg.locator('#selection-box').boundingBox();
  await cg.keyboard.down('Alt'); await cg.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2); await cg.mouse.down();
  await cg.mouse.move(b2.x + b2.width / 2 + 4 * k, b2.y + b2.height / 2, { steps: 3 }); await cg.mouse.up(); await cg.keyboard.up('Alt');
  const s2 = await sel(); ok('holding Alt turns snapping off', Math.abs(s2.x - s1.x - 4) <= 1, `${s1.x}→${s2.x}`);

  // คัดลอก / วาง / ทำซ้ำ
  const n0 = await count();
  await cg.keyboard.press('Control+c'); await cg.keyboard.press('Control+v');
  ok('Ctrl+C / Ctrl+V pastes a copy (offset 30 px)', (await count()) === n0 + 1 && (await sel()).x === s2.x + 30);
  await cg.keyboard.press('Control+d'); ok('Ctrl+D duplicates', (await count()) === n0 + 2);
  await cg.locator('.scene-tabs [data-add-scene], #add-scene').first().click(); await cg.waitForTimeout(150);
  await cg.keyboard.press('Control+v'); ok('paste works across scenes', (await count()) === 1);

  // เส้นขอบตัวอักษร
  await cg.click('[data-add="text"]'); await cg.locator('#preview').click({ position: { x: 5, y: 5 } }); await cg.click('#element-tree .element-row:has-text("ข้อความ")');
  await cg.fill('#text-stroke', '6'); await cg.press('#text-stroke', 'Enter');
  const stroke = await cg.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 1920; c.height = 1080; const g = c.getContext('2d');
    const el = { type: 'text', transform: { x: 0, y: 0, width: 1920, height: 1080 }, style: { color: '#ffffff', fontSize: 300, align: 'center', vAlign: 'middle', strokeWidth: 10, strokeColor: '#00ff00' }, content: { value: 'HI' } };
    window.WebMixCG.draw(g, { schemaVersion: 2, scenes: [{ id: 's', elements: [el] }], activeSceneId: 's' }, 1920, 1080, {});
    const d = g.getImageData(0, 0, 1920, 1080).data; let green = 0, white = 0;
    for (let i = 0; i < d.length; i += 64) { if (d[i + 3] > 200 && d[i + 1] > 200 && d[i] < 80) green++; if (d[i] > 240 && d[i + 1] > 240 && d[i + 2] > 240) white++; }
    return { green, white };
  });
  ok('text stroke draws an outline around the fill', stroke.green > 30 && stroke.white > 30, JSON.stringify(stroke));
  ok('stroke setting is saved', await until(() => p.evaluate(() => window.webmix.inputs.find(i => i.type === 'cg').cg.design.scenes.some(s => s.elements.some(e => e.style?.strokeWidth === 6)))));

  // แอนิเมชันขาออก
  const lt = await cg.evaluate(() => { const sc = { elements: [{ anim: { x: [{ t: 0, v: 0 }, { t: 2000, v: 1 }] } }], timeline: { duration: 2000, outAt: 1000 } }, L = window.WebMixCG.localTime;
    return [L(sc, 500), L(sc, 5000), L(sc, undefined), L(sc, 5000, 300), L(sc, 5000, 9000), L({ ...sc, timeline: { duration: 2000, outAt: 1000, loop: true } }, 1500)]; });
  ok('out point: hold at Out, Clear plays Out→end, loop stays before Out', JSON.stringify(lt) === JSON.stringify([500, 1000, 1000, 1300, 2000, 500]), JSON.stringify(lt));
  await cg.click('#element-tree .element-row >> nth=0'); await cg.selectOption('#kf-preset', 'fade-out'); await cg.waitForTimeout(100);
  const rr = await cg.locator('#kf-ruler').boundingBox(); await cg.mouse.click(rr.x + rr.width * 0.5, rr.y + rr.height / 2);
  await cg.click('#kf-setout');
  ok('Out button marks the timeline', await cg.evaluate(() => !document.querySelector('#kf-outmark').hidden && document.querySelector('#kf-setout').classList.contains('is-on')));
  ok('Out point is sent to WebMix', await until(() => p.evaluate(() => { const d = window.webmix.inputs.find(i => i.type === 'cg').cg.design; return d.scenes.find(s => s.id === d.activeSceneId).timeline.outAt === 1500; })));
  await cg.screenshot({ path: S + '/cgstudiopro.png' });
  await cg.click('#take'); await until(() => p.evaluate(() => window.webmix.ovl.some(c => c.on)));
  await p.waitForTimeout(300); await cg.click('#clear');
  ok('Clear plays the out animation first (graphic stays on)', await until(() => p.evaluate(() => { const i = window.webmix.inputs.find(x => x.type === 'cg'); return !!i.cg.outStart && window.webmix.ovl.some(c => c.on && c.inputId === i.id); }), 2000));
  ok('studio tells the operator', await until(() => cg.evaluate(() => /out animation|ขาออก/i.test(document.querySelector('#toast').textContent)), 2000));
  ok('graphic leaves after the out animation ends', await until(() => p.evaluate(() => !window.webmix.ovl.some(c => c.on)), 4000));
  await cg.click('#take'); await until(() => p.evaluate(() => window.webmix.ovl.some(c => c.on)));
  await cg.click('#clear'); await p.waitForTimeout(150); await cg.click('#clear');
  ok('pressing Clear again removes it at once', await until(() => p.evaluate(() => !window.webmix.ovl.some(c => c.on)), 700));
  await cg.click('#kf-setout'); ok('pressing Out again at the same spot removes it', await cg.evaluate(() => document.querySelector('#kf-outmark').hidden));
  // ภาษาตามที่ตั้งใน WebMix: CG Studio ที่เปิดอยู่สลับตามทันที ไม่ต้องเปิดใหม่
  await p.evaluate(() => window.WebMix.i18n.setLang('en'));
  ok('CG Studio follows the WebMix language setting live (English)', await until(() => cg.evaluate(() => document.documentElement.lang === 'en' && window.WebMix.i18n.lang === 'en' && /Add building block/i.test(document.body.innerText) && !window.WebMix.i18n.leftovers().length), 4000),
    await cg.evaluate(() => JSON.stringify(window.WebMix.i18n.leftovers().slice(0, 5))));
  await p.evaluate(() => window.WebMix.i18n.setLang('th'));
  ok('…and back to Thai', await until(() => cg.evaluate(() => document.documentElement.lang === 'th' && /ข้อความ/.test(document.body.innerText)), 4000));
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
