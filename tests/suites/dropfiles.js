// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// ลากไฟล์จาก Explorer / Finder มาวางตรงไหนก็ได้ในหน้าต่าง → เพิ่มเป็นแหล่งภาพทันที (วิดีโอ รูป PDF ไฟล์เสียง)
// · มีกรอบบอกตอนลากเข้า · แผงแหล่งภาพยังรับเอง (ไม่เพิ่มซ้ำ) · วางบนหน้าต่างย่อยไม่เพิ่ม · ไฟล์ที่ใช้ไม่ได้แจ้งเตือน
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 150)); } return false; };
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(1000);

  // จำลองการลากไฟล์จากระบบ: dragenter → dragover → drop บนจุดที่กำหนด
  await p.evaluate(() => {
    window.__drag = async (sel, names, { drop = true } = {}) => {
      const dt = new DataTransfer();
      for (const n of names) {
        if (n === 'notes.txt') { dt.items.add(new File(['hello'], n, { type: 'text/plain' })); continue; }
        const r = await fetch('/tests/.work/' + n); const blob = await r.blob();
        dt.items.add(new File([blob], n, { type: blob.type || '' }));
      }
      const el = document.querySelector(sel), rc = el.getBoundingClientRect();
      const opt = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: rc.left + rc.width / 2, clientY: rc.top + rc.height / 2 };
      el.dispatchEvent(new DragEvent('dragenter', opt));
      const over = new DragEvent('dragover', opt); el.dispatchEvent(over);
      const hint = !document.querySelector('.drop-hint').hidden;
      let prevented = null;
      if (drop) { const d = new DragEvent('drop', opt); el.dispatchEvent(d); prevented = d.defaultPrevented; }
      return { hint, overPrevented: over.defaultPrevented, prevented, hintAfter: !document.querySelector('.drop-hint').hidden };
    };
  });
  const count = () => p.evaluate(() => window.webmix.inputs.length);
  const types = () => p.evaluate(() => window.webmix.inputs.map(i => i.type));
  const n0 = await count();

  // ลากเข้าเหนือจอ Program (ไม่มีตัวรับเดิม) → กรอบบอก · ยังไม่วาง = ยังไม่เพิ่ม
  let r = await p.evaluate(() => window.__drag('#pgm-canvas', ['clip.webm'], { drop: false }));
  ok('dragging files over the window shows the drop hint', r.hint && r.overPrevented, JSON.stringify(r));
  await p.evaluate(() => document.dispatchEvent(new DragEvent('dragleave', { bubbles: true, dataTransfer: (() => { const d = new DataTransfer(); d.items.add(new File(['x'], 'x.webm')); return d; })() })));
  ok('leaving the window hides it', await p.evaluate(() => document.querySelector('.drop-hint').hidden));

  // วางบนจอ Program: วิดีโอ + รูป + PDF + เพลง 2 ไฟล์ → เพิ่มครบในครั้งเดียว
  r = await p.evaluate(() => window.__drag('#pgm-canvas', ['clip.webm', 'logo.png', 'slides.pdf', 'song2.wav', 'song1.wav']));
  ok('drop anywhere is accepted (page does not open the file)', r.prevented === true && !r.hintAfter, JSON.stringify(r));
  ok('video, image and PDF files become sources', await until(async () => { const t = await types(); return (await count()) === n0 + 3 && ['media', 'image', 'slides'].every(k => t.includes(k)); }), JSON.stringify(await types()));
  ok('audio files go into one music player in the mixer, in name order', await until(() => p.evaluate(() => { const pl = window.webmix.audio.channels.filter(c => c.kind === 'player'); if (pl.length !== 1) return false; const names = (pl[0].list?.items || []).map(i => i.name).join('|'); return /song1.*song2/.test(names); })), await p.evaluate(() => JSON.stringify(window.webmix.audio.channels.filter(c => c.kind === 'player').map(c => (c.list?.items || []).map(i => i.name)))));
  ok('dropped video plays', await until(() => p.evaluate(() => { const v = window.webmix.inputs.find(i => i.type === 'media')?.el; return !!v && v.readyState >= 2; })));

  // แผงแหล่งภาพยังรับเอง → เพิ่มครั้งเดียว ไม่ซ้ำ
  const n1 = await count();
  await p.evaluate(() => window.__drag('#inputs-grid', ['green.png']));
  await p.waitForTimeout(600);
  ok('dropping on the sources panel adds once (no duplicate)', (await count()) === n1 + 1, `${n1} → ${await count()}`);

  // ไฟล์ที่ใช้ไม่ได้ → แจ้งเตือน ไม่เพิ่ม
  const n2 = await count();
  await p.evaluate(() => window.__drag('.topbar, header, #pgm-canvas', ['notes.txt']));
  await p.waitForTimeout(400);
  ok('unsupported file: warns, adds nothing', (await count()) === n2 && await p.evaluate(() => [...document.querySelectorAll('.toast')].some(t => /ใช้เป็นแหล่งภาพไม่ได้/.test(t.textContent))));

  // หน้าต่างย่อยเปิดอยู่ → วางบนหน้าต่างไม่เพิ่ม
  await p.click('#btn-settings, [data-action=settings]').catch(() => p.evaluate(() => window.webmix.openSettings && window.webmix.openSettings()));
  await p.waitForTimeout(400);
  if (await p.locator('.modal').count()) {
    const n3 = await count();
    await p.evaluate(() => window.__drag('.modal', ['logo.png']));
    await p.waitForTimeout(400);
    ok('drop on an open dialog adds nothing', (await count()) === n3);
  } else ok('settings dialog opened for the dialog check', false);

  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
