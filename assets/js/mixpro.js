/* mixpro — แผงเสียงเต็มจอ (มิกเซอร์แบบดิจิทัล) ใช้ระบบเสียงจริงของสตูดิโอ */
(function (WM) {
  'use strict';
  const { $, $$, clamp, esc, icon, store, toast } = WM;

  // studio = สิ่งที่ใช้จากสตูดิโอ (app.js) — อ่านผ่าน studio.ชื่อ ตอนใช้งานเสมอ (โมดูลสร้างก่อนค่าบางตัวถูกประกาศ)
  WM.createMixPro = function (studio) {
    const SCENES_KEY = 'audioScenes';
    const HIST = 60;
    const ui = new Map();
    let root = null, sel = null, tab = store.get('mxpTab', 'hist'), lastSig = '', returnFocus = null;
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
          <button type="button" role="tab" data-tab="talk">ทอล์กแบ็ก</button>
          <button type="button" role="tab" data-tab="outs">ปลายทาง MON</button>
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
      } else if (tab === 'talk') {
        paneTalk(pane);
      } else if (tab === 'outs') {
        paneOuts(pane);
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

    // ================= ระบบบัส: Aux (MON) · FX return · DCA · Mute group · หูฟังแขก =================
    const BUSES = [
      { id: 'mon1', short: 'MON 1', kind: 'aux', color: '#4f86f0' },
      { id: 'mon2', short: 'MON 2', kind: 'aux', color: '#2dd4bf' },
      { id: 'fx1', short: 'FX 1', kind: 'fx', color: '#a78bfa' },
      { id: 'fx2', short: 'FX 2', kind: 'fx', color: '#f472b6' }
    ];
    const BUS_DEF = {
      mon1: { db: 0, mute: false, out: 'off', name: 'หูฟังพิธีกร' },
      mon2: { db: 0, mute: false, out: 'off', name: 'หูฟังแขกในสตูดิโอ' },
      fx1: { on: true, db: 0, decay: 1.2, pre: 12, hicut: 7000, preset: 1, name: 'Reverb' },
      fx2: { on: true, db: 0, time: 375, fb: 35, hicut: 5000, preset: 1, name: 'Delay' }
    };
    const busCfg = (() => {
      const saved = store.get('mxpBus', {}) || {};
      const out = {};
      for (const b of BUSES) out[b.id] = { ...BUS_DEF[b.id], ...(saved[b.id] && typeof saved[b.id] === 'object' ? saved[b.id] : {}) };
      return out;
    })();
    const saveBus = () => store.set('mxpBus', busCfg);
    const g2 = db => db == null || db <= -60 ? 0 : Math.pow(10, db / 20);
    const eng = { ready: false, bus: {} };

    function impulse(ctx, sec, damp) {
      const len = Math.max(1, Math.round(ctx.sampleRate * sec)), buf = ctx.createBuffer(2, len, ctx.sampleRate);
      for (let c = 0; c < 2; c++) {
        const d = buf.getChannelData(c);
        let lp = 0;
        for (let i = 0; i < len; i++) {
          const w = Math.random() * 2 - 1;
          lp += (w - lp) * (1 - damp * (i / len));
          d[i] = lp * Math.pow(1 - i / len, 2.4);
        }
      }
      return buf;
    }
    function ensureEngine() {
      const a = studio.audio, ctx = a.ctx;
      if (!ctx) return false;
      if (eng.ready) return true;
      for (const b of BUSES) {
        const e = { in: ctx.createGain(), ret: ctx.createGain(), an: ctx.createAnalyser() };
        e.an.fftSize = 512;
        if (b.kind === 'aux') {
          e.dest = ctx.createMediaStreamDestination();
          e.in.connect(e.ret); e.ret.connect(e.dest); e.ret.connect(e.an);
        } else if (b.id === 'fx1') {
          e.pre = ctx.createDelay(0.5); e.conv = ctx.createConvolver(); e.lp = ctx.createBiquadFilter(); e.lp.type = 'lowpass';
          e.in.connect(e.pre); e.pre.connect(e.conv); e.conv.connect(e.lp); e.lp.connect(e.ret); e.ret.connect(a.master); e.ret.connect(e.an);
        } else {
          e.dl = ctx.createDelay(2); e.lp = ctx.createBiquadFilter(); e.lp.type = 'lowpass'; e.fb = ctx.createGain();
          e.in.connect(e.dl); e.dl.connect(e.lp); e.lp.connect(e.fb); e.fb.connect(e.dl); e.lp.connect(e.ret); e.ret.connect(a.master); e.ret.connect(e.an);
        }
        eng.bus[b.id] = e;
      }
      eng.ready = true;
      for (const b of BUSES) applyBus(b.id);
      return true;
    }
    function applyBus(id) {
      if (!eng.ready) return;
      const e = eng.bus[id], c = busCfg[id], ctx = studio.audio.ctx, t = ctx.currentTime;
      if (id === 'mon1' || id === 'mon2') {
        e.ret.gain.setTargetAtTime(c.mute ? 0 : g2(c.db), t, 0.02);
        setAuxOut(id);
      } else if (id === 'fx1') {
        e.ret.gain.setTargetAtTime(c.on ? g2(c.db) : 0, t, 0.02);
        e.pre.delayTime.setTargetAtTime(c.pre / 1000, t, 0.01);
        e.lp.frequency.setTargetAtTime(c.hicut, t, 0.01);
        const key = `${c.decay}`;
        if (e.irKey !== key) { e.irKey = key; e.conv.buffer = impulse(ctx, c.decay, 0.6); }
      } else {
        e.ret.gain.setTargetAtTime(c.on ? g2(c.db) : 0, t, 0.02);
        e.dl.delayTime.setTargetAtTime(c.time / 1000, t, 0.01);
        e.fb.gain.setTargetAtTime(clamp(c.fb, 0, 90) / 100, t, 0.01);
        e.lp.frequency.setTargetAtTime(c.hicut, t, 0.01);
      }
    }
    // ปลายทางของ MON: ปิด · ลำโพง/หูฟังหลักของเครื่อง · อุปกรณ์เสียงอื่น (เช่นช่องหูฟังของออดิโออินเทอร์เฟซ)
    async function setAuxOut(id) {
      const e = eng.bus[id], c = busCfg[id];
      if (!e) return;
      if (c.out === 'off') { if (e.el) { e.el.pause(); e.el.srcObject = null; } return; }
      if (!e.el) { e.el = new Audio(); e.el.autoplay = true; }
      if (e.el.srcObject !== e.dest.stream) e.el.srcObject = e.dest.stream;
      if (e.el.setSinkId && (e.el.sinkId || '') !== (c.out || '')) { try { await e.el.setSinkId(c.out || ''); } catch (x) { toast(`เปิดอุปกรณ์เสียงของ ${BUSES.find(b => b.id === id).short} ไม่ได้ — เลือกอุปกรณ์ใหม่`, 'warn'); } }
      e.el.play().catch(() => {});
    }
    const cleanSends = raw => {
      const out = {};
      if (!raw || typeof raw !== 'object') return out;
      for (const b of BUSES) {
        const s = raw[b.id];
        if (!s || typeof s !== 'object') continue;
        out[b.id] = { db: s.db == null ? null : clamp(+s.db || 0, -60, 10), on: !!s.on, pre: b.kind === 'aux' ? s.pre !== false : false };
      }
      return out;
    };
    const sendOf = (ch, id) => ch.sends?.[id] || { db: null, on: false, pre: BUSES.find(b => b.id === id).kind === 'aux' };
    function attach(ch) {
      if (!ensureEngine() || ch._snd) return;
      ch._snd = {}; ch._sndPre = {};
      if (!ch.sends) ch.sends = {};
      for (const b of BUSES) {
        const g = studio.audio.ctx.createGain(); g.gain.value = 0;
        const pre = sendOf(ch, b.id).pre;
        (pre ? ch.pre : ch.afvGain).connect(g); g.connect(eng.bus[b.id].in);
        ch._snd[b.id] = g; ch._sndPre[b.id] = pre;
      }
      ch._toM = true;
    }
    function applySends(ch) {
      if (!studio.audio.ctx || !ch.pre) return;
      attach(ch);
      if (!ch._snd) return;
      const off = ch.muted || gainOffset(ch).mute, t = studio.audio.ctx.currentTime;
      for (const b of BUSES) {
        const s = sendOf(ch, b.id), g = ch._snd[b.id];
        if (!!s.pre !== !!ch._sndPre[b.id]) {
          try { (ch._sndPre[b.id] ? ch.pre : ch.afvGain).disconnect(g); } catch (x) {}
          (s.pre ? ch.pre : ch.afvGain).connect(g);
          ch._sndPre[b.id] = !!s.pre;
        }
        g.gain.setTargetAtTime(s.on && !off ? g2(s.db) : 0, t, 0.02);
      }
      const toM = ch.toMaster !== false;
      if (toM !== ch._toM) {
        try { toM ? ch.afvGain.connect(studio.audio.master) : ch.afvGain.disconnect(studio.audio.master); } catch (x) {}
        ch._toM = toM;
      }
    }
    function dropChannel(ch) {
      if (ch._snd) for (const g of Object.values(ch._snd)) { try { g.disconnect(); } catch (x) {} }
      ch._snd = null;
      if (ch._recTap) { try { ch._recTap.disconnect(); } catch (x) {} }
    }
    function setSend(ch, id, patch) {
      ch.sends = ch.sends || {};
      const cur = sendOf(ch, id);
      ch.sends[id] = { ...cur, ...patch };
      if (patch.db != null && patch.on == null && !cur.on && patch.db > -60) ch.sends[id].on = true;
      studio.audio.ensure(); applySends(ch);
    }

    // DCA และ Mute group (จำตามชื่อช่อง/แหล่งเสียง ใช้ได้ทุกโชว์)
    const DCA_DEF = ['ไมค์ทั้งหมด', 'เพลง + วิดีโอ', 'แขกออนไลน์', 'FX'].map(name => ({ name, keys: [], db: 0, mute: false }));
    const MG_DEF = ['ไมค์ทั้งหมด', 'เพลง', 'แขกออนไลน์', 'ทุกอย่างยกเว้นเพลง'].map(name => ({ name, keys: [], on: false }));
    const loadGroups = (k, def) => { const s = store.get(k, null); return Array.isArray(s) && s.length === 4 ? s.map((g, i) => ({ ...def[i], ...g, keys: Array.isArray(g.keys) ? g.keys.slice(0, 64).map(String) : [] })) : def.map(g => ({ ...g, keys: [] })); };
    const dcas = loadGroups('mxpDca', DCA_DEF), mgs = loadGroups('mxpMg', MG_DEF);
    const saveGroups = () => { store.set('mxpDca', dcas); store.set('mxpMg', mgs); };
    function gainOffset(ch) {
      const k = studio.chanKey(ch);
      if (!k) return { db: 0, mute: false };
      let db = 0, mute = false;
      for (const d of dcas) if (d.keys.includes(k)) { db += d.db; if (d.mute) mute = true; }
      for (const m of mgs) if (m.on && m.keys.includes(k)) mute = true;
      return { db, mute };
    }
    const reapplyAll = () => { const a = studio.audio; if (!a.ctx) return; for (const c of a.channels) a.applyGain(c); };

    // หูฟังแขก (mix-minus ต่อแขก): แขกปรับเองจากหน้าเข้าร่วม · จำค่าไว้ตามแขกแต่ละช่อง
    const guestStore = () => { const s = store.get('mxpGuestMix', {}); return s && typeof s === 'object' ? s : {}; };
    function guestLevels(inputId) { const s = guestStore()[inputId]; return s && typeof s === 'object' ? { ...s } : {}; }
    function guestList(inp) {
      const m = studio.audio.mm.get(inp.id);
      return studio.audio.channels.filter(c => c.inputId !== inp.id && studio.chanKey(c)).map(c => {
        const v = m?.levels[studio.chanKey(c)] || { db: 0, mute: false };
        return { k: studio.chanKey(c), name: c.name, db: v.db, mute: !!v.mute };
      });
    }
    function guestPush(inp) { if (studio.audio.mm.has(inp.id)) studio.wireless.sendCam(inp, { type: 'mix', ch: guestList(inp) }); }
    function guestMsg(inp, msg) {
      const m = studio.audio.mm.get(inp.id);
      if (!m) return;
      if (msg.type === 'mix-set' && typeof msg.k === 'string') {
        const ch = studio.audio.channels.find(c => studio.chanKey(c) === msg.k && c.inputId !== inp.id);
        if (!ch) return;
        const v = { db: clamp(+msg.db || 0, -60, 10), mute: !!msg.mute };
        m.levels[msg.k] = v;
        const g = m.gains.get(ch.id);
        if (g) g.gain.setTargetAtTime(v.mute ? 0 : g2(v.db), studio.audio.ctx.currentTime, 0.03);
        const all = guestStore(); all[inp.id] = m.levels; store.set('mxpGuestMix', all);
        if (root && view === 'guests') paintView();
        return;
      }
      if (msg.type === 'mix-reset') {
        m.levels = {};
        for (const g of m.gains.values()) g.gain.setTargetAtTime(1, studio.audio.ctx.currentTime, 0.03);
        const all = guestStore(); delete all[inp.id]; store.set('mxpGuestMix', all);
      }
      guestPush(inp);
    }
    function setGuestLevel(inp, k, v) { guestMsg(inp, { type: 'mix-set', k, db: v.db, mute: v.mute }); guestPush(inp); }

    // ================= มุมมองในแผง =================
    const VIEWS = [['mix', 'มิกเซอร์'], ['sends', 'Sends'], ['matrix', 'Matrix'], ['groups', 'DCA · Mute'], ['fx', 'FX'], ['rec', 'บันทึก'], ['presets', 'พรีเซ็ต'], ['guests', 'หูฟังแขก']];
    let view = store.get('mxpView', 'mix'), sendBus = store.get('mxpSendBus', 'mon1');
    if (!VIEWS.some(v => v[0] === view)) view = 'mix';
    const chans = () => studio.audio.channels;
    const dbTxt = d => d == null || d <= -60 ? '−∞' : signed(d);
    const busName = id => { const b = BUSES.find(x => x.id === id); return b.kind === 'aux' ? `${b.short} · ${busCfg[id].name}` : `${b.short} · ${busCfg[id].name}`; };

    function setView(v) {
      view = v; store.set('mxpView', v);
      for (const b of $$('.mxp-views [data-v]', root)) b.setAttribute('aria-pressed', String(b.dataset.v === v));
      paintView();
    }
    function paintView() {
      if (!root) return;
      const box = $('.mxp-strips', root);
      box.classList.toggle('is-view', view !== 'mix');
      if (view === 'mix') { buildStrips(); return; }
      ui.forEach((v, k) => { if (k !== 'master') ui.delete(k); });
      lastSig = sig();
      const fn = { sends: viewSends, matrix: viewMatrix, groups: viewGroups, fx: viewFx, rec: viewRec, presets: viewPresets, guests: viewGuests }[view];
      const keep = box.scrollTop;
      box.onclick = box.onchange = null;
      fn(box);
      box.scrollTop = keep;
    }
    const empty = () => '<div class="mxp-empty"><b>ยังไม่มีช่องเสียง</b><span>เสียงจากกล้องและวิดีโอจะมาเอง · หรือเพิ่มไมค์ เพลง เสียงจากคอม</span></div>';

    // ---- Sends: ส่งแต่ละช่องเข้า MON / FX ----
    function viewSends(box) {
      const b = BUSES.find(x => x.id === sendBus) || BUSES[0];
      box.innerHTML = `<div class="mxv">
        <div class="mxv-bar"><span class="mxv-l">ส่งไปที่</span><div class="mxp-seg" role="group" aria-label="บัสที่จะส่ง">${BUSES.map(x => `<button type="button" data-bus="${x.id}" aria-pressed="${x.id === b.id}"><i class="mxv-dot" style="background:${x.color}"></i>${x.short}</button>`).join('')}</div>
          <span class="mxv-note">${esc(busName(b.id))} · ${b.kind === 'aux' ? 'Pre-fader = ไม่ขึ้นกับเฟดเดอร์หลัก (เหมาะกับหูฟัง)' : 'Post-fader = ตามเฟดเดอร์หลัก'}</span></div>
        <div class="mxv-grid">${chans().length ? chans().map(c => { const s = sendOf(c, b.id); return `<div class="mxv-card" data-id="${c.id}">
          <b translate="no">${esc(c.name)}</b>
          <input type="range" class="mxv-r" min="-60" max="10" step="0.5" value="${s.db == null ? -60 : s.db}" aria-label="ส่ง ${esc(c.name)} ไป ${b.short}">
          <span class="mono mxv-v">${dbTxt(s.on ? s.db : null)}</span>
          <div class="mxv-two"><button type="button" class="mxp-t" data-k="on" aria-pressed="${!!s.on}">ON</button>${b.kind === 'aux' ? `<button type="button" class="mxp-t" data-k="pre" aria-pressed="${!!s.pre}">${s.pre ? 'PRE' : 'POST'}</button>` : ''}</div></div>`; }).join('') : empty()}</div>
        <div class="mxv-busrow">${BUSES.map(x => `<div class="mxv-bus"><div><b>${x.short}</b><small>${esc(busCfg[x.id].name)}</small></div><span class="mxv-bm" data-bm="${x.id}"><i></i></span></div>`).join('')}</div></div>`;
      $('.mxp-seg', box).addEventListener('click', e => { const t = e.target.closest('[data-bus]'); if (t) { sendBus = t.dataset.bus; store.set('mxpSendBus', sendBus); paintView(); } });
      for (const card of $$('.mxv-card', box)) {
        const ch = chans().find(c => c.id === card.dataset.id);
        if (!ch) continue;
        const r = $('.mxv-r', card), v = $('.mxv-v', card);
        r.addEventListener('input', () => { const db = +r.value <= -60 ? null : +r.value; setSend(ch, b.id, { db, ...(db == null ? { on: false } : {}) }); v.textContent = dbTxt(sendOf(ch, b.id).on ? db : null); $('[data-k=on]', card).setAttribute('aria-pressed', String(sendOf(ch, b.id).on)); });
        r.addEventListener('dblclick', () => { r.value = 0; r.dispatchEvent(new Event('input')); });
        card.addEventListener('click', e => {
          const t = e.target.closest('[data-k]');
          if (!t) return;
          const s = sendOf(ch, b.id);
          if (t.dataset.k === 'on') setSend(ch, b.id, { on: !s.on, db: s.db == null && !s.on ? 0 : s.db });
          else setSend(ch, b.id, { pre: !s.pre });
          paintView();
        });
      }
    }

    // ---- Matrix: ช่อง × ปลายทาง ----
    function viewMatrix(box) {
      const cols = [['master', 'มาสเตอร์', 'สตรีม · บันทึก'], ...BUSES.map(b => [b.id, b.short, busCfg[b.id].name])];
      box.innerHTML = `<div class="mxv"><p class="mxv-note">กดจุดเพื่อส่งช่องเสียงไปยังปลายทาง · แถว = แหล่งเสียง · คอลัมน์ = ปลายทาง · ปิด “มาสเตอร์” = ช่องนี้ไม่ออกสตรีม (ใช้ส่งเข้าหูฟังอย่างเดียว)</p>
        ${chans().length ? `<div class="mxv-mx" role="grid" aria-label="ตารางเส้นทางเสียง" style="grid-template-columns:minmax(140px,1.4fr) repeat(${cols.length},minmax(70px,1fr))">
          <div role="row" class="mxv-row"><span></span>${cols.map(c => `<span role="columnheader"><b>${c[1]}</b><small translate="no">${esc(c[2])}</small></span>`).join('')}</div>
          ${chans().map(ch => `<div role="row" class="mxv-row" data-id="${ch.id}"><span role="rowheader" translate="no">${esc(ch.name)}</span>${cols.map(c => {
            const on = c[0] === 'master' ? ch.toMaster !== false : !!sendOf(ch, c[0]).on;
            return `<span role="gridcell"><button type="button" class="mxv-pt" data-c="${c[0]}" aria-pressed="${on}" aria-label="${esc(ch.name)} ไป ${c[1]}"></button></span>`; }).join('')}</div>`).join('')}
        </div>` : empty()}</div>`;
      box.onclick = onMatrix;
    }
    function onMatrix(e) {
      if (view !== 'matrix') return;
      const t = e.target.closest('.mxv-pt');
      if (!t) return;
      const ch = chans().find(c => c.id === t.closest('[data-id]').dataset.id);
      if (!ch) return;
      if (t.dataset.c === 'master') { ch.toMaster = ch.toMaster === false; studio.audio.ensure(); applySends(ch); if (!ch.toMaster) toast(`“${ch.name}” ไม่ออกสตรีม/บันทึกแล้ว — ส่งเฉพาะปลายทางที่เลือก`, 'warn'); }
      else { const s = sendOf(ch, t.dataset.c); setSend(ch, t.dataset.c, { on: !s.on, db: s.db == null ? 0 : s.db }); }
      t.setAttribute('aria-pressed', String(t.dataset.c === 'master' ? ch.toMaster !== false : sendOf(ch, t.dataset.c).on));
    }

    // ---- DCA + Mute group ----
    function viewGroups(box) {
      const list = chans().filter(c => studio.chanKey(c));
      box.innerHTML = `<div class="mxv">
        <div class="mxv-sec"><h3>DCA</h3><span class="mxv-note">คุมหลายช่องพร้อมกันด้วยเฟดเดอร์เดียว — เพิ่ม/ลดจากระดับของแต่ละช่อง</span></div>
        <div class="mxv-dcas">${dcas.map((d, i) => `<div class="mxv-dca" data-i="${i}">
          <input class="input mxv-nm" maxlength="24" value="${esc(d.name)}" aria-label="ชื่อ DCA ${i + 1}">
          <span class="mono mxv-v">${signed(d.db)} dB</span>
          <input type="range" class="mxv-r" min="-40" max="10" step="0.5" value="${d.db}" aria-label="DCA ${esc(d.name)}">
          <button type="button" class="mxp-b m" aria-pressed="${!!d.mute}" title="ปิดเสียงทั้งกลุ่ม">M</button></div>`).join('')}</div>
        <div class="mxv-sec"><h3>Mute group</h3><span class="mxv-note">กดครั้งเดียวปิดเสียงทุกช่องในกลุ่ม</span></div>
        <div class="mxv-mgs">${mgs.map((g, i) => `<div class="mxv-mg" data-i="${i}"><button type="button" class="mxp-t red mxv-mgb" aria-pressed="${!!g.on}">MG ${i + 1}</button><input class="input mxv-nm" maxlength="24" value="${esc(g.name)}" aria-label="ชื่อ Mute group ${i + 1}"></div>`).join('')}</div>
        <div class="mxv-sec"><h3>สมาชิก</h3><span class="mxv-note">ติ๊กเพื่อใส่ช่องเข้ากลุ่ม · จำตามแหล่งเสียง ใช้ได้กับทุกโชว์</span></div>
        ${list.length ? `<div class="mxv-mx" style="grid-template-columns:minmax(140px,1.4fr) repeat(8,minmax(58px,1fr))">
          <div class="mxv-row"><span></span>${dcas.map((d, i) => `<span><b>DCA ${i + 1}</b><small translate="no">${esc(d.name)}</small></span>`).join('')}${mgs.map((g, i) => `<span><b>MG ${i + 1}</b><small translate="no">${esc(g.name)}</small></span>`).join('')}</div>
          ${list.map(ch => { const k = studio.chanKey(ch); return `<div class="mxv-row" data-k="${esc(k)}"><span translate="no">${esc(ch.name)}</span>${dcas.map((d, i) => `<span><input type="checkbox" data-g="dca" data-i="${i}" ${d.keys.includes(k) ? 'checked' : ''} aria-label="${esc(ch.name)} ใน DCA ${i + 1}"></span>`).join('')}${mgs.map((g, i) => `<span><input type="checkbox" data-g="mg" data-i="${i}" ${g.keys.includes(k) ? 'checked' : ''} aria-label="${esc(ch.name)} ใน Mute group ${i + 1}"></span>`).join('')}</div>`; }).join('')}</div>` : empty()}</div>`;
      for (const el of $$('.mxv-dca', box)) {
        const d = dcas[+el.dataset.i], r = $('.mxv-r', el);
        r.addEventListener('input', () => { d.db = +r.value; $('.mxv-v', el).textContent = `${signed(d.db)} dB`; saveGroups(); reapplyAll(); });
        r.addEventListener('dblclick', () => { r.value = 0; r.dispatchEvent(new Event('input')); });
        $('.mxp-b', el).addEventListener('click', e => { d.mute = !d.mute; e.currentTarget.setAttribute('aria-pressed', String(d.mute)); saveGroups(); reapplyAll(); paintStripsLite(); });
        $('.mxv-nm', el).addEventListener('change', e => { d.name = e.target.value.trim().slice(0, 24) || `DCA ${+el.dataset.i + 1}`; saveGroups(); });
      }
      for (const el of $$('.mxv-mg', box)) {
        const g = mgs[+el.dataset.i];
        $('.mxv-mgb', el).addEventListener('click', e => { g.on = !g.on; e.currentTarget.setAttribute('aria-pressed', String(g.on)); saveGroups(); reapplyAll(); if (g.on && !g.keys.length) toast(`“${g.name}” ยังไม่มีช่องในกลุ่ม — ติ๊กสมาชิกด้านล่าง`, 'warn'); });
        $('.mxv-nm', el).addEventListener('change', e => { g.name = e.target.value.trim().slice(0, 24) || `MG ${+el.dataset.i + 1}`; saveGroups(); });
      }
      box.onchange = e => {
        const cb = e.target.closest('input[type=checkbox][data-g]');
        if (!cb) return;
        const k = cb.closest('[data-k]').dataset.k, grp = (cb.dataset.g === 'dca' ? dcas : mgs)[+cb.dataset.i];
        grp.keys = cb.checked ? [...new Set([...grp.keys, k])] : grp.keys.filter(x => x !== k);
        saveGroups(); reapplyAll();
      };
    }
    const paintStripsLite = () => { for (const c of chans()) paintStrip(c); };

    // ---- FX rack ----
    const FX_PRESETS = {
      fx1: [['ห้องเล็ก', { decay: 0.6, pre: 8, hicut: 8000 }], ['สตูดิโอ', { decay: 1.2, pre: 12, hicut: 7000 }], ['ฮอลล์', { decay: 2.8, pre: 30, hicut: 6000 }]],
      fx2: [['Slap', { time: 90, fb: 10, hicut: 6000 }], ['1/4 โน้ต', { time: 375, fb: 35, hicut: 5000 }], ['ยาว', { time: 600, fb: 45, hicut: 4000 }]]
    };
    function viewFx(box) {
      const row = (id, k, label, min, max, step, fmt) => `<label class="mxv-fr"><span>${label}<b class="mono" data-fv="${k}">${fmt(busCfg[id][k])}</b></span><input type="range" min="${min}" max="${max}" step="${step}" value="${busCfg[id][k]}" data-f="${k}"></label>`;
      const ms = v => `${v} ms`, hz = v => `${(v / 1000).toFixed(1)} kHz`, sec = v => `${(+v).toFixed(1)} s`, pc = v => `${v}%`, dbf = v => `${signed(+v)} dB`;
      const unit = (id, title, desc, rows) => `<section class="mxv-fx" data-fx="${id}" style="border-left-color:${BUSES.find(b => b.id === id).color}">
        <div class="mxv-fxh"><b>${BUSES.find(b => b.id === id).short}</b><h3>${title}</h3><button type="button" class="mxp-t" data-on aria-pressed="${!!busCfg[id].on}">${busCfg[id].on ? 'ON' : 'BYPASS'}</button></div>
        <p class="mxv-note">${desc}</p>
        <div class="mxv-fxp"><span class="mxv-l">พรีเซ็ต</span><div class="mxp-seg">${FX_PRESETS[id].map((p, i) => `<button type="button" data-p="${i}" aria-pressed="${busCfg[id].preset === i}">${p[0]}</button>`).join('')}</div><span class="mxv-bm" data-bm="${id}"><i></i></span></div>
        <div class="mxv-frs">${rows}${row(id, 'db', 'ระดับเสียงกลับ (Return)', -30, 6, 0.5, dbf)}</div>
        <p class="mxv-note">ส่งเสียงเข้าเอฟเฟกต์นี้ที่มุมมอง Sends → ${BUSES.find(b => b.id === id).short}</p></section>`;
      box.innerHTML = `<div class="mxv mxv-fxs">
        ${unit('fx1', 'Reverb', 'เสียงก้องห้อง — ให้เสียงพูด/ร้องดูเป็นธรรมชาติ', row('fx1', 'decay', 'ความยาวเสียงก้อง', 0.3, 6, 0.1, sec) + row('fx1', 'pre', 'Pre-delay', 0, 120, 1, ms) + row('fx1', 'hicut', 'ตัดเสียงแหลม', 2000, 16000, 100, hz))}
        ${unit('fx2', 'Delay', 'เสียงสะท้อนซ้ำ — ใช้กับเพลงหรือเอฟเฟกต์พิเศษ', row('fx2', 'time', 'เวลา', 20, 1500, 5, ms) + row('fx2', 'fb', 'Feedback', 0, 90, 1, pc) + row('fx2', 'hicut', 'ตัดเสียงแหลม', 1000, 16000, 100, hz))}
        <section class="mxv-fx mxv-duck"><div class="mxv-fxh"><b>DUCK</b><h3>Auto-ducker</h3></div>
          <p class="mxv-note">ลดเพลงลงเองเมื่อมีคนพูด — ตั้งที่ปุ่มกราฟ EQ ของช่องเพลง (หน้าต่างเอฟเฟกต์ → ดั๊กกิ้ง)</p>
          <div class="mxv-ducks">${chans().filter(c => c.fx.duck).map(c => `<span class="mxv-tag" translate="no">${esc(c.name)} · ${c.fx.duckDb} dB</span>`).join('') || '<span class="mxv-note">ยังไม่มีช่องที่เปิดดั๊กกิ้ง</span>'}</div></section></div>`;
      for (const sec2 of $$('.mxv-fx[data-fx]', box)) {
        const id = sec2.dataset.fx, c = busCfg[id];
        sec2.addEventListener('input', e => {
          const k = e.target.dataset.f;
          if (!k) return;
          c[k] = +e.target.value; c.preset = -1;
          const out = $(`[data-fv="${k}"]`, sec2), f = { db: dbf, decay: sec, pre: ms, hicut: hz, time: ms, fb: pc }[k];
          if (out) out.textContent = f(c[k]);
          for (const b of $$('[data-p]', sec2)) b.setAttribute('aria-pressed', 'false');
          studio.audio.ensure(); ensureEngine(); applyBus(id); saveBus();
        });
        sec2.addEventListener('click', e => {
          const p = e.target.closest('[data-p]'), on = e.target.closest('[data-on]');
          if (p) { Object.assign(c, FX_PRESETS[id][+p.dataset.p][1], { preset: +p.dataset.p }); }
          else if (on) c.on = !c.on;
          else return;
          studio.audio.ensure(); ensureEngine(); applyBus(id); saveBus(); paintView();
        });
      }
    }

    // ---- บันทึกแยกแทร็ก (เสียงแต่ละช่อง + มิกซ์รวม) ----
    const recst = { on: false, items: [], at: 0, marks: [], fmt: 'audio/webm;codecs=opus' };
    const safeName = n => String(n).replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'CH';
    const armed = ch => ch._arm !== false;
    async function recStart() {
      const a = studio.audio, ctx = a.ensure();
      if (!ctx || recst.on || typeof MediaRecorder === 'undefined') { if (typeof MediaRecorder === 'undefined') toast('เบราว์เซอร์นี้บันทึกเสียงไม่ได้', 'error'); return; }
      const when = WM.stamp(), mime = MediaRecorder.isTypeSupported?.(recst.fmt) ? recst.fmt : '';
      const list = [...chans().filter(armed).map(c => [c, c.name]), [null, 'MIX']];
      recst.on = true; recst.at = Date.now(); recst.marks = []; recst.items = [];
      for (const [k, [ch, name]] of list.entries()) {
        let stream;
        if (ch) { const d = ctx.createMediaStreamDestination(); ch.afvGain.connect(d); ch._recTap = d; stream = d.stream; }
        else stream = a.dest.stream;
        try {
          const r = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 192000 });
          const fname = `WebMix-${when}-A${String(k + 1).padStart(2, '0')}-${safeName(name)}.webm`;
          const file = await studio.openRecordFile(fname, r.mimeType || 'audio/webm');
          const it = { ch, name, fname, r, file, done: null };
          r.ondataavailable = e => { if (e.data.size) file.push(e.data); };
          it.done = new Promise(res => { r.onstop = () => file.finish().then(res, () => res({ failed: true })); });
          r.start(1000);
          recst.items.push(it);
        } catch (e) { toast(`บันทึก “${name}” ไม่ได้: ${e.message}`, 'warn'); }
      }
      if (!recst.items.length) { recst.on = false; return; }
      recst.when = when;
      toast(`เริ่มบันทึกเสียงแยก ${recst.items.length} แทร็ก`, 'success');
      if (view === 'rec') paintView();
      paintHead();
    }
    async function recStop() {
      if (!recst.on) return;
      recst.on = false;
      const items = recst.items.splice(0);
      for (const it of items) { try { it.r.stop(); } catch (e) {} }
      await Promise.all(items.map(it => it.done));
      for (const it of items) if (it.ch?._recTap) { try { it.ch.afvGain.disconnect(it.ch._recTap); } catch (e) {} it.ch._recTap = null; }
      if (recst.marks.length) {
        const txt = 'เวลา,มาร์กเกอร์\n' + recst.marks.map((m, i) => `${fmtT(m)},M${i + 1}`).join('\n') + '\n';
        try { const f = await studio.openRecordFile(`WebMix-${recst.when}-markers.csv`, 'text/csv'); f.push(new Blob([txt], { type: 'text/csv' })); await f.finish(); } catch (e) {}
      }
      recst.last = items.map(it => it.fname);
      toast(`บันทึกเสียงแยก ${items.length} แทร็กแล้ว${recst.marks.length ? ` · มาร์กเกอร์ ${recst.marks.length} จุด` : ''}`, 'success', 6000);
      if (view === 'rec') paintView();
      paintHead();
    }
    const fmtT = ms => { const s = Math.floor(ms / 1000); return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
    function recMark() { if (!recst.on) return; recst.marks.push(Date.now() - recst.at); toast(`มาร์กเกอร์ M${recst.marks.length} · ${fmtT(Date.now() - recst.at)}`); if (view === 'rec') paintView(); }
    function viewRec(box) {
      const pad = studio.padChannel();
      box.innerHTML = `<div class="mxv mxv-rec">
        <section class="mxv-recm">
          <div class="mxv-rech"><button type="button" class="mxv-recb" aria-pressed="${recst.on}" aria-label="${recst.on ? 'หยุดบันทึกเสียงแยก' : 'เริ่มบันทึกเสียงแยก'}"><i></i></button>
            <div><b class="mono mxv-rect">${recst.on ? fmtT(Date.now() - recst.at) : '00:00:00'}</b><small>${recst.on ? `กำลังบันทึก ${recst.items.length} แทร็ก · WebM/Opus 192 kbps` : 'บันทึกเสียงแต่ละช่องเป็นไฟล์แยก + มิกซ์รวม สำหรับตัดต่อทีหลัง'}</small></div>
            <button type="button" class="mxp-sm mxv-mk" ${recst.on ? '' : 'disabled'}>+ มาร์กเกอร์ (M)</button></div>
          <div class="mxv-tracks">${chans().map(c => `<div class="mxv-trk" data-id="${c.id}"><button type="button" class="mxp-t red" aria-pressed="${armed(c)}" ${recst.on ? 'disabled' : ''} aria-label="เปิดบันทึก ${esc(c.name)}">R</button><span translate="no">${esc(c.name)}</span><span class="mxv-bm"><i data-lv="${c.id}"></i></span></div>`).join('')}
            <div class="mxv-trk"><button type="button" class="mxp-t red" aria-pressed="true" disabled aria-label="มิกซ์รวมบันทึกเสมอ">R</button><span>MIX (มาสเตอร์)</span><span class="mxv-bm"><i data-lv="master"></i></span></div></div>
          <p class="mxv-note">${recst.last ? `ไฟล์ล่าสุด: ${recst.last.length} ไฟล์ · ${esc(recst.last[0])} …` : 'ไฟล์เก็บที่โฟลเดอร์บันทึกเดียวกับวิดีโอ (แอปบนคอมพิวเตอร์) หรือดาวน์โหลดในเบราว์เซอร์'}${recst.marks.length ? ` · มาร์กเกอร์ ${recst.marks.length} จุด` : ''}</p>
        </section>
        <section class="mxv-pads"><div class="mxv-sec"><h3>เสียงเอฟเฟกต์ / Jingle</h3><span class="mxv-note">ปุ่มเดียวกับแผงเสียงเอฟเฟกต์ใต้มิกเซอร์</span></div>
          ${pad ? `<div class="mxv-padg">${pad.pads.map((p, i) => `<button type="button" class="mxv-pad ${p ? '' : 'is-empty'}" data-pad="${i}" aria-pressed="${pad.playingPad(i)}" style="--c:${p ? p.color : 'var(--line-2)'}"><small class="mono">${i + 1}</small><b translate="no">${p ? esc(p.name) : '+'}</b></button>`).join('')}</div>`
            : `<p class="mxv-note">ยังไม่มีแผงเสียงเอฟเฟกต์</p><button type="button" class="mxp-sm mxv-addpad">${icon('plus')} สร้างแผงเสียงเอฟเฟกต์</button>`}</section></div>`;
      $('.mxv-recb', box).addEventListener('click', () => recst.on ? recStop() : recStart());
      $('.mxv-mk', box).addEventListener('click', recMark);
      for (const t of $$('.mxv-trk[data-id] .mxp-t', box)) t.addEventListener('click', e => { const ch = chans().find(c => c.id === e.target.closest('[data-id]').dataset.id); if (ch) { ch._arm = !armed(ch); e.target.setAttribute('aria-pressed', String(armed(ch))); } });
      box.onclick = e => {
        const b = e.target.closest('[data-pad]');
        if (b && pad) { studio.padFire(pad, +b.dataset.pad); setTimeout(() => view === 'rec' && paintView(), 60); }
        if (e.target.closest('.mxv-addpad')) studio.addSoundPad();
      };
    }

    // ---- คลังพรีเซ็ตช่องเสียง ----
    const EQZ = { lowCut: false, lowCutHz: 80, low: 0, lmid: 0, lmidHz: 400, lmidQ: 1, mid: 0, midHz: 1000, midQ: 1, high: 0, eqOff: false };
    const BUILTIN = [
      ['ไมค์ผู้ชาย', 'เสียงพูด', 'ตัดเสียงอู้ เพิ่มความชัดช่วง 3 kHz', { lowCut: true, lowCutHz: 90, lmid: -3, lmidHz: 300, lmidQ: 1.2, mid: 3, midHz: 3200, midQ: 1, high: 1.5, comp: true, threshold: -18, ratio: 3, attack: 10, release: 120, gate: true, gateDb: -50 }],
      ['ไมค์ผู้หญิง', 'เสียงพูด', 'ตัดย่านต่ำสูงขึ้น เพิ่มความใสไม่ให้ ส ซ แหลม', { lowCut: true, lowCutHz: 120, lmid: -2, lmidHz: 400, mid: 2, midHz: 4000, high: 0.5, comp: true, threshold: -20, ratio: 3, attack: 10, release: 120, gate: true, gateDb: -50 }],
      ['พอดแคสต์อบอุ่น', 'เสียงพูด', 'เสียงหนา นุ่ม ใกล้ไมค์ แบบรายการวิทยุ', { lowCut: true, lowCutHz: 70, low: 2, high: -1, comp: true, threshold: -22, ratio: 4, attack: 15, release: 150, gate: false }],
      ['แขกออนไลน์', 'ออนไลน์', 'เสียงจากคอลมักบาง เติมย่านกลาง ตัดเสียงทุ้ม', { lowCut: true, lowCutHz: 150, mid: 3, midHz: 1200, high: -2, comp: true, threshold: -20, ratio: 4, attack: 8, release: 150, gate: true, gateDb: -55 }],
      ['เพลงประกอบ', 'เพลง', 'เว้นย่านเสียงพูด และลดเองเมื่อมีคนพูด', { mid: -3, midHz: 2500, midQ: 0.8, comp: false, gate: false, duck: true, duckDb: -12, duckThr: -40, duckBy: 'voice' }],
      ['วิดีโอ / คลิป', 'เพลง', 'ไม่ปรับเสียง ใช้ AFV ตามภาพ', { comp: false, gate: false }],
      ['กีตาร์โปร่ง', 'ดนตรี', 'ลดเสียงก้องในตัว เติมประกายย่านสูง', { lowCut: true, lowCutHz: 80, lmid: -2, lmidHz: 200, high: 3, comp: true, threshold: -16, ratio: 2, attack: 20, release: 200, gate: false }],
      ['เกมสตรีม', 'ออนไลน์', 'เสียงเกมไม่กลบเสียงพูด', { mid: -2, midHz: 2000, comp: false, gate: false, duck: true, duckDb: -8, duckThr: -40, duckBy: 'voice' }]
    ];
    const userPresets = () => { const s = store.get('mxpPresets', []); return Array.isArray(s) ? s.slice(0, 40) : []; };
    const pscope = store.get('mxpPScope', { eq: true, dyn: true, duck: true, trim: false });
    let pcat = 'ทั้งหมด', pq = '', psel = 0;
    const allPresets = () => [...BUILTIN.map(p => ({ name: p[0], cat: p[1], desc: p[2], fx: p[3], builtin: true })), ...userPresets().map(p => ({ ...p, cat: 'ของฉัน' }))];
    const EQ_KEYS = Object.keys(EQZ), DYN_KEYS = ['comp', 'threshold', 'ratio', 'attack', 'release', 'gate', 'gateDb'], DUCK_KEYS = ['duck', 'duckDb', 'duckThr', 'duckBy'];
    function applyPreset(ch, p) {
      const base = { ...EQZ, comp: false, threshold: -18, ratio: 4, attack: 5, release: 150, gate: false, gateDb: -50, duck: false, duckDb: -15, duckThr: -40, duckBy: 'voice', ...p.fx };
      const keys = [...(pscope.eq ? EQ_KEYS : []), ...(pscope.dyn ? DYN_KEYS : []), ...(pscope.duck ? DUCK_KEYS : [])];
      for (const k of keys) if (base[k] !== undefined) ch.fx[k] = base[k];
      if (pscope.trim && typeof p.trim === 'number') { ch.trim = p.trim; studio.audio.applyTrim(ch); }
      studio.audio.ensure(); studio.audio.applyFx(ch);
      studio.renderMixer();
      toast(keys.length || pscope.trim ? `โหลดพรีเซ็ต “${p.name}” ลง “${ch.name}” แล้ว` : 'เลือกอย่างน้อย 1 ส่วนที่จะโหลด', keys.length || pscope.trim ? 'success' : 'warn');
    }
    function viewPresets(box) {
      const ch = chans().find(c => c.id === sel) || chans()[0];
      const cats = ['ทั้งหมด', 'เสียงพูด', 'ออนไลน์', 'เพลง', 'ดนตรี', 'ของฉัน'];
      const list = allPresets().map((p, i) => [p, i]).filter(([p]) => (pcat === 'ทั้งหมด' || p.cat === pcat) && (!pq || (p.name + p.desc).toLowerCase().includes(pq.toLowerCase())));
      const cur = allPresets()[psel] || allPresets()[0];
      const tags = f => [f.lowCut ? `HPF ${f.lowCutHz}` : '', f.comp ? `CMP ${f.ratio}:1` : '', f.gate ? 'GATE' : '', f.duck ? 'DUCK' : ''].filter(Boolean);
      box.innerHTML = `<div class="mxv mxv-pre">
        <section><div class="mxv-bar"><input class="input mxv-q" type="search" placeholder="ค้นหาพรีเซ็ต" aria-label="ค้นหาพรีเซ็ต" value="${esc(pq)}"><div class="mxp-seg">${cats.map(c => `<button type="button" data-cat="${c}" aria-pressed="${c === pcat}">${c}</button>`).join('')}</div></div>
          <div class="mxv-plist">${list.length ? list.map(([p, i]) => `<button type="button" class="mxv-pi" data-pi="${i}" aria-pressed="${i === psel}"><b translate="no">${esc(p.name)}</b><small>${esc(p.cat)}</small><span>${tags(p.fx).map(t => `<em>${t}</em>`).join('')}</span></button>`).join('') : '<p class="mxv-note">ไม่พบพรีเซ็ตที่ตรงกับคำค้น</p>'}</div></section>
        <aside class="mxv-pd"><small>${esc(cur.cat)}</small><h3 translate="no">${esc(cur.name)}</h3><p class="mxv-note">${esc(cur.desc || '')}</p>
          <div class="mxv-scope"><span class="mxv-l">โหลดส่วนไหน</span>${[['eq', 'EQ'], ['dyn', 'ไดนามิกส์'], ['duck', 'ดั๊กกิ้ง'], ['trim', 'Trim']].map(([k, n]) => `<button type="button" class="mxp-t" data-sc="${k}" aria-pressed="${!!pscope[k]}">${n}</button>`).join('')}</div>
          <p class="mxv-note">ช่องที่จะโหลด: <b translate="no">${ch ? esc(ch.name) : '—'}</b> (กดชื่อช่องในมุมมองมิกเซอร์เพื่อเลือก)</p>
          <div class="mxv-pact"><button type="button" class="btn btn-sm mxv-save" ${ch ? '' : 'disabled'}>บันทึกช่องนี้เป็นพรีเซ็ต</button>${cur.builtin ? '' : '<button type="button" class="btn btn-sm mxv-del">ลบพรีเซ็ตนี้</button>'}<button type="button" class="btn btn-sm btn-primary mxv-load" ${ch ? '' : 'disabled'}>โหลดพรีเซ็ต</button></div></aside></div>`;
      const q = $('.mxv-q', box);
      q.addEventListener('input', () => { pq = q.value; const pos = q.selectionStart; paintView(); const nq = $('.mxv-q', root); nq.focus(); nq.setSelectionRange(pos, pos); });
      box.onclick = e => {
        const c = e.target.closest('[data-cat]'), pi = e.target.closest('[data-pi]'), sc = e.target.closest('[data-sc]');
        if (c) { pcat = c.dataset.cat; paintView(); }
        else if (pi) { psel = +pi.dataset.pi; paintView(); }
        else if (sc) { pscope[sc.dataset.sc] = !pscope[sc.dataset.sc]; store.set('mxpPScope', pscope); paintView(); }
        else if (e.target.closest('.mxv-load') && ch) applyPreset(ch, cur);
        else if (e.target.closest('.mxv-save') && ch) {
          const u = userPresets();
          if (u.length >= 40) return toast('เก็บพรีเซ็ตได้สูงสุด 40 รายการ', 'warn');
          const fx = {}; for (const k of [...EQ_KEYS, ...DYN_KEYS, ...DUCK_KEYS]) fx[k] = ch.fx[k];
          u.push({ name: ch.name.slice(0, 30), desc: `บันทึกจาก “${ch.name}”`, fx, trim: ch.trim || 0 });
          store.set('mxpPresets', u); psel = allPresets().length - 1; pcat = 'ของฉัน';
          toast(`บันทึกพรีเซ็ต “${ch.name}” แล้ว`, 'success'); paintView();
        } else if (e.target.closest('.mxv-del') && !cur.builtin) {
          const u = userPresets(); u.splice(psel - BUILTIN.length, 1); store.set('mxpPresets', u); psel = 0; paintView();
        }
      };
    }

    // ---- หูฟังแขกออนไลน์ (ฝั่งสตูดิโอ) ----
    function viewGuests(box) {
      const guests = studio.inputs.filter(i => i.type === 'guest' && studio.audio.mm.has(i.id));
      box.innerHTML = `<div class="mxv"><p class="mxv-note">แขกแต่ละคนได้ยิน “ทุกเสียงยกเว้นตัวเอง” (mix-minus) — ปรับแยกให้แต่ละคนได้ที่นี่ หรือให้แขกปรับเองจากปุ่ม “หูฟังของฉัน” ในหน้าเข้าร่วม</p>
        ${guests.length ? guests.map(g => `<section class="mxv-guest" data-g="${g.id}"><div class="mxv-sec"><h3 translate="no">${esc(g.name)}</h3><button type="button" class="mxp-sm" data-reset>คืนค่าเดิม</button></div>
          <div class="mxv-grid">${guestList(g).map(c => `<div class="mxv-card" data-k="${esc(c.k)}"><b translate="no">${esc(c.name)}</b><input type="range" class="mxv-r" min="-60" max="10" step="0.5" value="${c.db}" aria-label="${esc(c.name)} ในหูฟัง ${esc(g.name)}"><span class="mono mxv-v">${dbTxt(c.db)}</span><div class="mxv-two"><button type="button" class="mxp-b m" aria-pressed="${c.mute}">M</button></div></div>`).join('')}</div></section>`).join('')
        : '<div class="mxp-empty"><b>ยังไม่มีแขกออนไลน์</b><span>เพิ่มแขกจากเมนูเพิ่มแหล่งภาพ → แขกรับเชิญ แล้วส่งลิงก์ให้แขก</span></div>'}</div>`;
      for (const sec2 of $$('.mxv-guest', box)) {
        const g = studio.inputs.find(i => i.id === sec2.dataset.g);
        for (const card of $$('.mxv-card', sec2)) {
          const k = card.dataset.k, r = $('.mxv-r', card), m = $('.mxp-b', card);
          const cur = () => studio.audio.mm.get(g.id)?.levels[k] || { db: 0, mute: false };
          r.addEventListener('input', () => { setGuestLevel(g, k, { db: +r.value, mute: cur().mute }); $('.mxv-v', card).textContent = dbTxt(+r.value); });
          m.addEventListener('click', () => { const v = cur(); setGuestLevel(g, k, { db: v.db, mute: !v.mute }); m.setAttribute('aria-pressed', String(!v.mute)); });
        }
        $('[data-reset]', sec2).addEventListener('click', () => { guestMsg(g, { type: 'mix-reset' }); paintView(); });
      }
    }

    // ---- Meter bridge: หน้าต่างแยกสำหรับจอที่สอง ----
    let bridge = null;
    function openBridge() {
      if (bridge && !bridge.closed) { bridge.focus(); return; }
      const w = window.open('about:blank', 'webmix-meter-bridge', 'width=1100,height=520');
      if (!w) { toast('เบราว์เซอร์บล็อกหน้าต่างใหม่ — อนุญาต Pop-up สำหรับเว็บนี้ก่อน', 'warn'); return; }
      const cs = getComputedStyle(document.documentElement), v = n => cs.getPropertyValue(n).trim();
      w.document.open();
      w.document.write(`<!DOCTYPE html><html lang="th"><head><meta charset="utf-8"><title>WebMix — Meter bridge</title><style>
        :root{--bg:${v('--bg')};--panel:${v('--panel-2')};--line:${v('--line')};--text:${v('--text')};--muted:${v('--muted')};--pgm:${v('--pgm')};--pvw:${v('--pvw')};--acc:${v('--accent')}}
        html,body{margin:0;height:100%;background:var(--bg);color:var(--text);font:13px Inter,"IBM Plex Sans Thai",system-ui,sans-serif}
        body{display:flex;flex-direction:column}header{display:flex;align-items:center;gap:14px;padding:10px 16px;border-bottom:1px solid var(--line)}
        h1{margin:0;font-size:14px}.clk{margin-left:auto;font:700 15px ui-monospace,monospace}.air{padding:3px 9px;border-radius:3px;background:var(--pgm);color:#fff;font-weight:800;font-size:11px;letter-spacing:.1em}
        main{flex:1;min-height:0;display:flex;gap:6px;padding:14px 16px}.col{flex:1;min-width:0;display:flex;flex-direction:column;align-items:center;gap:6px}
        .m{position:relative;flex:1;width:min(30px,70%);background:#0f0f11;border-radius:2px;box-shadow:inset 0 0 0 1px #000;overflow:hidden}
        .m b{position:absolute;inset:0;transform-origin:bottom;transform:scaleY(0);background:linear-gradient(0deg,#1f9d4c 0,#22c55e 70%,#e8c23d 82%,#ef4444 95%)}
        .m em{position:absolute;left:0;right:0;height:2px;background:#fff}.pk{font:700 11px ui-monospace,monospace;color:var(--muted)}.pk.hot{color:var(--pgm)}
        .nm{max-width:100%;padding:3px 6px;border-radius:2px;background:var(--panel);border-top:2px solid var(--acc);font-size:11px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .col.ms .m{width:min(44px,80%)}.col.ms .nm{border-top-color:var(--pgm)}
        footer{display:flex;gap:18px;align-items:center;padding:10px 16px;border-top:1px solid var(--line);color:var(--muted)}footer b{color:var(--text);font:700 16px ui-monospace,monospace;margin-left:6px}
        button{margin-left:auto;height:28px;padding:0 12px;border:1px solid var(--line);border-radius:3px;background:var(--panel);color:var(--text);font:inherit;cursor:pointer}
      </style></head><body><header><h1>Meter bridge</h1><span class="air" hidden>ON AIR</span><span class="clk"></span></header><main></main>
      <footer><span>LUFS-S<b class="ls">--.-</b></span><span>LUFS-I<b class="li">--.-</b></span><span>เป้าหมาย<b class="lt"></b></span><span class="hint">ตัวเลขแดงค้าง = เคยดังเกิน −1 dB</span><button type="button" class="clr">ล้างค่าพีค</button></footer></body></html>`);
      w.document.close();
      bridge = w;
      bridge.sig = '';
      w.document.querySelector('.clr').addEventListener('click', () => { for (const c of chans()) c._hot = false; studio.audio.masterStrip._hot = false; });
      toast('เปิด Meter bridge แล้ว — ลากหน้าต่างไปจอที่สอง');
    }
    function bridgeTick() {
      if (!bridge) return;
      if (bridge.closed) { bridge = null; return; }
      const d = bridge.document, main = d.querySelector('main');
      if (!main) return;
      const list = [...chans(), studio.audio.masterStrip];
      const s = sig();
      if (bridge.sig !== s) {
        bridge.sig = s;
        main.innerHTML = list.map((c, i) => `<div class="col${i === list.length - 1 ? ' ms' : ''}"><div class="m"><b></b><em></em></div><span class="pk"></span><span class="nm"></span></div>`).join('');
        [...main.children].forEach((col, i) => { col.querySelector('.nm').textContent = i === list.length - 1 ? 'MASTER' : list[i].name; });
      }
      [...main.children].forEach((col, i) => {
        const c = list[i];
        if (!c) return;
        if (c.peak > -1) c._hot = true;
        col.querySelector('b').style.transform = `scaleY(${mpct(c.level).toFixed(3)})`;
        const em = col.querySelector('em'); em.style.bottom = `${(mpct(c.peak) * 100).toFixed(1)}%`;
        const pk = col.querySelector('.pk'); pk.textContent = c.peak > -59 ? signed(c.peak) : '−∞'; pk.classList.toggle('hot', !!c._hot);
      });
      const L = studio.lufs, now = new Date();
      d.querySelector('.clk').textContent = now.toTimeString().slice(0, 8);
      d.querySelector('.air').hidden = !studio.isOnAir;
      d.querySelector('.ls').textContent = lu(L.s); d.querySelector('.li').textContent = lu(L.i); d.querySelector('.lt').textContent = L.target;
    }

    // ---- ทอล์กแบ็ก: กดค้างพูด → ทีมงาน (รีโมต) + หูฟัง MON + แขกออนไลน์ ----
    const talkDest = { mon1: true, mon2: false, guests: false, ...(store.get('mxpTalk', {}) || {}) };
    const talkLinks = new Map();
    function talkRoute() {
      const rc = studio.remoteCtl, src = rc?.talkMicGain;
      if (!src || !ensureEngine()) return;
      const want = new Map();
      if (talkDest.mon1) want.set('mon1', eng.bus.mon1.in);
      if (talkDest.mon2) want.set('mon2', eng.bus.mon2.in);
      if (talkDest.guests) for (const [id, m] of studio.audio.mm) want.set('g:' + id, m.bus);
      for (const [k, node] of talkLinks) if (want.get(k) !== node) { try { src.disconnect(node); } catch (e) {} talkLinks.delete(k); }
      for (const [k, node] of want) if (!talkLinks.has(k)) { src.connect(node); talkLinks.set(k, node); }
    }
    async function talk(on) {
      const rc = studio.remoteCtl;
      if (!rc) return;
      await rc.hostTalk(on);
      talkRoute();
      const b = root && $('.mxt-btn', root);
      if (b) { b.setAttribute('aria-pressed', String(!!rc.hostTalking)); $('.mxt-txt', b).textContent = rc.hostTalking ? 'กำลังพูด' : 'TALK'; }
    }
    function paneTalk(pane) {
      const rc = studio.remoteCtl;
      pane.innerHTML = `<div class="mxt">
        <button type="button" class="mxt-btn" aria-pressed="${!!rc?.hostTalking}">${icon('mic')}<span class="mxt-txt">${rc?.hostTalking ? 'กำลังพูด' : 'TALK'}</span><small>กดค้าง หรือกด T ค้าง</small></button>
        <div class="mxt-d"><span class="mxv-l">พูดไปที่</span>
          <button type="button" class="mxp-t" aria-pressed="true" disabled>ทีมงาน (รีโมต)</button>
          ${[['mon1', `MON 1 · ${busCfg.mon1.name}`], ['mon2', `MON 2 · ${busCfg.mon2.name}`], ['guests', 'แขกออนไลน์ทุกคน']].map(([k, n]) => `<button type="button" class="mxp-t" data-td="${k}" aria-pressed="${!!talkDest[k]}" translate="no">${esc(n)}</button>`).join('')}</div>
        <p class="mxv-note">เสียงทอล์กแบ็กไม่เข้าสตรีมและไฟล์บันทึก · MON ต้องเลือกอุปกรณ์ปลายทางที่แท็บ “ปลายทาง MON”</p></div>`;
      const b = $('.mxt-btn', pane);
      const down = e => { e.preventDefault(); b.setPointerCapture?.(e.pointerId); talk(true); };
      const up = () => { if (rc?.hostTalking) talk(false); };
      b.addEventListener('pointerdown', down); b.addEventListener('pointerup', up); b.addEventListener('pointercancel', up); b.addEventListener('lostpointercapture', up);
      b.addEventListener('keydown', e => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); talk(true); } });
      b.addEventListener('keyup', e => { if (e.key === ' ' || e.key === 'Enter') up(); });
      pane.querySelector('.mxt-d').addEventListener('click', e => { const t = e.target.closest('[data-td]'); if (!t) return; talkDest[t.dataset.td] = !talkDest[t.dataset.td]; store.set('mxpTalk', talkDest); t.setAttribute('aria-pressed', String(talkDest[t.dataset.td])); talkRoute(); });
    }

    // ---- ปลายทางของ MON 1 / MON 2 ----
    async function paneOuts(pane) {
      let devs = [];
      try { devs = (await navigator.mediaDevices?.enumerateDevices?.() || []).filter(d => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default'); } catch (e) {}
      if (!root || tab !== 'outs') return;
      const canPick = 'setSinkId' in HTMLMediaElement.prototype;
      pane.innerHTML = `<div class="mxo">${['mon1', 'mon2'].map(id => { const c = busCfg[id]; return `<div class="mxo-b" data-b="${id}">
        <b>${id === 'mon1' ? 'MON 1' : 'MON 2'}</b><input class="input mxo-n" maxlength="24" value="${esc(c.name)}" aria-label="ชื่อ ${id === 'mon1' ? 'MON 1' : 'MON 2'}">
        <select class="select mxo-o" aria-label="อุปกรณ์ปลายทาง"><option value="off" ${c.out === 'off' ? 'selected' : ''}>ปิด (ไม่ส่งออก)</option><option value="" ${c.out === '' ? 'selected' : ''}>ลำโพง/หูฟังหลักของเครื่อง</option>
          ${canPick ? devs.map(d => `<option value="${esc(d.deviceId)}" ${d.deviceId === c.out ? 'selected' : ''}>${esc(d.label || 'อุปกรณ์เสียง')}</option>`).join('') : ''}</select>
        <input type="range" class="mxo-r" min="-30" max="6" step="0.5" value="${c.db}" aria-label="ระดับ ${id === 'mon1' ? 'MON 1' : 'MON 2'}"><span class="mono mxo-v">${signed(c.db)} dB</span>
        <button type="button" class="mxp-b m" aria-pressed="${!!c.mute}">M</button><span class="mxv-bm" data-bm="${id}"><i></i></span></div>`; }).join('')}
        <p class="mxv-note">${canPick ? 'เลือกช่องหูฟังของออดิโออินเทอร์เฟซ (เช่น Output 3/4) ให้พิธีกรได้ยินมิกซ์ของตัวเอง · ไม่เห็นชื่ออุปกรณ์ = อนุญาตไมค์ก่อน' : 'เบราว์เซอร์นี้เลือกอุปกรณ์ปลายทางไม่ได้ — ใช้ได้เฉพาะลำโพงหลักของเครื่อง'}</p></div>`;
      for (const el of $$('.mxo-b', pane)) {
        const id = el.dataset.b, c = busCfg[id];
        const apply = () => { studio.audio.ensure(); ensureEngine(); applyBus(id); saveBus(); };
        $('.mxo-n', el).addEventListener('change', e => { c.name = e.target.value.trim().slice(0, 24) || (id === 'mon1' ? 'MON 1' : 'MON 2'); saveBus(); });
        $('.mxo-o', el).addEventListener('change', e => { c.out = e.target.value; apply(); });
        $('.mxo-r', el).addEventListener('input', e => { c.db = +e.target.value; $('.mxo-v', el).textContent = `${signed(c.db)} dB`; apply(); });
        $('.mxp-b', el).addEventListener('click', e => { c.mute = !c.mute; e.currentTarget.setAttribute('aria-pressed', String(c.mute)); apply(); });
      }
    }
    const busLevel = id => { const e = eng.bus[id]; if (!e) return -90; const buf = busLevel.b || (busLevel.b = new Float32Array(512)); e.an.getFloatTimeDomainData(buf); let p = 0; for (let i = 0; i < buf.length; i++) { const x = Math.abs(buf[i]); if (x > p) p = x; } return p > 0 ? 20 * Math.log10(p) : -90; };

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
      $('.mxp-recw', root).hidden = !recst.on;
    }

    function build() {
      root.innerHTML = `
        <header class="mxp-head">
          <h1>เสียง <span>AUDIO MIXER</span></h1>
          <span class="mxp-chip mono"></span>
          <span class="mxp-oscw" hidden>สัญญาณทดสอบเปิดอยู่</span>
          <span class="mxp-recw" hidden>● REC แยกแทร็ก</span>
          <div class="mxp-views mxp-seg" role="group" aria-label="มุมมอง">${VIEWS.map(([k, n]) => `<button type="button" data-v="${k}" aria-pressed="${k === view}">${n}</button>`).join('')}</div>
          <div class="mxp-hr">
            <button type="button" class="mxp-sm mxp-br" title="เปิดมิเตอร์ทุกช่องในหน้าต่างแยก สำหรับจอที่สอง">Meter bridge</button>
            <button type="button" class="mxp-sm mxp-solo" hidden>ยกเลิก Solo ทั้งหมด</button>
            <button type="button" class="mxp-t mxp-mon" aria-pressed="false" title="ฟังเสียงผ่านลำโพง/หูฟังของเครื่องนี้">${icon('headphones')} ฟังเสียง</button>
            <button type="button" class="mxp-sm mxp-add">${icon('plus')} เพิ่มแหล่งเสียง</button>
            <button type="button" class="mxp-x" aria-label="ปิดแผงเสียง (Esc)">${icon('x')}</button>
          </div>
        </header>
        <div class="mxp-body"><section class="mxp-strips" aria-label="ช่องเสียง"></section><aside class="mxp-master" aria-label="มาสเตอร์"></aside></div>
        <footer class="mxp-foot"></footer>`;
      $('.mxp-x', root).addEventListener('click', close);
      $('.mxp-views', root).addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (b) setView(b.dataset.v); });
      $('.mxp-br', root).addEventListener('click', openBridge);
      $('.mxp-mon', root).addEventListener('click', () => studio.audio.setMonitor(!studio.audio.monitorOn));
      $('.mxp-solo', root).addEventListener('click', () => { for (const c of studio.audio.channels) c.solo = false; studio.audio.applySolo(); studio.renderMixer(); });
      $('.mxp-add', root).addEventListener('click', () => document.querySelector('[data-action=add-audio]')?.click());
      buildMaster();
      paintView();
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

    function onKeyUp(e) { if ((e.key === 't' || e.key === 'T') && studio.remoteCtl?.hostTalking && !e.target.closest?.('input, textarea, select')) talk(false); }
    function onKey(e) {
      const typing = e.target.closest?.('input, textarea, select, [contenteditable]');
      if (root && !typing && !e.repeat && (e.key === 't' || e.key === 'T') && !document.querySelector('.modal')) { e.preventDefault(); e.stopPropagation(); talk(true); return; }
      if (root && !typing && (e.key === 'm' || e.key === 'M') && recst.on && !document.querySelector('.modal')) { e.preventDefault(); e.stopPropagation(); recMark(); return; }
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
      document.addEventListener('keyup', onKeyUp, true);
      $('.mxp-x', root).focus();
    }
    function close() {
      if (!root) return;
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('keyup', onKeyUp, true);
      if (studio.remoteCtl?.hostTalking) talk(false);
      root.remove(); root = null; ui.clear();
      returnFocus?.focus?.();
    }

    // เรียกจาก renderMixer: สร้างใหม่เมื่อช่องเปลี่ยน ไม่อย่างนั้นอัปเดตค่าเดิม (ไม่ขัดจังหวะการลากเฟดเดอร์)
    let guestSig = '';
    function sync() {
      // ระบบบัสทำงานแม้แผงปิด: ต่อช่องใหม่เข้า Sends / DCA / Mute group
      if (studio.audio.ctx) for (const c of studio.audio.channels) applySends(c);
      const gs = sig() + '|' + [...studio.audio.mm.keys()].join(',');
      if (gs !== guestSig) { guestSig = gs; for (const inp of studio.inputs) if (inp.type === 'guest') guestPush(inp); if (talkDest.guests) talkRoute(); }
      if (!root) return;
      if (view !== 'mix') { if (sig() !== lastSig) paintView(); }
      else if (sig() !== lastSig) buildStrips();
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
      bridgeTick();
      if (!root || now - at < 33) return;
      at = now;
      if (view !== 'mix') {
        for (const el of $$('[data-bm] i', root)) el.style.transform = `scaleX(${mpct(busLevel(el.parentNode.dataset.bm)).toFixed(3)})`;
        for (const el of $$('[data-lv]', root)) { const c = el.dataset.lv === 'master' ? studio.audio.masterStrip : chans().find(x => x.id === el.dataset.lv); if (c) el.style.transform = `scaleX(${mpct(c.level).toFixed(3)})`; }
        const t = $('.mxv-rect', root); if (t && recst.on) t.textContent = fmtT(Date.now() - recst.at);
      } else if (tab === 'outs') for (const el of $$('[data-bm] i', root)) el.style.transform = `scaleX(${mpct(busLevel(el.parentNode.dataset.bm)).toFixed(3)})`;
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

    const mixPro = { open, close, sync, tick, recall, snapshot, setOsc, osc, get isOpen() { return !!root; }, get scenes() { return scenes(); }, hist,
      cleanSends, applySends, dropChannel, gainOffset, guestLevels, guestMsg, setSend, setView, recStart, recStop, recMark, get rec() { return recst; }, openBridge, get bridge() { return bridge; },
      busCfg, applyBus, ensureEngine, eng, dcas, mgs, saveGroups, reapplyAll, applyPreset, talk, talkDest, talkRoute, busLevel };
    return { mixPro };
  };
})(window.WebMix = window.WebMix || {});
