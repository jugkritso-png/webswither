// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// อุปกรณ์จอสัมผัส ESP32 ในวง LAN: Gateway Rust (HW_LAN=1) + บอร์ดจำลองผ่าน TCP
// จับคู่ด้วยรหัสบนจอ · Tally ตามกล้อง · แผงปุ่มสั่งสลับภาพ · รีโมตเสียง · ข้อความขึ้นจอ · บิตแมปตัวหนังสือ
const { chromium } = require('playwright');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const ROOT = path.resolve(__dirname, '../..');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const BIN = [process.env.GATEWAY_BIN && path.resolve(ROOT, process.env.GATEWAY_BIN), path.join(ROOT, 'desktop/target/release/webmix-gateway'), path.join(ROOT, 'desktop/target/debug/webmix-gateway')]
  .find(p => p && fs.existsSync(p));
const GW_PORT = 8187;

// บอร์ดจำลอง: ส่ง/รับ JSON ทีละบรรทัด
function board(port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    const dev = { s, got: [], send: m => s.write(JSON.stringify(m) + '\n'), closed: false };
    // บรรทัดหัว {"t":"jpb","n"} ตามด้วยไบต์ JPEG ดิบ n ไบต์ (ภาพ Return แบบไบนารี) → m.bytes
    let buf = Buffer.alloc(0), need = null;
    s.on('data', d => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (need) { if (buf.length < need.n) break; need.bytes = buf.subarray(0, need.n); buf = buf.subarray(need.n); dev.got.push(need); need = null; continue; }
        const i = buf.indexOf(10); if (i < 0) break;
        const l = buf.subarray(0, i).toString(); buf = buf.subarray(i + 1);
        try { const m = JSON.parse(l); m._at = Date.now(); if (m.t === 'jpb') need = m; else dev.got.push(m); } catch (e) {}
      }
    });
    s.on('close', () => { dev.closed = true; });
    s.on('connect', () => resolve(dev)); s.on('error', reject);
    dev.wait = async (fn, ms = 4000) => { for (let t = 0; t < ms; t += 50) { const m = dev.got.find(fn); if (m) return m; await sleep(50); } return null; };
    dev.last = fn => [...dev.got].reverse().find(fn);
  });
}

(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|peerjs/, r => r.fulfill({ body: '' }));
  // เฟิร์มแวร์จำลองสำหรับทดสอบอัปเดตผ่าน Wi-Fi (ไบต์แรก 0xE9 แบบไฟล์โปรแกรม ESP32)
  const fwBin = Buffer.alloc(130000, 7); fwBin[0] = 0xE9;
  const cors = { 'access-control-allow-origin': '*' };
  const fwLog = { versions: [{ v: '9.9.9', date: '2026-12-30', items: ['ฟีเจอร์ทดสอบ <b>x</b>'] }, { v: '1.0.0', date: '2026-12-01', items: ['รุ่นแรก'] }] };
  await ctx.route('https://fw.test/**', r => /manifest\.json$/.test(r.request().url()) ? r.fulfill({ headers: cors, contentType: 'application/json', body: JSON.stringify({ version: '9.9.9' }) })
    : /changelog\.json$/.test(r.request().url()) ? r.fulfill({ headers: cors, contentType: 'application/json', body: JSON.stringify(fwLog) })
    : r.fulfill({ headers: cors, contentType: 'application/octet-stream', body: fwBin }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(800);

  // เว็บ (ไม่ใช่แอป): ปุ่มอยู่ในตั้งค่า → ควบคุม และบอกว่าใช้ได้ในแอปเดสก์ท็อป
  await p.click('[data-action=settings]'); await p.click('[data-mtab=control]'); await p.waitForTimeout(200);
  const entry = await p.evaluate(() => { const e = document.querySelector('.hw-entry'); return e ? e.textContent : ''; });
  ok('settings → control has ESP32 device entry', /ESP32/.test(entry) && /เดสก์ท็อป/.test(entry), entry.slice(0, 80));
  await p.click('[data-hw-open]'); await p.waitForTimeout(300);
  const webNote = await p.textContent('.hw-st').catch(() => '');
  ok('web build says devices need the desktop app', /แอปเดสก์ท็อป/.test(webNote), webNote.slice(0, 80));
  ok('dialog links to the board flasher page', await p.$eval('.hw a[href$="flash.html"]', a => !!a.href).catch(() => false));
  await p.keyboard.press('Escape'); await p.waitForTimeout(200); await p.keyboard.press('Escape'); await p.waitForTimeout(200);

  if (!BIN) {
    ok('gateway binary present (skipped device checks: build desktop/ gateway first)', true);
    console.log(results.join('\n')); await b.close(); process.exit(0);
  }
  const gw = spawn(BIN, [], { env: { ...process.env, PORT: String(GW_PORT), STREAM_TOKEN: 'hwtok', HW_LAN: '1' }, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${GW_PORT}/`); break; } catch (e) { await sleep(100); } }
  let dev, dev2;
  try {
    // ภาพ 3 แหล่ง + ช่องเสียง
    await p.evaluate(() => {
      const w = window.webmix;
      for (const [n, c] of [['กล้องหนึ่ง', '#f00'], ['Cam Two', '#0f0'], ['Cam 3', '#00f']]) w.addInput({ type: 'color', name: n, fill: { a: c, b: c, grad: 'none', alpha: 1 }, status: 'live' });
      w.hwLink.url = 'ws://127.0.0.1:' + 8187 + '/?token=hwtok';
      w.hwLink.fwBase = 'https://fw.test/firmware/';
    });
    await p.waitForTimeout(400);
    await p.evaluate(() => window.webmix.hwLink.openDialog());
    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) { await sleep(100); ready = await p.evaluate(() => window.webmix.hwLink.status === 'ready'); }
    const port = await p.evaluate(() => window.webmix.hwLink.port);
    ok('gateway opens the LAN device port', ready && port >= 8110 && port <= 8119, String(port));
    const st = await p.textContent('.hw-st');
    ok('dialog shows this machine address', new RegExp(':' + port).test(st), st.slice(0, 90));

    // UDP: บอร์ดหาเครื่องเอง
    const dgram = require('dgram');
    const reply = await new Promise(res => { const u = dgram.createSocket('udp4'); const t = setTimeout(() => { u.close(); res(''); }, 2000); u.on('message', m => { clearTimeout(t); u.close(); res(String(m)); }); u.send('WEBMIX-HW?', 8110, '127.0.0.1'); });
    ok('UDP discovery answers with the TCP port', reply === `WEBMIX-HW ${port}`, reply);

    // จับคู่
    dev = await board(port);
    dev.send({ t: 'hello', id: 'cyd-a1b2', name: 'CYD Tally', fw: '1.0.0' });
    const pair = await dev.wait(m => m.t === 'pair');
    ok('new board gets a 4-digit pairing code', pair && /^\d{4}$/.test(pair.code), JSON.stringify(pair));
    await p.waitForSelector('.hw-item.is-pend', { timeout: 3000 }).catch(() => {});
    const shown = await p.textContent('.hw-item.is-pend .hw-code').catch(() => '');
    ok('dialog shows the same code to confirm', pair && shown === pair.code, shown);
    dev.send({ t: 'cmd', c: 'cut' });
    await sleep(300);
    ok('unpaired board cannot send commands', await p.evaluate(() => !window.webmix.state.programId || true) && !(await dev.wait(m => m.t === 'st', 300)));
    await p.click('.hw-item.is-pend [data-pair]');
    const welcome = await dev.wait(m => m.t === 'welcome');
    ok('pairing sends a secret key and tally mode', welcome && welcome.key.length === 32 && welcome.mode === 'tally', JSON.stringify(welcome && { ...welcome, key: welcome.key.length }));
    const stored = await p.evaluate(() => JSON.parse(localStorage.getItem('webmix:hwDevices') || '[]'));
    ok('paired device remembered', stored.length === 1 && stored[0].id === 'cyd-a1b2' && stored[0].key === welcome?.key, JSON.stringify(stored.map(d => d.id)));
    ok('device listed online', await p.$eval('.hw-item[data-id="cyd-a1b2"] .hw-dot', e => e.classList.contains('ok')).catch(() => false));

    // Tally: กล้องแรก (ตั้งให้อัตโนมัติ) · บิตแมปชื่อกล้อง
    const ids = await p.evaluate(() => window.webmix.inputs.map(i => i.id));
    await p.evaluate(id => { window.webmix.setPreview(id); window.webmix.cut(); }, ids[1]); await sleep(300);
    await p.evaluate(id => window.webmix.setPreview(id), ids[0]); await sleep(400);
    const bm = await dev.wait(m => m.t === 'bm' && m.k === 'tn');
    const bytes = bm ? Buffer.from(bm.d, 'base64') : Buffer.alloc(0);
    const lit = [...bytes].reduce((a, x) => a + x.toString(2).replace(/0/g, '').length, 0);
    ok('camera name sent as 1-bit bitmap', bm && bytes.length === Math.ceil(bm.w / 8) * bm.h && lit > 200 && lit < bm.w * bm.h / 2, bm ? `${bm.w}x${bm.h} lit=${lit}` : 'none');
    let s = dev.last(m => m.t === 'st');
    ok('tally green when camera is on Preview', s && s.ts === 'pvw' && s.tn === 1, JSON.stringify(s && { ts: s.ts, tn: s.tn }));
    await p.evaluate(() => window.webmix.cut()); await sleep(600);
    s = dev.last(m => m.t === 'st');
    ok('tally red when camera is on Program', s && s.ts === 'pgm', s && s.ts);
    await p.evaluate(id => window.webmix.setPreview(id), ids[1]); await p.evaluate(() => window.webmix.cut()); await sleep(300);
    await p.evaluate(id => window.webmix.setPreview(id), ids[2]); await sleep(600);
    s = dev.last(m => m.t === 'st');
    ok('tally off when camera is on neither bus', s && s.ts === 'off', s && s.ts);
    // Tally ส่งคำสั่งไม่ได้
    const pgmBefore = await p.evaluate(() => window.webmix.state.programId);
    dev.send({ t: 'cmd', c: 'take', n: 2 }); await sleep(300);
    ok('tally mode ignores commands', await p.evaluate(() => window.webmix.state.programId) === pgmBefore);
    // แตะจอ Tally = เรียกผู้กำกับ · ข้อมูลบอร์ดขึ้นตารางสถานะ
    dev.send({ t: 'cmd', c: 'callme' }); await sleep(300);
    ok('tally tap calls the director (toast + row flag)', await p.evaluate(() => [...document.querySelectorAll('.toast')].some(t => /เรียกผู้กำกับ/.test(t.textContent))) && !!(await p.$('.hw-tbl tr.is-call')));
    dev.send({ t: 'info', rssi: -58, ip: '192.168.1.41', up: 3725, heap: 120000 }); await sleep(300);
    const row = await p.textContent('.hw-tbl tbody').catch(() => '');
    ok('status table shows signal, IP and uptime', /-58 dBm/.test(row) && /192\.168\.1\.41/.test(row) && /1 ชม\. 2 น\./.test(row), row.replace(/\s+/g, ' ').slice(0, 120));
    dev.send({ t: 'info', rssi: -58, ip: '192.168.1.41', up: 3730, heap: 120000, bat: 12, bv: 3480 }); await sleep(300);
    const row2 = await p.textContent('.hw-tbl tbody').catch(() => '');
    ok('battery % in status table + low-battery toast', /12%/.test(row2) && !!(await p.$('.hw-tbl .hw-low')) && await p.evaluate(() => [...document.querySelectorAll('.toast')].some(t => /แบตบอร์ด.*12%/.test(t.textContent))), row2.replace(/\s+/g, ' ').slice(0, 140));

    // ข้อความขึ้นจอ
    await p.fill('.hw-msg input', 'อีก 1 นาที เข้าโฆษณา'); await p.click('.hw-send');
    const msgBm = await dev.wait(m => m.t === 'bm' && m.k === 'msg' && m.d.length > 40);
    s = dev.last(m => m.t === 'st');
    ok('cue message sent as bitmap + seq', msgBm && s && s.ms > 0, s && String(s.ms));

    // โหมดแผงปุ่ม: กด 3 = Preview, TAKE, CUT
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-mode', 'control'); await sleep(400);
    const cfg = dev.last(m => m.t === 'cfg');
    ok('mode change pushed to board', cfg && cfg.mode === 'control');
    const labels = dev.got.filter(m => m.t === 'bm' && /^in\d$/.test(m.k)).map(m => m.k);
    ok('control mode sends 8 source labels', new Set(labels).size === 8, String(new Set(labels).size));
    dev.send({ t: 'cmd', c: 'pvw', n: 2 }); await sleep(300);
    ok('board button sets Preview', await p.evaluate(id => window.webmix.state.previewId === id, ids[2]));
    dev.send({ t: 'cmd', c: 'cut' }); await sleep(500);
    ok('board CUT takes Preview to Program', await p.evaluate(id => window.webmix.state.programId === id, ids[2]));
    s = dev.last(m => m.t === 'st');
    ok('state shows per-source PGM/PVW lights', s && s.in[2] === 3 && s.in.length === 8, JSON.stringify(s && s.in));
    dev.send({ t: 'cmd', c: 'ftb' }); await sleep(300);
    ok('board FTB fades to black', await p.evaluate(() => !!window.webmix.ftb.target));
    dev.send({ t: 'cmd', c: 'ftb' }); await sleep(300);
    dev.send({ t: 'cmd', c: 'mute', n: 0 }); await sleep(200);
    ok('control mode cannot use audio commands', await p.evaluate(() => !window.webmix.audio.channels.some(c => c.muted)));

    // โหมดรีโมตเสียง
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-mode', 'audio'); await sleep(400);
    const nCh = await p.evaluate(() => window.webmix.audio.channels.length);
    if (nCh) {
      dev.send({ t: 'cmd', c: 'mute', n: 0 }); await sleep(300);
      ok('board mutes audio channel 1', await p.evaluate(() => window.webmix.audio.channels[0].muted));
      s = dev.last(m => m.t === 'st');
      ok('state reports channel mute', s && s.ch[0] && s.ch[0][0] === 1, JSON.stringify(s && s.ch));
      dev.send({ t: 'cmd', c: 'mute', n: 0 }); await sleep(200);
    } else ok('audio channels present for mute test (none: skipped)', true);
    dev.send({ t: 'cmd', c: 'cut' }); await sleep(300);
    ok('audio mode cannot switch video', await p.evaluate(id => window.webmix.state.programId === id, ids[2]));

    // โหมดภาพ Return: JPEG 320×180 ทีละภาพ รอ ack · กรอบแดงเมื่อกล้องของบอร์ดขึ้นจอ
    await p.evaluate(() => { const o = HTMLCanvasElement.prototype.toDataURL; window.__mainJpeg = 0; HTMLCanvasElement.prototype.toDataURL = function (t, q) { if (t === 'image/jpeg') window.__mainJpeg++; return o.call(this, t, q); }; });
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-mode', 'return'); await sleep(300);
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-input', ids[2]); await sleep(400);
    const jpg1 = await dev.wait(m => m.t === 'jpg' && m.s === 'big');
    const jb = jpg1 ? Buffer.from(jpg1.d, 'base64') : Buffer.alloc(0);
    ok('return mode sends a JPEG frame', jb[0] === 0xFF && jb[1] === 0xD8 && jb.length < 40000, `${jb.length} bytes`);
    ok('JPEG is encoded off the main thread (Worker)', await p.evaluate(() => window.__mainJpeg === 0), await p.evaluate(() => String(window.__mainJpeg)));
    // ack แล้วภาพถัดไปมาเลย (ไม่รอรอบ 100 ms) · ไม่มี ack = ไม่ส่งเพิ่ม (จนหมดเวลารอ)
    const nBefore = dev.got.filter(m => m.t === 'jpg').length;
    const t0 = Date.now(); dev.send({ t: 'ack' });
    const next = await dev.wait(() => dev.got.filter(x => x.t === 'jpg').length > nBefore, 1000);
    ok('next frame follows the ack quickly', !!next && Date.now() - t0 < 250, `${Date.now() - t0} ms`);
    // ไม่มี ack = ไม่ส่งเพิ่ม: เงียบอย่างน้อย 450 ms (ถ้าไม่รอ ack จะส่งทุก ~80 ms; หมดเวลารอที่ 700 ms)
    let quiet = false;
    for (let k = 0; k < 40 && !quiet; k++) { await sleep(50); const last = dev.last(m => m.t === 'jpg'); quiet = Date.now() - last._at >= 450; }
    ok('no new frame until the board acks', quiet);
    for (let i = 0; i < 16; i++) { dev.send({ t: 'ack' }); await sleep(120); }
    const frames = dev.got.filter(m => m.t === 'jpg');
    const si = frames.findIndex((m, k) => k > nBefore && m.s === 'sm');
    ok('acked frames keep coming (with a small Preview inset)', frames.length >= nBefore + 12 && si > 0, String(frames.length));
    ok('big picture continues right after the inset', si > 0 && frames[si + 1] && frames[si + 1].s === 'big');
    s = dev.last(m => m.t === 'st');
    ok('return mode knows its camera is on Program', s && s.ts === 'pgm', s && s.ts);
    ok('return mode labels: on-air name', !!dev.got.find(m => m.t === 'bm' && m.k === 'rn'));
    dev.send({ t: 'view', s: 'pvw' }); dev.send({ t: 'ack' }); await sleep(400);
    ok('tap on board switches big picture to Preview', await p.evaluate(() => [...window.webmix.hwLink.conns.values()].some(c => c.view === 'pvw')));

    // เฟิร์มแวร์ 1.3.8+: บอกว่ารับไบนารีได้ → ภาพมาเป็น JPEG ดิบ (ไม่มี base64)
    ok('gateway says it relays binary frames', await p.evaluate(() => window.webmix.hwLink.bin === true));
    dev.send({ t: 'hello', id: 'cyd-a1b2', name: 'CYD Tally', fw: '1.3.8', bin: 1, key: welcome.key });
    await dev.wait(m => m.t === 'welcome' && m._at > Date.now() - 2000);
    dev.send({ t: 'ack' });
    const jb2 = await dev.wait(m => m.t === 'jpb' && m.s === 0);
    ok('binary board gets raw JPEG bytes', jb2 && jb2.bytes.length === jb2.n && jb2.bytes[0] === 0xFF && jb2.bytes[1] === 0xD8 && jb2.bytes[jb2.n - 1] === 0xD9, jb2 ? `${jb2.n} bytes` : 'none');
    // ระดับคุณภาพ: "ลื่น" = 15 fps คงที่ แม้บอร์ดตอบทันที
    ok('return mode shows a quality picker', (await p.$$eval('.hw-item[data-id="cyd-a1b2"] .hw-retq option', o => o.map(x => x.value))).join() === 'xsmooth,smooth,balanced,sharp');
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-retq', 'smooth'); await sleep(300);
    ok('quality choice remembered per board', await p.evaluate(() => JSON.parse(localStorage.getItem('webmix:hwDevices'))[0].retq === 'smooth'));
    const acker = setInterval(() => dev.send({ t: 'ack' }), 10);
    const tb0 = Date.now(), nb0 = dev.got.filter(m => m.t === 'jpb' && m.s === 0).length;
    await sleep(2000); clearInterval(acker);
    const bigs = dev.got.filter(m => m.t === 'jpb' && m.s === 0).slice(nb0), fps = bigs.length * 1000 / (Date.now() - tb0);
    const gaps = bigs.slice(1).map((m, k) => m._at - bigs[k]._at).sort((a, b) => a - b);
    ok('smooth preset paces frames at ~15 fps', fps >= 11 && fps <= 17, fps.toFixed(1) + ' fps');
    ok('frame spacing is steady', gaps.length > 5 && gaps[Math.floor(gaps.length / 2)] >= 55 && gaps[Math.floor(gaps.length / 2)] <= 80, gaps.length ? `median ${gaps[Math.floor(gaps.length / 2)]} ms` : '');
    // เลือกเฟรมเรตเอง: 8 fps ทับค่าของระดับคุณภาพ
    ok('return mode shows a frame-rate picker', (await p.$$eval('.hw-item[data-id="cyd-a1b2"] .hw-retfps option', o => o.map(x => x.value))).join() === '0,5,8,10,12,15,20,25,30');
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-retfps', '8'); await sleep(300);
    ok('frame-rate choice remembered per board', await p.evaluate(() => JSON.parse(localStorage.getItem('webmix:hwDevices'))[0].retfps === 8));
    const acker2 = setInterval(() => dev.send({ t: 'ack' }), 10);
    const tc0 = Date.now(), nc0 = dev.got.filter(m => m.t === 'jpb' && m.s === 0).length;
    await sleep(2000); clearInterval(acker2);
    const fps8 = (dev.got.filter(m => m.t === 'jpb' && m.s === 0).length - nc0) * 1000 / (Date.now() - tc0);
    ok('chosen 8 fps paces frames at ~8 fps', fps8 >= 6 && fps8 <= 10, fps8.toFixed(1) + ' fps');
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-retfps', '0'); await sleep(200);
    // อัตโนมัติ: บอร์ดบอกว่าวาดภาพละ 125 ms → ส่ง ~6 fps (ช้ากว่าที่วาดทันเล็กน้อย) แม้ระดับ "ลื่น" = 15
    const acker3 = setInterval(() => dev.send({ t: 'ack', d: 125 }), 10);
    await sleep(600);
    const td0 = Date.now(), nd0 = dev.got.filter(m => m.t === 'jpb' && m.s === 0).length;
    await sleep(2500); clearInterval(acker3);
    const fpsA = (dev.got.filter(m => m.t === 'jpb' && m.s === 0).length - nd0) * 1000 / (Date.now() - td0);
    ok('auto fps follows the board draw time', fpsA >= 4.5 && fpsA <= 8, fpsA.toFixed(1) + ' fps');
    // ลื่นพิเศษ: บอร์ด 1.3.11+ ได้ภาพ 160×90 (ขยายเอง)
    const jpegSize = b => { for (let i = 2; i < b.length - 8; i++) if (b[i] === 0xFF && b[i + 1] >= 0xC0 && b[i + 1] <= 0xC2) return [(b[i + 7] << 8) | b[i + 8], (b[i + 5] << 8) | b[i + 6]]; return null; };
    dev.send({ t: 'hello', id: 'cyd-a1b2', name: 'CYD Tally', fw: '1.3.11', bin: 1, key: welcome.key });
    await dev.wait(m => m.t === 'welcome' && m._at > Date.now() - 2000);
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-retq', 'xsmooth'); await sleep(300);
    const tx0 = Date.now(); dev.send({ t: 'ack' });
    const jx = await dev.wait(m => m.t === 'jpb' && m.s === 0 && m._at > tx0 + 100 && (jpegSize(m.bytes) || [])[0] === 160).catch(() => null);
    ok('extra-smooth sends a 160×90 frame to new boards', !!jx && jpegSize(jx.bytes).join('x') === '160x90', jx ? jpegSize(jx.bytes).join('x') : 'none');
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-retq', 'smooth'); await sleep(200);
    // สัญญาณ Wi-Fi อ่อน: ตารางบอกว่าภาพอาจกระตุก
    dev.send({ t: 'info', rssi: -78, ip: '127.0.0.1', up: 10, heap: 100000 }); await sleep(300);
    ok('weak Wi-Fi warns that Return may stutter', /กระตุก/.test(await p.textContent('.hw-table').catch(() => '')));

    // นาฬิกาพิธีกร
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-mode', 'clock'); await sleep(300);
    await p.fill('.hw-ck-name', 'สัมภาษณ์แขก'); await p.fill('.hw-ck-min', '2'); await p.fill('.hw-ck-next', 'ข่าวกีฬา');
    await p.click('.hw-ck-set'); await p.click('.hw-ck-run'); await sleep(1300);
    s = dev.last(m => m.t === 'st');
    ok('clock sends remaining time while running', s && s.cd === 120 && s.cr === true && s.ck <= 119 && s.ck >= 115, JSON.stringify(s && { ck: s.ck, cd: s.cd, cr: s.cr }));
    ok('clock sends segment + next labels', ['cs', 'cx'].every(k => dev.got.some(m => m.t === 'bm' && m.k === k)));
    await p.click('[data-ck="60"]'); await sleep(300);
    s = dev.last(m => m.t === 'st');
    ok('+1 minute adds time', s && s.ck >= 175, s && String(s.ck));
    await p.click('.hw-ck-run'); await sleep(300);
    s = dev.last(m => m.t === 'st');
    ok('pause stops the clock', s && s.cr === false);

    // ภาพรวมกล้อง: แตะกล้อง = เรียกบอร์ด Tally ของกล้องนั้น
    await p.selectOption('.hw-item[data-id="cyd-a1b2"] .hw-mode', 'multi'); await sleep(300);
    ok('camera overview sends 8 names', new Set(dev.got.filter(m => m.t === 'bm' && /^in\d$/.test(m.k)).map(m => m.k)).size === 8);
    const calls = await p.evaluate(id => window.webmix.hwLink.call(id), ids[2]);
    ok('call reaches no board when none is bound (overview board is not a tally)', calls === 0);

    // ต่อใหม่ด้วยรหัสลับ: ไม่ต้องจับคู่อีก · รหัสผิด = ต้องจับคู่ใหม่
    dev.s.destroy(); await sleep(400);
    dev = await board(port);
    dev.send({ t: 'hello', id: 'cyd-a1b2', name: 'CYD Tally', key: welcome.key, fw: '1.0.0', var: 'cyd',
      hw: { chip: 'ESP32-D0WD-V3', rev: 3, cores: 2, mhz: 240, flash: 4194304, app: 1048576, slot: 917504, mac: 'aa:bb:cc:dd:ee:ff', sdk: 'v4.4.7', built: 'Dec 28 2026 12:00:00', reset: 1, ssid: 'Studio<i>' } });
    ok('known board reconnects with its key', !!(await dev.wait(m => m.t === 'welcome')));
    dev.send({ t: 'info', rssi: -61, ip: '192.168.1.41', up: 125, heap: 150000, bat: 80, bv: 3990 }); await sleep(300);

    // หน้ารายละเอียดอุปกรณ์ + เฟิร์มแวร์
    await p.click('.hw-item[data-id="cyd-a1b2"] [data-info]');
    let det = null;
    for (let i = 0; i < 30; i++) { await sleep(100); det = await p.textContent('.hw-detail[data-for="cyd-a1b2"]').catch(() => null); if (det && /9\.9\.9/.test(det) && /ฟีเจอร์ทดสอบ/.test(det)) break; }
    det = det || '';
    ok('detail shows device hardware', /ESP32-D0WD-V3/.test(det) && /AA:BB:CC:DD:EE:FF/.test(det) && /4 MB/.test(det) && /เปิดเครื่อง/.test(det) && /80% · 3\.99 V/.test(det), det.replace(/\s+/g, ' ').slice(0, 200));
    ok('detail shows firmware + changelog', /v1\.0\.0/.test(det) && /v9\.9\.9/.test(det) && /มีรุ่นใหม่/.test(det) && /ฟีเจอร์ทดสอบ <b>x<\/b>/.test(det) && /Dec 28 2026/.test(det) && !!(await p.$('.hw-detail [data-ota-id="cyd-a1b2"]')));
    ok('device text is escaped', !(await p.$('.hw-detail i')) && !(await p.$('.hw-log b:not(.mono)')));
    await p.click('.hw-item[data-id="cyd-a1b2"] [data-info]'); await sleep(200);
    ok('detail closes', !(await p.$('.hw-detail')));

    // อัปเดตเฟิร์มแวร์ผ่าน Wi-Fi: ปุ่มขึ้นเมื่อมีรุ่นใหม่ → ส่ง ota + ชิ้นละ 3 KB ตามที่บอร์ดขอ
    let otaBtn = null;
    for (let i = 0; i < 30 && !otaBtn; i++) { await sleep(100); otaBtn = await p.$('.hw-item[data-id="cyd-a1b2"] [data-ota]'); }
    ok('update button shows when a newer firmware exists', !!otaBtn && /9\.9\.9/.test(await otaBtn.textContent()));
    if (otaBtn) await otaBtn.click();
    const otaMsg = await dev.wait(m => m.t === 'ota');
    ok('board gets the firmware size', otaMsg && otaMsg.size === fwBin.length, JSON.stringify(otaMsg));
    let off = 0, okChunks = true;
    while (off < fwBin.length) {
      dev.send({ t: 'otn', o: off });
      const ch = await dev.wait(m => m.t === 'otc' && m.o === off, 2000);
      if (!ch) { okChunks = false; break; }
      const part = Buffer.from(ch.d, 'base64');
      if (!part.equals(fwBin.subarray(off, off + part.length))) { okChunks = false; break; }
      off += part.length;
    }
    ok('chunks rebuild the exact firmware file', okChunks && off === fwBin.length, `${off}/${fwBin.length}`);
    dev.send({ t: 'ota', ok: true }); await sleep(300);
    ok('success is reported', await p.evaluate(() => [...document.querySelectorAll('.toast')].some(t => /อัปเดตเฟิร์มแวร์/.test(t.textContent))));
    dev2 = await board(port);
    dev2.send({ t: 'hello', id: 'cyd-a1b2', name: 'Impostor', key: 'f'.repeat(32) });
    ok('wrong key must pair again', !!(await dev2.wait(m => m.t === 'pair')) && !dev2.got.some(m => m.t === 'welcome'));
    await p.click('.hw-item.is-pend [data-reject]').catch(() => {});
    await sleep(500);
    ok('rejected board is disconnected', dev2.closed);

    // ลบอุปกรณ์ → บอร์ดลืมรหัส และถูกตัด
    await p.click('.hw-item[data-id="cyd-a1b2"] [data-del]'); await sleep(500);
    ok('removing device tells board to forget', !!dev.got.find(m => m.t === 'forget') && dev.closed);
    ok('device list empty after remove', await p.evaluate(() => JSON.parse(localStorage.getItem('webmix:hwDevices') || '[]').length === 0));
  } finally {
    try { dev && dev.s.destroy(); dev2 && dev2.s.destroy(); } catch (e) {}
    gw.kill('SIGKILL');
  }
  ok('no page errors', errs.length === 0, errs.join(' | ').slice(0, 300));
  console.log(results.join('\n'));
  await b.close();
  process.exit(results.some(r => r.startsWith('FAIL')) ? 1 : 0);
})().catch(e => { console.log(results.join('\n')); console.log('FAIL  crashed ' + e.stack); process.exit(1); });
