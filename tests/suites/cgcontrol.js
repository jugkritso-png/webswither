// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ระลอก 2: แผงควบคุมกราฟิก CG (หน้าต่างแยก cg-control.html)
// · ช่องแก้สด: พิมพ์ + Enter → จอเปลี่ยนทันที · ปุ่ม ±1 · ขึ้นจอ / เอาลง จากแผง
// · ตัวจับเวลาแบบกดเริ่มเอง: เริ่ม / หยุด / ±10 วิ / ตั้งใหม่ · ถัดไปเล่นขาออกก่อน · ปุ่ม F ไม่ทับมาโคร
// · CG Studio ตั้งช่องแก้สด / ปุ่มลัด / เริ่มนับเองได้ · ไฟล์เก่าเปิดได้ · ภาษาอังกฤษ · รีโมตมือถือ
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 120)); } return false; };
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(900);

  // ไฟล์ CG 2 ไฟล์: (1) แถบชื่อ [มีขาออก] + สกอร์ [F3, ตัวจับเวลากดเริ่มเอง]  (2) ป้ายประกาศ
  await p.evaluate(async () => {
    const api = window.WebMixCG;
    const lt = api.createTemplate('lower-third').scenes[0], sb = api.createTemplate('score-card').scenes[0], cd = api.createTemplate('countdown').scenes[0];
    const txt = lt.elements.filter(e => e.type === 'text');
    txt[0].field = { key: 'guest', label: 'ชื่อแขก', kind: 'text' };
    const sbt = sb.elements.filter(e => e.type === 'text');
    sbt[1].field = { key: 'score', label: 'คะแนน', kind: 'number' }; sbt[1].content.value = '0';
    const timer = cd.elements.find(e => e.type === 'timer'); timer.content.start = 'manual'; timer.content.seconds = 300; timer.id = 'tm1';
    lt.anim = undefined; txt[0].anim = { opacity: [{ t: 0, v: 0 }, { t: 300, v: 100 }, { t: 1200, v: 100 }, { t: 1500, v: 0 }] };
    const doc1 = { ...api.defaults(), name: 'รายการเช้า', scenes: [
      { ...lt, id: 'sA', name: 'แถบชื่อ', timeline: { duration: 1500, outAt: 1200 } },
      { id: 'sB', name: 'สกอร์', hotkey: 'F3', elements: [...sb.elements, timer] }], activeSceneId: 'sA' };
    const doc2 = { ...api.defaults(), name: 'ประกาศ', scenes: [{ ...api.createTemplate('top-banner').scenes[0], id: 'sC', name: 'ป้ายบน' }], activeSceneId: 'sC' };
    // ไฟล์เก่า (ไม่มี field / hotkey / start) ต้องเปิดได้
    const old = { schemaVersion: 2, name: 'แบบเก่า', scenes: [{ id: 'old', name: 'เก่า', elements: [{ type: 'timer', content: { mode: 'down', seconds: 10 } }] }] };
    const dt = new DataTransfer();
    for (const [n, d] of [['a.webmix-cg.json', doc1], ['b.webmix-cg.json', doc2], ['old.json', old]]) dt.items.add(new File([JSON.stringify({ app: 'webmix-cg', document: d })], n, { type: 'application/json' }));
    const el = document.querySelector('#pgm-canvas'), rc = el.getBoundingClientRect();
    const opt = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rc.left + 9, clientY: rc.top + 9 };
    el.dispatchEvent(new DragEvent('dragenter', opt)); el.dispatchEvent(new DragEvent('dragover', opt)); el.dispatchEvent(new DragEvent('drop', opt));
  });
  await until(() => p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'cg').length === 3));
  const ids = await p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'cg').map(i => i.id));
  const [A, B, OLD] = ids;
  ok('old CG files without the new options still open', await p.evaluate(id => { const i = window.webmix.inputs.find(x => x.id === id); return i.cg.design.scenes[0].elements[0].content.start === 'take' && !i.cg.design.scenes[0].hotkey; }, OLD));

  // การ์ด CG มีปุ่มเปิดแผงควบคุม
  ok('CG cards have a control panel button', await p.locator('.card [data-card=cgctl]').count() >= 2);
  const url = await p.evaluate(() => window.webmix.cgCtl.url());
  const c = await ctx.newPage(); c.on('pageerror', e => errs.push('ctl ' + e.message));
  await c.setViewportSize({ width: 1280, height: 860 });
  await c.goto(url);
  ok('control panel connects and lists every scene', await until(() => c.evaluate(() => document.querySelectorAll('.card').length === 4 && /เชื่อมต่อ/.test(document.querySelector('#conn').textContent))), await c.evaluate(() => [document.querySelectorAll('.card').length, [...document.querySelectorAll('.card')].map(x => x.dataset.sc).join(','), document.querySelector('#grid').innerText.slice(0, 300)]));
  const air = () => p.evaluate(() => window.webmix.ovl.filter(o => o.on).map(o => { const i = window.webmix.inputs.find(x => x.id === o.inputId); return i ? i.cg.onAirSceneId : '?'; }));
  const design = id => p.evaluate(id => window.webmix.inputs.find(x => x.id === id).cg.design, id);

  // ช่องแก้สด: พิมพ์ (ยังไม่ส่ง) → Enter → เอกสารเปลี่ยน
  await c.click('.card[data-sc=sA]');
  ok('editor shows the live field by its label', await c.locator('#fields label', { hasText: 'ชื่อแขก' }).count() === 1);
  await c.fill('#fields input', 'สมชาย ใจดี');
  ok('typing alone does not change the source yet', !JSON.stringify(await design(A)).includes('สมชาย ใจดี'));
  await c.press('#fields input', 'Enter');
  ok('Enter writes the field into the CG source', await until(async () => JSON.stringify(await design(A)).includes('สมชาย ใจดี')));
  // ขึ้นจอจากแผง → แก้ตอนออกอากาศ → จอเปลี่ยนทันที (ยังออกอากาศอยู่)
  await c.click('#primary');
  ok('primary button takes the scene to air', await until(async () => (await air()).includes('sA')));
  await until(() => c.evaluate(() => /เอาลง/.test(document.querySelector('#primary').textContent)));
  await c.fill('#fields input', 'สมหญิง');
  ok('editing while on air turns the button into “Update”', await until(async () => /อัปเดต/.test(await c.textContent('#primary'))), await c.textContent('#primary'));
  await c.click('#primary');
  ok('Update changes the on-air graphic and keeps it on air', await until(async () => JSON.stringify(await design(A)).includes('สมหญิง') && (await air()).includes('sA')));
  const pix = await p.evaluate(() => { const cv = document.querySelector('#pgm-canvas'); return cv.width > 0; });
  ok('program canvas present', pix);

  // ตัวเลข ±1
  await c.click('.card[data-sc=sB]');
  await c.click('#fields [data-step="1"]'); await c.click('#fields [data-step="1"]'); await c.click('#fields [data-step="-1"]');
  ok('number field: +1 +1 −1 → 1, sent at once', await until(async () => (await design(A)).scenes[1].elements.find(e => e.field?.key === 'score')?.content.value === '1'));

  // ตัวจับเวลา
  await c.click('#timers [data-ta=toggle]');
  ok('timer starts from the panel', await until(() => p.evaluate(id => !!window.webmix.inputs.find(x => x.id === id).cg.timers?.tm1?.running, A)));
  await c.waitForTimeout(1200);
  await c.click('#timers [data-ta=toggle]');
  const t1 = await p.evaluate(id => window.webmix.inputs.find(x => x.id === id).cg.timers.tm1, A);
  ok('…pauses and keeps the elapsed time', !t1.running && t1.base >= 1000 && t1.base < 3000, JSON.stringify(t1));
  await c.click('#timers [data-ta=add]');
  const t2 = await p.evaluate(id => window.webmix.inputs.find(x => x.id === id).cg.timers.tm1, A);
  ok('+10 s adds time to a countdown', Math.abs(t2.base - (t1.base - 10000)) < 5, JSON.stringify(t2));
  ok('the panel shows the remaining time', await until(() => c.evaluate(() => /^0[45]:[0-5]\d$/.test(document.querySelector('#timers .tv').textContent.trim()))), await c.textContent('#timers .tv'));
  await c.click('#timers [data-ta=reset]');
  ok('reset puts it back to the start', await until(async () => (await p.evaluate(id => window.webmix.inputs.find(x => x.id === id).cg.timers.tm1, A)).base === 0 && /05:00/.test(await c.textContent('#timers .tv'))));

  // ถัดไป: A(แถบชื่อ, มีขาออก) → B(สกอร์) ในแหล่งเดียวกัน → ขาออกก่อนแล้วค่อยสลับ
  await p.evaluate(id => { window.webmix.cgCtl.cursor = { inputId: id, sceneId: 'sA' }; }, A);
  await c.click('#next');
  ok('Next plays the out animation of the current graphic first', await until(() => p.evaluate(id => !!window.webmix.inputs.find(x => x.id === id).cg.outStart, A), 1500));
  ok('…then the next scene goes on air', await until(async () => JSON.stringify(await air()) === '["sB"]', 2500), JSON.stringify(await air()));
  ok('the panel marks it on air', await until(() => c.evaluate(() => !!document.querySelector('.card.on[data-sc=sB]'))));
  // ถัดไปข้ามแหล่งภาพ: B → C (B ไม่มีขาออก = เอาลงทันที)
  await c.keyboard.press('ArrowRight');
  ok('Next across sources takes the next one off and the following one on', await until(async () => JSON.stringify(await air()) === '["sC"]'), JSON.stringify(await air()));
  await c.click('#prev');
  ok('Previous goes back one', await until(async () => JSON.stringify(await air()) === '["sB"]'), JSON.stringify(await air()));
  await c.click('#clearAll');
  ok('Clear all takes every CG off', await until(async () => (await air()).length === 0));

  // ปุ่ม F ในหน้าหลัก: F3 = ขึ้นจอ / กดซ้ำ = เอาลง · มาโครที่ใช้ F3 ได้ก่อน
  await p.click('body', { position: { x: 5, y: 5 } }).catch(() => {});
  await p.keyboard.press('F3');
  ok('F3 in the main window takes the scene that uses F3', await until(async () => JSON.stringify(await air()) === '["sB"]'));
  await p.keyboard.press('F3');
  ok('…and F3 again takes it off', await until(async () => (await air()).length === 0));
  await p.evaluate(() => { window.webmix.macros.push({ id: 'mF3', name: 'M3', key: 'F3', at: '', steps: [{ a: 'wait', ms: 50 }] }); window.__ran = 0; });
  await p.evaluate(() => { const orig = window.webmix.macros[0]; window.__macro = orig; });
  await p.keyboard.press('F3'); await p.waitForTimeout(400);
  ok('a macro on F3 wins over the CG hotkey', (await air()).length === 0);
  await p.evaluate(() => { window.webmix.macros.splice(window.webmix.macros.findIndex(m => m.id === 'mF3'), 1); });
  // F3 จากหน้าต่างแผงควบคุม
  await c.keyboard.press('F3');
  ok('F keys also work from the control window', await until(async () => JSON.stringify(await air()) === '["sB"]'));
  await c.keyboard.press('F3'); await until(async () => (await air()).length === 0);

  // รีโมตมือถือ: สถานะ CG + คำสั่งถัดไป / ตัวจับเวลา
  const r = await p.evaluate(id => { const st = window.webmix.remoteCtl?.state?.(); return st ? st.inputs.find(i => i.id === id) : null; }, A);
  ok('phone remote state lists the CG manual timer', !!r && Array.isArray(r.tm), JSON.stringify(r));
  await p.evaluate(id => { window.webmix.cgCtl.cursor = { inputId: id, sceneId: 'sA' }; window.webmix.remoteCtl.command({ type: 'r-cmd', cmd: 'cg', v: 'next' }, { role: 'cg', name: 'phone' }); }, A);
  ok('phone remote “Next” (CG role) takes the next graphic', await until(async () => JSON.stringify(await air()) === '["sB"]'), JSON.stringify(await air()));
  const rs = await p.evaluate(id => window.webmix.remoteCtl.state().inputs.find(i => i.id === id), A);
  ok('…and reports the scene on air with its timer', rs.sc === 'สกอร์' && rs.tm.length === 1 && rs.tm[0][0] === 'tm1', JSON.stringify(rs));
  await p.evaluate(id => window.webmix.remoteCtl.command({ type: 'r-cmd', cmd: 'cg', v: 'timer', id, el: 'tm1' }, { role: 'cg', name: 'phone' }), A);
  ok('phone remote starts the CG timer', await until(() => p.evaluate(id => !!window.webmix.inputs.find(x => x.id === id).cg.timers.tm1.running, A)));
  await p.evaluate(id => window.webmix.remoteCtl.command({ type: 'r-cmd', cmd: 'cg', v: 'clear', id }, { role: 'cg', name: 'phone' }), A);
  ok('phone remote clears the CG', await until(async () => (await air()).length === 0));

  // ภาษาอังกฤษ: เปลี่ยนในหน้าหลัก → แผงควบคุมเปลี่ยนตามทันที
  await p.evaluate(() => window.WebMix.i18n.setLang('en'));
  ok('control panel follows the WebMix language (English)', await until(() => c.evaluate(() => document.querySelector('#next').textContent.includes('Next') && !/[\u0E00-\u0E7F]/.test(document.querySelector('.top').innerText))), await c.evaluate(() => document.querySelector('.top').innerText));
  const thaiLeft = await c.evaluate(() => { const out = []; const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { const t = n.textContent.trim(); if (/[\u0E00-\u0E7F]/.test(t) && !n.parentElement.closest('.card .nm, #edName, #edSub, .src-h, #onList, input, textarea')) out.push(t); } return out; });
  ok('…with no Thai left outside user content', thaiLeft.length === 0, JSON.stringify(thaiLeft));
  await c.screenshot({ path: process.env.WORK ? process.env.WORK + '/cgcontrol-en.png' : 'tests/.work/cgcontrol-en.png' });
  await p.evaluate(() => window.WebMix.i18n.setLang('th'));
  await until(() => c.evaluate(() => document.querySelector('#next').textContent.includes('ถัดไป')));
  await c.screenshot({ path: 'tests/.work/cgcontrol-th.png' });

  // ขาดการเชื่อมต่อ → แจ้งชัด
  ok('no horizontal overflow at phone width', await (async () => { await c.setViewportSize({ width: 390, height: 844 }); await c.waitForTimeout(200); return c.evaluate(() => document.documentElement.scrollWidth <= innerWidth); })());

  // CG Studio: ติ๊กช่องแก้สด · ปุ่มลัด · เริ่มนับเอง
  const pp = ctx.waitForEvent('page', pg => /cg-studio/.test(pg.url()));
  await p.locator(`[data-card=rename]`).first().waitFor({ state: 'attached' }).catch(() => {});
  await p.evaluate(id => { const i = window.webmix.inputs.find(x => x.id === id); window.open(new URL('cg-studio.html?channel=' + i.cg.channel, location.href).href, '_blank'); }, B);
  const s = await pp;
  s.on('pageerror', e => errs.push('studio ' + e.message));
  await s.waitForLoadState(); await s.waitForTimeout(700);
  await s.evaluate(() => document.activeElement.blur()); await s.keyboard.press('Escape');
  await s.selectOption('#scene-hotkey', 'F7');
  ok('CG Studio sets a scene hotkey', await until(async () => (await design(B)).scenes[0].hotkey === 'F7'));
  await s.click('.element-row >> nth=0');
  const rows = await s.locator('.element-row').count();
  let fieldSet = false;
  for (let k = 0; k < rows && !fieldSet; k++) {
    await s.click(`.element-row >> nth=${k}`);
    if (await s.isVisible('#field-on')) { await s.check('#field-on'); await s.fill('#field-label', 'หัวข้อ'); fieldSet = true; }
  }
  ok('CG Studio marks a text element as a live field with a label', fieldSet && await until(async () => (await design(B)).scenes[0].elements.some(e => e.field?.label === 'หัวข้อ')));
  await c.setViewportSize({ width: 1280, height: 860 });
  ok('…and the control panel shows the new field', await until(async () => { await c.click('.card[data-sc=sC]').catch(() => {}); return c.locator('#fields label', { hasText: 'หัวข้อ' }).count().then(n => n === 1); }));

  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
