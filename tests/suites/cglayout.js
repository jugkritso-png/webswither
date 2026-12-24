// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// CG Studio: ปรับขนาดเลย์เอาต์ — ลากขอบแผงซ้าย / แผงคุณสมบัติ / ไทม์ไลน์ · จอภาพย่อขยายตาม (16:9) · จำไว้ · ดับเบิลคลิกคืนค่า · คีย์บอร์ด
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1500, height: 940 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const s = await ctx.newPage(); const errs = []; s.on('pageerror', e => errs.push(e.message));
  await s.goto('http://localhost:8765/cg-studio.html'); await s.evaluate(() => localStorage.removeItem('webmix:cg-layout')); await s.reload(); await s.waitForTimeout(700);
  ok('a fresh CG Studio shows real numbers for opacity / scale', await (async () => { await s.click('.element-row >> nth=0'); const v = [await s.inputValue('#pos-opacity'), await s.inputValue('#pos-scale')]; await s.keyboard.press('Escape'); return v[0] === '100' && v[1] === '100'; })());
  const box = sel => s.locator(sel).boundingBox();
  const drag = async (sel, dx, dy) => { const h = await box(sel); const x = h.x + h.width / 2, y = h.y + h.height / 2; await s.mouse.move(x, y); await s.mouse.down(); await s.mouse.move(x + dx, y + dy, { steps: 6 }); await s.mouse.up(); await s.waitForTimeout(150); };
  const ratio = async () => { const c = await box('#canvas-stage'); return c.width / c.height; };

  const L0 = (await box('.left-panel')).width, R0 = (await box('.inspector-panel')).width, D0 = (await box('.bottom-dock')).height, C0 = (await box('#canvas-stage')).width;
  ok('three resize handles are shown', await s.locator('.split').evaluateAll(a => a.filter(e => e.offsetWidth && e.offsetHeight).length) === 3);
  await drag('.split-l', 80, 0);
  const L1 = (await box('.left-panel')).width;
  ok('dragging the left edge widens the elements panel', Math.abs(L1 - (L0 + 80)) <= 3, `${L0} → ${L1}`);
  await drag('.split-r', 60, 0);
  const R1 = (await box('.inspector-panel')).width;
  ok('dragging the right edge narrows the properties panel', Math.abs(R1 - (R0 - 60)) <= 3, `${R0} → ${R1}`);
  await drag('.split-y', 0, -100);
  const D1 = (await box('.bottom-dock')).height;
  ok('dragging the timeline edge makes the timeline taller', Math.abs(D1 - (D0 + 100)) <= 3, `${D0} → ${D1}`);
  const C1 = (await box('#canvas-stage')).width;
  ok('the canvas resizes to the space left and stays 16:9', C1 !== C0 && Math.abs(await ratio() - 16 / 9) < 0.02, `${C0} → ${C1} ratio ${(await ratio()).toFixed(3)}`);
  const st = await box('.canvas-stage-wrap'), cv = await box('#canvas-stage');
  ok('…and fits inside its area', cv.x >= st.x && cv.y >= st.y && cv.x + cv.width <= st.x + st.width + 1 && cv.y + cv.height <= st.y + st.height + 1);
  // ไม่ให้เล็ก/ใหญ่เกิน
  await drag('.split-l', -900, 0);
  ok('panels cannot be dragged smaller than their minimum', (await box('.left-panel')).width >= 199);
  await drag('.split-y', 0, -2000);
  ok('the timeline cannot squeeze the canvas away', (await box('#canvas-stage')).height >= 100, String((await box('#canvas-stage')).height));
  // จำไว้หลังโหลดใหม่
  await drag('.split-l', 60, 0); const Lm = (await box('.left-panel')).width;
  await s.reload(); await s.waitForTimeout(700);
  ok('sizes are remembered after reopening', Math.abs((await box('.left-panel')).width - Lm) <= 2);
  // ดับเบิลคลิก = ค่าเริ่มต้น
  const hl = await box('.split-l'); await s.mouse.dblclick(hl.x + hl.width / 2, hl.y + hl.height / 2); await s.waitForTimeout(150);
  ok('double-click restores the default width', Math.abs((await box('.left-panel')).width - L0) <= 2);
  // คีย์บอร์ด
  await s.focus('.split-r'); const Rk = (await box('.inspector-panel')).width; await s.keyboard.press('ArrowLeft'); await s.waitForTimeout(100);
  ok('arrow keys resize a focused handle', Math.abs((await box('.inspector-panel')).width - (Rk + 10)) <= 2);
  // ตำแหน่งกรอบเลือกยังตรงกับชิ้นงานหลังปรับขนาด
  await s.click('.element-row >> nth=0'); await drag('.split-l', 50, 0);
  const sb = await box('#selection-box'), stage = await box('#canvas-stage');
  ok('selection box follows the resized canvas', sb.x >= stage.x - 2 && sb.x + sb.width <= stage.x + stage.width + 2);
  await s.hover('.split-y'); await s.screenshot({ path: 'tests/.work/cglayout.png' });
  // จอแคบ: ซ่อนตัวลาก (เลย์เอาต์ซ้อนแนวตั้ง)
  await s.setViewportSize({ width: 800, height: 900 }); await s.waitForTimeout(200);
  ok('handles are hidden on narrow screens', await s.locator('.split').evaluateAll(a => a.every(e => !e.offsetWidth)));
  await s.setViewportSize({ width: 1500, height: 940 });
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
