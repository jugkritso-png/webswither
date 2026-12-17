// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// เอาต์พุตภายนอกแบบ vMix (แอปเดสก์ท็อปจำลอง): 8 ช่อง · แหล่งภาพรายตัว → NDI (UYVY ตรงกับภาพ) · กราฟิกโปร่งใส → BGRA alpha
// · เสียงแยกตามแหล่ง · จอภายนอกเปิดหน้าต่างของช่องนั้น · หน้าตั้งค่า · ปิดแล้วหยุดผู้ส่ง
const { chromium } = require('playwright');
const fs = require('fs'); const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 200)); } return false; };

const MOCK = () => {
  const bytes = a => a instanceof Uint8Array ? a : new Uint8Array(a);
  const O = window.__out = { started: {}, stopped: [], frames: {}, audio: {} };
  const cmds = {
    desktop_info: () => ({ version: '1.0.0', os: 'linux', arch: 'x86_64', gateway: { url: 'ws://localhost:8089/?token=abc', srt: true }, gatewayError: null,
      ffmpeg: { path: '/usr/bin/ffmpeg', version: 'ffmpeg 6.1' }, recDir: '/tmp', tempDir: '/tmp', selftest: false }),
    monitors: () => [{ index: 0, name: 'Main', width: 1920, height: 1080, scale: 1, primary: true }, { index: 1, name: 'HDMI TV', width: 1920, height: 1080, scale: 1, primary: false }],
    window_state: () => null,
    window_fullscreen: () => true,
    sys_usage: () => null,
    out_start: a => { O.started[a.id] = a; return null; },
    out_stop: ({ id }) => { O.stopped.push(id); delete O.started[id]; return null; },
    out_frame: (body, h) => { const b = bytes(body); const f = O.frames[h['x-id']] = O.frames[h['x-id']] || { n: 0 }; Object.assign(f, { n: f.n + 1, w: +h['x-w'], h: +h['x-h'], fmt: h['x-fmt'], len: b.length, data: b.slice() }); return true; },
    out_audio: (body, h) => { const f = new Float32Array(bytes(body).slice().buffer); const a = O.audio[h['x-id']] = O.audio[h['x-id']] || { n: 0, peak: 0 }; a.n++; a.rate = +h['x-rate']; for (const v of f) a.peak = Math.max(a.peak, Math.abs(v)); return null; },
    set_live: a => { O.live = a.active; return null; },
    out_status: () => Object.fromEntries(Object.keys(O.started).map(k => [k, window.__omtUrl ? { ndi: -1, omt: 0, dropped: 0, omtUrl: window.__omtUrl } : { ndi: 2, omt: -1, dropped: 0 }]))
  };
  window.__TAURI__ = { core: { invoke: async (cmd, args, opts) => { if (!cmds[cmd]) throw new Error('unknown command ' + cmd); return cmds[cmd](args, (opts && opts.headers) || {}); } } };
};

(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  await ctx.addInitScript(MOCK);
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await p.reload(); await p.waitForTimeout(1000);
  ok('8 output slots, all off by default', await p.evaluate(() => { const l = window.webmix.extout.list(); return l.length === 8 && l.every(o => !o.on); }));

  // ---- แหล่งภาพรายตัว (Color Bars) → NDI 720p · UYVY ตรงกับภาพของแหล่งนั้น ----
  const bars = await p.evaluate(() => window.webmix.inputs.find(i => i.type === 'bars').id);
  await p.evaluate(id => { const x = window.webmix.extout, o = x.list()[0]; Object.assign(o, { on: true, src: 'input', input: id, res: '720', ndi: true, ndiName: 'Cam Bars' }); return x.apply(o); }, bars);
  ok('NDI sender started with its own name', await until(() => p.evaluate(() => window.__out.started.o1 && window.__out.started.o1.ndi === 'Cam Bars' && window.__out.started.o1.omt === null)));
  ok('output running → app asks the OS not to throttle (App Nap / EcoQoS)', await until(() => p.evaluate(() => window.__out.live === true)));
  ok('frames flow at 720p as UYVY', await until(() => p.evaluate(() => { const f = window.__out.frames.o1; return f && f.n > 10 && f.w === 1280 && f.h === 720 && f.fmt === 'uyvy' && f.len === 1280 * 720 * 2; })), await p.evaluate(() => JSON.stringify({ ...window.__out.frames.o1, data: undefined })));
  // แถบสีแรก (ซ้ายสุด) และแถบกลาง: Y ของ UYVY ต้องตรงกับพิกเซลบนภาพของช่อง
  const cmp = await p.evaluate(() => {
    const f = window.__out.frames.o1, c = window.webmix.extout.rt.get('o1').canvas, g = c.getContext('2d');
    return [0.05, 0.5, 0.95].map(fx => {
      const x = Math.floor(c.width * fx) & ~1, y = Math.floor(c.height * 0.3), px = g.getImageData(x, y, 1, 1).data;
      const want = 16 + 0.1826 * px[0] + 0.6142 * px[1] + 0.0620 * px[2];
      const got = f.data[(y * c.width + x) * 2 + 1];
      return [Math.round(want), got];
    });
  });
  ok('UYVY luma matches the source picture', cmp.every(([w, g]) => Math.abs(w - g) <= 4), JSON.stringify(cmp));
  // อ่านภาพแบบไม่รอ (PBO + fence) เป็นค่าเริ่มต้น · ปิดได้ → กลับไปอ่านแบบรอ ภาพยังส่งต่อเนื่อง
  ok('frames are read back without blocking (PBO)', await p.evaluate(() => !!window.webmix.extout.rt.get('o1').pbo));
  await p.evaluate(() => { window.webmix.settings.asyncRead = false; });
  const nSync = await p.evaluate(() => window.__out.frames.o1.n);
  ok('blocking readback still works when switched off', await until(() => p.evaluate(n => window.__out.frames.o1.n > n + 5 && !window.webmix.extout.rt.get('o1').pbo, nSync)));
  await p.evaluate(() => { window.webmix.settings.asyncRead = true; });

  // ---- ลูปวาดเร็วกว่าเฟรมเรตเอาต์พุต → ไม่แปลง / อ่านภาพกลับเกินเฟรมเรตของช่อง ----
  // เรียก tick เพิ่มทุก 4 ms (จำลองลูป ~250 ครั้ง/วินาที) แล้วนับ readPixels + เฟรมที่ส่งออก เทียบเฟรมเรตเป้าหมาย
  const rate = await p.evaluate(async () => {
    const w = window.webmix, rb = window.WebMix.readback, fps = +w.settings.fps || 30;
    await new Promise(r => setTimeout(r, 300));
    const r0 = rb.sum.readPixels + rb.cur.readPixels, f0 = window.__out.frames.o1.n, t0 = performance.now();
    let extra = 0;
    const id = setInterval(() => { w.extout.tick(performance.now(), w.perf().frameNo); extra++; }, 4);
    await new Promise(r => setTimeout(r, 2000));
    clearInterval(id);
    const sec = (performance.now() - t0) / 1000;
    return { fps, extra, sec, read: (rb.sum.readPixels + rb.cur.readPixels - r0) / sec, sent: (window.__out.frames.o1.n - f0) / sec, loop: w.perf().fps };
  });
  ok('surplus ticks do not pack / read back above the output frame rate', rate.extra > 150 && rate.read <= rate.fps * 1.1 + 2 && rate.sent <= rate.fps * 1.1 + 2, JSON.stringify(rate));
  ok('…frames keep flowing', rate.sent > 3, JSON.stringify(rate));

  // ---- กราฟิกอย่างเดียว + alpha → BGRA ที่พื้นหลังโปร่งใส ----
  await p.evaluate(() => { const x = window.webmix.extout, o = x.list()[1]; Object.assign(o, { on: true, src: 'gfx', alpha: true, res: '720', ndi: true, ndiName: 'Graphics Key', audio: 'none' }); return x.apply(o); });
  ok('graphics output sends BGRA with alpha', await until(() => p.evaluate(() => { const f = window.__out.frames.o2; return f && f.n > 5 && f.fmt === 'bgra-alpha' && f.len === 1280 * 720 * 4; })));
  ok('no overlay on → fully transparent', await p.evaluate(() => { const d = window.__out.frames.o2.data; for (let i = 3; i < d.length; i += 4 * 997) if (d[i] !== 0) return false; return true; }));
  // วาง Color Bars บน Overlay 1 → พิกเซลต้องทึบ
  await p.evaluate(id => { const w = window.webmix; w.ovl[0].inputId = id; w.setChannel(0, true); }, bars);
  await p.waitForTimeout(1200);
  const a2 = await p.evaluate(() => { const d = window.__out.frames.o2.data; let opaque = 0, n = 0; for (let i = 3; i < d.length; i += 4 * 997) { n++; if (d[i] > 200) opaque++; } return opaque / n; });
  ok('overlay on → graphics pixels become opaque', a2 > 0.05, a2.toFixed(3));
  await p.evaluate(() => window.webmix.setChannel(0, false));
  ok('no audio tap when audio = none', await p.evaluate(() => !window.webmix.extout.rt.get('o2').proc));

  // ---- เสียงแยกตามแหล่ง: คลิปเสียงดัง → ช่อง 3 ส่งเสียงของคลิปนั้น ----
  const clip = fs.readFileSync(S + '/loud.webm').toString('base64');
  await p.evaluate(b64 => { const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0)); window.webmix.addVideoFiles([new File([bin], 'Loud.webm', { type: 'video/webm' })]); }, clip);
  const vid = await until(() => p.evaluate(() => window.webmix.inputs.some(i => i.name === 'Loud' && i.el && i.el.readyState >= 2)));
  const loud = await p.evaluate(() => { const i = window.webmix.inputs.find(x => x.name === 'Loud'); i.el.muted = false; i.el.loop = true; i.el.play(); return i.id; });
  await until(() => p.evaluate(id => window.webmix.audio.channels.some(c => c.inputId === id), loud));
  await p.evaluate(id => { const x = window.webmix.extout, o = x.list()[2]; Object.assign(o, { on: true, src: 'input', input: id, res: '720', omt: true, omtName: 'Loud OMT', audio: 'source' }); return x.apply(o); }, loud);
  ok('per-source audio taps that source’s fader', vid && await p.evaluate(id => { const ch = window.webmix.audio.channels.find(c => c.inputId === id); return !!ch && window.webmix.extout.rt.get('o3').tapNode === ch.fader; }, loud));
  ok('audio tap runs on an AudioWorklet (off the main thread)', await p.evaluate(() => window.webmix.extout.rt.get('o3').proc instanceof AudioWorkletNode));
  ok('…and audio reaches the sender', await until(() => p.evaluate(() => { const a = window.__out.audio.o3; return a && a.n > 5 && a.rate >= 44100 && a.peak > 0.05; })), await p.evaluate(() => JSON.stringify(window.__out.audio.o3)));
  ok('OMT-only output starts with omt name', await p.evaluate(() => window.__out.started.o3 && window.__out.started.o3.omt === 'Loud OMT' && window.__out.started.o3.ndi === null));

  // ---- สถานะ + แถบสถานะ ----
  ok('status bar shows active outputs', await until(() => p.evaluate(() => { const e = document.querySelector('#st-ext'); return e && !e.hidden && /3 ช่องทำงาน/.test(e.textContent); })), await p.textContent('#st-ext'));
  ok('receiver count from status', await until(() => p.evaluate(() => /NDI ผู้รับ 2 เครื่อง/.test(window.webmix.extout.statusText(window.webmix.extout.list()[0])))), await p.evaluate(() => window.webmix.extout.statusText(window.webmix.extout.list()[0])));

  // ---- หน้าตั้งค่า ----
  await p.click('#st-ext');
  ok('status chip opens the outputs tab', await until(() => p.evaluate(() => document.querySelector('[data-mpane=outputs]')?.classList.contains('is-active'))));
  ok('settings list 8 cards', await p.locator('.eo-card').count() === 8);
  ok('card shows source and target', /Color Bars|BARS|แถบสี/i.test(await p.textContent('.eo-card[data-o="0"] .eo-label')) && /NDI/.test(await p.textContent('.eo-card[data-o="0"] .eo-label')), await p.textContent('.eo-card[data-o="0"] .eo-label'));
  // ปิดช่อง 1 จากหน้าตั้งค่า → หยุดผู้ส่ง
  await p.locator('.eo-card[data-o="0"] [data-f=on]').uncheck();
  ok('unticking stops its sender', await until(() => p.evaluate(() => window.__out.stopped.includes('o1') && !window.__out.started.o1)));
  // จอภายนอก: เปิดหน้าต่างของช่อง 4
  const [popup] = await Promise.all([p.waitForEvent('popup'), (async () => {
    await p.locator('.eo-card[data-o="3"]').evaluate(d => { d.open = true; });
    await p.locator('.eo-card[data-o="3"] [data-f=display]').check();
  })()]);
  await popup.waitForTimeout(800);
  ok('display target opens its own window', /Output 4/.test(await popup.title()), await popup.title());
  ok('…playing the output picture', await popup.evaluate(() => { const v = document.querySelector('video'); return !!v.srcObject && v.srcObject.getVideoTracks().length === 1; }));
  await p.screenshot({ path: S + '/extout-settings.png' });
  await popup.close(); await p.waitForTimeout(1000);
  ok('closing the window turns the display off', await p.evaluate(() => !window.webmix.extout.list()[3].display));

  // ---- เปิดแอปใหม่: เฉพาะช่องที่ตั้ง “เริ่มเอง” ----
  await p.evaluate(() => { const l = window.webmix.extout.list(); l[1].auto = true; window.webmix.extout.apply(l[1]); });
  await p.waitForTimeout(300);
  await p.reload(); await p.waitForTimeout(1500);
  ok('after restart only auto outputs run', await p.evaluate(() => { const l = window.webmix.extout.list(); return l[1].on && !l[2].on && !!window.__out.started.o2 && !window.__out.started.o3; }));
  await until(() => p.evaluate(() => window.__out.live === true));
  await p.evaluate(() => { for (const o of window.webmix.extout.list()) if (o.on) { o.on = false; window.webmix.extout.apply(o); } });
  ok('after restart: all outputs off → throttling allowed again', await until(() => p.evaluate(() => window.__out.live === false)));
  ok('no page errors', errs.length === 0, JSON.stringify(errs));

  // ---- แอป Android: ส่งได้เฉพาะ OMT · บอกที่อยู่ omt://IP:พอร์ต ให้เครื่องรับต่อตรง ----
  const actx = await b.newContext({ viewport: { width: 1280, height: 800 }, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36' });
  await actx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  await actx.addInitScript(MOCK);
  await actx.addInitScript(() => { window.__omtUrl = 'omt://192.168.1.50:6400'; });
  const ap = await actx.newPage(); const aerrs = []; ap.on('pageerror', e => aerrs.push(e.message));
  await ap.goto('http://localhost:8765/index.html'); await ap.evaluate(() => { localStorage.clear(); localStorage.setItem('webmix:onboarded', '1'); }); await ap.reload(); await ap.waitForTimeout(1200);
  await ap.evaluate(() => { const o = window.webmix.extout.list()[0]; Object.assign(o, { on: true, src: 'program', ndi: true, omt: true, omtName: 'Phone OMT' }); window.webmix.extout.apply(o); });
  ok('Android: output starts OMT only (no NDI)', await until(() => ap.evaluate(() => { const s = window.__out.started.o1; return !!s && s.omt === 'Phone OMT' && s.ndi === null; })), await ap.evaluate(() => JSON.stringify(window.__out.started.o1)));
  ok('Android: status shows the direct omt:// address', await until(() => ap.evaluate(() => /ต่อที่ omt:\/\/192\.168\.1\.50:6400/.test(window.webmix.extout.statusText(window.webmix.extout.list()[0])) && !/NDI/.test(window.webmix.extout.statusText(window.webmix.extout.list()[0])))), await ap.evaluate(() => window.webmix.extout.statusText(window.webmix.extout.list()[0])));
  ok('Android: pane enables OMT, disables NDI', await ap.evaluate(() => { const d = document.createElement('div'); d.innerHTML = window.webmix.extout.paneHtml(); const c = d.querySelector('.eo-card[data-o="0"]'); return c.querySelector('[data-f=ndi]').disabled && !c.querySelector('[data-f=omt]').disabled && !c.querySelector('.eo-mon') && /เฉพาะ OMT/.test(d.textContent); }));
  ok('Android: no page errors', aerrs.length === 0, JSON.stringify(aerrs));
  await actx.close();
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
