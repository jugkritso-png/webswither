// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ห้องประชุม Zoom / Meet / Teams: ส่งภาพ Program เข้าห้องประชุม (หน้าต่างแชร์ไม่มีแถบควบคุม) และดึงหน้าต่างห้องประชุมเข้าเป็นแหล่งภาพ
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  // แทนหน้าต่างเลือกจอของเบราว์เซอร์: จำค่าที่ขอ แล้วคืนภาพจากแคนวาส
  await ctx.addInitScript(() => {
    navigator.mediaDevices.getDisplayMedia = async c => {
      window.__dm = c;
      const cv = document.createElement('canvas'); cv.width = 640; cv.height = 360;
      const g = cv.getContext('2d'); setInterval(() => { g.fillStyle = '#2d8cff'; g.fillRect(0, 0, 640, 360); }, 50);
      return cv.captureStream(15);
    };
  });
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html');
  await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); });
  await p.reload(); await p.waitForTimeout(800);

  await p.click('[data-action=add-menu]');
  ok('add menu lists Zoom / Meet / Teams', await p.isVisible('.menu button:has-text("ห้องประชุม Zoom / Meet / Teams"), .add-big button:has-text("ห้องประชุม Zoom")'));
  await p.click('button:has-text("ห้องประชุม Zoom / Meet / Teams")');
  await p.waitForSelector('.modal [data-mt=share]');
  ok('Zoom steps shown first', /Share Screen/.test(await p.textContent('.mt-howto')) && /Share sound/.test(await p.textContent('.mt-howto')));
  await p.click('[data-mt-app=meet]');
  ok('switching to Google Meet shows its steps', /Present now/.test(await p.textContent('.mt-howto')));
  await p.click('[data-mt-app=teams]');
  ok('switching to Teams shows its steps', /Include computer sound/.test(await p.textContent('.mt-howto')));

  ok('browser: virtual camera button disabled with the reason', await p.isDisabled('[data-vc=toggle]') && /แอป WebMix Pro บนคอมพิวเตอร์/.test(await p.textContent('.vc-status')));
  const [win] = await Promise.all([p.waitForEvent('popup'), p.click('[data-mt=share]')]);
  await win.waitForTimeout(500);
  ok('share window opens with the control bar hidden (clean picture for the meeting)', await win.evaluate(() => document.title === 'WebMix — Program Output' && document.body.classList.contains('hide')));
  ok('no mouse hint text in the share window', !/ขยับเมาส์/.test(await win.textContent('body')));
  await win.keyboard.press('h');
  ok('H brings the bar back', await win.evaluate(() => !document.body.classList.contains('hide')));
  await win.close();

  await p.click('[data-mt=capture]');
  ok('meeting window becomes a source named MEETING', await p.waitForFunction(() => window.webmix.inputs.some(i => i.name === 'MEETING' && i.type === 'screen'), null, { timeout: 5000 }).then(() => true, () => false));
  ok('asks for a window with its sound', await p.evaluate(() => window.__dm.video.displaySurface === 'window' && window.__dm.audio === true));

  await p.click('[data-mt=rtmp]');
  // ไม่มี Gateway ในเครื่องทดสอบ → แจ้งว่าต้องใช้ Gateway (มี Gateway → หน้าต่างรับ RTMP)
  ok('Zoom RTMP goes to the RTMP input', await p.waitForFunction(() => [...document.querySelectorAll('.modal-title')].some(t => /RTMP/.test(t.textContent)) || /การรับ RTMP/.test(document.querySelector('#toasts').textContent), null, { timeout: 3000 }).then(() => true, () => false));
  ok('no page errors', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
