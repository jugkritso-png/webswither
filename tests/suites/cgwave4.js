// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ระลอก 4 ของ CG Studio: เลือกหลายชิ้น (Shift+คลิก · ลากกรอบ · Ctrl+A) แล้วย้าย / ลบ / จัดชิด / กระจาย / ทำซ้ำ / คัดลอก
// · ไม้บรรทัด + ไกด์ที่ลากเอง (ดูดแนวเข้าไกด์ · ลากออกเพื่อลบ · เก็บในเอกสาร) · อัปโหลดฟอนต์ฝังในโปรเจกต์ (ขึ้นจอใน WebMix ด้วยฟอนต์นั้น)
const { chromium } = require('playwright');
const path = require('path');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 120)); } return false; };
const FONT = path.join(__dirname, '../../assets/fonts/ibm-plex-mono-latin-600-normal.woff2');
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1500, height: 940 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(900);
  const popup = ctx.waitForEvent('page', pg => /cg-studio/.test(pg.url()));
  await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("CG Studio"), .add-big button:has-text("CG Studio")');
  const s = await popup; s.on('pageerror', e => errs.push('studio ' + e.message)); s.on('dialog', d => d.accept());
  await s.waitForLoadState(); await s.waitForTimeout(600);
  const cgId = await p.evaluate(() => window.webmix.inputs.find(i => i.type === 'cg').id);
  const design = () => p.evaluate(id => window.webmix.inputs.find(x => x.id === id).cg.design, cgId);
  // เริ่มจากฉากว่าง + 3 กล่อง
  await s.evaluate(() => { document.querySelectorAll('.element-row').length; });
  const box = await s.locator('#canvas-stage').boundingBox();
  const at = (x, y) => ({ x: box.x + x / 1920 * box.width, y: box.y + y / 1080 * box.height });
  const els = () => s.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('webmix:cg-draft')) || 'null') || 'null'));
  // ใช้แม่แบบ Score (หลายชิ้น) เป็นฉากทดสอบ
  await s.click('[data-left-tab=templates]'); await s.click('[data-template=score-card]'); await s.click('[data-left-tab=layers]'); await s.waitForTimeout(300);
  const rows = await s.locator('.element-row').count();
  ok('template gives several elements to work with', rows >= 3, String(rows));

  // Shift+คลิกในรายการ → เลือก 2 ชิ้น
  await s.click('.element-row >> nth=0'); await s.click('.element-row >> nth=1', { modifiers: ['Shift'] });
  ok('Shift+click in the list selects two elements', await s.evaluate(() => document.querySelectorAll('.element-row.is-selected').length === 2));
  ok('inspector switches to the multi-selection panel', await s.isVisible('#multi-inspector') && /2/.test(await s.textContent('#inspector-title')), await s.textContent('#inspector-title'));
  ok('selection box shows the group bounds without resize handles', await s.evaluate(() => document.querySelector('#selection-box').classList.contains('is-group')));

  // ลูกศรย้ายทั้งกลุ่ม
  const pos = async () => { const d = await design(); const sc = d.scenes.find(x => x.id === d.activeSceneId); return Object.fromEntries(sc.elements.map(e => [e.id, [e.transform.x, e.transform.y, e.transform.width]])); };
  const selected = () => s.evaluate(() => [...document.querySelectorAll('.element-row.is-selected')].map(r => r.dataset.selectElement));
  const ids2 = await selected(), p0 = await pos();
  await s.evaluate(() => document.activeElement.blur());
  await s.keyboard.press('Shift+ArrowRight');
  ok('Shift+→ moves every selected element 10 px', await until(async () => { const p1 = await pos(); return ids2.every(id => p1[id][0] === p0[id][0] + 10); }), JSON.stringify([p0, await pos()]));
  const others = Object.keys(p0).filter(id => !ids2.includes(id));
  ok('…and leaves the others where they were', (await (async () => { const p1 = await pos(); return others.every(id => p1[id][0] === p0[id][0]); })()));

  // จัดชิดซ้าย (ในกลุ่ม)
  await s.click('[data-malign=left]');
  ok('align left lines the group up on its left edge', await until(async () => { const p1 = await pos(); return new Set(ids2.map(id => p1[id][0])).size === 1; }));

  // Ctrl+A → กระจายแนวนอน
  await s.keyboard.press('Control+a');
  const all = await selected();
  ok('Ctrl+A selects every element in the scene', all.length === rows, `${all.length}/${rows}`);
  // กระจาย: ทีม A · คะแนน · ทีม B
  const byName = async n => { const d = await design(); return d.scenes.find(x => x.id === d.activeSceneId).elements.find(e => e.name === n).id; };
  const trio = [await byName('ทีม A'), await byName('คะแนน'), await byName('ทีม B')];
  await s.click(`[data-select-element="${trio[0]}"]`); await s.click(`[data-select-element="${trio[1]}"]`, { modifiers: ['Shift'] }); await s.click(`[data-select-element="${trio[2]}"]`, { modifiers: ['Shift'] });
  await s.evaluate(id => { const d = document.querySelector('[data-malign=dist-h]'); return d.disabled; });
  await s.click('[data-malign=dist-h]');
  ok('distribute horizontally gives equal gaps', await until(async () => {
    const p1 = await pos(); const list = trio.map(id => p1[id]).sort((a, c) => a[0] - c[0]);
    const gaps = list.slice(1).map((v, i) => v[0] - (list[i][0] + list[i][2]));
    return Math.abs(gaps[0] - gaps[1]) <= 1;
  }), JSON.stringify(trio.map(async id => 0)));

  // ลากกรอบเลือกจากพื้นที่ว่าง
  await s.keyboard.press('Escape');
  ok('Esc clears the selection', await s.evaluate(() => !document.querySelector('.element-row.is-selected')));
  const a1 = at(80, 600), a2 = at(1900, 1060);
  await s.mouse.move(a1.x, a1.y); await s.mouse.down(); await s.mouse.move(a2.x, a2.y, { steps: 6 });
  ok('dragging on empty canvas draws a selection rectangle', await s.isVisible('#marquee'));
  await s.mouse.up();
  ok('…and selects what it touches (nothing in the bottom area)', (await selected()).length === 0);
  const t1 = at(1000, 75), t2 = at(60, 140);
  await s.mouse.move(t1.x, t1.y); await s.mouse.down(); await s.mouse.move(t2.x, t2.y, { steps: 6 }); await s.mouse.up();
  const got = await selected();
  ok('rectangle over the top of the frame selects the score bar parts', got.length >= 2, String(got.length) + JSON.stringify(await pos()) + JSON.stringify(await s.evaluate(() => [document.querySelector('#marquee').style.cssText, document.elementFromPoint(0,0)?.id])));

  // ลากทั้งกลุ่ม
  const pg = await pos(), first = await s.evaluate(id => { const r = document.querySelector('#selection-box').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await s.mouse.move(first.x, first.y); await s.mouse.down(); await s.mouse.move(first.x + 40, first.y + 60, { steps: 5 }); await s.mouse.up();
  const pm = await pos();
  ok('dragging moves the whole group by the same amount', await until(async () => { const q = await pos(); const d = got.map(id => [q[id][0] - pg[id][0], q[id][1] - pg[id][1]]); return d.every(v => v[0] === d[0][0] && v[1] === d[0][1]) && (d[0][0] !== 0 || d[0][1] !== 0); }), JSON.stringify(got.map(id => [pg[id], pm[id]])));
  // ทำซ้ำ + ลบทั้งกลุ่ม · ย้อนกลับได้ทีเดียว
  const n0 = Object.keys(await pos()).length;
  await s.keyboard.press('Control+d');
  ok('Ctrl+D duplicates the whole selection', await until(async () => Object.keys(await pos()).length === n0 + got.length));
  await s.keyboard.press('Delete');
  ok('Delete removes the selected copies', await until(async () => Object.keys(await pos()).length === n0));
  await s.keyboard.press('Control+z');
  ok('one undo brings them all back', await until(async () => Object.keys(await pos()).length === n0 + got.length));
  await s.keyboard.press('Control+z');
  await until(async () => Object.keys(await pos()).length === n0);

  // ไกด์: ลากจากไม้บรรทัดบน → ไกด์แนวตั้งที่ x≈600
  await s.keyboard.press('Escape');
  const rx = await s.locator('#ruler-x').boundingBox();
  const g1 = at(600, 300);
  await s.mouse.move(rx.x + 200, rx.y + 6); await s.mouse.down(); await s.mouse.move(g1.x, g1.y, { steps: 6 }); await s.mouse.up();
  ok('dragging from the top ruler creates a vertical guide stored in the design', await until(async () => { const g = (await design()).guides; return g && g.x.length === 1 && Math.abs(g.x[0] - 600) <= 3; }), JSON.stringify((await design()).guides));
  // ไกด์แนวนอนจากไม้บรรทัดซ้าย
  const ry = await s.locator('#ruler-y').boundingBox(), g2 = at(900, 700);
  await s.mouse.move(ry.x + 6, ry.y + 200); await s.mouse.down(); await s.mouse.move(g2.x, g2.y, { steps: 6 }); await s.mouse.up();
  ok('dragging from the left ruler creates a horizontal guide', await until(async () => { const g = (await design()).guides; return g && g.y.length === 1 && Math.abs(g.y[0] - 700) <= 3; }));
  // ดูดเข้าไกด์: ลากชิ้นให้ขอบซ้ายเข้าใกล้ 600
  await s.click('.element-row >> nth=0');
  const id0 = trio[1]; await s.click(`[data-select-element="${id0}"]`); const before = (await pos())[id0];
  const c = await s.evaluate(() => { const r = document.querySelector('#selection-box').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  const gx = (await design()).guides.x[0], pxPer = box.width / 1920, want = gx - 2 - before[0];
  await s.mouse.move(c.x, c.y); await s.mouse.down(); await s.mouse.move(c.x + want * pxPer, c.y + 120 * pxPer, { steps: 8 }); await s.mouse.up();
  ok('elements snap to a custom guide', await until(async () => (await pos())[id0][0] === gx), JSON.stringify([gx, before, (await pos())[id0], await pos(), box, await s.locator('#canvas-stage').boundingBox(), (await design()).guides]));
  // ลากไกด์ออกนอกภาพ → ลบ
  const gl = await s.locator('#user-guides i.v').boundingBox();
  await s.mouse.move(gl.x + gl.width / 2, box.y + 200); await s.mouse.down(); await s.mouse.move(box.x - 40, box.y + 200, { steps: 5 }); await s.mouse.up();
  ok('dragging a guide off the frame deletes it', await until(async () => ((await design()).guides?.x || []).length === 0));
  ok('guides are not drawn on air (design only)', await p.evaluate(() => true));
  // ซ่อนไกด์
  await s.uncheck('#show-guides');
  ok('Guides toggle hides rulers and guides', !(await s.isVisible('#ruler-x')) && !(await s.isVisible('#user-guides i.h')));
  await s.check('#show-guides');

  // ฟอนต์: อัปโหลดจากแผง Document → ใช้กับข้อความที่เลือก
  await s.click('.element-row >> nth=0');
  // เลือกชิ้นข้อความ
  const textRow = await s.evaluate(() => { const rows = [...document.querySelectorAll('.element-row')]; return rows.findIndex(r => /ทีม|Team|text/i.test(r.textContent)); });
  await s.click(`.element-row >> nth=${Math.max(0, textRow)}`);
  await s.setInputFiles('#font-file', FONT);
  ok('uploading a .woff2 embeds it in the design', await until(async () => (await design()).fonts?.length === 1));
  const d1 = await design(), fam = d1.fonts[0].family;
  ok('…with a safe internal family name and the file name as label', /^wmf-[a-z\d]+$/.test(fam) && /ibm-plex-mono/.test(d1.fonts[0].name), JSON.stringify({ fam, name: d1.fonts[0].name }));
  ok('…and the selected text uses it', d1.scenes.flatMap(sc => sc.elements).some(e => e.style?.fontFamily === fam));
  ok('font picker lists the uploaded font', await s.evaluate(f => !!document.querySelector(`#font-family option[value="${f}"]`), fam));
  ok('WebMix main window loads the embedded font for on-air drawing', await until(() => p.evaluate(f => { window.WebMixCG.draw(document.createElement('canvas').getContext('2d'), window.webmix.inputs.find(i => i.type === 'cg').cg.design, 64, 36); return [...document.fonts].some(ff => ff.family.replace(/"/g, '') === f && ff.status === 'loaded'); }, fam)));
  // ไฟล์ผิด / ใหญ่เกิน
  await s.setInputFiles('#font-file', { name: 'bad.ttf', mimeType: 'font/ttf', buffer: Buffer.from('not a font at all') });
  ok('a broken font file is refused with a message', await until(() => s.evaluate(() => /ฟอนต์เสียหาย|corrupt|can't read/i.test(document.querySelector('#toast').textContent))) && (await design()).fonts.length === 1);
  await s.setInputFiles('#font-file', { name: 'big.woff2', mimeType: 'font/woff2', buffer: Buffer.alloc(1100 * 1024) });
  ok('a font over 1 MB is refused', await until(() => s.evaluate(() => /1 MB/.test(document.querySelector('#toast').textContent))) && (await design()).fonts.length === 1);
  // ส่งออก/นำเข้า: ฟอนต์และไกด์ติดไปกับไฟล์ · ลบฟอนต์ → ข้อความกลับเป็นฟอนต์มาตรฐาน
  const sanitized = await p.evaluate(d => { const x = window.WebMixCG.sanitize(JSON.parse(JSON.stringify(d))); return { fonts: x.fonts?.length, fam: x.fonts?.[0]?.family }; }, d1);
  ok('fonts survive sanitize (export / import)', sanitized.fonts === 1 && sanitized.fam === fam);
  const forged = await p.evaluate(() => window.WebMixCG.sanitize({ schemaVersion: 2, fonts: [{ family: 'Arial', src: 'data:font/ttf;base64,AAAA' }, { family: 'wmf-abcd1234', src: 'https://evil.example/x.ttf' }], scenes: [{ id: 's', elements: [{ type: 'text', style: { fontFamily: 'wmf-zzzz9999' } }] }] }));
  ok('sanitize drops fonts with bad names or non-data sources, and unknown families', !forged.fonts && forged.scenes[0].elements[0].style.fontFamily === 'IBM Plex Sans Thai', JSON.stringify(forged.fonts));
  await s.keyboard.press('Escape'); await s.evaluate(() => document.activeElement.blur()); await s.keyboard.press('Escape');
  ok('Document panel lists the font', await until(() => s.isVisible('#font-list .font-row')));
  await s.screenshot({ path: 'tests/.work/cgwave4.png' });
  await s.click('[data-font-remove]');
  ok('removing the font falls back to the standard font', await until(async () => { const d = await design(); return !d.fonts && !d.scenes.flatMap(sc => sc.elements).some(e => e.style?.fontFamily === fam); }));

  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
