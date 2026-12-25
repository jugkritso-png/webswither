// สร้างโดยชุดทดสอบ WebMix — รันผ่าน tests/run.js
// แผงเสียง ส่วนบัส: Sends (MON/FX) · Matrix · DCA · Mute group · FX rack · พรีเซ็ต · บันทึกแยกแทร็ก · Meter bridge · หูฟังแขก · ทอล์กแบ็ก
const { chromium } = require('playwright');
const S = process.env.WORK;
const results = []; const ok = (n, c, x = '') => results.push(`${c ? 'PASS' : 'FAIL'}  ${n} ${x}`);
(async () => {
  const b = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  await ctx.grantPermissions(['microphone']);
  await ctx.route(/fonts\.(googleapis|gstatic)|qrcode|peerjs/, r => r.fulfill({ body: '' }));
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', e => errs.push(e.message));
  const downloads = []; p.on('download', d => downloads.push(d.suggestedFilename()));
  await p.goto('http://localhost:8765/index.html'); await p.evaluate(() => localStorage.clear()); await p.reload(); await p.waitForTimeout(600);
  const fc = p.waitForEvent('filechooser'); await p.click('[data-action=add-menu]'); await p.click('.menu button:has-text("ไฟล์วิดีโอ")'); await (await fc).setFiles(S + '/loud.webm');
  await p.waitForTimeout(900);
  const A = (fn, a) => p.evaluate(fn, a);
  await p.click('#btn-mixpro'); await p.waitForSelector('.mxp .mxp-strip');
  ok('view switcher has 8 views', await p.locator('.mxp-views [data-v]').count() === 8);

  // Sends → MON 1 (pre-fader)
  await p.click('.mxp-views [data-v=sends]');
  ok('sends view lists every channel', await p.locator('.mxv-card').count() === await A(() => window.webmix.audio.channels.length));
  await A(() => { const el = document.querySelector('.mxv-card .mxv-r'); el.value = -6; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await p.waitForTimeout(250);
  const s1 = await A(() => { const c = window.webmix.audio.channels[0]; return { on: c.sends.mon1.on, db: c.sends.mon1.db, pre: c._sndPre.mon1, g: +c._snd.mon1.gain.value.toFixed(3) }; });
  ok('moving a send turns it on at that level, pre-fader for MON', s1.on && s1.db === -6 && s1.pre && s1.g === 0.501, JSON.stringify(s1));
  await A(() => { const a = window.webmix.audio, c = a.channels[0]; c.db = -30; a.applyGain(c); });
  await p.waitForTimeout(250);
  ok('pre-fader send ignores the channel fader', await A(() => +window.webmix.audio.channels[0]._snd.mon1.gain.value.toFixed(3) === 0.501));
  await A(() => { const a = window.webmix.audio, c = a.channels[0]; c.db = 0; c.muted = true; a.applyGain(c); });
  await p.waitForTimeout(250);
  ok('muting the channel kills its sends', await A(() => window.webmix.audio.channels[0]._snd.mon1.gain.value < 0.01));
  await A(() => { const a = window.webmix.audio, c = a.channels[0]; c.muted = false; a.applyGain(c); });
  await p.click('.mxv-card [data-k=pre]'); await p.waitForTimeout(200);
  ok('PRE/POST toggle switches the tap point', await A(() => { const c = window.webmix.audio.channels[0]; return !c.sends.mon1.pre && !c._sndPre.mon1; }) && (await p.textContent('.mxv-card [data-k=pre]')).trim() === 'POST');
  await p.waitForTimeout(500);
  const busLv = await A(() => window.webmix.mixPro.busLevel('mon1'));
  ok('MON 1 bus carries the signal', busLv > -40, `${busLv.toFixed(1)} dBFS`);

  // FX rack
  await p.click('.mxp-seg [data-bus=fx1]');
  await p.click('.mxv-card [data-k=on]'); await p.waitForTimeout(800);
  const fxl = await A(() => window.webmix.mixPro.busLevel('fx1'));
  ok('sending to FX 1 feeds the reverb return', fxl > -50 && await A(() => !!window.webmix.mixPro.eng.bus.fx1.conv.buffer), `${fxl.toFixed(1)} dBFS`);
  await p.click('.mxp-views [data-v=fx]');
  await p.click('.mxv-fx[data-fx=fx1] [data-p="2"]'); await p.waitForTimeout(200);
  const rv = await A(() => { const m = window.webmix.mixPro; return { decay: m.busCfg.fx1.decay, len: +(m.eng.bus.fx1.conv.buffer.duration).toFixed(1), saved: JSON.parse(localStorage.getItem('webmix:mxpBus') || '{}').fx1?.decay }; });
  ok('reverb preset rebuilds the impulse and is remembered', rv.decay === 2.8 && rv.len === 2.8 && rv.saved === 2.8, JSON.stringify(rv));
  await A(() => { const el = document.querySelector('.mxv-fx[data-fx=fx2] [data-f=time]'); el.value = 500; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await p.waitForTimeout(300);
  ok('delay time slider drives the delay line', await A(() => Math.abs(window.webmix.mixPro.eng.bus.fx2.dl.delayTime.value - 0.5) < 0.01));
  await p.click('.mxv-fx[data-fx=fx1] [data-on]'); await p.waitForTimeout(250);
  ok('FX bypass mutes the return', await A(() => window.webmix.mixPro.eng.bus.fx1.ret.gain.value < 0.01 && !window.webmix.mixPro.busCfg.fx1.on));

  // Matrix: ไม่ออกมาสเตอร์
  await p.click('.mxp-views [data-v=matrix]');
  ok('matrix shows a row per channel and 5 destinations', await p.locator('.mxv-row[data-id] .mxv-pt').count() === 5 * await A(() => window.webmix.audio.channels.length));
  await A(() => { const m = window.webmix.audio.masterStrip; m.peak = -90; });
  await p.waitForTimeout(400);
  const before = await A(() => window.webmix.audio.masterStrip.level);
  await p.click('.mxv-row[data-id] .mxv-pt[data-c=master]'); await p.waitForTimeout(2500);
  const after = await A(() => window.webmix.audio.masterStrip.level);
  ok('matrix can take a channel off the master (stream) bus', before > -40 && after < -55 && await A(() => window.webmix.audio.channels[0].toMaster === false), `${before.toFixed(1)} → ${after.toFixed(1)}`);
  await p.click('.mxv-row[data-id] .mxv-pt[data-c=master]'); await p.waitForTimeout(200);
  ok('and back on', await A(() => window.webmix.audio.channels[0].toMaster === true));

  // DCA + Mute group
  await p.click('.mxp-views [data-v=groups]');
  await p.check('.mxv-row[data-k] input[data-g=dca][data-i="0"]');
  await A(() => { const el = document.querySelector('.mxv-dca[data-i="0"] .mxv-r'); el.value = -10; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await p.waitForTimeout(300);
  const dc = await A(() => { const c = window.webmix.audio.channels[0]; return { g: +c.fader.gain.value.toFixed(3), db: c.db }; });
  ok('DCA fader offsets its members', dc.db === 0 && dc.g === 0.316, JSON.stringify(dc));
  await p.click('.mxv-dca[data-i="0"] .mxp-b'); await p.waitForTimeout(250);
  ok('DCA mute silences members', await A(() => window.webmix.audio.channels[0].fader.gain.value < 0.01));
  await p.click('.mxv-dca[data-i="0"] .mxp-b');
  await A(() => { const el = document.querySelector('.mxv-dca[data-i="0"] .mxv-r'); el.value = 0; el.dispatchEvent(new Event('input', { bubbles: true })); });
  await p.check('.mxv-row[data-k] input[data-g=mg][data-i="1"]');
  await p.click('.mxv-mg[data-i="1"] .mxv-mgb'); await p.waitForTimeout(250);
  const mg = await A(() => window.webmix.audio.channels[0].fader.gain.value);
  await p.click('.mxv-mg[data-i="1"] .mxv-mgb'); await p.waitForTimeout(250);
  ok('mute group mutes and restores its members', mg < 0.01 && await A(() => window.webmix.audio.channels[0].fader.gain.value > 0.95));
  ok('groups are remembered', await A(() => JSON.parse(localStorage.getItem('webmix:mxpDca'))[0].keys.length === 1 && JSON.parse(localStorage.getItem('webmix:mxpMg'))[1].keys.length === 1));

  // พรีเซ็ต
  await p.click('.mxp-views [data-v=presets]');
  ok('preset library lists 8 built-in presets', await p.locator('.mxv-pi').count() === 8);
  await p.click('.mxv-pi >> nth=0'); await p.click('.mxv-load'); await p.waitForTimeout(250);
  const pr = await A(() => { const c = window.webmix.audio.channels[0]; return { hpf: c.fx.lowCut && c.fx.lowCutHz, comp: c.fx.comp, ratio: c.fx.ratio, gate: c.fx.gate, hz: Math.round(c.hpf.frequency.value) }; });
  ok('loading a preset applies EQ and dynamics to the channel', pr.hpf === 90 && pr.comp && pr.ratio === 3 && pr.gate && pr.hz === 90, JSON.stringify(pr));
  await p.click('.mxv-save'); await p.waitForTimeout(150);
  ok('channel can be saved as a user preset', await A(() => JSON.parse(localStorage.getItem('webmix:mxpPresets')).length === 1) && await p.locator('.mxv-pi').count() === 1);
  await p.fill('.mxv-q', 'zzzz'); await p.waitForTimeout(100);
  ok('preset search filters', await p.locator('.mxv-pi').count() === 0);

  // บันทึกแยกแทร็ก
  await p.click('.mxp-views [data-v=rec]');
  await p.click('.mxv-recb'); await p.waitForTimeout(1600);
  const rs = await A(() => ({ on: window.webmix.mixPro.rec.on, n: window.webmix.mixPro.rec.items.length }));
  ok('multitrack recorder records each channel plus the mix', rs.on && rs.n === 1 + await A(() => window.webmix.audio.channels.length), JSON.stringify(rs));
  ok('header shows REC while recording', await p.isVisible('.mxp-recw'));
  await p.keyboard.press('m'); await p.waitForTimeout(200);
  ok('M adds a marker', await A(() => window.webmix.mixPro.rec.marks.length === 1));
  await p.click('.mxv-recb');
  for (let i = 0; i < 40 && downloads.length < 3; i++) await p.waitForTimeout(250);
  ok('stopping saves one file per track and the marker list', downloads.some(n => /-A01-.*\.webm$/.test(n)) && downloads.some(n => /-MIX\.webm$/.test(n)) && downloads.some(n => /markers\.csv$/.test(n)), JSON.stringify(downloads));

  // หูฟังแขก (mix-minus ส่วนตัว)
  const gm = await A(() => {
    const a = window.webmix.audio, m = window.webmix.mixPro, c = a.channels[0], k = window.webmix.chanKey ? window.webmix.chanKey(c) : null;
    a.mixMinus('gtest');
    const key = Object.keys(window.webmix.show.serialize().audio.inputs)[0];
    m.guestMsg({ id: 'gtest' }, { type: 'mix-set', k: key, db: -12, mute: false });
    const g = a.mm.get('gtest').gains.get(c.id);
    return { key, has: !!g, saved: JSON.parse(localStorage.getItem('webmix:mxpGuestMix') || '{}').gtest?.[key]?.db };
  });
  await p.waitForTimeout(300);
  const gg = await A(() => +window.webmix.audio.mm.get('gtest').gains.get(window.webmix.audio.channels[0].id).gain.value.toFixed(3));
  ok('guest can set their own level for a channel in their headphones', gm.has && gg === 0.251 && gm.saved === -12, JSON.stringify({ ...gm, gg }));
  await A(() => window.webmix.mixPro.guestMsg({ id: 'gtest' }, { type: 'mix-set', k: 'nope', db: 5 }));
  ok('unknown channel keys are ignored', await A(() => !('nope' in window.webmix.audio.mm.get('gtest').levels)));

  // บันทึกโชว์จำ Sends / Matrix
  const sv = await A(() => Object.values(window.webmix.show.serialize().audio.inputs)[0]);
  ok('saved show keeps sends and routing', sv.toMaster === true && sv.sends.mon1 && sv.sends.mon1.db === -6 && sv.sends.fx1.on === true, JSON.stringify({ t: sv.toMaster, s: sv.sends }));

  // ทอล์กแบ็ก + ปลายทาง MON
  await p.click('.mxp-views [data-v=mix]');
  await p.click('.mxp-tabs [data-tab=talk]');
  const tb = p.locator('.mxt-btn'); const bb = await tb.boundingBox();
  await p.mouse.move(bb.x + 20, bb.y + 20); await p.mouse.down(); await p.waitForTimeout(900);
  const talking = await A(() => !!window.webmix.remoteCtl?.hostTalking) && (await tb.getAttribute('aria-pressed')) === 'true';
  await p.mouse.up(); await p.waitForTimeout(300);
  ok('talkback button talks while held', talking && await A(() => !window.webmix.remoteCtl.hostTalking));
  await p.click('.mxp-tabs [data-tab=outs]'); await p.waitForSelector('.mxo-b');
  await p.selectOption('.mxo-b[data-b=mon1] .mxo-o', '');
  await p.waitForTimeout(300);
  ok('MON output can play on the main speakers', await A(() => { const e = window.webmix.mixPro.eng.bus.mon1; return !!e.el && e.el.srcObject === e.dest.stream && window.webmix.mixPro.busCfg.mon1.out === ''; }));
  await p.selectOption('.mxo-b[data-b=mon1] .mxo-o', 'off');

  // Meter bridge
  const pop = p.waitForEvent('popup'); await p.click('.mxp-br'); const w = await pop;
  await w.waitForTimeout(800);
  ok('meter bridge window shows every channel plus master', await w.locator('.col').count() === 1 + await A(() => window.webmix.audio.channels.length));
  const h = await w.evaluate(() => document.querySelector('.col b').style.transform);
  ok('meter bridge meters move', /scaleY\(0\.[1-9]|scaleY\(1/.test(h), h);
  await w.close();

  await p.screenshot({ path: S + '/mixbus.png' });
  await p.keyboard.press('Escape');
  ok('no page errors', errs.length === 0, JSON.stringify(errs));
  console.log(results.join('\n')); await b.close();
})().catch(e => { console.log(results.join('\n')); console.error('CRASH', e.message); process.exit(1); });
