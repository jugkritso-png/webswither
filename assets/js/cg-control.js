/* แผงควบคุมกราฟิก CG (หน้าต่างแยก) — ผู้คุมรายการแก้ช่องแก้สด ขึ้นจอ / เอาลง ถัดไป และสั่งตัวจับเวลา
   คุยกับหน้าหลักของ WebMix ผ่าน BroadcastChannel `webmix-cgctl:<bus>` (เปิดจากหน้าหลักเท่านั้น) */
(function () {
  'use strict';
  const api = window.WebMixCG;
  const $ = s => document.querySelector(s);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const token = new URLSearchParams(location.search).get('bus') || '';
  const bus = token && /^[a-z\d]{8,64}$/i.test(token) && 'BroadcastChannel' in window ? new BroadcastChannel(`webmix-cgctl:${token}`) : null;
  const send = (type, payload = {}) => { if (bus) bus.postMessage({ type, ...payload }); };

  let st = { sources: [], cursor: null, macroKeys: [] };
  const docs = new Map();          // inputId → เอกสาร CG ล่าสุด
  const drafts = new Map();        // `${inputId}|${elementId}` → ค่าที่พิมพ์ค้างไว้ (ยังไม่ส่ง)
  let sel = null;                  // { inputId, sceneId }
  let lastMsg = 0, connected = false, sigEd = '', sigGrid = '';

  const srcOf = id => st.sources.find(s => s.id === id);
  const sceneOf = (inputId, sceneId) => docs.get(inputId)?.scenes.find(sc => sc.id === sceneId) || null;
  const rundown = () => st.sources.flatMap(s => (docs.get(s.id)?.scenes || []).map(sc => ({ src: s, scene: sc })));
  const isOn = (s, sc) => !!s && s.slot >= 0 && s.onAirSceneId === sc.id;
  const dkey = (inputId, elId) => `${inputId}|${elId}`;

  function toast(text) {
    const t = $('#toast'); t.textContent = text; t.classList.add('show');
    clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), 1800);
  }
  // ค่าที่จะแสดง/วาด: ค่าที่พิมพ์ค้าง (ถ้ามี) ทับค่าจริง
  function draftDoc(inputId, sceneId) {
    const doc = docs.get(inputId); if (!doc) return null;
    let changed = false;
    const scenes = doc.scenes.map(sc => sc.id !== sceneId ? sc : { ...sc, elements: sc.elements.map(el => {
      const k = dkey(inputId, el.id);
      if (!drafts.has(k)) return el;
      changed = true; return { ...el, content: { ...el.content, value: drafts.get(k) } };
    }) });
    return changed ? api.sanitize({ ...doc, scenes }) : doc;
  }
  function timerMap(src) {
    const out = {}, now = Date.now();
    for (const [id, t] of Object.entries(src?.timers || {})) out[id] = t.base + (t.running ? now - t.since : 0);
    return out;
  }
  function paint(canvas, doc, sceneId, opts = {}) {
    if (!canvas || !doc) return;
    const w = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio)), h = Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d');
    if (!opts.keep) ctx.clearRect(0, 0, w, h);
    try { api.draw(ctx, doc, w, h, { sceneId, ...opts }); } catch (e) {}
  }

  /* ---- รายการกราฟิก ---- */
  function nextItem() {
    const list = rundown(), cur = st.cursor;
    const idx = cur ? list.findIndex(r => r.src.id === cur.inputId && r.scene.id === cur.sceneId) : -1;
    return list[idx + 1] || null;
  }
  function renderGrid() {
    const nx = nextItem();
    const sig = JSON.stringify([st.sources.map(s => [s.id, s.name, s.slot, s.onAirSceneId, s.outro, s.rev]), sel, nx && [nx.src.id, nx.scene.id]]);
    if (sig === sigGrid) return; sigGrid = sig;
    const grid = $('#grid');
    if (!st.sources.length) { grid.innerHTML = '<div class="none">ยังไม่มีกราฟิก CG — เพิ่ม CG Studio หรือเปิดไฟล์ CG ที่หน้าหลักของ WebMix</div>'; return; }
    grid.innerHTML = st.sources.map(s => {
      const doc = docs.get(s.id); if (!doc) return '';
      return `<div class="src-h">${esc(s.name)}</div>` + doc.scenes.map(sc => {
        const on = isOn(s, sc), isSel = sel && sel.inputId === s.id && sel.sceneId === sc.id, isNext = nx && nx.src.id === s.id && nx.scene.id === sc.id;
        const tags = (on ? `<span class="t-on">${s.outro ? 'กำลังออก' : '● บนจอ'}</span>` : '') + (isNext && !on ? '<span class="t-next">ถัดไป</span>' : '');
        return `<div class="card${on ? ' on' : ''}${isSel ? ' sel' : ''}" data-in="${esc(s.id)}" data-sc="${esc(sc.id)}" role="button" tabindex="0" aria-label="${esc(sc.name)}">
          <div class="th"><div class="tags">${tags}</div><canvas data-th></canvas></div>
          <div class="nm"><b>${esc(sc.name)}</b>${sc.hotkey ? `<span class="key">${sc.hotkey}</span>` : ''}</div>
          <button class="go" data-go>${on ? '■ เอาลง' : '▶ ขึ้นจอ'}</button></div>`;
      }).join('');
    }).join('');
    paintThumbs();
  }
  function paintThumbs() {
    for (const card of document.querySelectorAll('.card')) {
      const src = srcOf(card.dataset.in), sc = sceneOf(card.dataset.in, card.dataset.sc); if (!src || !sc) continue;
      const on = isOn(src, sc);
      paint(card.querySelector('canvas'), on ? docs.get(src.id) : draftDoc(src.id, sc.id), sc.id, { timers: timerMap(src), time: on && src.airAt ? Date.now() - src.airAt : undefined });
    }
  }

  /* ---- แผงแก้ ---- */
  function renderEditor(force) {
    const src = sel && srcOf(sel.inputId), sc = sel && sceneOf(sel.inputId, sel.sceneId);
    $('#edEmpty').hidden = !!sc; $('#edBody').hidden = !sc;
    if (!sc) return;
    const on = isOn(src, sc), staged = src.staged === sc.id;
    const fields = api.fieldsOf(sc), timers = sc.elements.filter(el => el.type === 'timer');
    const dirty = fields.some(f => drafts.has(dkey(src.id, f.id)));
    $('#edName').textContent = sc.name;
    $('#edSub').textContent = src.name + (sc.hotkey ? ` · ${sc.hotkey}` : '');
    $('#edAir').hidden = !on && !staged; $('#edAir').textContent = on ? (src.outro ? 'กำลังเล่นขาออก' : '● บนจอ') : 'Preview';
    $('#edAir').classList.toggle('pvw', !on && staged);
    $('#pvCap').textContent = on ? (dirty ? 'ตัวอย่างค่าที่แก้ — กดอัปเดตเพื่อให้ขึ้นบนจอ' : 'กราฟิกนี้อยู่บนจอ') : 'ตัวอย่าง (ผู้ชมยังไม่เห็น)';
    const p = $('#primary');
    p.className = 'big' + (on && dirty ? ' upd' : on ? ' down' : '');
    p.textContent = on && dirty ? '⟳ อัปเดตบนจอ' : on ? '■ เอาลง' : '▶ ขึ้นจอ';
    $('#revert').hidden = !dirty;
    const sig = JSON.stringify([src.id, sc.id, fields.map(f => [f.id, f.label, f.kind, f.value, f.column]), timers.map(t => [t.id, t.name, t.content.start, t.content.mode])]);
    if (force || sig !== sigEd) {
      sigEd = sig;
      const box = $('#fields'), focusId = document.activeElement?.dataset?.el;
      box.innerHTML = fields.length ? fields.map(f => {
        const k = dkey(src.id, f.id), v = drafts.has(k) ? drafts.get(k) : f.value, d = drafts.has(k) ? ' dirty' : '';
        const col = f.column ? `<span class="col">↔ ${esc(f.column)}</span>` : '';
        if (f.kind === 'number') return `<div class="fld${d}"><label for="f-${esc(f.id)}">${esc(f.label)}${col}</label><div class="num"><button data-step="-1" data-el="${esc(f.id)}" aria-label="ลด 1">−1</button><input id="f-${esc(f.id)}" data-el="${esc(f.id)}" inputmode="numeric" value="${esc(v)}"><button data-step="1" data-el="${esc(f.id)}" aria-label="เพิ่ม 1">+1</button></div></div>`;
        const area = f.type === 'ticker' || /\n/.test(v);
        return `<div class="fld${d}"><label for="f-${esc(f.id)}">${esc(f.label)}${col}</label>${area ? `<textarea id="f-${esc(f.id)}" data-el="${esc(f.id)}" rows="3">${esc(v)}</textarea>` : `<input id="f-${esc(f.id)}" data-el="${esc(f.id)}" value="${esc(v)}" maxlength="4000">`}</div>`;
      }).join('') : '<p class="tm-note">Scene นี้ยังไม่มีช่องแก้สด — เลือกข้อความใน CG Studio แล้วติ๊ก “ให้แก้ได้ตอนออกอากาศ”</p>';
      if (focusId) box.querySelector(`[data-el="${CSS.escape(focusId)}"]:not(button)`)?.focus();
      $('#timers').innerHTML = timers.map(t => t.content.start === 'manual'
        ? `<div class="tm" data-tm="${esc(t.id)}"><div class="tm-head"><b>${esc(t.name)}</b><span class="tv mono"></span></div>
            <div class="tm-btns"><button class="go" data-ta="toggle"></button><button data-ta="reset">⟲ ตั้งใหม่</button><button data-ta="sub">−10 วิ</button><button data-ta="add">+10 วิ</button></div></div>`
        : `<div class="tm"><div class="tm-head"><b>${esc(t.name)}</b><span class="tv mono"></span></div><p class="tm-note">นับเองเมื่อขึ้นจอ — ตั้ง “เริ่มนับ: เมื่อกดเริ่มเอง” ใน CG Studio เพื่อสั่งจากที่นี่</p></div>`).join('');
    }
    renderData(src, sc);
    tickTimers();
  }
  // แถบข้อมูลจากชีต / ฟีด (ระลอก 3)
  const ago = at => { if (!at) return 'ยังไม่ได้ดึง'; const s = Math.max(0, Math.round((Date.now() - at) / 1000)); return s < 5 ? 'อัปเดตเมื่อกี้' : s < 60 ? `อัปเดต ${s} วิที่แล้ว` : `อัปเดต ${Math.round(s / 60)} นาทีที่แล้ว`; };
  function renderData(src, sc) {
    const box = $('#data'), d = src.data, feeds = src.feeds || {};
    const tickers = sc.elements.filter(el => el.type === 'ticker' && el.content.feed && feeds[el.id]);
    const bound = api.fieldsOf(sc).some(f => f.column);
    const parts = [];
    if (d && (bound || !tickers.length)) {
      const label = d.rows ? `แถว ${d.row + 1} / ${d.rows}` : d.loading ? 'กำลังดึงข้อมูล…' : 'ยังไม่มีข้อมูล';
      parts.push(`<div class="data-row"><b>ข้อมูลจากชีต</b><span class="mono">${esc(label)}</span><span class="sp"></span><button data-dr="-1" aria-label="แถวก่อนหน้า" ${d.rows > 1 ? '' : 'disabled'}>◀</button><button data-dr="1" aria-label="แถวถัดไป" ${d.rows > 1 ? '' : 'disabled'}>▶</button><button data-dref aria-label="ดึงข้อมูลใหม่" title="ดึงข้อมูลใหม่">⟳</button></div>`);
      if (d.cells && d.cells.length) parts.push(`<div class="data-cells">${esc(d.cells.filter(Boolean).slice(0, 6).join(' · '))}</div>`);
      parts.push(`<div class="data-st${d.error ? ' err' : ''}">${esc(d.error || (bound ? ago(d.at) : 'ยังไม่มีช่องที่ผูกกับคอลัมน์ — ตั้งใน CG Studio'))}</div>`);
    }
    for (const el of tickers) {
      const f = feeds[el.id];
      parts.push(`<div class="data-row"><b>${esc(el.name)}</b><span class="data-st">ฟีด · ${f.count ? `${f.count} หัวข้อ` : '—'}</span><span class="sp"></span><button data-dref aria-label="ดึงข้อมูลใหม่" title="ดึงข้อมูลใหม่">⟳</button></div><div class="data-st${f.error ? ' err' : ''}">${esc(f.error || `${ago(f.at)} · ดึงใหม่ทุก ${f.every} นาที`)}</div>`);
    }
    const html = parts.join('');
    box.hidden = !html;
    if (box.innerHTML !== html) box.innerHTML = html;
  }
  function tickTimers() {
    const src = sel && srcOf(sel.inputId), sc = sel && sceneOf(sel.inputId, sel.sceneId);
    if (!sc) return;
    const map = timerMap(src), on = isOn(src, sc);
    document.querySelectorAll('#timers .tm').forEach((box, i) => {
      const el = sc.elements.filter(e => e.type === 'timer')[i]; if (!el) return;
      const ms = Number.isFinite(map[el.id]) ? map[el.id] : el.content.start === 'manual' ? 0 : on && src.airAt ? Date.now() - src.airAt : 0;
      const tv = box.querySelector('.tv'); tv.textContent = api.timerState(el.content, ms).text;
      const run = !!src.timers?.[el.id]?.running;
      tv.classList.toggle('run', run);
      const b = box.querySelector('[data-ta=toggle]'); if (b) b.textContent = run ? '⏸ หยุด' : '▶ เริ่ม';
    });
  }
  function commit() {
    if (!sel) return;
    const sc = sceneOf(sel.inputId, sel.sceneId); if (!sc) return;
    for (const f of api.fieldsOf(sc)) {
      const k = dkey(sel.inputId, f.id);
      if (drafts.has(k)) { send('field', { inputId: sel.inputId, sceneId: sc.id, elementId: f.id, value: drafts.get(k) }); drafts.delete(k); }
    }
  }
  function select(inputId, sceneId) { sel = { inputId, sceneId }; sigEd = ''; sigGrid = ''; renderAll(); }

  function renderTop() {
    const on = rundown().filter(r => isOn(r.src, r.scene));
    $('#tally').textContent = on.length ? `ออกอากาศ ${on.length} กราฟิก` : 'ไม่มีกราฟิกบนจอ';
    $('#tally').classList.toggle('on', on.length > 0);
    $('#onList').textContent = on.length ? on.map(r => r.scene.name).join(' · ') : 'ไม่มีกราฟิกบนจอ';
    $('.stage').classList.toggle('on', on.length > 0);
    const list = rundown();
    $('#next').disabled = $('#prev').disabled = !list.length || !connected;
    $('#clearAll').disabled = !on.length || !connected;
    const conn = $('#conn');
    conn.textContent = connected ? 'เชื่อมต่อ WebMix แล้ว' : 'ไม่ได้เชื่อมต่อ'; conn.className = 'conn ' + (connected ? 'ok' : 'bad');
  }
  function renderAll(force) {
    if (sel && !sceneOf(sel.inputId, sel.sceneId)) sel = null;
    if (!sel) { const first = rundown()[0]; if (first) sel = { inputId: first.src.id, sceneId: first.scene.id }; }
    renderTop(); renderGrid(); renderEditor(force);
  }

  /* ---- ภาพบนจอ + แอนิเมชัน ---- */
  function frame() {
    const mon = $('#mon');
    const list = rundown().filter(r => isOn(r.src, r.scene));
    const w = Math.max(1, Math.round(mon.clientWidth * devicePixelRatio)), h = Math.max(1, Math.round(mon.clientHeight * devicePixelRatio));
    if (mon.width !== w || mon.height !== h) { mon.width = w; mon.height = h; }
    mon.getContext('2d').clearRect(0, 0, w, h);
    for (const r of list) paint(mon, docs.get(r.src.id), r.scene.id, { keep: true, timers: timerMap(r.src), time: r.src.airAt ? Date.now() - r.src.airAt : undefined, outTime: r.src.outAt ? Date.now() - r.src.outAt : undefined });
    if (sel) {
      const src = srcOf(sel.inputId), sc = sceneOf(sel.inputId, sel.sceneId);
      if (src && sc) paint($('#pv'), draftDoc(src.id, sc.id), sc.id, { timers: timerMap(src), time: isOn(src, sc) && src.airAt ? Date.now() - src.airAt : undefined });
    }
    if (frame.n++ % 15 === 0) { paintThumbs(); tickTimers(); }
    requestAnimationFrame(frame);
  }
  frame.n = 0;
  setInterval(() => { $('#clock').textContent = new Date().toLocaleTimeString('en-GB', { hour12: false }); }, 250);

  /* ---- รับสถานะจาก WebMix ---- */
  if (bus) bus.onmessage = e => {
    const m = e.data; if (!m || typeof m !== 'object') return;
    lastMsg = Date.now();
    if (!connected) { connected = true; $('#banner').hidden = true; }
    if (m.type === 'pong') { renderTop(); return; }
    if (m.type !== 'state') return;
    for (const [id, d] of Object.entries(m.docs || {})) docs.set(id, api.sanitize(d));
    st = { sources: Array.isArray(m.sources) ? m.sources : [], cursor: m.cursor || null, macroKeys: m.macroKeys || [] };
    for (const id of [...docs.keys()]) if (!srcOf(id)) docs.delete(id);
    // ค่าที่พิมพ์ค้างแต่ช่องหายไปแล้ว → ทิ้ง
    for (const k of [...drafts.keys()]) { const [inputId, elId] = k.split('|'); if (!docs.get(inputId)?.scenes.some(sc => sc.elements.some(el => el.id === elId && el.field))) drafts.delete(k); }
    renderAll();
  };
  function checkConn() {
    if (!bus) { connected = false; showBanner('เปิดแผงนี้จากหน้าหลักของ WebMix (การ์ด CG → ปุ่มแผงควบคุม หรือเมนูเพิ่มแหล่งภาพ → แผงควบคุม CG)'); renderTop(); return; }
    send('ping');
    if (connected && Date.now() - lastMsg > 5000) { connected = false; showBanner('ขาดการเชื่อมต่อกับ WebMix — หน้าหลักปิดอยู่หรือโหลดใหม่ ให้เปิดแผงนี้จากหน้าหลักอีกครั้ง'); renderTop(); }
    if (!connected && !lastMsg && Date.now() - started > 2500) { showBanner('ยังไม่เชื่อมต่อกับ WebMix — เปิดแผงนี้จากหน้าหลักของ WebMix'); renderTop(); }
  }
  function showBanner(text) { const b = $('#banner'); b.textContent = text; b.hidden = false; }
  const started = Date.now();
  setInterval(checkConn, 2000);
  setInterval(() => { const src = sel && srcOf(sel.inputId), sc = sel && sceneOf(sel.inputId, sel.sceneId); if (sc) renderData(src, sc); }, 1000);
  send('hello');
  setTimeout(checkConn, 2600);

  /* ---- การกด ---- */
  $('#grid').addEventListener('click', e => {
    const card = e.target.closest('.card'); if (!card) return;
    const src = srcOf(card.dataset.in), sc = sceneOf(card.dataset.in, card.dataset.sc); if (!src || !sc) return;
    if (e.target.closest('[data-go]')) {
      if (isOn(src, sc)) send('clear', { inputId: src.id });
      else { if (sel && sel.inputId === src.id && sel.sceneId === sc.id) commit(); send('take', { inputId: src.id, sceneId: sc.id }); }
      return;
    }
    select(src.id, sc.id);
  });
  $('#grid').addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('card')) { e.preventDefault(); select(e.target.dataset.in, e.target.dataset.sc); } });
  $('#fields').addEventListener('input', e => {
    const el = e.target.dataset.el; if (!el || !sel) return;
    drafts.set(dkey(sel.inputId, el), e.target.value);
    e.target.closest('.fld')?.classList.add('dirty');
    renderEditor();
  });
  $('#fields').addEventListener('keydown', e => {
    if (e.key !== 'Enter' || !e.target.dataset.el) return;
    if (e.target.tagName === 'TEXTAREA' && !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault(); commit(); toast('อัปเดตแล้ว');
  });
  $('#fields').addEventListener('click', e => {
    const b = e.target.closest('[data-step]'); if (!b || !sel) return;
    const sc = sceneOf(sel.inputId, sel.sceneId), f = sc && api.fieldsOf(sc).find(x => x.id === b.dataset.el); if (!f) return;
    // นับจากค่าในช่อง (กดรัวได้ ไม่ต้องรอ WebMix ตอบกลับ)
    const input = b.parentElement.querySelector('input'), k = dkey(sel.inputId, f.id);
    const cur = parseInt(input ? input.value : drafts.has(k) ? drafts.get(k) : f.value, 10) || 0;
    drafts.set(k, String(cur + +b.dataset.step));
    // ปุ่ม ±1 ส่งทันที (ช่องอื่นที่พิมพ์ค้างไว้ยังไม่ส่ง)
    send('field', { inputId: sel.inputId, sceneId: sc.id, elementId: f.id, value: drafts.get(k) }); drafts.delete(k);
    if (input) input.value = String(cur + +b.dataset.step);
  });
  $('#timers').addEventListener('click', e => {
    const b = e.target.closest('[data-ta]'), box = e.target.closest('[data-tm]'); if (!b || !box || !sel) return;
    const a = b.dataset.ta;
    send('timer', { inputId: sel.inputId, elementId: box.dataset.tm, action: a === 'sub' || a === 'add' ? 'add' : a, ms: a === 'sub' ? -10000 : a === 'add' ? 10000 : 0 });
  });
  $('#primary').addEventListener('click', () => {
    const src = sel && srcOf(sel.inputId), sc = sel && sceneOf(sel.inputId, sel.sceneId); if (!sc) return;
    const on = isOn(src, sc), dirty = api.fieldsOf(sc).some(f => drafts.has(dkey(src.id, f.id)));
    if (on && dirty) { commit(); toast('อัปเดตบนจอแล้ว'); }
    else if (on) send('clear', { inputId: src.id });
    else { commit(); send('take', { inputId: src.id, sceneId: sc.id }); }
  });
  $('#revert').addEventListener('click', () => { if (!sel) return; for (const k of [...drafts.keys()]) if (k.startsWith(sel.inputId + '|')) drafts.delete(k); renderEditor(true); });
  $('#studio').addEventListener('click', () => { if (sel) send('studio', { inputId: sel.inputId }); });
  $('#data').addEventListener('click', e => {
    if (!sel) return;
    const r = e.target.closest('[data-dr]');
    if (r) { send('dataRow', { inputId: sel.inputId, delta: Number(r.dataset.dr) }); return; }
    if (e.target.closest('[data-dref]')) send('dataRefresh', { inputId: sel.inputId });
  });
  $('#next').addEventListener('click', () => send('next'));
  $('#prev').addEventListener('click', () => send('prev'));
  $('#clearAll').addEventListener('click', () => send('clearAll'));
  addEventListener('keydown', e => {
    if (/^F([1-9]|1[0-2])$/.test(e.key)) { e.preventDefault(); send('hotkey', { key: e.key, shift: e.shiftKey }); return; }
    if (e.target.closest('input, textarea, select')) return;
    if (e.key === 'ArrowRight' || e.key === 'PageDown') { e.preventDefault(); send('next'); }
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); send('prev'); }
  });
  renderAll();
  requestAnimationFrame(frame);
})();
