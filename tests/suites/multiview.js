// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// Multiview: หน้าต่างแยก, Preview/Program, ทุก Input พร้อม tally/มิเตอร์, หยุดวาดเมื่อปิดหน้าต่าง
const { chromium } = require('playwright');
const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => localStorage.clear()); await p.reload(); await p.waitForTimeout(800);
  const fc = p.waitForEvent('filechooser'); await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("ไฟล์วิดีโอ")'); await (await fc).setFiles(S + '/loud.webm');
  await p.waitForTimeout(800);
  await p.evaluate(() => { const w = window.webmix; w.state.programId = w.inputs[1].id; w.setPreview(w.inputs[2].id); w.toggleInputOverlay(w.inputs[4].id, 2); });

  const popup = p.waitForEvent('popup'); await p.click('[data-action=multiview]'); const win = await popup;
  await win.waitForTimeout(1500);
  const v = await win.evaluate(() => { const v = document.querySelector('video'); return { w: v.videoWidth, h: v.videoHeight, playing: !v.paused }; });
  ok('multiview keeps drawing when the main window is in the background (worker timer)', await p.evaluate(() => typeof window.webmix.multiview.timer === 'function'));
  ok('multiview window shows a 1920×1080 feed', v.w === 1920 && v.h === 1080 && v.playing, JSON.stringify(v));
  await win.screenshot({ path: S + '/multiview.png' });

  const px = (x, y) => p.evaluate(([x, y]) => Array.from(window.webmix.multiview.ctx.getImageData(x, y, 1, 1).data.slice(0, 3)), [x, y]);
  const near = (a, c, t = 40) => a.every((v, i) => Math.abs(v - c[i]) <= t);
  const L = await p.evaluate(() => window.webmix.multiview.layout(window.webmix.inputs.length).rects);
  const R = k => L.find(r => r.k === k);
  const edge = k => [Math.floor(R(k).x) + 1, Math.round(R(k).y + R(k).h / 3)];
  ok('default layout: Preview + Program on top, all 16:9', R('pvw').y === R('pgm').y && R('pvw').x < R('pgm').x && L.every(r => Math.abs(r.w / r.h - 16 / 9) < 0.01), JSON.stringify(L.slice(0, 3)));
  ok('preview framed in green', near(await px(...edge('pvw')), [46, 163, 107]), JSON.stringify(await px(...edge('pvw'))));
  ok('program framed in red', near(await px(...edge('pgm')), [229, 72, 77]), JSON.stringify(await px(...edge('pgm'))));
  ok('borders are thin (inside the program frame is picture, not border)', !near(await px(Math.floor(R('pgm').x) + 6, Math.round(R('pgm').y + R('pgm').h / 3)), [229, 72, 77], 20));
  const tile = i => edge(i);
  ok('program input tile has a red tally border', near(await px(...tile(1)), [229, 72, 77]), JSON.stringify(await px(...tile(1))));
  ok('preview input tile has a green tally border', near(await px(...tile(2)), [46, 163, 107]), JSON.stringify(await px(...tile(2))));
  ok('overlay input counts as on air (red)', near(await px(...tile(4)), [229, 72, 77]));
  ok('idle input tile has a plain border', !near(await px(...tile(3)), [229, 72, 77]) && !near(await px(...tile(3)), [46, 163, 107]));
  // มิเตอร์เสียงของวิดีโอที่มีเสียง (แถบขวาของการ์ด)
  await p.click('body'); await p.waitForTimeout(1500);
  const meterLit = await p.evaluate(r => {
    const g = window.webmix.multiview.ctx, tx = r.x, ty = r.y, tw = r.w, th = r.h;
    const lh = Math.min(38, Math.max(22, th * 0.15)), ly = ty + th - lh - 1, mw = Math.min(80, tw * 0.18);
    const d = g.getImageData(tx + tw - 14 - mw + 3, ly + lh / 2, 1, 1).data; return d[1] > 120 || d[0] > 200;
  }, R(4));
  ok('audio meter moves for an input with sound', meterLit);
  // สลับภาพจาก Multiview: แตะครั้งแรก = Preview (เขียว) · แตะซ้ำ = Program (แดง)
  const at = async ([cx, cy]) => {
    const pt = await win.evaluate(([cx, cy]) => { const v = document.querySelector('video'), r = v.getBoundingClientRect(), k = Math.min(r.width / 1920, r.height / 1080);
      return [r.left + (r.width - 1920 * k) / 2 + cx * k, r.top + (r.height - 1080 * k) / 2 + cy * k]; }, [cx, cy]);
    await win.mouse.click(pt[0], pt[1]); await win.waitForTimeout(250);
  };
  const center = k => [Math.round(R(k).x + R(k).w / 2), Math.round(R(k).y + R(k).h / 2)];
  const bus = () => p.evaluate(() => { const w = window.webmix; return { pgm: w.inputs.findIndex(i => i.id === w.state.programId), pvw: w.inputs.findIndex(i => i.id === w.state.previewId) }; });
  await at(center(3));
  let s = await bus();
  ok('multiview: first tap puts the source on Preview', s.pvw === 3 && s.pgm === 1, JSON.stringify(s));
  await p.waitForTimeout(200);
  ok('multiview: tapped tile turns green', near(await px(...tile(3)), [46, 163, 107]), JSON.stringify(await px(...tile(3))));
  await at(center(3));
  s = await bus();
  ok('multiview: second tap on the same source takes it to Program', s.pgm === 3 && s.pvw === 1, JSON.stringify(s));
  await p.waitForTimeout(200);
  ok('multiview: it turns red', near(await px(...tile(3)), [229, 72, 77]), JSON.stringify(await px(...tile(3))));
  await at(center(3));
  s = await bus();
  ok('multiview: tapping the on-air source changes nothing', s.pgm === 3 && s.pvw === 1, JSON.stringify(s));
  await at(center('pvw'));
  s = await bus();
  ok('multiview: tapping the big PREVIEW takes it to Program', s.pgm === 1 && s.pvw === 3, JSON.stringify(s));
  await win.keyboard.press('1'); await win.waitForTimeout(150);
  s = await bus();
  ok('multiview: number key picks Preview', s.pvw === 0, JSON.stringify(s));
  await win.keyboard.press(' '); await win.waitForTimeout(150);
  s = await bus();
  ok('multiview: Space cuts', s.pgm === 0, JSON.stringify(s));
  await win.screenshot({ path: S + '/multiview-pick.png' });

  // ---- รูปแบบจอ: ทุกแบบเป็น 16:9 ไม่ซ้อนกัน อยู่ในจอ · เปลี่ยนจากตัวเลือกในหน้าต่าง / ปุ่ม L ----
  const modes = await p.evaluate(() => window.webmix.multiview.LAYOUTS.map(l => l[0]));
  for (const mode of modes) for (const n of [0, 3, 8, 23]) {
    const bad = await p.evaluate(([mode, n]) => {
      const rs = window.webmix.multiview.layout(n, mode).rects;
      const want = mode === 'main' ? 2 : (mode === 'inputs' ? 0 : 2) + n;
      if (rs.length !== want) return `count ${rs.length} != ${want}`;
      for (const r of rs) {
        if (Math.abs(r.w / r.h - 16 / 9) > 0.01) return `ratio ${r.k}`;
        if (r.x < 0 || r.y < 54 || r.x + r.w > 1920.5 || r.y + r.h > 1080.5) return `outside ${r.k}`;
        if (n && n <= 8 && r.w < 200) return `tiny ${r.k} ${r.w}`;
      }
      for (const a of rs) for (const b of rs) if (a !== b && a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5) return `overlap ${a.k}/${b.k}`;
      return '';
    }, [mode, n]);
    ok(`layout ${mode} with ${n} inputs: 16:9, inside, no overlap`, !bad, bad);
  }
  await win.hover('video'); await win.selectOption('select.mv-layout', 'pgm'); await win.waitForTimeout(250);
  const big = await p.evaluate(() => { const L = window.webmix.multiview.layout(window.webmix.inputs.length); return { mode: L.mode, pgm: L.rect('pgm'), pvw: L.rect('pvw') }; });
  ok('layout picker in the window switches to big Program', big.mode === 'pgm' && big.pgm.w > big.pvw.w * 1.5, JSON.stringify(big));
  ok('…and the choice is remembered', await p.evaluate(() => JSON.parse(localStorage.getItem('webmix:mv-layout') || 'null') === 'pgm' || localStorage.getItem('webmix:mv-layout') === 'pgm'));
  await win.screenshot({ path: S + '/multiview-layout-pgm.png' });
  // แตะในรูปแบบใหม่ยังเลือกถูกช่อง
  const L3 = await p.evaluate(() => window.webmix.multiview.layout(window.webmix.inputs.length).rects);
  const r2 = L3.find(r => r.k === 2);
  await at([Math.round(r2.x + r2.w / 2), Math.round(r2.y + r2.h / 2)]);
  s = await bus();
  ok('big-Program layout: tapping a tile picks that source', s.pvw === 2, JSON.stringify(s));
  await win.keyboard.press('l'); await win.waitForTimeout(150);
  ok('L cycles to the next layout', await p.evaluate(() => window.webmix.multiview.mode === 'grid') && await win.inputValue('select.mv-layout') === 'grid');
  await win.screenshot({ path: S + '/multiview-layout-grid.png' });
  await p.evaluate(() => window.webmix.multiview.setLayout('classic'));

  // แสดงได้ถึง 24 Input
  for (let i = 0; i < 18; i++) { await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("Black")'); }
  await p.waitForTimeout(300);
  const L2 = await p.evaluate(() => window.webmix.multiview.layout(window.webmix.inputs.length).rects);
  ok('grid adapts to many inputs (23 tiles fit)', L2.length === 25 && L2.every(r => r.y + r.h <= 1080.5), JSON.stringify({ n: L2.length }));
  // ภาพนิ่ง (Black / แถบสี) ไม่ต้องวาดแหล่งภาพใหม่ทุกรอบ — ใช้ภาพที่เก็บไว้ (วาดใหม่เฉพาะเมื่อขนาดช่อง / ภาพเปลี่ยน)
  const tileN = () => p.evaluate(() => { const w = window.webmix, m = w.multiview; return w.inputs.filter(i => i.type === 'black' || i.type === 'bars').map(i => m.tiles.get(i.id)?.n ?? -1); });
  await p.waitForTimeout(500);
  const t1 = await tileN(); await p.waitForTimeout(1200); const t2 = await tileN();
  ok('static tiles are cached, not redrawn every refresh', t1.length > 5 && t1.every(n => n >= 1) && JSON.stringify(t1) === JSON.stringify(t2), JSON.stringify([t1, t2]));
  // ปิดหน้าต่าง → หยุดวาด
  await win.close(); await p.waitForTimeout(500);
  ok('closing the window stops multiview rendering', await p.evaluate(() => window.webmix.multiview.timer === null && window.webmix.multiview.track === null));
  // เปิดด้วยคีย์ลัด M
  const popup2 = p.waitForEvent('popup'); await p.keyboard.press('m'); const win2 = await popup2;
  ok('M opens multiview', !!win2); await win2.close();
  // มือถือ: เปิดจากเมนูเพิ่มเติม → Multiview เต็มจอในหน้าเดียวกัน แตะสลับภาพได้
  const { devices } = require('playwright');
  const mctx = await b.newContext({ ...devices['iPhone 13 landscape'] });
  await mctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const m = await mctx.newPage(); m.on('pageerror', e => errs.push('phone ' + e.message));
  await m.goto('http://localhost:8765/index.html'); await m.waitForTimeout(900);
  await m.tap('#m-tabs [data-mmore]'); await m.waitForTimeout(200);
  await m.tap('.menu button:has-text("Multiview")'); await m.waitForTimeout(400);
  ok('phone: Multiview opens full screen inside the app', await m.isVisible('.mv-inline canvas') && (await m.evaluate(() => !window.webmix.multiview.win)));
  const mtap = async i => {
    const pt = await m.evaluate(i => { const mv = window.webmix.multiview, r = mv.layout(window.webmix.inputs.length).rect(i), c = document.querySelector('.mv-inline canvas').getBoundingClientRect(), k = Math.min(c.width / 1920, c.height / 1080);
      const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
      return [c.left + (c.width - 1920 * k) / 2 + cx * k, c.top + (c.height - 1080 * k) / 2 + cy * k]; }, i);
    await m.touchscreen.tap(pt[0], pt[1]); await m.waitForTimeout(250);
  };
  const mbus = () => m.evaluate(() => { const w = window.webmix; return { pgm: w.inputs.findIndex(i => i.id === w.state.programId), pvw: w.inputs.findIndex(i => i.id === w.state.previewId) }; });
  await mtap(2);
  let ms = await mbus();
  ok('phone Multiview: first tap → Preview', ms.pvw === 2, JSON.stringify(ms));
  await mtap(2);
  ms = await mbus();
  ok('phone Multiview: second tap → Program', ms.pgm === 2, JSON.stringify(ms));
  await m.screenshot({ path: S + '/multiview-phone.png' });
  ok('phone Multiview: layout picker is there', await m.isVisible('.mv-inline select.mv-layout'));
  await m.selectOption('.mv-inline select.mv-layout', 'inputs'); await m.waitForTimeout(200);
  ok('phone Multiview: picker switches layout', await m.evaluate(() => window.webmix.multiview.mode === 'inputs'));
  await m.tap('.mv-close'); await m.waitForTimeout(300);
  ok('phone Multiview: closes and stops drawing', (await m.locator('.mv-inline').count()) === 0 && await m.evaluate(() => window.webmix.multiview.timer === null));
  await mctx.close();
  // แท็บเล็ต (iPad): หน้าต่างใหม่จะกลายเป็นแท็บที่บังหน้าหลัก → เปิด Multiview ในหน้าเดียวกัน
  const tctx = await b.newContext({ ...devices['iPad Pro 11 landscape'] });
  await tctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const t = await tctx.newPage(); t.on('pageerror', e => errs.push('ipad ' + e.message));
  let popped = false; t.on('popup', () => { popped = true; });
  await t.goto('http://localhost:8765/index.html'); await t.waitForTimeout(900);
  await t.tap('#m-tabs [data-mmore]'); await t.tap('.menu button:has-text("Multiview")'); await t.waitForTimeout(400);
  ok('iPad: Multiview opens in the same page (no new tab)', await t.isVisible('.mv-inline canvas') && !popped);
  await tctx.close();

  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
