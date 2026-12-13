// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// A (ระลอก 5): จอแสดงภาพแบบไม่คัดลอก — วาดด้วย GPU แล้วย้ายภาพ (transferToImageBitmap) ไปจอ bitmaprenderer
// ภาพต้องตรงกับแบบคัดลอกเดิม · ไม่มีการคัดลอกต่อเฟรม · บันทึก / สตรีมที่จับภาพไว้ยังได้ภาพเมื่อสลับโหมดระหว่างนั้น
const { chromium } = require('playwright');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html');
  await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); });
  await p.reload(); await p.waitForTimeout(800);

  const st = () => p.evaluate(() => window.webmix.zcState());
  ok('zero-copy display available in Chromium', (await st()).capable, JSON.stringify(await st()));
  ok('GPU canvas is an OffscreenCanvas', await p.evaluate(() => window.webmix.localGpu.canvas instanceof OffscreenCanvas));

  // ฉาก: แถบสี (Program) + สีเขียวเต็มจอ (Preview) + นาฬิกาเป็น Overlay
  await p.evaluate(() => {
    const w = window.webmix, bars = w.inputs.find(i => i.type === 'bars');
    const green = w.addInput({ type: 'color', name: 'G', fill: { a: '#00ff00', b: '#00ff00', grad: 'none', alpha: 1 }, status: 'live' });
    w.setPreview(bars.id); w.cut(); w.setPreview(green.id);
  });
  // ตัวอย่างพิกเซลจากจอที่มีภาพล่าสุด (คัดลอกลง canvas 2D เพื่ออ่านค่า)
  const sample = which => p.evaluate(which => {
    const c = which === 'pvw' ? window.webmix.pvwOut() : window.webmix.pgmOut();
    const t = document.createElement('canvas'); t.width = c.width; t.height = c.height;
    const g = t.getContext('2d'); g.drawImage(c, 0, 0); const out = [];
    for (let j = 0; j < 9; j++) for (let i = 0; i < 16; i++) out.push(Array.from(g.getImageData(Math.floor((i + 0.5) * c.width / 16), Math.floor((j + 0.5) * c.height / 9), 1, 1).data.slice(0, 3)));
    return out;
  }, which);
  const diff = (a, c) => a.filter((px, i) => Math.max(...px.map((v, k) => Math.abs(v - c[i][k]))) > 12).length;
  const copies = async () => {
    await p.evaluate(() => window.WebMix.readback.reset()); await p.waitForTimeout(1500);
    return p.evaluate(() => window.WebMix.readback.snap().avg.copy);
  };

  // แบบเดิม (คัดลอก)
  await p.evaluate(() => { window.webmix.settings.zeroCopy = 'off'; window.webmix.setRenderer('gpu'); });
  await p.waitForTimeout(500);
  const offSt = await st(), offPgm = await sample('pgm'), offPvw = await sample('pvw'), offCopy = await copies();
  ok('zeroCopy off: copies Program + Preview every frame', !offSt.on && offCopy >= 1.5, JSON.stringify({ offSt, offCopy }));

  // แบบไม่คัดลอก
  await p.evaluate(() => { window.webmix.settings.zeroCopy = 'on'; });
  await p.waitForTimeout(500);
  const onSt = await st(), onPgm = await sample('pgm'), onPvw = await sample('pvw'), onCopy = await copies();
  ok('zeroCopy on: Program + Preview use the bitmap screens', onSt.on && onSt.pvw, JSON.stringify(onSt));
  ok('zeroCopy on: no per-frame copy', onCopy < 0.05, String(onCopy));
  ok('Program picture identical to the copy path', diff(offPgm, onPgm) === 0, `${diff(offPgm, onPgm)}/${onPgm.length} differ`);
  ok('Preview picture identical to the copy path', diff(offPvw, onPvw) === 0, `${diff(offPvw, onPvw)}/${onPvw.length} differ`);
  ok('bitmap screens shown, 2D screens stay underneath for clicks', await p.evaluate(() => {
    const z = document.querySelectorAll('.monitor canvas.zc-screen');
    return z.length === 2 && [...z].every(c => !c.hidden && getComputedStyle(c).pointerEvents === 'none') && document.querySelector('#pgm-canvas').offsetParent !== null;
  }));
  ok('auto mode keeps the copy path on a software GPU', await p.evaluate(async () => {
    const w = window.webmix; w.settings.zeroCopy = 'auto'; await new Promise(r => setTimeout(r, 300));
    const r = w.zcState().on === !w.localGpu.software; w.settings.zeroCopy = 'on'; return r;
  }));

  // ภาพนิ่ง (toBlob) และหน้าต่าง Output / ภาพ Program เป็นแหล่งภาพ อ่านจากจอที่มีภาพล่าสุด
  ok('snapshot reads the live screen', await p.evaluate(() => new Promise(r => window.webmix.pgmOut().toBlob(bl => r(!!bl && bl.size > 1000)))));

  // จับภาพ (สตรีม / บันทึก) จากจอไม่คัดลอก แล้วสลับเป็น CPU ระหว่างนั้น → ภาพที่ส่งออกต้องยังเดิน
  const capColor = () => p.evaluate(() => { const v = window.__cv, t = document.createElement('canvas'); t.width = 64; t.height = 36; const g = t.getContext('2d'); g.drawImage(v, 0, 0, 64, 36); return Array.from(g.getImageData(32, 18, 1, 1).data.slice(0, 3)); });
  await p.evaluate(async () => {
    const v = document.createElement('video'); v.muted = true; v.srcObject = window.webmix.pgmOut().captureStream(30); await v.play(); window.__cv = v;
  });
  await p.waitForTimeout(600);
  const capBars = await capColor();
  await p.evaluate(() => { const w = window.webmix; w.setRenderer('cpu'); w.cut(); }); // Program = เขียว ด้วย CPU
  await p.waitForTimeout(900);
  const capGreen = await capColor();
  ok('capture started on the bitmap screen keeps flowing after switching to CPU', capGreen[1] > 200 && capGreen[0] < 60 && capGreen[2] < 60, JSON.stringify({ capBars, capGreen }));
  ok('…mirroring counted only while that capture is live', await p.evaluate(() => !window.webmix.zcState().on));
  await p.evaluate(() => { window.__cv.srcObject.getTracks().forEach(t => t.stop()); });

  // กลับกัน: จับภาพจากจอ 2D ตอนใช้ CPU แล้วสลับเป็น GPU แบบไม่คัดลอก → จอ 2D ยังได้ภาพ
  await p.evaluate(async () => {
    const v = document.createElement('video'); v.muted = true; v.srcObject = window.webmix.pgmOut().captureStream(30); await v.play(); window.__cv = v;
  });
  await p.waitForTimeout(400);
  await p.evaluate(() => { const w = window.webmix; w.setRenderer('gpu'); w.cut(); }); // Program = แถบสี ด้วย GPU
  await p.waitForTimeout(900);
  const capBack = await capColor();
  ok('capture started on the 2D screen keeps flowing after switching to zero-copy GPU', (await st()).on && !(capBack[1] > 200 && capBack[0] < 60 && capBack[2] < 60), JSON.stringify(capBack));
  await p.evaluate(() => { window.__cv.srcObject.getTracks().forEach(t => t.stop()); });
  await p.waitForTimeout(300);
  ok('no copies once captures stop', await copies() < 0.05);

  // เวลาเธรดหลักต่อเฟรม: แบบไม่คัดลอกต้องไม่ช้ากว่าแบบเดิม
  const frameMs = async mode => {
    await p.evaluate(m => { window.webmix.settings.zeroCopy = m; window.webmix.pstat.reset(); }, mode);
    await p.waitForTimeout(3000);
    return p.evaluate(() => window.webmix.perf().total);
  };
  const tOff = await frameMs('off'), tOn = await frameMs('on');
  console.log(`BENCH main-thread ms/frame: copy ${tOff.toFixed(2)} · zero-copy ${tOn.toFixed(2)}`);
  ok('zero-copy is not slower than copying', tOn <= tOff * 1.15 + 0.5, `${tOn.toFixed(2)} vs ${tOff.toFixed(2)}`);

  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n'));
  await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
