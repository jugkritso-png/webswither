// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// สไลด์ Canva: วางลิงก์แชร์ → เปิดหน้านำเสนอ (?embed) แล้วจับภาพหน้าต่างนั้นเป็นแหล่งภาพ CANVA
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs|canva\.com/, r => r.fulfill({ body: '' }));
  await ctx.addInitScript(() => {
    window.open = u => { window.__opened = u; return null; };
    navigator.mediaDevices.getDisplayMedia = async () => { const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360; const g = cv.getContext('2d'); setInterval(() => g.fillRect(0, 0, 9, 9), 50); return cv.captureStream(15); };
  });
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html');
  await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); });
  await p.reload(); await p.waitForTimeout(800);
  const norm = await p.evaluate(() => ['https://www.canva.com/design/DAGabc123/XyZ-tok_9/view?utm_content=x', 'canva.com/design/DAGabc123/edit', 'https://canva.link/abcd', 'https://example.com/design/x', 'hello'].map(window.webmix.canvaUrl));
  ok('share link → presentation view with ?embed (keeps the share token)', norm[0] === 'https://www.canva.com/design/DAGabc123/XyZ-tok_9/view?embed', norm[0]);
  ok('edit link → view?embed', norm[1] === 'https://www.canva.com/design/DAGabc123/view?embed', norm[1]);
  ok('canva.link short link kept', norm[2] === 'https://canva.link/abcd');
  ok('non-Canva links rejected', norm[3] === '' && norm[4] === '');

  await p.click('[data-action=add-menu]');
  await p.click('button:has-text("สไลด์ Canva")');
  await p.fill('.modal input[name=url]', 'https://www.canva.com/design/DAGabc123/XyZ-tok_9/view');
  await p.click('.modal-foot button:has-text("เปิดสไลด์")');
  ok('opens the presentation link', await p.waitForFunction(() => window.__opened === 'https://www.canva.com/design/DAGabc123/XyZ-tok_9/view?embed', null, { timeout: 3000 }).then(() => true, () => false));
  ok('adds a CANVA source', await p.waitForFunction(() => window.webmix.inputs.some(i => i.name === 'CANVA' && i.type === 'web'), null, { timeout: 5000 }).then(() => true, () => false));

  await p.click('[data-action=add-menu]');
  await p.click('button:has-text("สไลด์ Canva")');
  await p.fill('.modal input[name=url]', 'https://example.com/x');
  await p.click('.modal-foot button:has-text("เปิดสไลด์")');
  ok('wrong link → warning', await p.waitForFunction(() => /ไม่ใช่ลิงก์ Canva/.test(document.querySelector('#toasts').textContent), null, { timeout: 3000 }).then(() => true, () => false));
  // มือถือ (จับภาพหน้าต่างไม่ได้) → แนะนำ PDF จาก Canva และเปิดตัวเลือกไฟล์ PDF
  await p.evaluate(() => { delete navigator.mediaDevices.getDisplayMedia; Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: undefined, configurable: true }); });
  await p.click('[data-action=add-menu]');
  await p.click('button:has-text("สไลด์ Canva")');
  ok('phone: explains the Canva → PDF route instead of an error', /ดาวน์โหลด/.test(await p.textContent('.modal')) && !(await p.$('.modal input[name=url]')));
  const fc = p.waitForEvent('filechooser', { timeout: 3000 }).then(f => f, () => null);
  await p.click('.modal-foot button:has-text("เลือกไฟล์ PDF")');
  ok('…and opens the PDF file picker', !!(await fc));
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
