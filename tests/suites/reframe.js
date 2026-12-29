// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// Auto reframe (แนวตั้ง 9:16): กรอบครอปเลื่อนตามคนในภาพเอง · ลากเอง = ปิด Auto · จำค่าในโชว์ · ภาพ Program ตามไปด้วย
const { chromium } = require('playwright');
const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => localStorage.clear()); await p.reload(); await p.waitForTimeout(800);
  await p.evaluate(() => window.webmix.setRenderer('cpu'));
  const fc = p.waitForEvent('filechooser'); await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("ไฟล์วิดีโอ")'); await (await fc).setFiles(S + '/person.webm');
  await p.waitForTimeout(800);
  const id = await p.evaluate(() => { const w = window.webmix, i = w.inputs.find(x => x.type === 'media'); i.el.loop = true; i.el.currentTime = 0; i.el.play(); return i.id; });
  const card = p.locator(`#inputs-grid .card[data-id="${id}"]`);
  ok('no AUTO button in landscape mode', await card.locator('.card-vauto').count() === 0);
  await p.click('#seg-orient [data-value=v]'); await p.waitForTimeout(600);
  ok('AUTO button on the card in 9:16 mode', await card.locator('.card-vauto').count() === 1 && await card.locator('.card-vauto.is-on').count() === 0);
  const vx = () => p.evaluate(i => +window.webmix.inputs.find(x => x.id === i).vx?.toFixed(3), id);
  // วิดีโอ: คนอยู่ซ้าย 0–4 วินาที → ย้ายขวา
  await p.evaluate(i => { const e = window.webmix.inputs.find(x => x.id === i).el; e.currentTime = 0.5; }, id);
  await card.locator('.card-vauto').click(); await p.waitForTimeout(1600);
  const left = await vx();
  ok('AUTO on → frame moves to the person on the left', left < 0.25, String(left));
  ok('AUTO lit, crop frame turns cyan', await card.locator('.card-vauto.is-on').count() === 1 && await card.locator('.card-vcrop.is-auto').count() === 1);
  const frameLeft = await card.locator('.card-vcrop').evaluate(e => parseFloat(e.style.left));
  ok('card crop frame follows', frameLeft < 20, String(frameLeft));
  // ให้ช่องนี้ออกอากาศ → ภาพ Program มีสีผิวตรงกลาง
  await p.evaluate(i => { window.webmix.state.programId = i; }, id);
  await p.evaluate(i => { const e = window.webmix.inputs.find(x => x.id === i).el; e.currentTime = 4.6; }, id);
  let right = 0;
  for (let k = 0; k < 20 && right < 0.75; k++) { await p.waitForTimeout(250); right = await vx(); }
  ok('person moves right → frame follows (on air: smooth pan, not a jump)', right > 0.75, String(right));
  await p.waitForTimeout(1500);
  const px = await p.evaluate(() => Array.from(document.querySelector('#pgm-canvas').getContext('2d').getImageData(360, 420, 1, 1).data.slice(0, 3)));
  ok('Program 9:16 shows the person in the middle', px[0] > 170 && px[1] > 120 && px[2] > 100 && px[0] > px[2], JSON.stringify(px));
  // ไม่มีคน/ภาพนิ่ง = กรอบค้าง ไม่ส่าย
  await p.evaluate(i => window.webmix.inputs.find(x => x.id === i).el.pause(), id);
  const a = await vx(); await p.waitForTimeout(1500); const bb = await vx();
  ok('still picture → frame stays steady', Math.abs(a - bb) < 0.03, `${a} → ${bb}`);
  // จำค่าในโชว์
  const saved = await p.evaluate(() => window.webmix.show.serialize().inputs.find(x => x.type === 'media'));
  ok('show file remembers AUTO', saved.vauto === true);
  // ลากกรอบเอง = ปิด Auto
  const box = await card.locator('.card-vcrop').boundingBox();
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await p.mouse.down(); await p.mouse.move(box.x - 60, box.y + box.height / 2, { steps: 5 }); await p.mouse.up();
  await p.waitForTimeout(300);
  ok('dragging the frame turns AUTO off', await card.locator('.card-vauto.is-on').count() === 0 && !(await p.evaluate(i => window.webmix.inputs.find(x => x.id === i).vauto, id)));
  const after = await vx(); await p.evaluate(i => window.webmix.inputs.find(x => x.id === i).el.play(), id); await p.waitForTimeout(1200);
  ok('manual position is kept after AUTO off', Math.abs((await vx()) - after) < 0.01);
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
