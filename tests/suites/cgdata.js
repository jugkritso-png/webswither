// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ระลอก 3: ผูกข้อมูลภายนอกเข้ากราฟิก CG
// · เทมเพลตกระดานคะแนนสำเร็จรูป (ช่องแก้สดครบ + นาฬิกาการแข่งแบบกดเริ่มเอง)
// · ผูกช่องกับคอลัมน์ Google Sheets / CSV (ชื่อหัวตาราง / อักษร / เลข) · เลือกแถว ◀ ▶ ในแผงควบคุม · ค่าที่ผู้คุมพิมพ์อยู่จนกว่าชีตจะเปลี่ยน
// · ตัววิ่งจากฟีด RSS / JSON · เว็บที่ปิด CORS แจ้งสาเหตุชัด · ลิงก์ไม่ปลอดภัยถูกตัดทิ้ง
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 120)); } return false; };
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1500, height: 940 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  let csv = 'Team A,Score A,Team B,Score B,Period\nLions,3,Tigers,1,Q2\nBears,0,Wolves,4,Q4\n', hits = 0;
  const cors = { 'access-control-allow-origin': '*' };
  await ctx.route('https://data.example/**', r => { hits++; r.fulfill({ body: csv, headers: { ...cors, 'content-type': 'text/csv' } }); });
  await ctx.route('https://news.example/rss', r => r.fulfill({ headers: { ...cors, 'content-type': 'application/rss+xml' }, body: '<?xml version="1.0"?><rss><channel><title>ข่าว</title><item><title>หัวข้อแรก</title></item><item><title><![CDATA[Second & more]]></title></item><item><title>หัวข้อสาม</title></item></channel></rss>' }));
  await ctx.route('https://news.example/feed.json', r => r.fulfill({ headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ title: 'JSON one' }, { title: 'JSON two' }] }) }));
  // เบราว์เซอร์บล็อกคำตอบที่ไม่มีหัว CORS → fetch ล้มเหลวแบบเดียวกับเน็ตหลุด
  await ctx.route('https://nocors.example/**', r => r.abort('failed'));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(900);
  const popup = ctx.waitForEvent('page', pg => /cg-studio/.test(pg.url()));
  await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("CG Studio"), .add-big button:has-text("CG Studio")');
  const s = await popup; s.on('pageerror', e => errs.push('studio ' + e.message)); s.on('dialog', d => d.accept());
  await s.waitForLoadState(); await s.waitForTimeout(600);
  const cgId = await p.evaluate(() => window.webmix.inputs.find(i => i.type === 'cg').id);
  const design = () => p.evaluate(id => window.webmix.inputs.find(x => x.id === id).cg.design, cgId);
  const els = async () => { const d = await design(); return d.scenes.find(x => x.id === d.activeSceneId).elements; };
  const val = async name => (await els()).find(e => e.name === name)?.content.value;

  // เทมเพลตกระดานคะแนนสำเร็จรูป
  await s.click('[data-left-tab=templates]'); await s.click('[data-template=scoreboard]'); await s.click('[data-left-tab=layers]');
  ok('Scoreboard Live template has five live fields and a manual game clock', await until(async () => { const e = await els(); return e.filter(x => x.field).length === 5 && e.some(x => x.type === 'timer' && x.content.start === 'manual'); }));
  ok('score fields are numbers (±1 in the control panel)', (await els()).filter(x => x.field?.kind === 'number').length === 2);

  // แหล่งข้อมูล: แผง Document
  await s.keyboard.press('Escape');
  await s.fill('#data-url', 'https://data.example/sheet.csv'); await s.press('#data-url', 'Tab');
  await s.selectOption('#data-refresh', '0');
  ok('sheet link and refresh are saved in the design', await until(async () => { const d = await design(); return d.data?.url === 'https://data.example/sheet.csv' && d.data.refresh === 0 && d.data.header === true; }));
  await s.fill('#data-url', 'javascript:alert(1)'); await s.press('#data-url', 'Tab');
  ok('a non-web link is refused', (await design()).data.url === 'https://data.example/sheet.csv' && /https/.test(await s.textContent('#toast')));

  // ผูกคอลัมน์: ชื่อหัวตาราง · อักษร · ชื่อไม่สนตัวพิมพ์ · เลข
  const bind = async (name, column) => { await s.click(`.element-row:has-text("${name}")`); await s.fill('#field-column', column); await s.waitForTimeout(80); };
  await bind('ทีม A', 'Team A'); await bind('คะแนน A', 'B'); await bind('ทีม B', 'team b'); await bind('คะแนน B', '4'); await bind('ช่วงเวลา', 'Period');
  ok('columns are stored on the live fields', await until(async () => (await els()).filter(x => x.field?.column).length === 5));
  ok('WebMix pulls the sheet and fills the bound fields (header, letter, any case, number)', await until(async () => await val('ทีม A') === 'Lions' && await val('คะแนน A') === '3' && await val('ทีม B') === 'Tigers' && await val('คะแนน B') === '1' && await val('ช่วงเวลา') === 'Q2'), JSON.stringify((await els()).filter(x => x.field).map(x => x.content.value)));

  // แผงควบคุม: แถว ◀ ▶ · ดึงใหม่
  const c = await ctx.newPage(); c.on('pageerror', e => errs.push('ctl ' + e.message));
  await c.setViewportSize({ width: 1280, height: 900 });
  await c.goto(await p.evaluate(() => window.webmix.cgCtl.url()));
  ok('control panel shows the sheet row picker', await until(() => c.evaluate(() => /แถว 1 \/ 2/.test(document.querySelector('#data')?.textContent || ''))), await c.evaluate(() => document.querySelector('#data')?.textContent));
  ok('…the current row cells', /Lions/.test(await c.textContent('#data .data-cells')));
  ok('…and which column each field follows', await c.locator('#fields label .col', { hasText: 'Team A' }).count() === 1);
  await c.click('#data [data-dr="1"]');
  ok('▶ moves to the next row and fills the fields', await until(async () => await val('ทีม A') === 'Bears' && await val('คะแนน B') === '4' && await val('ช่วงเวลา') === 'Q4'));
  ok('the chosen row is remembered with the project', await p.evaluate(id => window.webmix.inputs.find(x => x.id === id).cg.dataRow === 1, cgId));
  await c.click('#data [data-dr="-1"]');
  ok('◀ goes back', await until(async () => await val('ทีม A') === 'Lions'));

  // ผู้คุมแก้เองแล้วชีตไม่เปลี่ยน → ค่าที่แก้อยู่ · ชีตเปลี่ยน → ตามชีต
  const scoreInput = c.locator('#fields .fld', { hasText: 'คะแนน A' }).locator('input');
  await scoreInput.fill('7'); await scoreInput.press('Enter');
  await until(async () => await val('คะแนน A') === '7');
  const h0 = hits; await c.click('#data [data-dref]');
  await until(() => hits > h0); await p.waitForTimeout(400);
  ok('a manual edit stays when the sheet has not changed', await val('คะแนน A') === '7');
  csv = csv.replace('Lions,3', 'Lions,5');
  await c.click('#data [data-dref]');
  ok('…and follows the sheet once that cell changes', await until(async () => await val('คะแนน A') === '5'));
  ok('refresh "only when pressed" does not poll', await (async () => { const h = hits; await p.waitForTimeout(2500); return hits === h; })());

  // ตัววิ่งจากฟีด RSS
  await s.click('[data-add="ticker"]'); await s.waitForTimeout(200);
  ok('ticker shows the feed source option', await s.isVisible('#ticker-source'));
  await s.selectOption('#ticker-source', 'feed');
  await s.fill('#ticker-feed-url', 'https://news.example/rss'); await s.press('#ticker-feed-url', 'Tab');
  const tick = async () => (await els()).find(e => e.type === 'ticker');
  ok('feed settings are saved on the ticker', await until(async () => { const t = await tick(); return t?.content.feed?.url === 'https://news.example/rss' && t.content.feed.every === 5; }));
  ok('WebMix pulls the RSS headlines into the ticker', await until(async () => (await tick()).content.value === 'หัวข้อแรก   •   Second & more   •   หัวข้อสาม'), (await tick())?.content.value);
  ok('the typed-text box is disabled while a feed drives the ticker', await s.isDisabled('#text-content'));
  await tick();
  await c.click('.card:last-child'); await c.waitForTimeout(200);
  ok('control panel shows the feed status', await until(() => c.evaluate(() => /3 หัวข้อ/.test(document.querySelector('#data')?.textContent || ''))), await c.evaluate(() => document.querySelector('#data')?.textContent));
  // JSON feed
  await s.fill('#ticker-feed-url', 'https://news.example/feed.json'); await s.press('#ticker-feed-url', 'Tab');
  ok('JSON feeds work too', await until(async () => (await tick()).content.value === 'JSON one   •   JSON two'));
  // เว็บที่ปิด CORS → แจ้งสาเหตุ (เวอร์ชันเว็บ)
  await s.fill('#ticker-feed-url', 'https://nocors.example/rss'); await s.press('#ticker-feed-url', 'Tab');
  ok('a site that blocks cross-origin requests gets a clear CORS message', await until(() => c.evaluate(() => /CORS/.test(document.querySelector('#data')?.textContent || ''))), await c.evaluate(() => document.querySelector('#data')?.textContent));
  ok('…and the last good headlines stay on air', (await tick()).content.value === 'JSON one   •   JSON two');
  await s.selectOption('#ticker-source', 'manual');
  ok('switching back to typed text removes the feed', await until(async () => !(await tick()).content.feed) && !(await s.isDisabled('#text-content')));

  // ความปลอดภัย / ไฟล์
  const bad = await p.evaluate(() => { const x = window.WebMixCG.sanitize({ schemaVersion: 2, data: { url: 'file:///etc/passwd' }, scenes: [{ elements: [{ type: 'ticker', content: { feed: { url: 'data:text/plain,x' } } }] }] }); return [!!x.data, !!x.scenes[0].elements[0].content.feed]; });
  ok('sanitize drops non-web data and feed links', !bad[0] && !bad[1]);
  ok('parseFeed rejects things that are not feeds', await p.evaluate(() => { try { window.WebMixCG.parseFeed('<html><body>hi</body></html>'); return false; } catch (e) { return true; } }));
  await c.screenshot({ path: require('path').join(process.env.WORK || '.work', 'cgdata.png') });
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
