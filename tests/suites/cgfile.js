// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// เปิดไฟล์ CG ที่ส่งออกจาก CG Studio (.webmix-cg.json): จากเมนูเพิ่มแหล่งภาพ · ปุ่มในแผงกราฟิก · ลากไฟล์มาวาง
// · แยกไฟล์ CG กับ Lottie เอง · ไฟล์ผิดแจ้งเตือน · ส่งออกจาก CG Studio แล้วเปิดกลับใน WebMix ได้ครบ · ขึ้นจอได้ · แก้ต่อใน CG Studio ได้
const { chromium } = require('playwright');
const fs = require('fs');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 150)); } return false; };
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(900);
  const cgs = () => p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'cg').map(i => ({ id: i.id, name: i.name, scenes: i.cg.design.scenes.length, els: i.cg.design.scenes.reduce((n, s) => n + s.elements.length, 0), bus: !!i.cgBus })));
  const drop = (files) => p.evaluate(async files => {
    const dt = new DataTransfer();
    for (const [name, text, type] of files) dt.items.add(new File([text], name, { type: type || 'application/json' }));
    const el = document.querySelector('#pgm-canvas'), rc = el.getBoundingClientRect();
    const opt = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rc.left + 20, clientY: rc.top + 20 };
    el.dispatchEvent(new DragEvent('dragenter', opt)); el.dispatchEvent(new DragEvent('dragover', opt)); el.dispatchEvent(new DragEvent('drop', opt));
  }, files);

  // 1) ส่งออกจาก CG Studio จริง (ปุ่ม Export) แล้วเปิดกลับใน WebMix
  const popup = ctx.waitForEvent('page');
  await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("CG Studio"), .add-big button:has-text("CG Studio")');
  const cg = await popup; cg.on('pageerror', e => errs.push('cg ' + e.message)); cg.on('dialog', d => d.accept());
  await cg.waitForLoadState(); await cg.waitForTimeout(500);
  await cg.fill('#doc-name', 'ข่าวเช้า'); await cg.press('#doc-name', 'Enter');
  await cg.click('[data-left-tab=templates]'); await cg.click('[data-template=score-card]'); await cg.click('[data-left-tab=layers]'); await cg.click('#add-scene'); await cg.waitForTimeout(300);
  const dl = cg.waitForEvent('download'); await cg.click('#export-project'); const file = await dl;
  const name = file.suggestedFilename(), path = await file.path();
  ok('CG Studio exports a .webmix-cg.json file', /\.webmix-cg\.json$/.test(name), name);
  await cg.close();
  const before = (await cgs()).length;
  await p.click('[data-action=add-menu]');
  const item = p.locator('.menu button:has-text("เปิดไฟล์ CG"), .add-big button:has-text("เปิดไฟล์ CG")').first();
  ok('add-source menu has “Open CG file”', await item.count() === 1);
  const chooser = p.waitForEvent('filechooser'); await item.click(); await (await chooser).setFiles(path);
  ok('opening the exported file adds a CG source', await until(async () => (await cgs()).length === before + 1));
  const list = await cgs(), added = list.at(-1);
  ok('…with the project name, both scenes and all elements', added && added.name === 'ข่าวเช้า' && added.scenes === 2 && added.els >= 6, JSON.stringify(added));
  ok('…and it is connected so CG Studio can edit it', added.bus);

  // 2) ขึ้นจอได้ทันที
  await p.evaluate(id => window.webmix.toggleInputOverlay(id, 0), added.id);
  ok('the imported CG goes on air', await until(() => p.evaluate(id => window.webmix.ovl[0].on && window.webmix.ovl[0].inputId === id, added.id)));

  // 3) ลากไฟล์มาวาง: CG + Lottie + ไฟล์ผิด พร้อมกัน
  const text = fs.readFileSync(path, 'utf8');
  const lottie = JSON.stringify({ v: '5.7.0', fr: 30, ip: 0, op: 30, w: 200, h: 200, layers: [] });
  const nLot = await p.evaluate(() => window.webmix.inputs.filter(i => i.type === 'lottie').length);
  await drop([['รายการ-ค่ำ.webmix-cg.json', text.replace('"ข่าวเช้า"', '"ข่าวค่ำ"')], ['logo-anim.json', lottie], ['broken.json', '{"hello":1}']]);
  ok('dropping a CG file adds it', await until(async () => (await cgs()).some(c => c.name === 'ข่าวค่ำ')));
  ok('a Lottie .json dropped with it still becomes a Lottie source', await until(() => p.evaluate(n => window.webmix.inputs.filter(i => i.type === 'lottie').length === n + 1, nLot)));
  ok('a .json that is neither is refused with a message', await until(() => p.evaluate(() => /broken/.test(document.body.innerText))));

  // 4) ปุ่ม “เปิดไฟล์ CG” ในแผงกราฟิก · ไฟล์ที่ไม่ใช่ CG
  const bad = '/tmp/webmix-not-cg.json'; fs.writeFileSync(bad, '{"layers":"x"}');
  const n1 = (await cgs()).length;
  await p.setViewportSize({ width: 390, height: 844 }); await p.waitForTimeout(400);
  await p.click('#m-tabs [data-mview=graphics]'); await p.waitForTimeout(300);
  const gfxBtn = p.locator('#m-gfx [data-gfx-add="cgfile"]');
  ok('graphics panel (phone layout) has an “Open CG file” button', await until(async () => (await gfxBtn.count()) === 1 && await gfxBtn.isVisible(), 3000));
  const ch2 = p.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null); await gfxBtn.click();
  const fc = await ch2; ok('…which opens the file picker', !!fc); if (fc) await fc.setFiles(bad);
  ok('picking a file that is not a CG file adds nothing and warns', await until(() => p.evaluate(() => /ไม่ใช่ไฟล์ CG/.test(document.body.innerText))) && (await cgs()).length === n1);
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
