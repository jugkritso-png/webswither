// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// แผงเสียงเต็มจอ (assets/js/mixpro.js): ทุกปุ่มต้องสั่งระบบเสียงจริง และซิงก์กับมิกเซอร์ย่อ
const { chromium } = require('playwright');
const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => localStorage.clear()); await p.reload(); await p.waitForTimeout(600);
  const fc = p.waitForEvent('filechooser'); await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("ไฟล์วิดีโอ")'); await (await fc).setFiles(S + '/loud.webm');
  await p.waitForTimeout(900);
  const A = fn => p.evaluate(fn);
  await p.click('#btn-mixpro'); await p.waitForSelector('.mxp .mxp-strip');
  ok('panel opens with one strip per channel', await p.locator('.mxp-strip').count() === await A(() => window.webmix.audio.channels.length));
  ok('panel is a modal dialog', await p.getAttribute('.mxp', 'role') === 'dialog' && await p.getAttribute('.mxp', 'aria-modal') === 'true');

  // เฟดเดอร์ในแผง → ระบบเสียง + มิกเซอร์ย่อ
  await p.focus('.mxp-strip .mxp-vf');
  for (let i = 0; i < 5; i++) await p.keyboard.press('ArrowDown');
  const f1 = await A(() => { const c = window.webmix.audio.channels[0]; return { db: +c.db.toFixed(1), mini: document.querySelector('.strip:not(.master) .strip-db').textContent }; });
  ok('panel fader sets channel level and the compact mixer follows', f1.db < -5 && f1.mini.startsWith(f1.db.toFixed(1).replace('-', '-')), JSON.stringify(f1));

  // Trim + กลับเฟส
  await p.focus('.mxp-strip .mxp-knob');
  for (let i = 0; i < 4; i++) await p.keyboard.press('ArrowUp');
  await p.click('.mxp-strip .mxp-ph'); await p.waitForTimeout(250);
  const tr = await A(() => { const c = window.webmix.audio.channels[0]; return { trim: c.trim, phase: c.phase, g: +c.trimGain.gain.value.toFixed(3) }; });
  ok('trim knob and phase invert drive the input gain', tr.trim === 2 && tr.phase && tr.g < -1.2 && tr.g > -1.3, JSON.stringify(tr));

  // แพน
  await p.evaluate(() => { const el = document.querySelector('.mxp-pan input'); el.value = -60; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await p.waitForTimeout(200);
  const pan = await A(() => { const c = window.webmix.audio.channels[0]; return { pan: c.pan, node: +c.panner.pan.value.toFixed(2), txt: document.querySelector('.mxp .p-val').textContent }; });
  ok('pan control drives the stereo panner', pan.pan === -0.6 && pan.node === -0.6 && pan.txt === 'L60', JSON.stringify(pan));

  // EQ บายพาส · คอมเพรสเซอร์ · เกต
  await A(() => { const a = window.webmix.audio, c = a.channels[0]; Object.assign(c.fx, { low: 6, lmid: -4, lmidHz: 300 }); a.applyFx(c); window.webmix.mixPro.sync(); });
  await p.waitForTimeout(150);
  const eqOn = await p.getAttribute('.mxp-t[data-t=eq]', 'aria-pressed');
  await p.click('.mxp-t[data-t=eq]'); await p.waitForTimeout(300);
  const byp = await A(() => { const c = window.webmix.audio.channels[0]; return { off: c.fx.eqOff, low: +c.low.gain.value.toFixed(1), lmid: +c.lmid.gain.value.toFixed(1), kept: c.fx.low }; });
  ok('EQ button bypasses the EQ and keeps the settings', eqOn === 'true' && byp.off && byp.low === 0 && byp.lmid === 0 && byp.kept === 6, JSON.stringify(byp));
  await p.click('.mxp-t[data-t=eq]'); await p.waitForTimeout(300);
  ok('low-mid band is a real filter', await A(() => { const c = window.webmix.audio.channels[0]; return +c.lmid.gain.value.toFixed(1) === -4 && Math.round(c.lmid.frequency.value) === 300; }));
  await p.click('.mxp-t[data-t=comp]'); await p.waitForTimeout(300);
  ok('CMP button turns the compressor on', await A(() => { const c = window.webmix.audio.channels[0]; return c.fx.comp && c.compOn; }) && await p.locator('.strip:not(.master) .chip-btn.fx.is-on').count() === 1);

  // Mute ซิงก์กับมิกเซอร์ย่อ
  await p.click('.mxp-b.m >> nth=0'); await p.waitForTimeout(200);
  ok('mute in the panel mutes the channel and the compact strip shows it', await A(() => window.webmix.audio.channels[0].muted) && await p.locator('.strip:not(.master) .mute.is-on').count() === 1);
  await p.click('.mxp-b.m >> nth=0');

  // Solo → บัสฟังเดี่ยว (ไม่กระทบสตรีม)
  await A(() => window.webmix.audio.setMonitor(true));
  await p.click('.mxp-b.s'); await p.waitForTimeout(300);
  const so = await A(() => { const a = window.webmix.audio; return { send: +a.channels[0].soloSend.gain.value.toFixed(2), mon: +a.monitor.gain.value.toFixed(2), out: +a.soloOut.gain.value.toFixed(2) }; });
  ok('solo routes the channel to the listen bus and mutes the master in the headphones', so.send === 1 && so.mon === 0 && so.out === 1, JSON.stringify(so));
  ok('clear-all-solo button appears', await p.isVisible('.mxp-solo'));
  await p.click('.mxp-solo'); await p.waitForTimeout(300);
  ok('clearing solo brings the master back', await A(() => { const a = window.webmix.audio; return !a.anySolo && a.monitor.gain.value > 0.9 && a.soloOut.gain.value < 0.1; }));
  await A(() => window.webmix.audio.setMonitor(false));

  // LUFS + ลิมิตเตอร์
  await p.waitForTimeout(2500);
  const lu = await A(() => ({ s: document.querySelector('.mxp .lu-s').textContent, lim: document.querySelector('.mxp .lim-v').textContent }));
  ok('master shows live LUFS and limiter reduction', /^-?\d+\.\d$/.test(lu.s) && /dB/.test(lu.lim), JSON.stringify(lu));
  await p.click('.mxp-seg [data-t="-23"]');
  ok('loudness target buttons set the studio target', await A(() => window.webmix.lufs.target === -23 && localStorage.getItem('webmix:lufsTarget')?.includes('-23')));

  // ฉากเสียง: บันทึก → เปลี่ยน → เรียกกลับ
  await p.click('.mxp-tabs [data-tab=scenes]');
  await p.fill('.mxp-scn input', 'คุยในสตูดิโอ'); await p.click('.sc-add');
  const saved = await A(() => window.webmix.audio.channels[0].db);
  await A(() => { const a = window.webmix.audio, c = a.channels[0]; c.db = -40; c.fx.comp = false; a.applyGain(c); a.applyFx(c); });
  await p.click('.mxp-seg.sc-fade [data-v="0"]');
  await p.click('[data-recall="0"]'); await p.waitForTimeout(300);
  const rc = await A(() => { const c = window.webmix.audio.channels[0]; return { db: c.db, comp: c.fx.comp, pan: c.pan, n: window.webmix.mixPro.scenes.length }; });
  ok('audio scene saves and recalls levels, pan and effects', Math.abs(rc.db - saved) < 0.01 && rc.comp && rc.pan === -0.6 && rc.n === 1, JSON.stringify(rc));

  // สัญญาณทดสอบ
  await A(() => { const a = window.webmix.audio; a.channels[0].muted = true; a.applyGain(a.channels[0]); });
  await p.click('.mxp-tabs [data-tab=osc]'); await p.click('.o-on'); await p.waitForTimeout(800);
  const osc = await A(() => new Promise(r => { const m = window.webmix.audio.masterStrip; m.peak = -90; m.peakAt = 0; setTimeout(() => r(+m.peak.toFixed(1)), 600); }));
  ok('test oscillator reaches the master at its level', osc > -22 && osc < -14, `${osc} dBFS`);
  ok('header warns while the test signal is on', await p.isVisible('.mxp-oscw'));
  await p.click('.o-on');

  // บันทึกโชว์จำค่าใหม่
  const sv = await A(() => { const d = window.webmix.show.serialize(); return Object.values(d.audio.inputs)[0]; });
  ok('saved show keeps trim, phase, pan and the new EQ band', sv && sv.trim === 2 && sv.phase === true && sv.pan === -0.6 && sv.fx.lmid === -4, JSON.stringify(sv && { trim: sv.trim, phase: sv.phase, pan: sv.pan, lmid: sv.fx.lmid }));
  await p.screenshot({ path: S + '/mixpro.png' });
  await p.keyboard.press('Escape');
  ok('Esc closes the panel', await p.locator('.mxp').count() === 0);
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
