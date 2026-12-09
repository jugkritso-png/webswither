// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// แอปเดสก์ท็อป (Tauri): จำลอง window.__TAURI__ แล้วตรวจว่าหน้า WebMix ใช้ Gateway ในแอป, บันทึกลงโฟลเดอร์ผ่าน Rust,
// ลิงก์มือถือชี้ไปหน้าเว็บสาธารณะ และตั้งค่าในหน้าต่างการตั้งค่าได้ — ส่วน Rust จริงทดสอบด้วยโหมด WEBMIX_SELFTEST ใน CI
const { listenRtmp, probe } = require('../lib');
const { chromium } = require('playwright');
const fs = require('fs'); const S = process.env.WORK;
const { spawnSync } = require('child_process');
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 250)); } return false; };

// แทน Rust: เก็บไฟล์ไว้ในหน้า (window.__files) และนับการเรียกแต่ละคำสั่ง
const MOCK = () => {
  const files = {}; const calls = {}; let next = 0;
  window.__files = files; window.__calls = calls;
  const bytes = a => a instanceof Uint8Array ? a : new Uint8Array(a);
  const cmds = {
    desktop_info: () => ({ version: '1.0.0', os: 'linux', arch: 'x86_64', gateway: { url: 'ws://localhost:8089/?token=abc', srt: true }, gatewayError: null,
      ffmpeg: { path: '/usr/bin/ffmpeg', version: 'ffmpeg version 6.1-test' }, recDir: '/home/u/Videos/WebMix', tempDir: '/tmp', selftest: false }),
    pick_folder: () => '/media/usb/Shows',
    rec_open: ({ name, dir }) => { const id = ++next; files[id] = { name, dir: dir || '/home/u/Videos/WebMix', data: new Uint8Array(0), closed: false }; return { id, path: `${files[id].dir}/${name}`, dir: files[id].dir }; },
    rec_write: (body, h) => { const f = files[h['x-rec-id']]; const b = bytes(body); const n = new Uint8Array(f.data.length + b.length); n.set(f.data); n.set(b, f.data.length); f.data = n; return f.data.length; },
    rec_patch: (body, h) => { const f = files[h['x-rec-id']]; const pos = +h['x-position']; const b = bytes(body); if (pos + b.length > f.data.length) throw new Error('ตำแหน่งเกินขนาดไฟล์'); f.data.set(b, pos); return null; },
    rec_close: ({ id }) => { files[id].closed = true; return { path: files[id].name, bytes: files[id].data.length }; },
    save_as: (body, h) => { const r = { name: decodeURIComponent(h['x-name']), dir: h['x-dir'] ? decodeURIComponent(h['x-dir']) : '', bytes: bytes(body).length, text: new TextDecoder().decode(bytes(body)) }; (window.__saves = window.__saves || []).push(r); if (window.__saveCancel) return null; return { path: `/Users/u/Shows/${r.name}`, dir: '/Users/u/Shows' }; },
    vcam_info: () => window.__vcNeedsInstall ? { supported: true, device: '', reason: 'ติดตั้งกล้องเสมือนครั้งแรก', running: false, needs_install: true } : { supported: true, device: '/dev/video9', reason: '', running: !!window.__vc, needs_install: false },
    vcam_install: () => { window.__vcNeedsInstall = false; window.__vcInstalled = true; return true; },
    vcam_start: ({ width, height, fps }) => { window.__vc = { width, height, fps, frames: 0, bad: 0 }; return '/dev/video9'; },
    vcam_frame: body => { const v = window.__vc; if (!v) return false; if (bytes(body).length === v.width * v.height * 4) v.frames++; else v.bad++; return true; },
    vcam_stop: () => { window.__vcStopped = true; window.__vc = null; return null; },
    monitors: () => [{ index: 0, name: 'Built-in Retina Display', width: 3024, height: 1964, x: 0, y: 0, scale: 2, primary: true },
      { index: 1, name: 'HDMI TV', width: 1920, height: 1080, x: 1512, y: 0, scale: 1, primary: false }],
    window_fullscreen: ({ title, on, monitor }) => { (window.__fs = window.__fs || []).push({ title, on, monitor }); window.__fsOn = on; window.__fsMon = monitor == null ? window.__fsMon : monitor; return on; },
    media_convert: ({ id, input, height }) => { window.__conv = { id, input, height, src: files[Object.keys(files).find(k => `${files[k].dir}/${files[k].name}` === input)] }; return { path: '/tmp/webmix-conv.mp4', bytes: window.__convOut.length, encoder: 'libx264' }; },
    media_read: ({ offset, len }) => window.__convOut.slice(offset, offset + len).buffer,
    media_remove: ({ path }) => { (window.__removed = window.__removed || []).push(path); return null; },
    media_convert_cancel: () => null,
    program_feed: ({ on }) => { window.__feedOn = on; return null; },
    program_frame: (body, h) => { const b = bytes(body); window.__frames = (window.__frames || 0) + 1; window.__frame = { w: +h['x-w'], h: +h['x-h'], len: b.length, head: [...b.slice(0, 8)] }; return true; },
    program_audio: (body, h) => { window.__audio = { n: bytes(body).length, rate: +h['x-rate'] }; return null; },
    sys_usage: () => ({ cpu: 42.4, app: 18.2, ffmpeg: 6.1, ffmpegCount: 1, appMem: 5e8, memUsed: 9.2 * 1073741824, memTotal: 16 * 1073741824, cores: 8 }),
    window_state: ({ title }) => title === 'WebMix — Program Output' ? [!!window.__fsOn, window.__fsMon === 1 ? 'HDMI TV' : 'Built-in Retina Display'] : null
  };
  window.__TAURI__ = { core: { invoke: async (cmd, args, opts) => {
    calls[cmd] = (calls[cmd] || 0) + 1;
    if (!cmds[cmd]) throw new Error('unknown command ' + cmd);
    return cmds[cmd](args, (opts && opts.headers) || {});
  } } };
};

(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  // หน้าเว็บปกติ (ไม่มี Tauri) ต้องไม่เปลี่ยนพฤติกรรม
  const plain = await ctx.newPage();
  await plain.goto('http://localhost:8765/index.html'); await plain.waitForTimeout(500);
  ok('browser page: desktop mode off', await plain.evaluate(() => window.WebMix.desktop === null));
  await plain.close();

  await ctx.addInitScript(MOCK);
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  let downloaded = false; p.on('download', () => { downloaded = true; });
  await p.goto('http://localhost:8765/index.html');
  await p.evaluate(() => localStorage.setItem('webmix:settings', JSON.stringify({ gateway: 'wss://remote.example.com/?token=x', destinations: [{ id: 'd1', platform: 'custom', server: 'rtmp://127.0.0.1:1946/live', key: 'dk', enabled: true }], rememberKey: true })));
  await p.reload(); await p.waitForTimeout(1000);
  ok('desktop mode detected', await p.evaluate(() => !!window.WebMix.desktop && !!window.WebMix.desktop.info));

  // ---- Gateway ในแอป ----
  ok('status bar ready without typing a gateway', (await p.textContent('#st-stream')).includes('READY'), await p.textContent('#st-stream'));
  await p.click('[data-action=settings]'); await p.click('[data-mtab=stream]');
  await p.evaluate(() => document.querySelectorAll('.modal details.adv').forEach(d => { d.open = true; }));
  ok('settings: local gateway ticked by default', await p.isChecked('[name=localGateway]'));
  const pane = await p.textContent('[data-mpane=stream]');
  ok('settings: shows ffmpeg version', pane.includes('ffmpeg version 6.1-test'));
  ok('settings: shows local gateway ready', pane.includes('Gateway ในแอปพร้อม') && !pane.includes('token=abc'), 'token must not be shown');
  ok('settings: server gateway field hidden while local is on', await p.locator('.gateway-remote').isHidden());
  await p.uncheck('[name=localGateway]');
  ok('unticking shows the server gateway field (value kept)', await p.locator('.gateway-remote').isVisible() && (await p.inputValue('[name=gateway]')) === 'wss://remote.example.com/?token=x');
  await p.check('[name=localGateway]');
  await p.screenshot({ path: S + '/desktop-settings.png' });
  await p.click('.modal-foot .btn-primary'); await p.waitForTimeout(300);
  const savedGw = await p.evaluate(() => JSON.parse(localStorage.getItem('webmix:settings')).gateway);
  ok('saved settings keep the server gateway, not the local token', savedGw === 'wss://remote.example.com/?token=x', savedGw);

  // สตรีมจริงผ่าน Gateway ในแอป (ในชุดทดสอบใช้ Gateway ที่ :8089) ไปยังเครื่องรับ RTMP
  const rtmp = listenRtmp(1946, 'dk', S + '/desktop-stream.flv');
  await p.waitForTimeout(800);
  await p.click('[data-action=stream]'); await p.waitForSelector('.dest-live-row');
  await p.locator('.dest-live-row').nth(0).locator('[data-dest-toggle]').click(); await p.waitForTimeout(8000);
  const wsUrl = await p.evaluate(() => window.webmix.streamer.ws && window.webmix.streamer.ws.url);
  ok('stream connects to the in-app gateway', /^ws:\/\/localhost:8089\//.test(wsUrl || ''), (wsUrl || '').replace(/token=[^&]+/, 'token=…'));
  ok('destination goes LIVE', (await p.textContent('#btn-stream')).includes('ON AIR 1/1'), (await p.textContent('#btn-stream')).trim());
  await p.locator('.dest-live-row').nth(0).locator('[data-dest-toggle]').click(); await p.waitForTimeout(2500);
  rtmp.kill('SIGINT'); await new Promise(r => setTimeout(r, 1500));
  const pr = probe(S + '/desktop-stream.flv');
  ok('RTMP receiver got H.264 video', /h264/.test(pr), pr);
  await p.keyboard.press('Escape');

  // ---- ลิงก์มือถือ / แขกรับเชิญ ชี้ไปหน้าเว็บสาธารณะ (หน้าในแอปเปิดจากมือถือไม่ได้) ----
  const link = await p.evaluate(() => { const w = window.webmix.wireless; w.peerId = w.peerId || 'webmix-test'; w.buildLink(); return w.link; });
  ok('phone link uses the public page', link.startsWith('https://jugkritso-png.github.io/webswither/?call='), link);
  ok('phone link has no gateway token', !/token|abc/.test(link));

  // ---- บันทึกลงโฟลเดอร์ผ่าน Rust (ค่าเริ่มต้น: วิดีโอ/WebMix) ----
  await p.click('#btn-rec'); await p.waitForTimeout(4000);
  ok('status shows the videos folder', (await p.textContent('#st-rec')).includes('Videos/WebMix'), await p.textContent('#st-rec'));
  await p.click('#btn-rec'); await p.waitForTimeout(1500);
  const f1 = await p.evaluate(() => {
    const f = window.__files[1]; if (!f) return null;
    let bin = ''; for (let i = 0; i < f.data.length; i += 0x8000) bin += String.fromCharCode.apply(null, f.data.subarray(i, i + 0x8000));
    return { name: f.name, dir: f.dir, closed: f.closed, size: f.data.length, b64: btoa(bin), patches: window.__calls.rec_patch || 0 };
  });
  ok('file written through native commands', f1 && f1.closed && f1.size > 10000 && /^WebMix-.*\.webm$/.test(f1.name) && f1.dir === '/home/u/Videos/WebMix', f1 && `${f1.dir}/${f1.name} ${f1.size} bytes`);
  ok('WebM header patched in place at stop (seekable)', f1 && f1.patches > 0, f1 && `${f1.patches} patches`);
  ok('no browser download', !downloaded);
  if (f1) {
    fs.writeFileSync(S + '/desktop-rec.webm', Buffer.from(f1.b64, 'base64'));
    const dur = parseFloat(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', S + '/desktop-rec.webm'], { encoding: 'utf8' }).stdout);
    ok('saved file has a duration', dur > 2 && dur < 8, `${dur}s`);
  }

  // เลือกโฟลเดอร์ด้วยหน้าต่างของระบบ → จำไว้ → ปุ่มล้างกลับไปโฟลเดอร์เริ่มต้น
  await p.click('[data-action=settings]');
  await p.click('.rec-folder-pick'); await p.waitForTimeout(300);
  ok('picked folder shown', (await p.inputValue('.rec-folder-name')) === '/media/usb/Shows');
  await p.click('.modal-foot .btn-primary'); await p.reload(); await p.waitForTimeout(1000);
  await p.click('#btn-rec'); await p.waitForTimeout(2000); await p.click('#btn-rec'); await p.waitForTimeout(1200);
  ok('picked folder remembered after restart', await p.evaluate(() => Object.values(window.__files).some(f => f.dir === '/media/usb/Shows' && f.closed)));
  await p.click('[data-action=settings]'); await p.click('.rec-folder-clear'); await p.waitForTimeout(200);
  ok('clear returns to the default folder', (await p.inputValue('.rec-folder-name')) === '/home/u/Videos/WebMix');
  await p.keyboard.press('Escape');

  // บันทึกไฟล์ (โชว์ / ภาพนิ่ง ฯลฯ): แอปเปิดหน้าต่าง Save As ของระบบ ไม่ใช่ดาวน์โหลดแบบเบราว์เซอร์ · จำโฟลเดอร์ครั้งก่อน
  {
    await p.evaluate(() => { window.__saves = []; try { localStorage.removeItem('webmix:save-dir'); } catch (e) { /* */ } });
    await p.evaluate(() => window.webmix.show.exportFile());
    const s1 = await p.evaluate(() => window.__saves[0]);
    ok('show file goes through the native Save As dialog', s1 && /\.webmix\.json$/.test(s1.name) && s1.dir === '' && JSON.parse(s1.text).app === 'webmix', JSON.stringify(s1 && { name: s1.name, dir: s1.dir }));
    ok('…and says where it was saved', await until(async () => /บันทึกไฟล์โชว์ .*\.webmix\.json/.test(await p.textContent('#toasts')), 3000), await p.textContent('#toasts'));
    await p.evaluate(() => window.webmix.show.exportFile());
    ok('next save starts in the folder used last time', await p.evaluate(() => window.__saves[1] && window.__saves[1].dir === '/Users/u/Shows'));
    await p.evaluate(() => { window.__saveCancel = true; document.querySelector('#toasts').innerHTML = ''; });
    const r = await p.evaluate(() => window.webmix.show.exportFile());
    await p.waitForTimeout(300);
    ok('cancelling Save As saves nothing and shows no success toast', r === null && !/บันทึกไฟล์โชว์/.test(await p.textContent('#toasts')));
    await p.evaluate(() => { window.__saveCancel = false; });
  }
  // กล้องเสมือน WebMix Camera: เริ่มจากหน้าต่างห้องประชุม → ส่งเฟรม RGBA ขนาดที่เลือกต่อเนื่อง → หยุดได้
  {
    await p.evaluate(() => { window.webmix.openMeetingDialog(); });
    await p.waitForSelector('[data-vc=toggle]:not([disabled])');
    ok('virtual camera shows the device it will use', /\/dev\/video9/.test(await p.textContent('.vc-status')));
    await p.selectOption('[data-vc-size]', '640x360');
    await p.click('[data-vc=toggle]');
    ok('starts at the chosen size', await until(() => p.evaluate(() => window.__vc && window.__vc.width === 640 && window.__vc.height === 360 && window.__vc.fps === 30), 3000));
    await p.waitForTimeout(1500);
    const vc = await p.evaluate(() => window.__vc);
    ok('sends whole RGBA frames continuously', vc.frames >= 15 && vc.bad === 0, JSON.stringify(vc));
    ok('button switches to stop', /หยุดกล้องเสมือน/.test(await p.textContent('[data-vc=toggle]')));
    await p.click('[data-vc=toggle]');
    const n = await p.evaluate(() => window.webmix.vcam.sent);
    await p.waitForTimeout(500);
    ok('stop ends the camera and frames stop', await p.evaluate(n => window.__vcStopped && !window.webmix.vcam.running && window.webmix.vcam.sent <= n + 1, n));
    await p.keyboard.press('Escape');
  }
  // Windows: กล้องยังไม่ได้ลงทะเบียน → ปุ่มติดตั้งครั้งแรก → ติดตั้งแล้วเปิดได้
  {
    await p.evaluate(() => { window.__vcNeedsInstall = true; });
    await p.click('[data-action=settings]'); await p.waitForSelector('.set-modal');
    await p.click('[data-mtab=output]');
    await p.waitForSelector('.vc-set .vc-install:not([hidden])');
    ok('not registered yet → install button, switch disabled', await p.isDisabled('[data-x=vcam]') && /ติดตั้งกล้องเสมือนครั้งแรก/.test(await p.textContent('.vc-set-status')));
    await p.click('.vc-set .vc-install');
    ok('install registers the camera and enables the switch', await until(async () => await p.evaluate(() => window.__vcInstalled) && !(await p.isDisabled('[data-x=vcam]')) && await p.isHidden('.vc-set .vc-install'), 3000));
    await p.keyboard.press('Escape');
  }
  // ตั้งค่า → วิดีโอและเอาต์พุต: เปิด/ปิดกล้องเสมือนและเลือกขนาดได้ · จำไว้ เปิดแอปครั้งหน้าเริ่มเอง
  {
    await p.click('[data-action=settings]'); await p.waitForSelector('.set-modal');
    await p.click('[data-mtab=output]');
    await p.waitForSelector('[data-x=vcam]:not([disabled])');
    ok('output settings show the virtual camera device', /\/dev\/video9/.test(await p.textContent('.vc-set-status')));
    await p.selectOption('[data-x=vcamSize]', '1920x1080');
    await p.click('.vc-sw');
    ok('switch on starts the camera at the chosen size', await until(() => p.evaluate(() => window.__vc && window.__vc.width === 1920 && window.webmix.settings.vcam.on === true), 3000));
    ok('status says where it sends', await until(async () => /กำลังส่งภาพไป \/dev\/video9 · 1920×1080/.test(await p.textContent('.vc-set-status')), 3000));
    await p.selectOption('[data-x=vcamSize]', '640x360');
    ok('changing size while on restarts at the new size', await until(() => p.evaluate(() => window.__vc && window.__vc.width === 640), 3000));
    await p.click('.vc-sw');
    ok('switch off stops it and remembers off', await until(() => p.evaluate(() => !window.webmix.vcam.running && window.webmix.settings.vcam.on === false), 3000));
    await p.click('.vc-sw');
    await until(() => p.evaluate(() => window.webmix.vcam.running), 3000);
    await p.keyboard.press('Escape');
    // เปิดแอปใหม่ (โหลดหน้าใหม่) ขณะเปิดไว้ → เริ่มเอง
    await p.evaluate(() => { window.webmix.vcam.running = false; });
    await p.reload(); await p.waitForTimeout(1500);
    ok('turned on last time → starts by itself when the app opens', await until(() => p.evaluate(() => window.webmix.vcam.running && window.__vc && window.__vc.width === 640), 5000));
    await p.evaluate(() => { window.webmix.settings.vcam.on = false; });
  }
  // หน้าต่าง Program Output: เลือกจอแล้วแอปสั่งหน้าต่างเต็มจอบนจอนั้น (WebView บน Mac เต็มจอเองไม่ได้) · จำจอไว้ เปิดครั้งหน้าเต็มจอเอง
  {
    const [win] = await Promise.all([p.waitForEvent('popup'), p.evaluate(() => window.webmix.openOutputWindow())]);
    await win.waitForTimeout(500);
    await win.click('#pick');
    const items = await win.$$eval('#menu [data-i]', bs => bs.map(x => x.textContent));
    ok('output window lists the monitors from the app', items.length === 2 && /HDMI TV/.test(items[1]) && /1512×982/.test(items[0]), JSON.stringify(items));
    await win.click('#menu [data-i="1"]'); await win.waitForTimeout(300);
    ok('picking a monitor goes native fullscreen on it', await p.evaluate(() => { const f = window.__fs.at(-1); return f.on === true && f.monitor === 1 && f.title === 'WebMix — Program Output'; }), JSON.stringify(await p.evaluate(() => window.__fs)));
    await win.waitForTimeout(700);
    ok('status shows fullscreen on that monitor', /HDMI TV · เต็มจอ/.test(await win.textContent('#scr')) && /ออกจากเต็มจอ/.test(await win.textContent('#fs')), await win.textContent('#scr'));
    await win.click('#fs'); await win.waitForTimeout(300);
    ok('fullscreen button leaves native fullscreen', await p.evaluate(() => window.__fs.at(-1).on === false));
    await win.close();
    await p.evaluate(() => { window.__fs = []; window.__fsOn = false; });
    const [win2] = await Promise.all([p.waitForEvent('popup'), p.evaluate(() => window.webmix.openOutputWindow())]);
    ok('reopened window goes fullscreen on the remembered monitor', await (async () => { for (let i = 0; i < 20; i++) { if (await p.evaluate(() => (window.__fs || []).some(f => f.on && f.monitor === 1))) return true; await win2.waitForTimeout(200); } return false; })());
    await win2.close();
  }
  // ---- การใช้เครื่องในแถบสถานะ ----
  await p.waitForTimeout(2200);
  ok('status bar shows machine CPU / WebMix / RAM', /CPU 42% · WebMix 18% \(ffmpeg 6%\) · RAM 9\.2\/16\.0 GB/.test(await p.textContent('#st-sys')), await p.textContent('#st-sys'));

  // ---- ส่ง Program ตรงเข้า NDI ----
  const feed = await p.evaluate(async () => {
    const w = window.webmix;
    w.settings.destinations.push({ id: 'ndi1', platform: 'ndi', name: 'WebMix Program', enabled: true });
    w.streamer.dests.set('ndi1', { state: 'live', message: '', kbps: 0 });
    await w.pfeedStart();
    await new Promise(r => setTimeout(r, 1500));
    const n1 = window.__frames || 0;
    await new Promise(r => setTimeout(r, 1000));
    const fps = (window.__frames || 0) - n1;
    w.streamer.dests.delete('ndi1');
    await new Promise(r => setTimeout(r, 1300));
    // ค่าที่ควรได้จากพิกเซลจริงสองจุดแรกของ Program (BT.709 ช่วงจำกัด)
    const c = document.createElement('canvas'); c.width = 2; c.height = 1;
    const g = c.getContext('2d'); g.drawImage(document.querySelector('#pgm-canvas'), 0, 0, 2, 1, 0, 0, 2, 1);
    const [r0, g0, b0, , r1, g1, b1] = g.getImageData(0, 0, 2, 1).data;
    const Y = (r, gg, b) => 16 + (0.1826 * r + 0.6142 * gg + 0.0620 * b);
    const cr = (r0 + r1) / 2, cg = (g0 + g1) / 2, cb = (b0 + b1) / 2;
    const want = [128 - 0.1006 * cr - 0.3386 * cg + 0.4392 * cb, Y(r0, g0, b0), 128 + 0.4392 * cr - 0.3989 * cg - 0.0403 * cb, Y(r1, g1, b1)].map(Math.round);
    return { on: window.__feedOn, fps, frame: window.__frame, audio: window.__audio, stopped: !w.pfeed.on, want };
  });
  ok('direct NDI feed sends UYVY frames of the Program size', feed.frame && feed.frame.w === 1280 && feed.frame.h === 720 && feed.frame.len === 1280 * 720 * 2, JSON.stringify(feed.frame));
  ok('…colours convert to UYVY (BT.709)', feed.frame && feed.want.every((v, i) => Math.abs(v - feed.frame.head[i]) <= 2), `got ${JSON.stringify(feed.frame && feed.frame.head.slice(0, 4))} want ${JSON.stringify(feed.want)}`);
  ok('…every rendered frame', feed.fps >= 20, `${feed.fps} fps`);
  ok('…with Program audio', feed.audio && feed.audio.n > 0 && feed.audio.rate > 0, JSON.stringify(feed.audio));
  ok('feed stops when no NDI / OMT output is running', feed.stopped && feed.on === false, JSON.stringify(feed));

  // ---- แปลงวิดีโอที่ใหญ่กว่าเอาต์พุต ----
  const mk = (name, size) => { spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=30`, '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', S + '/' + name]); return fs.readFileSync(S + '/' + name).toString('base64'); };
  const big = mk('conv-big.mp4', '1920x1080'), small = mk('conv-small.mp4', '1280x720');
  await p.evaluate(([bg, sm]) => {
    const bin = b => Uint8Array.from(atob(b), c => c.charCodeAt(0));
    window.__convOut = bin(sm);
    window.webmix.addVideoFiles([new File([bin(bg)], 'Concert 4K.mp4', { type: 'video/mp4' })]);
  }, [big, small]);
  await p.waitForTimeout(1500);
  ok('adding a video bigger than the output offers conversion', /แปลงเป็น 720p/.test(await p.textContent('#toasts')), await p.textContent('#toasts'));
  await p.evaluate(() => { const i = window.webmix.inputs.find(x => x.name === 'Concert 4K'); return window.webmix.convertInput(i); });
  await p.waitForTimeout(1500);
  const conv = await p.evaluate(() => { const i = window.webmix.inputs.find(x => x.name === 'Concert 4K'); return { h: window.__conv && window.__conv.height, srcBytes: window.__conv && window.__conv.src && window.__conv.src.data.length, w: i.el.videoWidth, vh: i.el.videoHeight, file: i.fileName, removed: window.__removed || [], status: i.status, convert: !!i.convert }; });
  ok('source copied to the app temp folder, converted to 720p and swapped in', conv.h === 720 && conv.srcBytes > 1000 && conv.w === 1280 && conv.vh === 720 && conv.file === 'Concert 4K-720p.mp4' && conv.status === 'live' && !conv.convert, JSON.stringify(conv));
  ok('temp files removed', conv.removed.includes('/tmp/webmix-conv.mp4') && conv.removed.some(x => /webmix-src-.*\.mp4$/.test(x)), JSON.stringify(conv.removed));
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
