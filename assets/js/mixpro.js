/* mixpro — แผงเสียงเต็มจอ (มิกเซอร์แบบดิจิทัล) ใช้ระบบเสียงจริงของสตูดิโอ */
(function (WM) {
  'use strict';
  const { $, $$, clamp, esc, icon, store, toast } = WM;

  // studio = สิ่งที่ใช้จากสตูดิโอ (app.js) — อ่านผ่าน studio.ชื่อ ตอนใช้งานเสมอ (โมดูลสร้างก่อนค่าบางตัวถูกประกาศ)
  WM.createMixPro = function (studio) {
    const SCENES_KEY = 'audioScenes';
    const HIST = 60;
    let root = null, ui = new Map(), sel = null, tab = store.get('mxpTab', 'hist'), lastSig = '', returnFocus = null;
    let fade = store.get('mxpFade', 1), at = 0, eqAt = 0, histAt = 0;
    const hist = [];
    const osc = { on: false, type: 'sine', hz: 1000, db: -18, node: null, gain: null };

    const fmtDb = d => studio.fmtDb(d);
    const signed = (v, d = 1) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}`;
    const lu = v => isFinite(v) && v > -60 ? v.toFixed(1) : '--.-';
    const kindTag = ch => {
      if (ch.kind === 'mic') return 'MIC';
      const inp = ch.inputId && studio.byId(ch.inputId);
      if (inp) return ({ camera: 'CAM', video: 'VIDEO', playlist: 'PLAYLIST', guest: 'GUEST', wireless: 'PHONE', screen: 'SCREEN', srt: 'SRT', ndi: 'NDI' })[inp.type] || String(inp.type || 'IN').toUpperCase().slice(0, 8);
      return ch.kind ? String(ch.kind).toUpperCase().slice(0, 8) : 'AUDIO';
    };
    const sig = () => studio.audio.channels.map(c => c.id + ':' + c.name + ':' + !!c.inputId).join('|');

    // ---------------- ปุ่มหมุน (trim) ----------------
    const ARC0 = 'M9.4 30.6 A15 15 0 1 1 30.6 30.6';
    function knobSvg(f) {
      const a = (-135 + f * 270) * Math.PI / 180, x = 20 + 15 * Math.sin(a), y = 20 - 15 * Math.cos(a);
      const arc = f < 0.004 ? '' : `M9.4 30.6 A15 15 0 ${f * 270 > 180 ? 1 : 0} 1 ${x.toFixed(1)} ${y.toFixed(1)}`;
      return { arc, kx: (20 + 9 * Math.sin(a)).toFixed(1), ky: (20 - 9 * Math.cos(a)).toFixed(1) };
    }
    function makeKnob(el, { min, max, value, step = 0.5, def = 0, label, onInput, fmt }) {
      el.className = 'mxp-knob';
      el.tabIndex = 0;
      el.setAttribute('role', 'slider');
      el.setAttribute('aria-label', label);
      el.setAttribute('aria-valuemin', min);
      el.setAttribute('aria-valuemax', max);
      el.innerHTML = `<svg viewBox="0 0 40 40" aria-hidden="true"><path class="k-bg" d="${ARC0}"/><path class="k-arc"/><circle cx="20" cy="20" r="9"/><line class="k-ln" x1="20" y1="20"/></svg>`;
      let v = value;
      const arc = $('.k-arc', el), ln = $('.k-ln', el);
      const paint = () => {
        const k = knobSvg((v - min) / (max - min));
        arc.setAttribute('d', k.arc); ln.setAttribute('x2', k.kx); ln.setAttribute('y2', k.ky);
        el.setAttribute('aria-valuenow', v);
        el.setAttribute('aria-valuetext', fmt(v));
      };
      const set = (n, emit) => { n = Math.round(clamp(n, min, max) / step) * step; if (n === v && !emit) return; v = n; paint(); if (emit) onInput(v); };
      el.addEventListener('pointerdown', e => {
        e.preventDefault(); el.focus({ preventScroll: true }); el.setPointerCapture(e.pointerId);
        const y0 = e.clientY, v0 = v;
        const move = ev => set(v0 + (y0 - ev.clientY) / 120 * (max - min), true);
        const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
        el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
      });
      el.addEventListener('wheel', e => { e.preventDefault(); set(v + (e.deltaY < 0 ? step : -step) * (e.shiftKey ? 4 : 1), true); }, { passive: false });
      el.addEventListener('keydown', e => {
        const d = e.key === 'ArrowUp' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowDown' || e.key === 'ArrowLeft' ? -1 : 0;
        if (d) { set(v + d * step * (e.shiftKey ? 4 : 1), true); e.preventDefault(); e.stopPropagation(); }
        else if (e.key === 'Home' || e.key === '0') { set(def, true); e.preventDefault(); }
      });
      el.addEventListener('dblclick', () => set(def, true));
      paint();
      return { set: n => set(n, false) };
    }

    // ---------------- เส้น EQ ย่อ จากฟิลเตอร์จริง ----------------
    const N = 48, FREQ = new Float32Array(N), MAG = new Float32Array(N), PH = new Float32Array(N);
    for (let i = 0; i < N; i++) FREQ[i] = 20 * Math.pow(1000, i / (N - 1));
    function eqPath(ch, w, h, scale) {
      if (!studio.audio.ctx || !ch.hpf) return `M0 ${h / 2} L${w} ${h / 2}`;
      const tot = new Float32Array(N);
      for (const nd of [ch.hpf, ch.low, ch.lmid, ch.mid, ch.high]) {
        if (!nd) continue;
        nd.getFrequencyResponse(FREQ, MAG, PH);
        for (let i = 0; i < N; i++) tot[i] += 20 * Math.log10(Math.max(MAG[i], 1e-5));
      }
      let d = '';
      for (let i = 0; i < N; i++) d += `${i ? 'L' : 'M'}${(i / (N - 1) * w).toFixed(1)} ${clamp(h / 2 - tot[i] * scale, 1, h - 1).toFixed(1)}`;
      return d;
    }

    // ---------------- ช่องเสียง ----------------
    const SCALE = [[10, '+10'], [0, '0'], [-10, '−10'], [-20, '−20'], [-30, '−30'], [-40, '−40'], [-60, '−∞']];
    const scaleHtml = () => SCALE.map(([d, t]) => `<span style="bottom:${(studio.dbToPos(d) * 100).toFixed(1)}%">${t}</span>`).join('');
    const mpct = db => clamp((db + 60) / 60, 0, 1);

    function buildStrip(ch) {
      const el = document.createElement('div');
      el.className = 'mxp-strip';
      el.dataset.id = ch.id;
      el.innerHTML = `
        <button type="button" class="mxp-name" aria-pressed="false"><span class="mxp-dot" aria-hidden="true"></span><span class="mxp-nm"><b translate="no">${esc(ch.name)}</b><small translate="no">${esc(kindTag(ch))}</small></span></button>
        <div class="mxp-trim"><div class="mxp-k"></div><div><small>TRIM</small><b class="mono t-val"></b></div><button type="button" class="mxp-ph" aria-pressed="false" title="กลับเฟส (Ø)">Ø</button></div>
        <div class="mxp-fxrow"><button type="button" class="mxp-t" data-t="eq" aria-pressed="false">EQ</button><button type="button" class="mxp-t" data-t="comp" aria-pressed="false">CMP</button><button type="button" class="mxp-t" data-t="gate" aria-pressed="false">GATE</button></div>
        <button type="button" class="mxp-eq" title="เปิดหน้าต่างเอฟเฟกต์ของช่องนี้"><svg viewBox="0 0 120 30" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="15" x2="120" y2="15"/><path/></svg></button>
        <label class="mxp-pan"><span><small>PAN</small><b class="mono p-val"></b></span><input type="range" min="-100" max="100" step="1"></label>
        <div class="mxp-fd">
          <div class="mxp-scale" aria-hidden="true">${scaleHtml()}</div>
          <div class="mxp-meter" role="meter" aria-valuemin="0" aria-valuemax="100"><i class="m-l"><b></b><em></em></i><i class="m-r"><b></b><em></em></i></div>
          <div class="mxp-vf vfader"></div>
        </div>
        <div class="mxp-read"><b class="mono d-val"></b><small class="mono g-val"></small></div>
        <div class="mxp-btns"><button type="button" class="mxp-b m" aria-pressed="false" title="ปิดเสียง">M</button><button type="button" class="mxp-b s" aria-pressed="false" title="ฟังเดี่ยว (Solo) — ได้ยินเฉพาะช่องนี้ในลำโพง/หูฟังของเครื่องนี้ ไม่กระทบสตรีม">S</button>${ch.inputId ? '<button type="button" class="mxp-b a" aria-pressed="false" title="Audio Follow Video — เปิดเสียงเฉพาะตอนภาพนี้อยู่ใน Program">AFV</button>' : ''}</div>`;
      const u = { el, name: $('.mxp-name', el), tv: $('.t-val', el), ph: $('.mxp-ph', el), eqBtn: $('[data-t=eq]', el), cmpBtn: $('[data-t=comp]', el), gateBtn: $('[data-t=gate]', el),
        eqPath: $('.mxp-eq path', el), pan: $('.mxp-pan input', el), pv: $('.p-val', el), meter: $('.mxp-meter', el), ml: $('.m-l b', el), mr: $('.m-r b', el), pl: $('.m-l em', el), pr: $('.m-r em', el),
        dv: $('.d-val', el), gv: $('.g-val', el), m: $('.m', el), s: $('.s', el), a: $('.a', el) };
      u.meter.setAttribute('aria-label', `ระดับเสียง ${ch.name}`);
      u.pan.setAttribute('aria-label', `แพน ${ch.name}`);
      u.knob = makeKnob($('.mxp-k', el), { min: -20, max: 20, step: 0.5, value: ch.trim || 0, def: 0, label: `Trim ${ch.name}`, fmt: v => `${signed(v)} dB`,
        onInput: v => { ch.trim = v; studio.audio.ensure(); studio.audio.applyTrim(ch); u.tv.textContent = `${signed(v)} dB`; } });
      u.fader = studio.makeFader($('.mxp-vf', el), { value: studio.dbToPos(ch.db) * 100, defaultValue: 75, label: `${ch.name} volume`,
        onInput: v => {
          ch.db = studio.posToDb(v / 100);
          studio.audio.ensure(); studio.audio.applyGain(ch);
          u.dv.textContent = fmtDb(ch.db);
          // เฟดเดอร์ในมิกเซอร์ย่อขยับตาม
          ch.ui?.fader?.set(v);
          if (ch.ui?.db) ch.ui.db.textContent = `${fmtDb(ch.db)} dB`;
          studio.cardVu.sync(ch.inputId);
        } });
      u.name.addEventListener('click', () => select(ch));
      $('.mxp-eq', el).addEventListener('click', () => { select(ch); studio.openChannelFx(ch); });
      u.ph.addEventListener('click', () => { ch.phase = !ch.phase; studio.audio.ensure(); studio.audio.applyTrim(ch); paintStrip(ch); });
      for (const b of $$('.mxp-t', el)) b.addEventListener('click', () => {
        const f = ch.fx, t = b.dataset.t;
        if (t === 'eq') {
          // EQ ยังไม่ได้ตั้งค่า → เปิดหน้าต่างปรับ · ตั้งแล้ว → สลับบายพาส
          if (!f.eqOff && !studio.eqActive(f)) { select(ch); studio.openChannelFx(ch); return; }
          f.eqOff = !f.eqOff;
        } else f[t] = !f[t];
        studio.audio.ensure(); studio.audio.applyFx(ch);
        studio.renderMixer();
      });
      u.pan.addEventListener('input', () => { ch.pan = +u.pan.value / 100; studio.audio.ensure(); studio.audio.applyPan(ch); u.pv.textContent = panTxt(ch.pan); });
      u.pan.addEventListener('dblclick', () => { ch.pan = 0; u.pan.value = 0; studio.audio.applyPan(ch); u.pv.textContent = panTxt(0); });
      u.m.addEventListener('click', () => { studio.audio.ensure(); ch.muted = !ch.muted; studio.audio.applyGain(ch); studio.renderMixer(); });
      u.s.addEventListener('click', () => {
        studio.audio.ensure(); ch.solo = !ch.solo; studio.audio.applySolo(); studio.renderMixer();
        if (ch.solo && !studio.audio.monitorOn) toast('Solo ทำงานกับเสียงที่ฟังในเครื่องนี้ — กด “ฟังเสียง” ด้านบนเพื่อได้ยิน', 'info', 5000);
      });
      u.a?.addEventListener('click', () => { ch.afv = !ch.afv; studio.audio.applyAfv(); studio.renderMixer(); });
      ui.set(ch.id, u);
      paintStrip(ch);
      return el;
    }
    const panTxt = p => Math.abs(p) < 0.005 ? 'C' : `${p < 0 ? 'L' : 'R'}${Math.round(Math.abs(p) * 100)}`;

    function paintStrip(ch) {
      const u = ui.get(ch.id);
      if (!u) return;
      const f = ch.fx;
      u.el.classList.toggle('is-sel', sel === ch.id);
      u.el.classList.toggle('is-off', ch.muted || (studio.audio.anySolo && !ch.solo));
      u.name.setAttribute('aria-pressed', String(sel === ch.id));
      u.tv.textContent = `${signed(ch.trim || 0)} dB`;
      u.knob.set(ch.trim || 0);
      u.ph.setAttribute('aria-pressed', String(!!ch.phase));
      u.eqBtn.setAttribute('aria-pressed', String(studio.eqActive(f)));
      u.cmpBtn.setAttribute('aria-pressed', String(!!f.comp));
      u.gateBtn.setAttribute('aria-pressed', String(!!f.gate));
      if (document.activeElement !== u.pan) u.pan.value = Math.round((ch.pan || 0) * 100);
      u.pv.textContent = panTxt(ch.pan || 0);
      u.fader.set(studio.dbToPos(ch.db) * 100);
      u.dv.textContent = fmtDb(ch.db);
      u.m.setAttribute('aria-pressed', String(!!ch.muted));
      u.s.setAttribute('aria-pressed', String(!!ch.solo));
      u.a?.setAttribute('aria-pressed', String(!!ch.afv));
      u.eqPath.setAttribute('d', eqPath(ch, 120, 30, 0.9));
    }

    function select(ch) {
      sel = ch.id;
      for (const c of studio.audio.channels) paintStrip(c);
      paintInfo();
    }
    function paintInfo() {
      const box = root && $('.mxp-info', root);
      if (!box) return;
      const ch = studio.audio.channels.find(c => c.id === sel);
      if (!ch) { box.textContent = 'กดชื่อช่องเพื่อเลือก · กดกราฟ EQ เพื่อปรับละเอียด · ดับเบิลคลิกปุ่ม/เฟดเดอร์เพื่อคืนค่า'; return; }
      const on = x => x ? 'เปิด' : 'ปิด';
      box.textContent = `เลือกอยู่: ${ch.name} · EQ ${on(studio.eqActive(ch.fx))} · คอมเพรสเซอร์ ${on(ch.fx.comp)} · เกต ${on(ch.fx.gate)} · ดีเลย์ ${ch.fx.delayMs} ms`;
    }

    // ---------------- มาสเตอร์ ----------------
    function buildMaster() {
      const m = studio.audio.masterStrip, box = $('.mxp-master', root);
      box.innerHTML = `
        <div class="mxp-mh"><h2>MASTER</h2><span class="mxp-air" hidden>ON AIR</span></div>
        <div class="mxp-lufs">
          <div><small>INTEGRATED</small><b class="mono lu-i"></b><span>LUFS</span></div>
          <div><small>SHORT-TERM</small><b class="mono lu-s"></b><span>LUFS</span></div>
          <div><small>MOMENTARY</small><b class="mono lu-m"></b><span>LUFS</span></div>
        </div>
        <div class="mxp-tgt"><span>เป้าหมาย</span><div class="mxp-seg" role="group" aria-label="เป้าหมายความดัง">${Object.keys(studio.lufsTargets).map(k => `<button type="button" data-t="${k}">${k}</button>`).join('')}</div><b class="mono lu-d"></b><button type="button" class="mxp-sm lu-r" title="เริ่มวัดค่า Integrated ใหม่">วัดใหม่</button></div>
        <div class="mxp-mfd">
          <div class="mxp-scale" aria-hidden="true">${scaleHtml()}</div>
          <div class="mxp-meter big" role="meter" aria-label="ระดับเสียงมาสเตอร์" aria-valuemin="0" aria-valuemax="100"><i><b></b><em></em></i></div>
          <div class="mxp-vf vfader master"></div>
          <div class="mxp-mside">
            <b class="mono mxp-mdb"></b>
            <button type="button" class="mxp-b m mm" aria-pressed="false" title="ปิดเสียงมาสเตอร์">M</button>
            <div class="mxp-lim"><small>LIMITER · −3 dB</small><button type="button" class="mxp-t lim" aria-pressed="false">LIM</button>
              <div class="mxp-gr"><span>ลดเสียง</span><b class="mono lim-v">—</b></div><div class="mxp-grbar"><i></i></div></div>
            <div class="mxp-outs"><small>ออกไปที่</small><span>สตรีม · บันทึก · หูฟังแขก (mix-minus)</span></div>
          </div>
        </div>
        <p class="mxp-info"></p>`;
      ui.set('master', { meter: $('.mxp-meter.big b', box), peak: $('.mxp-meter.big em', box), mdb: $('.mxp-mdb', box), mm: $('.mm', box), lim: $('.lim', box), limV: $('.lim-v', box), limBar: $('.mxp-grbar i', box),
        li: $('.lu-i', box), ls: $('.lu-s', box), lm: $('.lu-m', box), ld: $('.lu-d', box), air: $('.mxp-air', box) });
      const mu = ui.get('master');
      mu.fader = studio.makeFader($('.mxp-vf.master', box), { value: studio.dbToPos(m.db) * 100, defaultValue: 75, label: 'Master volume',
        onInput: v => { m.db = studio.posToDb(v / 100); studio.audio.ensure(); studio.audio.applyMaster(); mu.mdb.textContent = `${fmtDb(m.db)} dB`; m.ui?.fader?.set(v); if (m.ui?.db) m.ui.db.textContent = `${fmtDb(m.db)} dB`; } });
      mu.mm.addEventListener('click', () => { studio.audio.ensure(); m.muted = !m.muted; studio.audio.applyMaster(); studio.renderMixer(); });
      mu.lim.addEventListener('click', () => { studio.audio.ensure(); studio.audio.setLimiter(!m.limiter); studio.renderMixer(); });
      $('.mxp-seg', box).addEventListener('click', e => {
        const b = e.target.closest('[data-t]');
        if (!b) return;
        studio.lufs.target = +b.dataset.t; store.set('lufsTarget', b.dataset.t); studio.lufs.render(); paintMaster();
      });
      $('.lu-r', box).addEventListener('click', () => { studio.lufs.reset(); hist.length = 0; toast('เริ่มวัดความดังใหม่แล้ว'); });
      paintMaster();
      paintInfo();
    }
    function paintMaster() {
      const mu = ui.get('master');
      if (!mu) return;
      const m = studio.audio.masterStrip;
      mu.fader.set(studio.dbToPos(m.db) * 100);
      mu.mdb.textContent = `${fmtDb(m.db)} dB`;
      mu.mm.setAttribute('aria-pressed', String(!!m.muted));
      mu.lim.setAttribute('aria-pressed', String(!!m.limiter));
      for (const b of $$('.mxp-seg [data-t]', root)) b.setAttribute('aria-pressed', String(+b.dataset.t === studio.lufs.target));
    }

    // ---------------- แท็บด้านล่าง ----------------
    function buildFoot() {
      const box = $('.mxp-foot', root);
      box.innerHTML = `
        <div class="mxp-tabs" role="tablist" aria-label="เครื่องมือเสียง">
          <button type="button" role="tab" data-tab="hist">ความดังย้อนหลัง</button>
          <button type="button" role="tab" data-tab="scenes">ฉากเสียง</button>
          <button type="button" role="tab" data-tab="osc">สัญญาณทดสอบ</button>
        </div>
        <div class="mxp-pane" role="tabpanel"></div>`;
      $('.mxp-tabs', box).addEventListener('click', e => {
        const b = e.target.closest('[data-tab]');
        if (b) { tab = b.dataset.tab; store.set('mxpTab', tab); paintFoot(); }
      });
      paintFoot();
    }
    function paintFoot() {
      const pane = $('.mxp-pane', root);
      for (const b of $$('.mxp-tabs [data-tab]', root)) { const on = b.dataset.tab === tab; b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; }
      if (tab === 'hist') {
        pane.innerHTML = `<div class="mxp-hist"><div class="mxp-legend"><span><i class="s"></i>Short-term</span><span><i class="t"></i>เป้าหมาย <b class="mono h-t"></b></span><span class="h-in"></span></div>
          <svg viewBox="0 0 600 100" preserveAspectRatio="none" role="img" aria-label="กราฟความดังย้อนหลัง 60 วินาที"><rect class="band" x="0" width="600"/><line class="tl" x1="0" x2="600"/><path class="hp"/></svg></div>`;
        paintHist();
      } else if (tab === 'scenes') {
        paintScenes();
      } else {
        pane.innerHTML = `<div class="mxp-osc">
          <button type="button" class="mxp-t red o-on" aria-pressed="false">ปิด</button>
          <div class="mxp-seg o-type" role="group" aria-label="ชนิดสัญญาณ">${[['sine', 'Sine'], ['square', 'Square'], ['white', 'White noise'], ['pink', 'Pink noise']].map(([k, n]) => `<button type="button" data-v="${k}">${n}</button>`).join('')}</div>
          <div class="mxp-seg o-hz" role="group" aria-label="ความถี่">${[100, 440, 1000, 10000].map(v => `<button type="button" data-v="${v}">${v >= 1000 ? v / 1000 + ' kHz' : v + ' Hz'}</button>`).join('')}</div>
          <label class="mxp-olv"><span>ระดับ <b class="mono o-db"></b></span><input type="range" min="-40" max="0" step="1" aria-label="ระดับสัญญาณทดสอบ"></label>
          <p>ส่งเข้ามาสเตอร์ — ใช้เช็กระดับเสียงก่อนออกอากาศ ปิดทุกครั้งก่อนเริ่มรายการ</p></div>`;
        $('.o-on', pane).addEventListener('click', () => setOsc({ on: !osc.on }));
        $('.o-type', pane).addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) setOsc({ type: b.dataset.v }); });
        $('.o-hz', pane).addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) setOsc({ hz: +b.dataset.v }); });
        $('.mxp-olv input', pane).addEventListener('input', e => setOsc({ db: +e.target.value }));
        paintOsc();
      }
    }
    function paintHist() {
      const svg = root && $('.mxp-hist svg', root);
      if (!svg) return;
      const t = studio.lufs.target, y = v => clamp(50 - (v - t) * 4, 1, 99);
      $('.tl', svg).setAttribute('y1', 50); $('.tl', svg).setAttribute('y2', 50);
      $('.band', svg).setAttribute('y', y(t + 1)); $('.band', svg).setAttribute('height', y(t - 1) - y(t + 1));
      let d = '', inR = 0, n = 0;
      hist.forEach((v, i) => {
        const x = (HIST - hist.length + i) / (HIST - 1) * 600;
        if (!isFinite(v) || v < -60) return;
        d += `${d ? 'L' : 'M'}${x.toFixed(1)} ${y(v).toFixed(1)}`;
        n++; if (Math.abs(v - t) <= 1) inR++;
      });
      $('.hp', svg).setAttribute('d', d);
      $('.h-t', root).textContent = `${t} LUFS`;
      $('.h-in', root).textContent = n ? `อยู่ในช่วง ±1 LU ${Math.round(inR / n * 100)}%` : 'ยังไม่มีเสียงให้วัด';
    }

    // ---------------- ฉากเสียง (snapshot) ----------------
    const scenes = () => { const s = store.get(SCENES_KEY, []); return Array.isArray(s) ? s.slice(0, 24) : []; };
    const snapChan = c => ({ db: c.db === -Infinity ? null : +c.db.toFixed(2), muted: !!c.muted, afv: !!c.afv, trim: c.trim || 0, phase: !!c.phase, pan: c.pan || 0, fx: { ...c.fx } });
    function snapshot(name) {
      const a = studio.audio, chans = {};
      for (const c of a.channels) { const k = studio.chanKey(c); if (k) chans[k] = snapChan(c); }
      return { name, at: Date.now(), master: { db: a.masterStrip.db === -Infinity ? null : a.masterStrip.db, muted: !!a.masterStrip.muted, limiter: !!a.masterStrip.limiter }, chans };
    }
    function recall(sc) {
      const a = studio.audio;
      a.ensure();
      const tc = Math.max(0.015, fade / 4);
      let n = 0;
      for (const c of a.channels) {
        const v = sc.chans?.[studio.chanKey(c)];
        if (!v) continue;
        n++;
        c.db = v.db == null ? -Infinity : clamp(+v.db, -60, 10);
        c.muted = !!v.muted; c.afv = !!v.afv; c.trim = clamp(+v.trim || 0, -20, 20); c.phase = !!v.phase; c.pan = clamp(+v.pan || 0, -1, 1);
        if (v.fx && typeof v.fx === 'object') Object.assign(c.fx, v.fx);
        a.applyGain(c, tc); a.applyTrim(c); a.applyPan(c); a.applyFx(c);
      }
      if (sc.master) {
        const m = a.masterStrip;
        m.db = sc.master.db == null ? -Infinity : clamp(+sc.master.db, -60, 10); m.muted = !!sc.master.muted;
        a.applyMaster();
        if (!!sc.master.limiter !== m.limiter) a.setLimiter(!!sc.master.limiter);
      }
      a.applyAfv();
      studio.renderMixer();
      toast(n ? `เรียกฉากเสียง “${sc.name}” แล้ว · ${n} ช่อง${fade ? ` · เฟด ${fade} วิ` : ''}` : `ฉาก “${sc.name}” ไม่มีช่องที่ตรงกับตอนนี้`, n ? 'success' : 'warn');
    }
    function paintScenes() {
      const pane = $('.mxp-pane', root), list = scenes();
      pane.innerHTML = `<div class="mxp-scn">
        <div class="mxp-scn-bar"><input class="input" maxlength="40" placeholder="ชื่อฉากใหม่ เช่น “คุยในสตูดิโอ”" aria-label="ชื่อฉากใหม่"><button type="button" class="btn btn-sm sc-add">${icon('plus')} บันทึกฉากนี้</button>
          <span class="mxp-fl">เฟดเปลี่ยน</span><div class="mxp-seg sc-fade" role="group" aria-label="เวลาเฟดเปลี่ยนฉาก">${[0, 1, 3].map(v => `<button type="button" data-v="${v}" aria-pressed="${v === fade}">${v} วิ</button>`).join('')}</div></div>
        <div class="mxp-scn-list">${list.length ? list.map((s, i) => `<div class="mxp-sc"><span class="mono">${String(i + 1).padStart(2, '0')}</span><b translate="no">${esc(s.name)}</b><small>${Object.keys(s.chans || {}).length} ช่อง</small>
          <button type="button" class="mxp-sm" data-recall="${i}">เรียก</button><button type="button" class="mxp-sm" data-save="${i}" title="บันทึกค่าปัจจุบันทับฉากนี้">บันทึกทับ</button><button type="button" class="mxp-sm" data-del="${i}" aria-label="ลบฉาก ${esc(s.name)}">${icon('x')}</button></div>`).join('')
          : '<p class="mxp-empty">ยังไม่มีฉากเสียง — ตั้งระดับเสียงให้พร้อมแล้วกด “บันทึกฉากนี้” เพื่อเรียกกลับได้ทันทีระหว่างรายการ</p>'}</div></div>`;
      const name = $('input', pane);
      const add = () => {
        const all = scenes();
        if (all.length >= 24) return toast('เก็บฉากเสียงได้สูงสุด 24 ฉาก — ลบฉากเก่าก่อน', 'warn');
        const n = name.value.trim() || `ฉาก ${all.length + 1}`;
        all.push(snapshot(n)); store.set(SCENES_KEY, all);
        toast(`บันทึกฉากเสียง “${n}” แล้ว`, 'success');
        paintScenes();
      };
      $('.sc-add', pane).addEventListener('click', add);
      name.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
      $('.sc-fade', pane).addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (!b) return; fade = +b.dataset.v; store.set('mxpFade', fade); paintScenes(); });
      $('.mxp-scn-list', pane).addEventListener('click', e => {
        const b = e.target.closest('button');
        if (!b) return;
        const all = scenes();
        if (b.dataset.recall != null) recall(all[+b.dataset.recall]);
        else if (b.dataset.save != null) { const i = +b.dataset.save; all[i] = snapshot(all[i].name); store.set(SCENES_KEY, all); toast(`บันทึกทับฉาก “${all[i].name}” แล้ว`, 'success'); paintScenes(); }
        else if (b.dataset.del != null) { const [g] = all.splice(+b.dataset.del, 1); store.set(SCENES_KEY, all); toast(`ลบฉาก “${g.name}” แล้ว`); paintScenes(); }
      });
    }

    // ---------------- สัญญาณทดสอบ ----------------
    function noiseBuffer(ctx, pink) {
      const len = ctx.sampleRate * 2, buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        if (!pink) { d[i] = w * 0.5; continue; }
        b0 = 0.99765 * b0 + w * 0.0990460; b1 = 0.96300 * b1 + w * 0.2965164; b2 = 0.57000 * b2 + w * 1.0526913;
        d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.12;
      }
      return buf;
    }
    function setOsc(p) {
      Object.assign(osc, p);
      const a = studio.audio, ctx = a.ensure();
      if (!ctx) return;
      if (!osc.gain) { osc.gain = ctx.createGain(); osc.gain.gain.value = 0; osc.gain.connect(a.master); }
      const needNew = osc.on && (!osc.node || osc.node._type !== osc.type);
      if ((!osc.on || needNew) && osc.node) { try { osc.node.stop(); osc.node.disconnect(); } catch (e) {} osc.node = null; }
      if (needNew) {
        let n;
        if (osc.type === 'sine' || osc.type === 'square') { n = ctx.createOscillator(); n.type = osc.type; }
        else { n = ctx.createBufferSource(); n.buffer = noiseBuffer(ctx, osc.type === 'pink'); n.loop = true; }
        n._type = osc.type; n.connect(osc.gain); n.start();
        osc.node = n;
      }
      if (osc.node?.frequency) osc.node.frequency.setTargetAtTime(osc.hz, ctx.currentTime, 0.01);
      osc.gain.gain.setTargetAtTime(osc.on ? Math.pow(10, osc.db / 20) : 0, ctx.currentTime, 0.02);
      paintOsc();
      paintHead();
    }
    function paintOsc() {
      const pane = root && $('.mxp-osc', root);
      if (!pane) return;
      const on = $('.o-on', pane);
      on.setAttribute('aria-pressed', String(osc.on)); on.textContent = osc.on ? 'กำลังส่ง' : 'ปิด';
      for (const b of $$('.o-type [data-v]', pane)) b.setAttribute('aria-pressed', String(b.dataset.v === osc.type));
      for (const b of $$('.o-hz [data-v]', pane)) { b.setAttribute('aria-pressed', String(+b.dataset.v === osc.hz)); b.disabled = osc.type === 'white' || osc.type === 'pink'; }
      $('.mxp-olv input', pane).value = osc.db;
      $('.o-db', pane).textContent = `${signed(osc.db, 0)} dBFS`;
    }

    // ---------------- หัวแผง ----------------
    function paintHead() {
      if (!root) return;
      const a = studio.audio;
      $('.mxp-chip', root).textContent = `${a.ctx ? Math.round(a.ctx.sampleRate / 1000) + ' kHz · ' : ''}${a.channels.length} ช่อง`;
      const mon = $('.mxp-mon', root);
      mon.setAttribute('aria-pressed', String(!!a.monitorOn));
      const solo = $('.mxp-solo', root);
      solo.hidden = !a.anySolo;
      $('.mxp-oscw', root).hidden = !osc.on;
    }

    function build() {
      root.innerHTML = `
        <header class="mxp-head">
          <h1>เสียง <span>AUDIO MIXER</span></h1>
          <span class="mxp-chip mono"></span>
          <span class="mxp-oscw" hidden>สัญญาณทดสอบเปิดอยู่</span>
          <div class="mxp-hr">
            <button type="button" class="mxp-sm mxp-solo" hidden>ยกเลิก Solo ทั้งหมด</button>
            <button type="button" class="mxp-t mxp-mon" aria-pressed="false" title="ฟังเสียงผ่านลำโพง/หูฟังของเครื่องนี้">${icon('headphones')} ฟังเสียง</button>
            <button type="button" class="mxp-sm mxp-add">${icon('plus')} เพิ่มแหล่งเสียง</button>
            <button type="button" class="mxp-x" aria-label="ปิดแผงเสียง (Esc)">${icon('x')}</button>
          </div>
        </header>
        <div class="mxp-body"><section class="mxp-strips" aria-label="ช่องเสียง"></section><aside class="mxp-master" aria-label="มาสเตอร์"></aside></div>
        <footer class="mxp-foot"></footer>`;
      $('.mxp-x', root).addEventListener('click', close);
      $('.mxp-mon', root).addEventListener('click', () => studio.audio.setMonitor(!studio.audio.monitorOn));
      $('.mxp-solo', root).addEventListener('click', () => { for (const c of studio.audio.channels) c.solo = false; studio.audio.applySolo(); studio.renderMixer(); });
      $('.mxp-add', root).addEventListener('click', () => document.querySelector('[data-action=add-audio]')?.click());
      buildStrips();
      buildMaster();
      buildFoot();
      paintHead();
    }
    function buildStrips() {
      const box = $('.mxp-strips', root);
      ui.forEach((v, k) => { if (k !== 'master') ui.delete(k); });
      box.innerHTML = '';
      const list = studio.audio.channels;
      if (!list.length) {
        box.innerHTML = '<div class="mxp-empty"><b>ยังไม่มีช่องเสียง</b><span>เสียงจากกล้องและวิดีโอจะมาเอง · หรือเพิ่มไมค์ เพลง เสียงจากคอม</span></div>';
      }
      for (const ch of list) box.appendChild(buildStrip(ch));
      if (sel && !list.some(c => c.id === sel)) sel = null;
      lastSig = sig();
    }

    function onKey(e) {
      if (e.key === 'Escape' && root && !document.querySelector('.modal-backdrop, .modal, .menu')) { e.preventDefault(); close(); }
      else if (e.key === 'Tab' && root && !document.querySelector('.modal')) {
        const f = $$('button:not([disabled]):not([hidden]), input, [tabindex="0"]', root).filter(x => x.offsetParent);
        if (!f.length) return;
        if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
      }
    }
    function open() {
      if (root) return;
      studio.audio.ensure();
      returnFocus = document.activeElement;
      root = document.createElement('div');
      root.className = 'mxp';
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-modal', 'true');
      root.setAttribute('aria-label', 'แผงเสียง');
      document.body.appendChild(root);
      build();
      document.addEventListener('keydown', onKey, true);
      $('.mxp-x', root).focus();
    }
    function close() {
      if (!root) return;
      document.removeEventListener('keydown', onKey, true);
      root.remove(); root = null; ui.clear();
      returnFocus?.focus?.();
    }

    // เรียกจาก renderMixer: สร้างใหม่เมื่อช่องเปลี่ยน ไม่อย่างนั้นอัปเดตค่าเดิม (ไม่ขัดจังหวะการลากเฟดเดอร์)
    function sync() {
      if (!root) return;
      if (sig() !== lastSig) buildStrips();
      else for (const c of studio.audio.channels) paintStrip(c);
      paintMaster();
      paintHead();
      paintInfo();
      if (tab === 'osc') paintOsc();
    }

    const meterBar = (b, db) => { b.style.transform = `scaleY(${mpct(db).toFixed(3)})`; };
    const peakMark = (em, db) => { em.style.bottom = `${(mpct(db) * 100).toFixed(1)}%`; em.style.opacity = db > -59 ? '1' : '0'; em.classList.toggle('hot', db > -1); };
    function tick(now) {
      // ประวัติ LUFS เก็บตลอด (ทุก 1 วิ) — เปิดแผงแล้วเห็นย้อนหลังทันที
      if (now - histAt >= 1000) {
        histAt = now;
        hist.push(studio.lufs.s);
        if (hist.length > HIST) hist.shift();
        if (root && tab === 'hist') paintHist();
      }
      if (!root || now - at < 33) return;
      at = now;
      const a = studio.audio, buf = tick.buf || (tick.buf = new Float32Array(512));
      const lvl = an => { an.getFloatTimeDomainData(buf); let p = 0; for (let i = 0; i < buf.length; i++) { const x = Math.abs(buf[i]); if (x > p) p = x; } return p > 0 ? 20 * Math.log10(p) : -90; };
      for (const ch of a.channels) {
        const u = ui.get(ch.id);
        if (!u) continue;
        const v = u.v || (u.v = { l: -90, r: -90, pl: -90, pr: -90, pla: 0, pra: 0, t: now });
        const dt = (now - v.t) / 1000; v.t = now;
        const l = ch.anL ? lvl(ch.anL) : ch.level, r = ch.anR ? lvl(ch.anR) : ch.level;
        v.l = l > v.l ? l : Math.max(l, v.l - 26 * dt); v.r = r > v.r ? r : Math.max(r, v.r - 26 * dt);
        if (l >= v.pl || now - v.pla > 1500) { v.pl = l; v.pla = now; }
        if (r >= v.pr || now - v.pra > 1500) { v.pr = r; v.pra = now; }
        meterBar(u.ml, v.l); meterBar(u.mr, v.r); peakMark(u.pl, v.pl); peakMark(u.pr, v.pr);
        u.meter.setAttribute('aria-valuenow', Math.round(mpct(Math.max(v.l, v.r)) * 100));
        const gr = ch.fx.comp ? Math.min(0, ch.comp.reduction) : 0;
        const g = ch.fx.comp ? `GR ${gr.toFixed(1)}` : ch.fx.gate ? (ch.gateOn && ch.gateOpen === false ? 'GATE ปิด' : 'GATE') : ch.ducked ? 'DUCK' : '';
        if (u.gvTxt !== g) { u.gvTxt = g; u.gv.textContent = g; }
        u.gv.classList.toggle('hot', gr < -1 || !!ch.ducked);
      }
      const m = a.masterStrip, mu = ui.get('master');
      if (mu) {
        meterBar(mu.meter, m.level); peakMark(mu.peak, m.peak);
        const red = m.limiter && a.limiter ? Math.min(0, a.limiter.reduction) : 0;
        mu.limV.textContent = m.limiter ? `${red.toFixed(1)} dB` : '—';
        mu.limBar.style.width = `${clamp(-red / 12, 0, 1) * 100}%`;
        mu.lim.classList.toggle('is-active', red < -0.5);
        const L = studio.lufs;
        mu.li.textContent = lu(L.i); mu.ls.textContent = lu(L.s); mu.lm.textContent = lu(L.m);
        mu.li.dataset.level = L.level(L.i); mu.ls.dataset.level = L.level(L.s); mu.lm.dataset.level = L.level(L.m);
        const d = L.s - L.target;
        mu.ld.textContent = isFinite(L.s) && L.s > -60 ? `${signed(d)} LU` : '';
        mu.ld.dataset.level = Math.abs(d) <= 1 ? 'ok' : 'warn';
        mu.air.hidden = !studio.isOnAir;
      }
      // เส้น EQ ย่อ: อัปเดตทุก 0.4 วิ (หน้าต่าง FX เปลี่ยนค่าได้ระหว่างแผงเปิด)
      if (now - eqAt > 400) {
        eqAt = now;
        for (const ch of a.channels) {
          const u = ui.get(ch.id);
          if (!u) continue;
          u.eqPath.setAttribute('d', eqPath(ch, 120, 30, 0.9));
          u.eqBtn.setAttribute('aria-pressed', String(studio.eqActive(ch.fx)));
          u.cmpBtn.setAttribute('aria-pressed', String(!!ch.fx.comp));
          u.gateBtn.setAttribute('aria-pressed', String(!!ch.fx.gate));
        }
      }
    }

    const mixPro = { open, close, sync, tick, recall, snapshot, setOsc, osc, get isOpen() { return !!root; }, get scenes() { return scenes(); }, hist };
    return { mixPro };
  };
})(window.WebMix = window.WebMix || {});
