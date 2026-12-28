(function () {
  'use strict';
  const $ = selector => document.querySelector(selector), $$ = selector => [...document.querySelectorAll(selector)], api = window.WebMixCG;
  if (!api) return;
  const query = new URLSearchParams(location.search), channelId = query.get('channel') || '';
  const channel = channelId && 'BroadcastChannel' in window ? new BroadcastChannel(`webmix-cg:${channelId}`) : null;
  const canvas = $('#preview'), ctx = canvas.getContext('2d'), stage = $('#canvas-stage'), selectionBox = $('#selection-box');
  const MAX_IMAGE_BYTES = 1024 * 1024;
  const MAX_EMBEDDED_IMAGE_CHARS = 1_500_000;
  let doc = api.sanitize(api.defaults()), selectedId = '', connected = false, isOnAir = false, isStaged = false, currentSlot = 0, revision = 0, zoom = 1, toastTimer = 0;
  const undoStack = [];
  let redoStack = [];
  // ไทม์ไลน์: หัวอ่าน (ms) · กำลังเล่น · คีย์ที่เลือก { id, prop, t }
  let playhead = 0, playing = false, playStart = 0, selectedKey = null, kfDrag = null;
  const FRAME = 1000 / 30;
  const PROP_LABEL = { progress: 'Progress', x: 'Position X', y: 'Position Y', width: 'Width', height: 'Height', rotation: 'Rotation', opacity: 'Opacity', scale: 'Scale' };
  const tf = element => api.resolve(element, playhead);
  // ไอคอนเส้น (กริด 24 px เส้น 2 px แบบชุดไอคอนสากล) — ใช้แทนอักขระพิเศษที่แต่ละเครื่องวาดไม่เหมือนกัน
  const ICONS = {
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
    redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>',
    save: '<path d="M5 3h11l5 5v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M7 3v5h8"/><path d="M7 21v-7h10v7"/>',
    download: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>',
    upload: '<path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>',
    plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    pointer: '<path d="M4 4l7 16 2.5-6.5L20 11z"/>',
    type: '<path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/>',
    square: '<rect x="3" y="5" width="18" height="14" rx="2"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
    ticker: '<path d="M3 6h18"/><path d="M3 12h12"/><path d="M3 18h9"/><path d="m18 15 3-3-3-3"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M10.7 5.1A9.7 9.7 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-2.2 3.1"/><path d="M6.6 6.6C3.7 8.4 2 12 2 12s3.5 7 10 7a9.6 9.6 0 0 0 5.4-1.6"/><path d="M14.1 14.1a3 3 0 0 1-4.2-4.2"/><path d="m2 2 20 20"/>',
    lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
    up: '<path d="m18 15-6-6-6 6"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m6 6 1 14h10l1-14"/><path d="M10 11v5"/><path d="M14 11v5"/>',
    skipBack: '<path d="M19 20 9 12l10-8z"/><path d="M5 19V5"/>',
    play: '<path d="M7 4v16l13-8z" class="ic-fill"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1" class="ic-fill"/><rect x="14" y="4" width="4" height="16" rx="1" class="ic-fill"/>',
    stopwatch: '<circle cx="12" cy="14" r="7"/><path d="M12 14v-3"/><path d="M10 3h4"/><path d="M12 3v4"/>',
    diamond: '<path d="M12 4 20 12 12 20 4 12z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    timer: '<path d="M6 3h12"/><path d="M6 21h12"/><path d="M7 3c0 5 10 6 10 9s-10 4-10 9"/><path d="M17 3c0 5-10 6-10 9s10 4 10 9"/>',
    badge: '<rect x="2" y="7" width="20" height="10" rx="3"/><circle cx="7" cy="12" r="1.6" class="ic-fill"/><path d="M11 12h7"/>',
    progress: '<rect x="2" y="9" width="20" height="6" rx="3"/><path d="M5 12h8"/>',
    flag: '<path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/>',
    alLeft: '<path d="M4 3v18"/><rect x="8" y="6" width="10" height="4" rx="1"/><rect x="8" y="14" width="6" height="4" rx="1"/>',
    alCenter: '<path d="M12 3v18"/><rect x="6" y="6" width="12" height="4" rx="1"/><rect x="8" y="14" width="8" height="4" rx="1"/>',
    alRight: '<path d="M20 3v18"/><rect x="6" y="6" width="10" height="4" rx="1"/><rect x="10" y="14" width="6" height="4" rx="1"/>',
    alTop: '<path d="M3 4h18"/><rect x="6" y="8" width="4" height="10" rx="1"/><rect x="14" y="8" width="4" height="6" rx="1"/>',
    alMiddle: '<path d="M3 12h18"/><rect x="6" y="6" width="4" height="12" rx="1"/><rect x="14" y="8" width="4" height="8" rx="1"/>',
    alBottom: '<path d="M3 20h18"/><rect x="6" y="6" width="4" height="10" rx="1"/><rect x="14" y="10" width="4" height="6" rx="1"/>',
    distH: '<path d="M3 4v16M21 4v16"/><rect x="9" y="7" width="6" height="10" rx="1"/>',
    distV: '<path d="M4 3h16M4 21h16"/><rect x="7" y="9" width="10" height="6" rx="1"/>',
    keyAll: '<path d="M10 5 17 12 10 19 3 12z"/><path d="M19 3v6"/><path d="M16 6h6"/>'
  };
  const icon = (name, cls = '') => `<svg class="ic${cls ? ' ' + cls : ''}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`;
  const typeIcon = type => icon({ text: 'type', ticker: 'ticker', image: 'image', clock: 'clock', timer: 'timer', badge: 'badge', progress: 'progress' }[type] || 'square');
  // คุณสมบัติที่ทำแอนิเมชันได้ของชิ้นนี้ (Progress เฉพาะแถบความคืบหน้า)
  const propsOf = el => api.animProps.filter(p => p !== 'progress' || el?.type === 'progress');
  $$('i[data-ic]').forEach(node => { node.outerHTML = icon(node.dataset.ic); });
  let typeCheckpoint = 0, drag = null, syncTimer = 0, saveTimer = 0, rendering = false, animationRunning = false, lastAnimationFrame = 0;
  const snapshot = value => JSON.parse(JSON.stringify(value));
  const activeScene = () => doc.scenes.find(scene => scene.id === doc.activeSceneId) || doc.scenes[0];
  const elements = () => activeScene()?.elements || [];
  const selectedElement = () => elements().find(element => element.id === selectedId) || null;
  // เลือกหลายชิ้น: selectedId = ชิ้นหลัก · multi = ชิ้นที่เลือกเพิ่ม (ใช้ได้เฉพาะเมื่อชิ้นหลักยังเป็นตัวเดิม)
  let multi = new Set(), multiOwner = '';
  function setSelection(ids) { selectedId = ids[0] || ''; multi = new Set(ids.slice(1)); multiOwner = selectedId; }
  const selIds = () => {
    if (!selectedId) return [];
    const have = new Set(elements().map(el => el.id)); if (!have.has(selectedId)) return [];
    return [selectedId, ...(multiOwner === selectedId ? [...multi].filter(id => id !== selectedId && have.has(id)) : [])];
  };
  const selEls = () => selIds().map(id => elements().find(el => el.id === id)).filter(Boolean);
  const isMulti = () => selIds().length > 1;
  function bboxOf(list) {
    if (!list.length) return null;
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const el of list) { const t = tf(el); x1 = Math.min(x1, t.x); y1 = Math.min(y1, t.y); x2 = Math.max(x2, t.x + t.width); y2 = Math.max(y2, t.y + t.height); }
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }
  const tell = message => { $('#toast').textContent = message; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('#toast').textContent = ''; }, 4500); };
  const setSaveState = message => { $('#save-state').textContent = message; };
  const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const storageKey = () => `webmix:cg-draft:${channelId || 'standalone'}`;
  function send(type, payload = {}) {
    if (!channel) return;
    channel.postMessage({ protocolVersion: 1, channel: channelId, messageId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, type, ...payload });
  }
  function checkpoint() {
    const serialized = JSON.stringify(doc);
    if (undoStack.at(-1) !== serialized) undoStack.push(serialized);
    if (undoStack.length > 30) undoStack.shift();
    redoStack = []; refreshHistoryButtons();
  }
  function refreshHistoryButtons() { $('#undo').disabled = !undoStack.length; $('#redo').disabled = !redoStack.length; }
  function replaceDocument(next, { history = false, broadcast = true, notice = true } = {}) {
    if (history) checkpoint();
    doc = api.sanitize(next); selectedId = doc.scenes.find(scene => scene.id === doc.activeSceneId)?.elements[0]?.id || '';
    renderAll(); persistDraft();
    if (broadcast) queueSync();
    if (notice) tell('อัปเดต CG แล้ว');
  }
  // การแก้ที่ WebMix ยังไม่ยืนยัน (ack): ถ้า WebMix ส่งเอกสารมาก่อน (เช่นค่าจากชีต) ให้แก้ซ้ำบนเอกสารนั้น
  // ไม่ให้การแก้ล่าสุดหาย · เก็บ selection ตอนแก้ไว้ด้วย เพราะตัวแก้บางตัวอ่าน selectedId / multi ตอนทำงาน
  let unsentEdits = [];
  const inflightEdits = [];
  function replayEdits(base, edits) {
    const keep = [selectedId, multi];
    const next = snapshot(base);
    for (const e of edits) { selectedId = e.selectedId; multi = e.multi; try { e.mutator(next); } catch { /* ชิ้นที่แก้อาจถูกลบไปแล้ว */ } }
    [selectedId, multi] = keep;
    return api.sanitize(next);
  }
  function mutate(mutator, { history = true, sync = true, localRender = true } = {}) {
    if (history) checkpoint();
    const next = snapshot(doc); mutator(next);
    doc = api.sanitize(next);
    if (sync && channel) unsentEdits.push({ mutator, selectedId, multi: new Set(multi) });
    if (localRender) renderAll();
    persistDraft();
    if (sync) queueSync();
  }
  function queueSync() {
    if (!channel) { setSaveState('บันทึกในเครื่อง'); return; }
    setSaveState('กำลังซิงก์…'); clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncTimer = 0; inflightEdits.push(unsentEdits); unsentEdits = []; send('document:update', { revision: ++revision, document: doc }); }, 100);
  }
  function resetEdits() { unsentEdits = []; inflightEdits.length = 0; }
  function persistDraft() {
    setSaveState(connected ? 'บันทึกแล้ว' : 'บันทึกในเครื่อง'); clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { try { localStorage.setItem(storageKey(), JSON.stringify(doc)); } catch { setSaveState('พื้นที่บันทึกเต็ม'); } }, 300);
  }
  function findElementIn(documentValue, id) {
    return documentValue.scenes.find(scene => scene.id === documentValue.activeSceneId)?.elements.find(element => element.id === id);
  }
  function renderAll() {
    if (document.activeElement !== $('#doc-name')) $('#doc-name').value = doc.name;
    if (document.activeElement !== $('#inspector-doc-name')) $('#inspector-doc-name').value = doc.name;
    renderScenes(); renderTree(); renderInspector(); positionSelection(); drawPreview(); refreshHistoryButtons(); renderGuides();
    $('#transition-in').value = doc.playback.in; $('#transition-out').value = doc.playback.out; $('#transition-duration').value = doc.playback.durationMs;
    $('#overlay-slot').value = String(currentSlot); $('#overlay-label').textContent = `Overlay ${currentSlot + 1}`;
    $('#take').disabled = $('#clear').disabled = $('#preview-webmix').disabled = !connected;
    $('#take').textContent = isOnAir ? 'อัปเดตบนจอ' : 'Take';
    $('#preview-webmix').textContent = isStaged ? 'เอาออกจาก Preview' : 'Preview ใน WebMix';
    // ป้ายสถานะแบบเดียวกับสตูดิโอ: ON AIR (แดง) · PREVIEW (เขียว) · OFF AIR
    const chip = $('#air-chip');
    chip.textContent = isOnAir ? 'ON AIR' : isStaged ? 'PREVIEW' : connected ? 'OFF AIR' : 'ไม่ได้เชื่อมต่อ';
    chip.className = 'air-chip' + (isOnAir ? ' is-pgm' : isStaged ? ' is-pvw' : '');
    $('.playout-row').classList.toggle('is-onair', isOnAir);
    renderTimeline();
    ensureTickerLoop();
  }
  function sceneMarkup(scene, compact = false) {
    const active = scene.id === doc.activeSceneId ? ' is-active' : '';
    return `<div class="scene-entry${active}"><button class="${compact ? 'scene-card' : 'scene-chip'}${active}" data-scene-select="${escapeHtml(scene.id)}" title="ดับเบิลคลิกเพื่อเปลี่ยนชื่อ">${compact ? `<small>SCENE ${doc.scenes.indexOf(scene) + 1}</small><b>${escapeHtml(scene.name)}</b>` : escapeHtml(scene.name)}</button>${compact ? '' : `<span class="scene-actions"><button data-scene-copy="${escapeHtml(scene.id)}" title="ทำซ้ำ Scene">${icon('copy')}</button><button data-scene-up="${escapeHtml(scene.id)}" title="เลื่อนขึ้น">${icon('up')}</button><button data-scene-down="${escapeHtml(scene.id)}" title="เลื่อนลง">${icon('down')}</button><button data-scene-delete="${escapeHtml(scene.id)}" title="ลบ Scene">${icon('x')}</button></span>`}</div>`;
  }
  function renderScenes() {
    $('#scene-list').innerHTML = doc.scenes.map(scene => sceneMarkup(scene)).join('');
    $('#scene-cards').innerHTML = doc.scenes.map(scene => sceneMarkup(scene, true)).join('');
  }
  function renderTree() {
    const ordered = [...elements()].sort((a, b) => b.transform.zIndex - a.transform.zIndex);
    $('#element-tree').innerHTML = ordered.length ? ordered.map(element => `<div class="element-row${selIds().includes(element.id) ? ' is-selected' : ''}" data-select-element="${escapeHtml(element.id)}"><button class="eye${element.visible ? '' : ' is-off'}" data-toggle-visible="${escapeHtml(element.id)}" title="แสดง/ซ่อน">${icon(element.visible ? 'eye' : 'eyeOff')}</button><span class="layer-icon">${typeIcon(element.type)}</span><span class="layer-name">${escapeHtml(element.name)}</span>${element.locked ? `<span class="lock" title="ล็อกตำแหน่ง">${icon('lock')}</span>` : ''}</div>`).join('') : '<div class="empty-tree">Scene นี้ยังไม่มี elements<br>เพิ่ม Text, Shape, Image หรือ Ticker ด้านล่าง</div>';
  }
  function renderInspector() {
    const element = selectedElement(), documentMode = !element, many = isMulti();
    $('#inspector-title').textContent = many ? `เลือก ${selIds().length} ชิ้น` : element ? element.name : 'Document';
    $('#document-inspector').hidden = !documentMode; $('#element-inspector').hidden = documentMode || many; $('#delete-element').hidden = documentMode || many;
    $('#multi-inspector').hidden = !many;
    if (many) { $('#multi-note').textContent = selEls().map(el => el.name).join(' · '); $$('[data-malign^="dist"]').forEach(b => { b.disabled = selIds().length < 3; }); return; }
    if (documentMode) renderFonts();
    if (!element) {
      const sc = activeScene(); $('#hotkey-scene').textContent = sc ? `· ${sc.name}` : '';
      if (document.activeElement !== $('#scene-hotkey')) $('#scene-hotkey').value = sc?.hotkey || '';
      const data = doc.data;
      if (document.activeElement !== $('#data-url')) $('#data-url').value = data?.url || '';
      $('#data-header').checked = data ? data.header !== false : true; $('#data-refresh').value = String(data ? data.refresh : 30);
      return;
    }
    const canField = api.fieldTypes.includes(element.type);
    $('#live-field-properties').hidden = !canField;
    if (canField) {
      $('#field-on').checked = !!element.field; $('#field-detail').hidden = !element.field;
      if (element.field) { if (document.activeElement !== $('#field-label')) $('#field-label').value = element.field.label; $('#field-kind').value = element.field.kind; }
      if (element.field) {
        if (document.activeElement !== $('#field-column')) $('#field-column').value = element.field.column || '';
        $('#field-column-hint').textContent = doc.data ? '' : 'ใส่ลิงก์ชีตที่แผง Document (คลิกพื้นที่ว่าง) ก่อน';
      }
    }
    const put = (selector, value) => { const field = $(selector); if (document.activeElement !== field) field.value = value; };
    put('#element-name', element.name);
    const rt = tf(element);
    put('#pos-x', Math.round(rt.x)); put('#pos-y', Math.round(rt.y));
    put('#pos-w', Math.round(rt.width)); put('#pos-h', Math.round(rt.height)); put('#pos-rotation', Math.round(rt.rotation));
    put('#pos-opacity', Math.round(rt.opacity)); put('#pos-scale', Math.round(rt.scale));
    // ช่องที่มีคีย์เฟรม: แก้แล้วเป็นคีย์ ณ หัวอ่าน (ไฮไลต์ให้รู้)
    for (const [sel, prop] of [['#pos-x', 'x'], ['#pos-y', 'y'], ['#pos-w', 'width'], ['#pos-h', 'height'], ['#pos-rotation', 'rotation'], ['#pos-opacity', 'opacity'], ['#pos-scale', 'scale']]) $(sel).classList.toggle('is-keyed', !!element.anim?.[prop]);
    $('#element-visible').checked = element.visible; $('#element-locked').checked = element.locked;
    const textElement = ['text', 'ticker', 'clock', 'timer', 'badge'].includes(element.type);
    $('#text-properties').hidden = !textElement; $('#ticker-speed-field').hidden = element.type !== 'ticker';
    $('#text-content-field').hidden = element.type === 'clock' || element.type === 'timer';
    $('#shape-properties').hidden = element.type !== 'shape'; $('#image-properties').hidden = element.type !== 'image';
    for (const t of ['clock', 'timer', 'badge', 'progress']) $(`#${t}-properties`).hidden = element.type !== t;
    const hex = (v, d) => /^#[\da-f]{6}$/i.test(v || '') ? v : d;
    if (element.type === 'ticker') put('#ticker-direction', element.style.direction || 'left');
    $('#ticker-feed-fields').hidden = element.type !== 'ticker';
    if (element.type === 'ticker') {
      const feed = element.content.feed;
      $('#ticker-source').value = feed ? 'feed' : 'manual'; $('#ticker-feed-detail').hidden = !feed;
      $('#text-content').disabled = !!feed;
      if (feed) { put('#ticker-feed-url', feed.url); put('#ticker-feed-every', String(feed.every)); put('#ticker-feed-max', feed.max); }
    } else $('#text-content').disabled = false;
    if (element.type === 'clock') { put('#clock-format', element.content.format); put('#clock-tz', String(element.content.tz)); }
    if (element.type === 'timer') {
      const c = element.content; put('#timer-mode', c.mode); put('#timer-min', Math.floor(c.seconds / 60)); put('#timer-sec', c.seconds % 60);
      put('#timer-format', c.format); put('#timer-warn', element.style.warnAt || 0); put('#timer-warn-color', hex(element.style.warnColor, '#ef4444')); put('#timer-end', c.endText || '');
      put('#timer-start', c.start || 'take');
    }
    if (element.type === 'badge') { put('#badge-fill', hex(element.style.fill, '#e11d2e')); $('#badge-dot').checked = !!element.style.dot; put('#badge-dot-color', hex(element.style.dotColor, '#ffffff')); $('#badge-blink').checked = !!element.style.blink; }
    if (element.type === 'progress') {
      put('#progress-value', Math.round(rt.progress ?? 0)); $('#progress-value').classList.toggle('is-keyed', !!element.anim?.progress);
      put('#progress-track', hex(element.style.fill, '#2a3445')); put('#progress-bar', hex(element.style.fill2, '#e11d2e')); put('#progress-radius', element.style.radius); $('#progress-label').checked = !!element.style.showLabel;
    }
    if (element.type === 'shape') put('#shape-kind', element.style.kind || 'rect');
    if (textElement) {
      put('#text-content', element.content.value); put('#font-size', element.style.fontSize); put('#font-weight', String(element.style.fontWeight));
      put('#letter-spacing', element.style.letterSpacing || 0); put('#text-valign', element.style.vAlign || 'top'); put('#text-fit', element.style.fit || 'squash');
      $('#text-upper').checked = !!element.style.uppercase; $('#text-shadow').checked = !!element.style.shadow;
      put('#text-stroke', element.style.strokeWidth || 0); put('#text-stroke-color', /^#[\da-f]{6}$/i.test(element.style.strokeColor || '') ? element.style.strokeColor : '#000000');
      fillFontSelect(); put('#font-family', element.style.fontFamily); put('#text-color', element.style.color.startsWith('#') && element.style.color.length === 7 ? element.style.color : '#ffffff'); put('#text-align', element.style.align); put('#ticker-speed', element.style.tickerSpeed);
    } else if (element.type === 'shape') {
      put('#shape-fill', element.style.fill.startsWith('#') && element.style.fill.length === 7 ? element.style.fill : '#ef4c38'); put('#shape-radius', element.style.radius);
      const grad = !!element.style.fill2; $('#shape-grad').checked = grad; $('.shape-grad-fields').hidden = !grad;
      put('#shape-fill2', /^#[\da-f]{6}$/i.test(element.style.fill2 || '') ? element.style.fill2 : '#111827'); put('#shape-angle', element.style.gradAngle || 0);
      $('#shape-shadow').checked = !!element.style.shadow;
    }
    else put('#image-fit', element.style.fit);
  }
  function positionSelection() {
    const element = selectedElement(), many = isMulti();
    if (!element) { selectionBox.hidden = true; return; }
    const rect = stage.getBoundingClientRect(), t = many ? { ...bboxOf(selEls()), rotation: 0 } : tf(element);
    selectionBox.classList.toggle('is-group', many);
    selectionBox.hidden = false;
    selectionBox.style.left = `${t.x / 1920 * 100}%`; selectionBox.style.top = `${t.y / 1080 * 100}%`;
    selectionBox.style.width = `${t.width / 1920 * 100}%`; selectionBox.style.height = `${t.height / 1080 * 100}%`;
    selectionBox.style.transform = `rotate(${t.rotation}deg)`;
    selectionBox.setAttribute('aria-label', many ? `เลือก ${selIds().length} ชิ้น` : `เลือก ${element.name}`);
    selectionBox.style.visibility = rect.width ? 'visible' : 'hidden';
  }
  function drawPreview() {
    if (rendering) return; rendering = true;
    ctx.clearRect(0, 0, canvas.width, canvas.height); api.draw(ctx, doc, canvas.width, canvas.height, { time: playhead, edit: true });
    for (const element of selEls()) {
      const t = tf(element); ctx.save(); ctx.translate(t.x + t.width / 2, t.y + t.height / 2); ctx.rotate(t.rotation * Math.PI / 180);
      ctx.strokeStyle = '#4a9aff'; ctx.lineWidth = 2; ctx.setLineDash([8, 5]); ctx.strokeRect(-t.width / 2, -t.height / 2, t.width, t.height); ctx.restore();
    }
    rendering = false;
  }
  function animateTicker(now) {
    if (now - lastAnimationFrame > 33) { drawPreview(); lastAnimationFrame = now; }
    if (elements().some(api.isLive)) requestAnimationFrame(animateTicker);
    else animationRunning = false;
  }
  function ensureTickerLoop() {
    if (!animationRunning && elements().some(api.isLive)) {
      animationRunning = true; lastAnimationFrame = 0; requestAnimationFrame(animateTicker);
    }
  }
  function selectScene(id) { if (!doc.scenes.some(scene => scene.id === id)) return; stopPlay(); playhead = 0; selectedKey = null; mutate(next => { next.activeSceneId = id; }, { history: false, sync: true }); selectedId = activeScene().elements[0]?.id || ''; renderAll(); }
  function createScene() {
    if (doc.scenes.length >= 30) return tell('สร้าง Scene ได้ไม่เกิน 30 ฉาก');
    checkpoint(); const next = api.addScene(doc, `Scene ${doc.scenes.length + 1}`); doc = next; selectedId = ''; renderAll(); persistDraft(); queueSync();
  }
  function duplicateScene(id) {
    if (doc.scenes.length >= 30) return tell('สร้าง Scene ได้ไม่เกิน 30 ฉาก');
    checkpoint(); const source = doc.scenes.find(scene => scene.id === id); if (!source) return; const sourceIndex = doc.scenes.indexOf(source);
    const copy = snapshot(source); copy.id = `scene-${Math.random().toString(36).slice(2, 9)}`; copy.name = `${source.name} Copy`;
    copy.elements.forEach(element => { element.id = `el-${Math.random().toString(36).slice(2, 9)}`; });
    doc = snapshot(doc);
    doc.scenes.splice(sourceIndex + 1, 0, copy); doc.activeSceneId = copy.id; doc = api.sanitize(doc); selectedId = copy.elements[0]?.id || ''; renderAll(); persistDraft(); queueSync();
  }
  function moveScene(id, delta) {
    const at = doc.scenes.findIndex(scene => scene.id === id), to = at + delta; if (at < 0 || to < 0 || to >= doc.scenes.length) return;
    mutate(next => { const [item] = next.scenes.splice(at, 1); next.scenes.splice(to, 0, item); });
  }
  function renameScene(id) {
    const scene = doc.scenes.find(item => item.id === id); if (!scene) return;
    const name = prompt('ชื่อ Scene', scene.name); if (name == null || !name.trim()) return;
    mutate(next => { const target = next.scenes.find(item => item.id === id); target.name = name.trim().slice(0, 80); });
  }
  function addElement(type, extra = {}) {
    const scene = activeScene(); if (!scene) return;
    const ordered = scene.elements;
    const base = (name, x, y, width, height, style, content = {}, more = {}) => ({ id: `el-${Math.random().toString(36).slice(2, 9)}`, type, name, visible: true, locked: false, transform: { x, y, width, height, rotation: 0, zIndex: ordered.length, ...more }, style, content, ...extra });
    const font = { fontFamily: 'IBM Plex Sans Thai', fontWeight: 700, align: 'center', vAlign: 'middle', fit: 'shrink', color: '#ffffff', backgroundColor: 'transparent', lineHeight: 1.2, padding: 0, radius: 0, letterSpacing: 0 };
    const extraEl = {
      clock: () => base('นาฬิกา', 1544, 54, 280, 64, { ...font, fontSize: 40 }, { format: 'HH:mm:ss', tz: 'local' }),
      timer: () => base('ตัวจับเวลา', 760, 460, 400, 140, { ...font, fontSize: 110, fontWeight: 800, warnAt: 10, warnColor: '#ef4444' }, { mode: 'down', seconds: 60, format: 'auto', endText: '' }),
      badge: () => base('ป้าย LIVE', 96, 62, 140, 50, { ...font, fontSize: 26, fontWeight: 800, letterSpacing: 2, uppercase: true, fill: '#e11d2e', dot: true, dotColor: '#ffffff', blink: true, radius: 6 }, { value: 'LIVE' }),
      progress: () => base('แถบความคืบหน้า', 560, 900, 800, 18, { ...font, fontSize: 14, fill: '#2a3445', fill2: '#e11d2e', radius: 9, showLabel: false }, {}, { progress: 60 })
    }[type];
    const el = extraEl ? extraEl() : type === 'text' || type === 'ticker'
      ? { id: `el-${Math.random().toString(36).slice(2, 9)}`, type, name: type === 'ticker' ? 'ตัววิ่ง' : 'ข้อความใหม่', visible: true, locked: false, transform: { x: 650, y: 440, width: 620, height: 92, rotation: 0, zIndex: ordered.length }, style: { color: '#ffffff', backgroundColor: 'transparent', fontFamily: 'IBM Plex Sans Thai', fontSize: 52, fontWeight: 700, align: 'left', lineHeight: 1.2, padding: 0, radius: 0, tickerSpeed: 80, fit: 'shrink', vAlign: 'middle' }, content: { mode: 'static', value: type === 'ticker' ? 'ข้อความวิ่งสำหรับไลฟ์' : 'ข้อความใหม่' }, ...extra }
      : type === 'shape'
        ? { id: `el-${Math.random().toString(36).slice(2, 9)}`, type, name: 'Shape ใหม่', visible: true, locked: false, transform: { x: 700, y: 420, width: 520, height: 220, rotation: 0, zIndex: ordered.length }, style: { fill: '#ef4c38', radius: 14, borderColor: 'transparent', borderWidth: 0, shadow: false }, content: {}, ...extra }
        : { id: `el-${Math.random().toString(36).slice(2, 9)}`, type, name: 'Image', visible: true, locked: false, transform: { x: 700, y: 380, width: 480, height: 270, rotation: 0, zIndex: ordered.length }, style: { fit: 'contain', radius: 0 }, content: { src: '', alt: '' }, ...extra };
    checkpoint(); doc = snapshot(doc); activeScene().elements.push(el); doc = api.sanitize(doc); selectedId = el.id; renderAll(); persistDraft(); queueSync();
  }
  function addText() { addElement('text'); $('#text-content').focus(); $('#text-content').select(); }
  function addImageFile(file) {
    if (!file) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return tell('รองรับเฉพาะ PNG, JPEG และ WebP');
    if (file.size > MAX_IMAGE_BYTES) return tell('ไฟล์ภาพต้องมีขนาดไม่เกิน 1 MB ในเวอร์ชันนี้');
    const reader = new FileReader(); reader.onload = () => {
      const data = String(reader.result || ''); if (data.length > 3_000_000) return tell('ไฟล์ภาพหลังเข้ารหัสมีขนาดใหญ่เกินไป');
      if (embeddedChars(doc) + data.length > MAX_EMBEDDED_IMAGE_CHARS) return tell('พื้นที่ฝังไฟล์ในเอกสาร CG เต็มแล้ว (ภาพ + ฟอนต์ รวมไม่เกิน 1.5 MB)');
      addElement('image', { content: { src: data, alt: file.name.slice(0, 120) } }); tell('เพิ่มภาพลงบน Canvas แล้ว');
    }; reader.onerror = () => tell('อ่านไฟล์ภาพไม่สำเร็จ'); reader.readAsDataURL(file);
  }
  function patchElement(patch, { history = true, sync = true } = {}) {
    if (!selectedId) return;
    mutate(next => { const el = findElementIn(next, selectedId); if (!el) return; patch(el); }, { history, sync });
  }
  function changePosition(key, value) {
    const n = Number(value); if (!Number.isFinite(n)) return;
    patchElement(el => { const field = { x: 'x', y: 'y', w: 'width', h: 'height', rotation: 'rotation', opacity: 'opacity', scale: 'scale' }[key]; setProp(el, field, Math.round(n)); });
  }
  function toggleVisibility(id) { const el = elements().find(item => item.id === id); if (!el) return; mutate(next => { findElementIn(next, id).visible = !el.visible; }); }
  function reorderElement(delta) {
    const scene = activeScene(), at = scene.elements.findIndex(el => el.id === selectedId), to = at + delta;
    if (at < 0 || to < 0 || to >= scene.elements.length) return;
    mutate(next => { const items = next.scenes.find(s => s.id === next.activeSceneId).elements; const [item] = items.splice(at, 1); items.splice(to, 0, item); items.forEach((el, i) => { el.transform.zIndex = i; }); });
  }
  function duplicateElement() {
    const el = selectedElement(); if (!el) return;
    const copy = snapshot(el); copy.id = `el-${Math.random().toString(36).slice(2, 9)}`; copy.name = `${copy.name} Copy`; copy.transform.x += 30; copy.transform.y += 30; copy.anim?.x?.forEach(k => { k.v += 30; }); copy.anim?.y?.forEach(k => { k.v += 30; }); copy.transform.zIndex = elements().length;
    checkpoint(); doc = snapshot(doc); activeScene().elements.push(copy); doc = api.sanitize(doc); selectedId = copy.id; renderAll(); persistDraft(); queueSync();
  }
  function deleteElement() {
    if (!selectedId) return;
    const id = selectedId; mutate(next => { const scene = next.scenes.find(item => item.id === next.activeSceneId); scene.elements = scene.elements.filter(el => el.id !== id); });
    selectedId = elements()[0]?.id || ''; renderAll();
  }
  function applyTemplate(template) {
    const scene = activeScene(); if (!scene) return;
    if (scene.elements.length && !confirm('แทนที่ Elements ใน Scene นี้ด้วย Template ใช่หรือไม่?')) return;
    const base = api.createTemplate(template); const newElements = snapshot(base.scenes[0].elements);
    mutate(next => { const target = next.scenes.find(item => item.id === next.activeSceneId); target.name = template; target.elements = newElements; });
    selectedId = elements()[0]?.id || ''; renderAll(); tell('ใส่ Template แล้ว — คลิกเลือกเพื่อปรับแต่ละชิ้น');
  }
  function bindValue(id, handler, event = 'input') { $(id).addEventListener(event, e => handler(e.target.value, e.target)); }
  function renderConnectionState() {
    const status = $('.connection'); status.classList.toggle('is-connected', connected);
    $('#connection-text').textContent = connected ? 'เชื่อมต่อ WebMix แล้ว' : channel ? 'กำลังเชื่อมต่อ…' : 'โหมดออกแบบ';
    $('#take').disabled = $('#clear').disabled = $('#preview-webmix').disabled = !connected;
  }
  // ย้อน/ทำซ้ำ: ยังเลือกชิ้นเดิมไว้ถ้ายังอยู่
  function keepSelection() { if (!elements().some(el => el.id === selectedId)) selectedId = ''; }
  function undo() {
    if (!undoStack.length) return;
    redoStack.push(JSON.stringify(doc)); doc = api.sanitize(JSON.parse(undoStack.pop())); keepSelection(); renderAll(); persistDraft(); queueSync();
  }
  function redo() {
    if (!redoStack.length) return;
    undoStack.push(JSON.stringify(doc)); doc = api.sanitize(JSON.parse(redoStack.pop())); keepSelection(); renderAll(); persistDraft(); queueSync();
  }
  function saveLibrary() {
    try {
      const key = 'webmix:cg-projects', list = JSON.parse(localStorage.getItem(key) || '[]'), saved = { id: doc.id, name: doc.name, document: doc, savedAt: new Date().toISOString() };
      const at = list.findIndex(item => item.id === doc.id); if (at >= 0) list[at] = saved; else list.unshift(saved);
      localStorage.setItem(key, JSON.stringify(list.slice(0, 40))); fillLibrary(); tell(`บันทึก “${doc.name}” ไว้ในเครื่องแล้ว`);
    } catch { tell('บันทึกไม่สำเร็จ พื้นที่จัดเก็บของเบราว์เซอร์อาจเต็ม'); }
  }
  function fillLibrary() {
    let list = []; try { list = JSON.parse(localStorage.getItem('webmix:cg-projects') || '[]'); } catch {}
    $('#library').innerHTML = '<option value="">แบบที่บันทึก</option>' + list.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name || 'แบบไม่มีชื่อ')}</option>`).join('');
  }
  function exportDocument() {
    const blob = new Blob([JSON.stringify({ app: 'webmix-cg', version: api.schemaVersion, document: doc }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob), anchor = document.createElement('a'); anchor.href = url;
    anchor.download = `${doc.name.replace(/[^\p{L}\p{N}-]+/gu, '-') || 'webmix-cg'}.webmix-cg.json`; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function importDocument(file) {
    if (!file) return;
    if (file.size > 12 * 1024 * 1024) return tell('ไฟล์ CG ต้องมีขนาดไม่เกิน 12 MB');
    try {
      const data = JSON.parse(await file.text()), incoming = api.sanitize(data.document || data.design || data);
      if (embeddedChars(incoming) > MAX_EMBEDDED_IMAGE_CHARS) return tell('ไฟล์มีภาพและฟอนต์รวมเกิน 1.5 MB หลังเข้ารหัส');
      replaceDocument(incoming, { history: true }); tell(`นำเข้า “${doc.name}” แล้ว`);
    } catch { tell('ไฟล์ไม่ถูกต้อง หรือข้อมูล CG ไม่รองรับ'); }
  }
  function setDocumentName(value) {
    mutate(next => { next.name = value.slice(0, 80); }, { history: false, sync: true });
  }
  function setPlayback(key, value) {
    mutate(next => { if (key === 'durationMs') next.playback.durationMs = Math.max(150, Math.min(3000, Number(value) || 500)); else next.playback[key] = value; }, { history: true });
  }
  function pointerPosition(event) {
    const rect = stage.getBoundingClientRect(); return { x: (event.clientX - rect.left) / rect.width * 1920, y: (event.clientY - rect.top) / rect.height * 1080 };
  }
  function hitTest(point) {
    return [...elements()].sort((a, b) => b.transform.zIndex - a.transform.zIndex).find(el => { const t = tf(el); return el.visible && !el.locked && point.x >= t.x && point.x <= t.x + t.width && point.y >= t.y && point.y <= t.y + t.height; }) || null;
  }
  function startDrag(event, mode, corner = 'se', collapseTo = '') {
    const element = selectedElement(); if (!element) return;
    const group = selEls().filter(el => !el.locked);
    if (!group.length || (mode === 'resize' && (element.locked || group.length > 1))) return;
    event.preventDefault(); event.stopPropagation(); checkpoint(); const point = pointerPosition(event), t = snapshot(tf(element));
    drag = { pointerId: event.pointerId, mode, corner, start: point, transform: t, group: group.map(el => ({ id: el.id, t: snapshot(tf(el)) })), box: bboxOf(group), moved: false, collapseTo };
    stage.setPointerCapture?.(event.pointerId);
  }
  canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    const point = pointerPosition(event), target = hitTest(point), ids = selIds();
    // พื้นที่ว่าง: ลากกรอบเลือก (Shift = เพิ่มจากที่เลือกไว้)
    if (!target) { const keep = event.shiftKey ? ids : []; setSelection(keep); renderAll(); startMarquee(event, point, keep); return; }
    if (event.shiftKey) { setSelection(ids.includes(target.id) ? ids.filter(id => id !== target.id) : [...ids, target.id]); renderAll(); return; }
    // คลิกชิ้นที่อยู่ในกลุ่ม: ลาก = ย้ายทั้งกลุ่ม · คลิกเฉยๆ = เลือกชิ้นนั้นชิ้นเดียว
    if (ids.length > 1 && ids.includes(target.id)) { renderAll(); startDrag(event, 'move', 'se', target.id); return; }
    setSelection([target.id]); renderAll(); startDrag(event, 'move');
  });
  let marquee = null;
  function startMarquee(event, point, keep) {
    event.preventDefault(); marquee = { pointerId: event.pointerId, start: point, keep };
    stage.setPointerCapture?.(event.pointerId);
  }
  function updateMarquee(point) {
    const x1 = Math.min(marquee.start.x, point.x), y1 = Math.min(marquee.start.y, point.y), x2 = Math.max(marquee.start.x, point.x), y2 = Math.max(marquee.start.y, point.y);
    const box = $('#marquee'); box.hidden = (x2 - x1) < 4 && (y2 - y1) < 4;
    Object.assign(box.style, { left: `${x1 / 19.2}%`, top: `${y1 / 10.8}%`, width: `${(x2 - x1) / 19.2}%`, height: `${(y2 - y1) / 10.8}%` });
    if (box.hidden) return;
    const hit = elements().filter(el => { const t = tf(el); return el.visible && !el.locked && t.x < x2 && t.x + t.width > x1 && t.y < y2 && t.y + t.height > y1; }).map(el => el.id);
    setSelection([...new Set([...marquee.keep, ...hit])]); renderTree(); renderInspector(); positionSelection(); drawPreview();
  }
  selectionBox.addEventListener('pointerdown', event => {
    const handle = event.target.closest('.handle');
    // Shift+คลิกในกรอบ: เพิ่ม/เอาออกชิ้นที่อยู่ใต้เมาส์
    if (event.shiftKey && !handle) { const target = hitTest(pointerPosition(event)); if (target) { event.preventDefault(); const ids = selIds(); setSelection(ids.includes(target.id) ? ids.filter(id => id !== target.id) : [...ids, target.id]); renderAll(); } return; }
    if (!handle) { startDrag(event, 'move'); return; }
    startDrag(event, 'resize', [...handle.classList].find(name => ['nw', 'ne', 'sw', 'se'].includes(name)) || 'se');
  });
  stage.addEventListener('pointermove', event => {
    if (marquee && marquee.pointerId === event.pointerId) { updateMarquee(pointerPosition(event)); return; }
    if (guideDrag && guideDrag.pointerId === event.pointerId) { moveGuide(event); return; }
    if (!drag || drag.pointerId !== event.pointerId) return;
    const point = pointerPosition(event), dx = point.x - drag.start.x, dy = point.y - drag.start.y, start = drag.transform;
    if (!drag.moved && Math.hypot(dx, dy) < 2) return;
    drag.moved = true;
    mutate(next => {
      if (drag.mode === 'move') {
        // ย้ายทั้งกลุ่ม: ดูดแนวด้วยกรอบรวมของกลุ่ม แล้วขยับทุกชิ้นเท่ากัน
        const b = drag.box;
        const snapped = event.altKey ? { x: b.x + dx, y: b.y + dy, gx: [], gy: [] } : snapMove(b.x + dx, b.y + dy, b.width, b.height);
        const mx = snapped.x - b.x, my = snapped.y - b.y;
        for (const g of drag.group) { const el = findElementIn(next, g.id); if (el) { setProp(el, 'x', Math.round(g.t.x + mx)); setProp(el, 'y', Math.round(g.t.y + my)); } }
        showGuides(snapped.gx, snapped.gy);
        return;
      }
      const el = findElementIn(next, selectedId); if (!el) return;
      {
        const left = drag.corner.includes('w'), top = drag.corner.includes('n');
        setProp(el, 'width', Math.max(30, Math.round(start.width + (left ? -dx : dx))));
        setProp(el, 'height', Math.max(24, Math.round(start.height + (top ? -dy : dy))));
        if (left) setProp(el, 'x', Math.round(start.x + dx)); if (top) setProp(el, 'y', Math.round(start.y + dy));
      }
    }, { history: false, localRender: false, sync: false });
    drawPreview(); positionSelection();
  });
  // ดูดแนว (snap): ขอบ/กึ่งกลางของเฟรม · Title Safe · ชิ้นอื่น — กด Alt ค้างเพื่อปิด
  function snapTargets(axis) {
    const size = axis === 'x' ? 1920 : 1080, safe = size * 0.05, out = [0, size / 2, size, safe, size - safe], skip = new Set(selIds());
    if (guidesOn()) out.push(...(doc.guides?.[axis] || []));
    for (const other of elements()) {
      if (skip.has(other.id) || !other.visible) continue;
      const t = tf(other), a = axis === 'x' ? t.x : t.y, len = axis === 'x' ? t.width : t.height;
      out.push(a, a + len / 2, a + len);
    }
    return out;
  }
  function snapAxis(pos, len, targets, tol) {
    let best = null;
    for (const [off] of [[0, 's'], [len / 2, 'c'], [len, 'e']]) for (const t of targets) {
      const d = t - (pos + off);
      if (Math.abs(d) <= tol && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, at: t };
    }
    return best ? { pos: pos + best.d, lines: [best.at] } : { pos, lines: [] };
  }
  function snapMove(x, y, w, h) {
    const tol = 8 * 1920 / Math.max(1, stage.getBoundingClientRect().width);
    const sx = snapAxis(x, w, snapTargets('x'), tol), sy = snapAxis(y, h, snapTargets('y'), tol);
    return { x: sx.pos, y: sy.pos, gx: sx.lines, gy: sy.lines };
  }
  function showGuides(gx = [], gy = []) {
    $('#snap-guides').innerHTML = gx.map(v => `<i class="v" style="left:${v / 19.2}%"></i>`).join('') + gy.map(v => `<i class="h" style="top:${v / 10.8}%"></i>`).join('');
  }
  function endDrag(event) {
    if (marquee && (!event || marquee.pointerId === event.pointerId)) { marquee = null; $('#marquee').hidden = true; renderAll(); return; }
    if (guideDrag && (!event || guideDrag.pointerId === event.pointerId)) { endGuide(event); return; }
    if (drag) showGuides();
    if (drag && (!event || drag.pointerId === event.pointerId)) {
      const d = drag; drag = null;
      if (!d.moved && d.collapseTo) { setSelection([d.collapseTo]); renderAll(); return; }
      renderTree(); renderInspector(); positionSelection(); if (d.moved) queueSync();
    }
  }
  stage.addEventListener('pointerup', endDrag); stage.addEventListener('pointercancel', endDrag); stage.addEventListener('lostpointercapture', endDrag);
  $('#element-tree').addEventListener('click', event => {
    const toggle = event.target.closest('[data-toggle-visible]'); if (toggle) { event.stopPropagation(); toggleVisibility(toggle.dataset.toggleVisible); return; }
    const row = event.target.closest('[data-select-element]');
    if (row) { const id = row.dataset.selectElement, ids = selIds(); setSelection(event.shiftKey || event.metaKey || event.ctrlKey ? (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]) : [id]); renderAll(); }
  });
  function sceneActions(event) {
    const button = event.target.closest('[data-scene-select],[data-scene-copy],[data-scene-up],[data-scene-down]'); if (!button) return;
    if (button.dataset.sceneCopy) duplicateScene(button.dataset.sceneCopy);
    else if (button.dataset.sceneUp) moveScene(button.dataset.sceneUp, -1);
    else if (button.dataset.sceneDown) moveScene(button.dataset.sceneDown, 1);
    else selectScene(button.dataset.sceneSelect);
  }
  $('#scene-list').addEventListener('click', sceneActions); $('#scene-cards').addEventListener('click', sceneActions);
  $('#scene-list').addEventListener('dblclick', event => { const button = event.target.closest('[data-scene-select]'); if (button) renameScene(button.dataset.sceneSelect); });
  $('#scene-list').addEventListener('click', event => { if (event.target.closest('[data-scene-delete]')) { const id = event.target.closest('[data-scene-delete]').dataset.sceneDelete; if (doc.scenes.length <= 1) return tell('ต้องมีอย่างน้อย 1 Scene'); if (!confirm('ลบ Scene นี้หรือไม่?')) return; mutate(next => { next.scenes = next.scenes.filter(scene => scene.id !== id); if (next.activeSceneId === id) next.activeSceneId = next.scenes[0].id; }); selectedId = ''; renderAll(); } });
  $('#add-scene').addEventListener('click', createScene); $('#add-scene-bottom').addEventListener('click', createScene); $('#add-text').addEventListener('click', addText);
  $$('[data-add="text"]').forEach(button => button.addEventListener('click', addText));
  $$('[data-add="shape"]').forEach(button => button.addEventListener('click', () => addElement('shape')));
  $$('[data-add="image"]').forEach(button => button.addEventListener('click', () => $('#image-file').click()));
  $$('[data-add="ticker"]').forEach(button => button.addEventListener('click', () => addElement('ticker')));
  for (const t of ['clock', 'timer', 'badge', 'progress']) $$(`[data-add="${t}"]`).forEach(button => button.addEventListener('click', () => addElement(t)));
  $('#image-file').addEventListener('change', event => { addImageFile(event.target.files?.[0]); event.target.value = ''; });
  $$('.template-list [data-template]').forEach(button => button.addEventListener('click', () => applyTemplate(button.dataset.template)));
  $$('.panel-tabs [data-left-tab]').forEach(button => button.addEventListener('click', () => {
    $$('.panel-tabs .tab').forEach(tab => tab.classList.toggle('is-active', tab === button));
    $('#layers-panel').hidden = button.dataset.leftTab !== 'layers'; $('#templates-panel').hidden = button.dataset.leftTab !== 'templates';
  }));
  $('#delete-element').addEventListener('click', deleteElement); $('#duplicate-element').addEventListener('click', duplicateElement);
  $('#layer-up').addEventListener('click', () => reorderElement(1)); $('#layer-down').addEventListener('click', () => reorderElement(-1));
  bindValue('#doc-name', value => setDocumentName(value)); bindValue('#inspector-doc-name', value => setDocumentName(value));
  bindValue('#element-name', value => patchElement(el => { el.name = value.slice(0, 80); }, { history: false }));
  bindValue('#pos-x', value => changePosition('x', value), 'change'); bindValue('#pos-y', value => changePosition('y', value), 'change');
  bindValue('#pos-w', value => changePosition('w', value), 'change'); bindValue('#pos-h', value => changePosition('h', value), 'change');
  bindValue('#pos-rotation', value => changePosition('rotation', value), 'change');
  bindValue('#pos-opacity', value => changePosition('opacity', value), 'change'); bindValue('#pos-scale', value => changePosition('scale', value), 'change');
  bindValue('#text-content', value => patchElement(el => { el.content.value = value; }, { history: !typeCheckpoint }));
  $('#text-content').addEventListener('input', () => { clearTimeout(typeCheckpoint); typeCheckpoint = setTimeout(() => { typeCheckpoint = 0; }, 600); });
  bindValue('#font-size', value => patchElement(el => { el.style.fontSize = Number(value); }, { history: false }));
  bindValue('#font-weight', value => patchElement(el => { el.style.fontWeight = Number(value); } ), 'change');
  bindValue('#font-family', value => patchElement(el => { el.style.fontFamily = value; }), 'change');
  bindValue('#text-color', value => patchElement(el => { el.style.color = value; }, { history: false }));
  bindValue('#text-align', value => patchElement(el => { el.style.align = value; }), 'change');
  bindValue('#shape-fill', value => patchElement(el => { el.style.fill = value; }, { history: false }));
  bindValue('#shape-radius', value => patchElement(el => { el.style.radius = Number(value); }, { history: false }));
  bindValue('#letter-spacing', value => patchElement(el => { el.style.letterSpacing = Number(value) || 0; }, { history: false }));
  bindValue('#text-valign', value => patchElement(el => { el.style.vAlign = value; }), 'change');
  bindValue('#text-fit', value => patchElement(el => { el.style.fit = value; }), 'change');
  $('#text-upper').addEventListener('change', event => patchElement(el => { el.style.uppercase = event.target.checked; }));
  $('#text-shadow').addEventListener('change', event => patchElement(el => { el.style.shadow = event.target.checked; }));
  $('#shape-grad').addEventListener('change', event => patchElement(el => { el.style.fill2 = event.target.checked ? ($('#shape-fill2').value || '#111827') : ''; }));
  bindValue('#shape-fill2', value => patchElement(el => { el.style.fill2 = value; }, { history: false }));
  bindValue('#shape-angle', value => patchElement(el => { el.style.gradAngle = Number(value) || 0; }, { history: false }));
  $('#shape-shadow').addEventListener('change', event => patchElement(el => { el.style.shadow = event.target.checked; }));
  bindValue('#ticker-speed', value => patchElement(el => { el.style.tickerSpeed = Number(value); }, { history: false }));
  bindValue('#text-stroke', value => patchElement(el => { el.style.strokeWidth = Math.max(0, Math.min(40, Number(value) || 0)); }, { history: false }));
  bindValue('#text-stroke-color', value => patchElement(el => { el.style.strokeColor = value; }, { history: false }));
  bindValue('#ticker-direction', value => patchElement(el => { el.style.direction = value; }), 'change');
  bindValue('#shape-kind', value => patchElement(el => { el.style.kind = value; }), 'change');
  bindValue('#clock-format', value => patchElement(el => { el.content.format = value; }), 'change');
  bindValue('#clock-tz', value => patchElement(el => { el.content.tz = value === 'local' ? 'local' : Number(value); }), 'change');
  bindValue('#timer-start', value => patchElement(el => { el.content.start = value; }), 'change');
  // ช่องแก้สด: เปิดแล้วตั้งชื่อช่องตามชื่อ Element · คีย์ไม่ซ้ำในฉาก
  $('#field-on').addEventListener('change', e => patchElement(el => {
    if (!e.target.checked) { delete el.field; return; }
    const used = new Set(activeScene().elements.filter(x => x.field && x.id !== el.id).map(x => x.field.key));
    let n = 1; while (used.has(`f${n}`)) n++;
    el.field = { key: `f${n}`, label: el.name.slice(0, 40), kind: /^\s*-?\d+\s*$/.test(el.content.value || '') ? 'number' : 'text' };
  }));
  bindValue('#field-label', value => patchElement(el => { if (el.field) el.field.label = value.slice(0, 40) || el.name; }, { history: false }));
  bindValue('#field-kind', value => patchElement(el => { if (el.field) el.field.kind = value; }), 'change');
  bindValue('#field-column', value => patchElement(el => { if (!el.field) return; const v = value.trim().slice(0, 40); if (v) el.field.column = v; else delete el.field.column; }, { history: false }));
  // แหล่งข้อมูลของเอกสาร (Google Sheets / CSV) — WebMix เป็นคนดึง
  const validUrl = v => /^https?:\/\/\S+$/i.test(v.trim());
  function setData(patch) {
    mutate(next => {
      const cur = next.data || { url: '', header: true, refresh: 30 }, d = { ...cur, ...patch };
      if (!d.url) delete next.data; else next.data = d;
    });
  }
  $('#data-url').addEventListener('change', e => {
    const v = e.target.value.trim();
    if (v && !validUrl(v)) { tell('ลิงก์ต้องขึ้นต้นด้วย https://'); e.target.value = doc.data?.url || ''; return; }
    setData({ url: v });
  });
  $('#data-header').addEventListener('change', e => { if (doc.data) setData({ header: e.target.checked }); });
  $('#data-refresh').addEventListener('change', e => { if (doc.data) setData({ refresh: Number(e.target.value) }); });
  // ตัววิ่งจากฟีด RSS / JSON
  $('#ticker-source').addEventListener('change', e => {
    if (e.target.value === 'manual') { patchElement(el => { delete el.content.feed; }); return; }
    $('#ticker-feed-detail').hidden = false; $('#ticker-feed-url').focus();
  });
  $('#ticker-feed-url').addEventListener('change', e => {
    const v = e.target.value.trim();
    if (!v) { patchElement(el => { delete el.content.feed; }); return; }
    if (!validUrl(v)) { tell('ลิงก์ต้องขึ้นต้นด้วย https://'); return; }
    patchElement(el => { el.content.feed = { every: 5, max: 10, ...(el.content.feed || {}), url: v }; });
  });
  bindValue('#ticker-feed-every', value => patchElement(el => { if (el.content.feed) el.content.feed.every = Number(value); }), 'change');
  bindValue('#ticker-feed-max', value => patchElement(el => { if (el.content.feed) el.content.feed.max = Math.max(1, Math.min(30, Number(value) || 10)); }, { history: false }));
  // ปุ่มลัดของ Scene: ปุ่มเดียวใช้ได้ฉากเดียว (ย้ายจากฉากเดิมมา)
  $('#scene-hotkey').addEventListener('change', e => mutate(next => {
    const key = e.target.value;
    for (const sc of next.scenes) { if (sc.id === next.activeSceneId) { if (key) sc.hotkey = key; else delete sc.hotkey; } else if (key && sc.hotkey === key) delete sc.hotkey; }
  }));
  bindValue('#timer-mode', value => patchElement(el => { el.content.mode = value; }), 'change');
  const timerSeconds = () => Math.max(0, Math.min(86400, (Number($('#timer-min').value) || 0) * 60 + Math.min(59, Number($('#timer-sec').value) || 0)));
  bindValue('#timer-min', () => patchElement(el => { el.content.seconds = timerSeconds(); }), 'change');
  bindValue('#timer-sec', () => patchElement(el => { el.content.seconds = timerSeconds(); }), 'change');
  bindValue('#timer-format', value => patchElement(el => { el.content.format = value; }), 'change');
  bindValue('#timer-warn', value => patchElement(el => { el.style.warnAt = Number(value) || 0; }), 'change');
  bindValue('#timer-warn-color', value => patchElement(el => { el.style.warnColor = value; }, { history: false }));
  bindValue('#timer-end', value => patchElement(el => { el.content.endText = value.slice(0, 40); }, { history: false }));
  bindValue('#badge-fill', value => patchElement(el => { el.style.fill = value; }, { history: false }));
  $('#badge-dot').addEventListener('change', event => patchElement(el => { el.style.dot = event.target.checked; }));
  bindValue('#badge-dot-color', value => patchElement(el => { el.style.dotColor = value; }, { history: false }));
  $('#badge-blink').addEventListener('change', event => patchElement(el => { el.style.blink = event.target.checked; }));
  bindValue('#progress-value', value => patchElement(el => { setProp(el, 'progress', Math.max(0, Math.min(100, Math.round(Number(value) || 0)))); }), 'change');
  bindValue('#progress-track', value => patchElement(el => { el.style.fill = value; }, { history: false }));
  bindValue('#progress-bar', value => patchElement(el => { el.style.fill2 = value; }, { history: false }));
  bindValue('#progress-radius', value => patchElement(el => { el.style.radius = Number(value) || 0; }, { history: false }));
  $('#progress-label').addEventListener('change', event => patchElement(el => { el.style.showLabel = event.target.checked; }));
  bindValue('#image-fit', value => patchElement(el => { el.style.fit = value; }), 'change');
  $('#element-visible').addEventListener('change', event => patchElement(el => { el.visible = event.target.checked; }));
  $('#element-locked').addEventListener('change', event => patchElement(el => { el.locked = event.target.checked; }));
  bindValue('#transition-in', value => setPlayback('in', value), 'change'); bindValue('#transition-out', value => setPlayback('out', value), 'change'); bindValue('#transition-duration', value => setPlayback('durationMs', value), 'change');
  $('#overlay-slot').addEventListener('change', event => { currentSlot = Math.max(0, Math.min(7, Number(event.target.value) || 0)); $('#overlay-label').textContent = `Overlay ${currentSlot + 1}`; });
  $('#safe-guides').addEventListener('change', event => { $('#safe-overlay').hidden = !event.target.checked; });
  $('#zoom-in').addEventListener('click', () => { zoom = Math.min(2, +(zoom + .1).toFixed(1)); $('#zoom-label').textContent = `${Math.round(zoom * 100)}%`; $('#canvas-zoom').textContent = `${Math.round(zoom * 100)}%`; stage.style.transform = `scale(${zoom})`; });
  $('#zoom-out').addEventListener('click', () => { zoom = Math.max(.5, +(zoom - .1).toFixed(1)); $('#zoom-label').textContent = `${Math.round(zoom * 100)}%`; $('#canvas-zoom').textContent = `${Math.round(zoom * 100)}%`; stage.style.transform = `scale(${zoom})`; });
  $('#undo').addEventListener('click', undo); $('#redo').addEventListener('click', redo);
  addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') { event.preventDefault(); event.shiftKey ? redo() : undo(); }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'y') { event.preventDefault(); redo(); }
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    if (!typing && event.key === ' ') { event.preventDefault(); togglePlay(); return; }
    if (!typing && event.key === 'Home') { event.preventDefault(); seek(0); return; }
    if (!typing && (event.key === 'Backspace' || event.key === 'Delete') && selectedKey) { event.preventDefault(); deleteKey(); return; }
    if ((event.key === 'Backspace' || event.key === 'Delete') && selectedId && !typing) { event.preventDefault(); isMulti() ? deleteGroup() : deleteElement(); }
    if (typing) return;
    // Esc: ยกเลิกการเลือก → แสดงค่าของ Document / Scene (ปุ่มลัดของ Scene)
    if (event.key === 'Escape' && selectedId) { setSelection([]); renderAll(); return; }
    const mod = event.metaKey || event.ctrlKey, el = selectedElement();
    if (mod && event.key.toLowerCase() === 'a') { event.preventDefault(); setSelection(elements().filter(x => x.visible && !x.locked).map(x => x.id)); renderAll(); return; }
    if (isMulti()) {
      const group = selEls().filter(x => !x.locked);
      if (event.key.startsWith('Arrow') && !mod) {
        event.preventDefault(); const step = event.shiftKey ? 10 : 1;
        const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0, dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
        patchGroup(group, (target, t) => { if (dx) setProp(target, 'x', Math.round(t.x + dx)); if (dy) setProp(target, 'y', Math.round(t.y + dy)); }, { history: !event.repeat });
        return;
      }
      if (mod && event.key.toLowerCase() === 'd') { event.preventDefault(); duplicateGroup(); return; }
      if (mod && event.key.toLowerCase() === 'c' && !getSelection().toString()) { clipboard = selEls().map(snapshot); tell(`คัดลอก ${clipboard.length} ชิ้นแล้ว — กด Ctrl+V เพื่อวาง`); return; }
    }
    // ลูกศร: ขยับ 1 px (Shift = 10 px)
    if (el && !el.locked && event.key.startsWith('Arrow') && !mod) {
      event.preventDefault(); const step = event.shiftKey ? 10 : 1, t = tf(el);
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0, dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      patchElement(target => { if (dx) setProp(target, 'x', Math.round(t.x + dx)); if (dy) setProp(target, 'y', Math.round(t.y + dy)); }, { history: !event.repeat });
      return;
    }
    if (mod && event.key.toLowerCase() === 'd' && el) { event.preventDefault(); duplicateElement(); return; }
    if (mod && event.key.toLowerCase() === 'c' && el && !getSelection().toString()) { clipboard = [snapshot(el)]; tell('คัดลอกชิ้นงานแล้ว — กด Ctrl+V เพื่อวาง (วางข้าม Scene ได้)'); return; }
    if (mod && event.key.toLowerCase() === 'v' && clipboard) { event.preventDefault(); pasteElement(); }
  });
  let clipboard = null;
  function pasteElement() {
    const scene = activeScene(); if (!scene || !clipboard?.length) return;
    const list = clipboard.map(snapshot);
    // วางซ้ำที่เดิม → เลื่อนทั้งชุด 30 px
    const clash = list.some(c => scene.elements.some(item => item.transform.x === c.transform.x && item.transform.y === c.transform.y));
    list.forEach((copy, i) => {
      copy.id = `el-${Math.random().toString(36).slice(2, 9)}`; copy.transform.zIndex = scene.elements.length + i;
      if (clash) { copy.transform.x += 30; copy.transform.y += 30; copy.anim?.x?.forEach(k => { k.v += 30; }); copy.anim?.y?.forEach(k => { k.v += 30; }); }
    });
    checkpoint(); doc = snapshot(doc); activeScene().elements.push(...list); doc = api.sanitize(doc); setSelection(list.map(c => c.id)); renderAll(); persistDraft(); queueSync();
  }
  // แก้หลายชิ้นในครั้งเดียว (ย้อนกลับได้ทีเดียว)
  function patchGroup(group, fn, { history = true } = {}) {
    const ts = new Map(group.map(el => [el.id, tf(el)]));
    mutate(next => { for (const [id, t] of ts) { const el = findElementIn(next, id); if (el) fn(el, t); } }, { history });
  }
  function duplicateGroup() {
    const list = selEls().map(snapshot); if (!list.length) return;
    const scene = activeScene();
    list.forEach((copy, i) => { copy.id = `el-${Math.random().toString(36).slice(2, 9)}`; copy.name = `${copy.name} Copy`; copy.transform.x += 30; copy.transform.y += 30; copy.anim?.x?.forEach(k => { k.v += 30; }); copy.anim?.y?.forEach(k => { k.v += 30; }); copy.transform.zIndex = scene.elements.length + i; delete copy.field; });
    checkpoint(); doc = snapshot(doc); activeScene().elements.push(...list); doc = api.sanitize(doc); setSelection(list.map(c => c.id)); renderAll(); persistDraft(); queueSync();
  }
  function deleteGroup() {
    const ids = new Set(selEls().filter(el => !el.locked).map(el => el.id)); if (!ids.size) return;
    mutate(next => { const scene = next.scenes.find(item => item.id === next.activeSceneId); scene.elements = scene.elements.filter(el => !ids.has(el.id)); });
    setSelection([]); renderAll(); tell(`ลบ ${ids.size} ชิ้นแล้ว`);
  }
  // จัดชิดกันในกลุ่ม: เทียบกับกรอบรวมของชิ้นที่เลือก · กระจาย = ช่องว่างระหว่างชิ้นเท่ากัน
  $$('[data-malign]').forEach(button => button.addEventListener('click', () => {
    const group = selEls().filter(el => !el.locked); if (group.length < 2) return;
    const mode = button.dataset.malign, b = bboxOf(group);
    if (mode === 'dist-h' || mode === 'dist-v') {
      if (group.length < 3) return;
      const ax = mode === 'dist-h' ? 'x' : 'y', len = ax === 'x' ? 'width' : 'height';
      const sorted = [...group].sort((p, q) => tf(p)[ax] - tf(q)[ax]);
      const total = sorted.reduce((s, el) => s + tf(el)[len], 0), gap = ((ax === 'x' ? b.width : b.height) - total) / (sorted.length - 1);
      let at = ax === 'x' ? b.x : b.y; const pos = new Map();
      for (const el of sorted) { pos.set(el.id, Math.round(at)); at += tf(el)[len] + gap; }
      patchGroup(group, el => setProp(el, ax, pos.get(el.id)));
      return;
    }
    patchGroup(group, (el, t) => {
      if (mode === 'left') setProp(el, 'x', Math.round(b.x)); if (mode === 'center') setProp(el, 'x', Math.round(b.x + (b.width - t.width) / 2)); if (mode === 'right') setProp(el, 'x', Math.round(b.x + b.width - t.width));
      if (mode === 'top') setProp(el, 'y', Math.round(b.y)); if (mode === 'middle') setProp(el, 'y', Math.round(b.y + (b.height - t.height) / 2)); if (mode === 'bottom') setProp(el, 'y', Math.round(b.y + b.height - t.height));
    });
  }));
  $('#multi-duplicate').addEventListener('click', duplicateGroup);
  $('#multi-delete').addEventListener('click', deleteGroup);

  /* ---------------------------------------------------------------- ไม้บรรทัด + ไกด์ที่ลากเอง (เก็บในเอกสาร ไม่ออกอากาศ) */
  let guideDrag = null;
  const guidesOn = () => $('#show-guides').checked;
  function renderGuides() {
    const g = doc.guides || { x: [], y: [] };
    $('#user-guides').innerHTML = g.x.map((v, i) => `<i class="v" data-guide="x" data-i="${i}" style="left:${v / 19.2}%" title="ไกด์ X ${v} — ลากเพื่อย้าย · ลากออกนอกภาพหรือดับเบิลคลิกเพื่อลบ"></i>`).join('')
      + g.y.map((v, i) => `<i class="h" data-guide="y" data-i="${i}" style="top:${v / 10.8}%" title="ไกด์ Y ${v} — ลากเพื่อย้าย · ลากออกนอกภาพหรือดับเบิลคลิกเพื่อลบ"></i>`).join('');
    $('#clear-guides').hidden = !(g.x.length || g.y.length);
    if (!$('#ruler-x').childElementCount) {
      $('#ruler-x').innerHTML = [240, 480, 720, 960, 1200, 1440, 1680].map(v => `<span style="left:${v / 19.2}%">${v}</span>`).join('');
      $('#ruler-y').innerHTML = [270, 540, 810].map(v => `<span style="top:${v / 10.8}%">${v}</span>`).join('');
    }
  }
  function setGuides(fn, opts = {}) { mutate(next => { const g = next.guides ? { x: [...next.guides.x], y: [...next.guides.y] } : { x: [], y: [] }; fn(g); next.guides = g; }, opts); }
  function beginGuide(event, axis, index) {
    event.preventDefault(); event.stopPropagation();
    checkpoint();
    if (index < 0) { setGuides(g => { g[axis].push(axis === 'x' ? 960 : 540); }, { history: false }); index = -1; }
    guideDrag = { pointerId: event.pointerId, axis, index, fresh: index < 0, value: null };
    stage.setPointerCapture?.(event.pointerId);
    moveGuide(event);
  }
  function moveGuide(event) {
    const p = pointerPosition(event), v = guideDrag.axis === 'x' ? p.x : p.y, max = guideDrag.axis === 'x' ? 1920 : 1080;
    guideDrag.value = Math.round(v); guideDrag.out = v < -4 || v > max + 4 || (guideDrag.axis === 'x' ? p.y < 0 : p.x < 0);
    const nodes = [...$('#user-guides').querySelectorAll(`[data-guide="${guideDrag.axis}"]`)];
    const node = guideDrag.index < 0 ? nodes[nodes.length - 1] : nodes[guideDrag.index];
    if (node) { node.style[guideDrag.axis === 'x' ? 'left' : 'top'] = `${Math.max(0, Math.min(max, v)) / (max / 100)}%`; node.style.opacity = guideDrag.out ? '.3' : ''; node.classList.add('is-new'); }
  }
  function endGuide() {
    const d = guideDrag; guideDrag = null;
    setGuides(g => {
      const list = g[d.axis], at = d.index < 0 ? list.length - 1 : d.index;
      if (d.out || d.value == null) list.splice(at, 1); else list[at] = d.value;
    }, { history: false });
    if (d.out) tell('ลบไกด์แล้ว');
  }
  $('#ruler-x').addEventListener('pointerdown', e => { if (e.button === 0) beginGuide(e, 'x', -1); });
  $('#ruler-y').addEventListener('pointerdown', e => { if (e.button === 0) beginGuide(e, 'y', -1); });
  $('#user-guides').addEventListener('pointerdown', e => { const n = e.target.closest('[data-guide]'); if (n && e.button === 0) beginGuide(e, n.dataset.guide, +n.dataset.i); });
  $('#user-guides').addEventListener('dblclick', e => { const n = e.target.closest('[data-guide]'); if (n) setGuides(g => { g[n.dataset.guide].splice(+n.dataset.i, 1); }); });
  $('#clear-guides').addEventListener('click', () => setGuides(g => { g.x = []; g.y = []; }));
  $('#show-guides').addEventListener('change', e => { stage.classList.toggle('no-guides', !e.target.checked); });

  /* ---------------------------------------------------------------- ฟอนต์ที่อัปโหลด (ฝังในเอกสาร) */
  const MAX_FONT_BYTES = 1024 * 1024;
  const embeddedChars = d => d.scenes.flatMap(sc => sc.elements).reduce((sum, el) => sum + (el.type === 'image' ? el.content.src.length : 0), 0) + (d.fonts || []).reduce((s, f) => s + f.src.length, 0);
  function fillFontSelect() {
    const sel = $('#font-family'), custom = doc.fonts || [];
    const sig = custom.map(f => f.family + f.name).join('|');
    if (sel.dataset.sig === sig) return; sel.dataset.sig = sig;
    sel.innerHTML = api.allowedFonts.filter(f => f !== 'sans-serif').map(f => `<option>${escapeHtml(f)}</option>`).join('')
      + (custom.length ? `<optgroup label="ฟอนต์ที่อัปโหลด">${custom.map(f => `<option value="${escapeHtml(f.family)}">${escapeHtml(f.name)}</option>`).join('')}</optgroup>` : '');
  }
  function renderFonts() {
    const list = doc.fonts || [];
    $('#font-list').innerHTML = list.map(f => `<div class="font-row"><b style="font-family:'${escapeHtml(f.family)}'">${escapeHtml(f.name)}</b><small>${Math.round(f.src.length * 0.75 / 1024)} KB</small><button class="tiny-button danger" data-font-remove="${escapeHtml(f.family)}" title="ลบฟอนต์ (ข้อความที่ใช้อยู่จะกลับเป็น IBM Plex Sans Thai)">${icon('trash')}</button></div>`).join('');
  }
  function addFontFile(file) {
    if (!file) return;
    const ext = (/\.(ttf|otf|woff2?)$/i.exec(file.name || '') || [])[1]?.toLowerCase();
    if (!ext) return tell('รองรับไฟล์ฟอนต์ .ttf .otf .woff และ .woff2');
    if (file.size > MAX_FONT_BYTES) return tell('ไฟล์ฟอนต์ต้องไม่เกิน 1 MB — ลองใช้ .woff2 หรือฟอนต์ที่ตัดเฉพาะอักษรที่ใช้');
    if ((doc.fonts || []).length >= api.maxFonts) return tell(`ฝังฟอนต์ได้สูงสุด ${api.maxFonts} ไฟล์ต่อโปรเจกต์`);
    const reader = new FileReader();
    reader.onload = () => {
      const b64 = String(reader.result || '').split(',')[1] || '';
      const src = `data:font/${ext};base64,${b64}`;
      if (embeddedChars(doc) + src.length > MAX_EMBEDDED_IMAGE_CHARS) return tell('พื้นที่ฝังไฟล์ในเอกสาร CG เต็มแล้ว (ภาพ + ฟอนต์ รวมไม่เกิน 1.5 MB)');
      const family = `wmf-${Math.random().toString(36).slice(2, 10)}`, name = file.name.replace(/\.[^.]+$/, '').slice(0, 60) || 'Custom font';
      // ตรวจว่าเบราว์เซอร์อ่านไฟล์นี้ได้ก่อนเพิ่ม
      new FontFace(family, `url(${src})`).load().then(face => {
        document.fonts.add(face);
        mutate(next => {
          next.fonts = [...(next.fonts || []), { family, name, src }];
          const el = findElementIn(next, selectedId);
          if (el && el.style && 'fontFamily' in el.style && !isMulti()) el.style.fontFamily = family;
        });
        tell(`เพิ่มฟอนต์ “${name}” แล้ว`);
      }).catch(() => tell('ไฟล์ฟอนต์เสียหายหรือเบราว์เซอร์อ่านไม่ได้'));
    };
    reader.onerror = () => tell('อ่านไฟล์ฟอนต์ไม่สำเร็จ'); reader.readAsDataURL(file);
  }
  $('#font-upload').addEventListener('click', () => $('#font-file').click());
  $('#font-upload-inline').addEventListener('click', () => $('#font-file').click());
  $('#font-file').addEventListener('change', e => { addFontFile(e.target.files[0]); e.target.value = ''; });
  $('#font-list').addEventListener('click', e => {
    const b = e.target.closest('[data-font-remove]'); if (!b) return;
    const fam = b.dataset.fontRemove;
    mutate(next => { next.fonts = (next.fonts || []).filter(f => f.family !== fam); for (const sc of next.scenes) for (const el of sc.elements) if (el.style?.fontFamily === fam) el.style.fontFamily = 'IBM Plex Sans Thai'; });
    tell('ลบฟอนต์แล้ว');
  });
  // จัดชิดขอบ/กึ่งกลางของเฟรม
  $$('[data-align]').forEach(button => button.addEventListener('click', () => {
    const el = selectedElement(); if (!el || el.locked) return; const t = tf(el), mode = button.dataset.align;
    patchElement(target => {
      if (mode === 'left') setProp(target, 'x', 0); if (mode === 'center') setProp(target, 'x', Math.round((1920 - t.width) / 2)); if (mode === 'right') setProp(target, 'x', Math.round(1920 - t.width));
      if (mode === 'top') setProp(target, 'y', 0); if (mode === 'middle') setProp(target, 'y', Math.round((1080 - t.height) / 2)); if (mode === 'bottom') setProp(target, 'y', Math.round(1080 - t.height));
    });
  }));

  /* ---------------------------------------------------------------- ไทม์ไลน์คีย์เฟรม */
  const sceneTl = () => api.sceneTimeline(activeScene());
  const duration = () => sceneTl().duration;
  const snapT = t => Math.max(0, Math.min(duration(), Math.round(Math.round(t / FRAME) * FRAME)));
  const fmtTime = ms => { const s = Math.max(0, ms) / 1000; return `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(2).padStart(5, '0')}`; };
  const fmtVal = (prop, v) => prop === 'opacity' || prop === 'scale' || prop === 'progress' ? `${Math.round(v)}%` : prop === 'rotation' ? `${Math.round(v)}°` : String(Math.round(v));
  // ตั้งค่า: คุณสมบัติที่มีคีย์ → ใส่/แก้คีย์ ณ หัวอ่าน (auto-key) · ไม่มีคีย์ → ค่าคงที่
  function setProp(el, prop, value) {
    const keys = el.anim?.[prop];
    if (!keys?.length) { el.transform[prop] = value; return; }
    const t = Math.round(playhead), at = keys.findIndex(k => Math.abs(k.t - t) < 1);
    if (at >= 0) keys[at].v = value;
    else { keys.push({ t, v: value, e: keys.find(k => k.t < t)?.e || 'ease' }); keys.sort((a, b) => a.t - b.t); }
  }
  function upsertKey(el, prop, t, v, e) {
    el.anim = el.anim || {}; const keys = el.anim[prop] = el.anim[prop] || [];
    const at = keys.findIndex(k => Math.abs(k.t - t) < 1);
    if (at >= 0) { keys[at].v = v; if (e) keys[at].e = e; } else { keys.push({ t: Math.round(t), v, e: e || 'ease' }); keys.sort((a, b) => a.t - b.t); }
  }
  function dropEmpty(el) { if (!el.anim) return; for (const p of Object.keys(el.anim)) if (!el.anim[p]?.length) delete el.anim[p]; if (!Object.keys(el.anim).length) delete el.anim; }
  // นาฬิกาจับเวลา: เปิด = เริ่มทำแอนิเมชัน (คีย์แรกที่หัวอ่าน) · ปิด = ลบคีย์ทั้งหมดและคงค่าปัจจุบัน
  function toggleStopwatch(id, prop) {
    mutate(next => {
      const el = findElementIn(next, id); if (!el) return;
      const now = api.valueAt(el, prop, playhead);
      if (el.anim?.[prop]) { delete el.anim[prop]; el.transform[prop] = Math.round(now); dropEmpty(el); if (selectedKey?.id === id && selectedKey.prop === prop) selectedKey = null; }
      else { upsertKey(el, prop, Math.round(playhead), now); selectedKey = { id, prop, t: Math.round(playhead) }; }
    });
  }
  // ◆ ที่หัวอ่าน: มีคีย์อยู่ = ลบ · ไม่มี = เพิ่มด้วยค่าปัจจุบัน
  function toggleKeyHere(id, prop) {
    mutate(next => {
      const el = findElementIn(next, id); if (!el) return;
      const t = Math.round(playhead), keys = el.anim?.[prop] || [], at = keys.findIndex(k => Math.abs(k.t - t) < 1);
      if (at >= 0) { el.transform[prop] = Math.round(api.valueAt(el, prop, t)); keys.splice(at, 1); dropEmpty(el); selectedKey = null; }
      else { upsertKey(el, prop, t, api.valueAt(el, prop, t)); selectedKey = { id, prop, t }; }
    });
  }
  function keyAllHere() {
    const el = selectedElement(); if (!el) return tell('เลือกชิ้นที่จะใส่คีย์ก่อน');
    mutate(next => { const target = findElementIn(next, el.id); const t = Math.round(playhead); for (const p of propsOf(target)) upsertKey(target, p, t, api.valueAt(target, p, t)); });
    tell(`ใส่คีย์ทุกค่าที่ ${fmtTime(playhead)}`);
  }
  function deleteKey() {
    if (!selectedKey) return;
    const { id, prop, t } = selectedKey; selectedKey = null;
    mutate(next => { const el = findElementIn(next, id); const keys = el?.anim?.[prop]; if (!keys) return; const at = keys.findIndex(k => k.t === t); if (at < 0) return; if (keys.length === 1) el.transform[prop] = Math.round(keys[0].v); keys.splice(at, 1); dropEmpty(el); });
  }
  function selectedKeyObj() { const el = selectedKey && elements().find(e => e.id === selectedKey.id); return el?.anim?.[selectedKey.prop]?.find(k => k.t === selectedKey.t) || null; }
  // แอนิเมชันสำเร็จรูป: เริ่มที่หัวอ่าน ยาว 0.6 วิ จบที่ค่าปัจจุบัน
  function applyPreset(name) {
    const el = selectedElement(); if (!el) return tell('เลือกชิ้นที่จะใส่ Preset ก่อน');
    mutate(next => {
      const target = findElementIn(next, el.id), r = api.resolve(target, playhead), T = Math.round(playhead), D = 600, E = Math.min(duration(), T + D);
      const set = (prop, a, b, e = 'out', t0 = T, t1 = E) => { target.anim = target.anim || {}; target.anim[prop] = [{ t: t0, v: a, e }, { t: t1, v: b, e: 'ease' }]; };
      if (name === 'fly-left') { set('x', r.x - 320, r.x); set('opacity', 0, r.opacity); }
      else if (name === 'fly-right') { set('x', r.x + 320, r.x); set('opacity', 0, r.opacity); }
      else if (name === 'rise') { set('y', r.y + 120, r.y); set('opacity', 0, r.opacity); }
      else if (name === 'fade-in') set('opacity', 0, r.opacity, 'ease');
      else if (name === 'pop') { set('scale', 0, r.scale, 'back'); set('opacity', 0, r.opacity, 'out', T, Math.min(duration(), T + 200)); }
      else if (name === 'wipe-in') set('width', 1, r.width, 'out');
      else if (name === 'fade-out') { const end = duration(); set('opacity', r.opacity, 0, 'in', Math.max(0, end - 500), end); }
    });
    tell('ใส่ Preset แล้ว — กด ▶ เพื่อดู');
  }
  function seek(t, { snap = true } = {}) {
    playhead = snap ? snapT(t) : Math.max(0, Math.min(duration(), t));
    if (playing) playStart = performance.now() - playhead;
    drawPreview(); positionSelection(); updatePlayhead();
    if (!playing) renderInspector();
  }
  function updatePlayhead() {
    $('#kf-inner').style.setProperty('--p', String(Math.min(1, playhead / duration())));
    $('#kf-time').textContent = fmtTime(playhead);
    const sel = selectedElement();
    if (sel) {
      $$('#kf-rows [data-val]').forEach(node => { node.textContent = fmtVal(node.dataset.val, api.valueAt(sel, node.dataset.val, playhead)); });
      // ช่องตัวเลขใน Properties ตามหัวอ่าน (ข้ามช่องที่กำลังพิมพ์)
      if (playing) { const rt = tf(sel); for (const [id, prop] of [['#pos-x', 'x'], ['#pos-y', 'y'], ['#pos-w', 'width'], ['#pos-h', 'height'], ['#pos-rotation', 'rotation'], ['#pos-opacity', 'opacity'], ['#pos-scale', 'scale']]) if (document.activeElement !== $(id)) $(id).value = Math.round(rt[prop]); }
    }
  }
  function playLoop(now) {
    if (!playing) return;
    const tl = sceneTl(); let t = now - playStart;
    if (t >= tl.duration) { if (tl.loop) { playStart += tl.duration * Math.floor(t / tl.duration); t %= tl.duration; } else { playhead = tl.duration; stopPlay(); seek(tl.duration); return; } }
    playhead = t; drawPreview(); positionSelection(); updatePlayhead();
    requestAnimationFrame(playLoop);
  }
  function togglePlay() { playing ? stopPlay() : startPlay(); }
  function startPlay() {
    if (playhead >= duration() - 1) playhead = 0;
    playing = true; playStart = performance.now() - playhead; $('#kf-play').innerHTML = icon('pause'); $('#kf-play').classList.add('is-on'); requestAnimationFrame(playLoop);
  }
  function stopPlay() { if (!playing) return; playing = false; $('#kf-play').innerHTML = icon('play'); $('#kf-play').classList.remove('is-on'); renderInspector(); }
  function renderTimeline() {
    const tl = sceneTl(), D = tl.duration, pct = t => `${Math.min(100, t / D * 100)}%`;
    if (document.activeElement !== $('#kf-duration')) $('#kf-duration').value = String(+(D / 1000).toFixed(2));
    $('#kf-loop').checked = tl.loop;
    if (playhead > D) playhead = D;
    $('#kf-outmark').hidden = !tl.outAt; $('#kf-inner').style.setProperty('--o', String(tl.outAt / D)); $('#kf-setout').classList.toggle('is-on', !!tl.outAt);
    const step = D <= 3000 ? 500 : D <= 8000 ? 1000 : D <= 20000 ? 2000 : 5000;
    let ticks = '';
    for (let t = 0; t <= D + 1; t += step / 2) ticks += t % step ? `<span class="kf-tick minor" style="left:${pct(t)}"></span>` : `<span class="kf-tick" style="left:${pct(t)}">${t / 1000}s</span>`;
    $('#kf-ruler').innerHTML = ticks;
    const ordered = [...elements()].sort((a, b) => b.transform.zIndex - a.transform.zIndex);
    let html = '';
    for (const el of ordered) {
      const times = [...new Set(Object.values(el.anim || {}).flatMap(keys => keys.map(k => k.t)))].sort((a, b) => a - b);
      const span = times.length > 1 ? `<span class="kf-span" style="left:${pct(times[0])};width:calc(${pct(times.at(-1))} - ${pct(times[0])})"></span>` : '';
      const isSel = el.id === selectedId;
      html += `<div class="kf-row is-layer${isSel ? ' is-selected' : ''}" data-kf-layer="${escapeHtml(el.id)}"><div class="kf-name"><span class="kf-ic">${typeIcon(el.type)}</span><span class="kf-label">${escapeHtml(el.name)}</span>${times.length ? `<small class="kf-val kf-count">${times.length}${icon('diamond', 'ic-sm ic-fill-all')}</small>` : ''}</div><div class="kf-track">${span}${times.map(t => `<i class="kf-key is-sum" style="left:${pct(t)}"></i>`).join('')}</div></div>`;
      if (!isSel) continue;
      for (const prop of propsOf(el)) {
        const keys = el.anim?.[prop] || [], on = keys.length > 0, here = keys.some(k => Math.abs(k.t - playhead) < 1);
        const pspan = keys.length > 1 ? `<span class="kf-span" style="left:${pct(keys[0].t)};width:calc(${pct(keys.at(-1).t)} - ${pct(keys[0].t)})"></span>` : '';
        html += `<div class="kf-row is-prop" data-kf-prop="${prop}"><div class="kf-name"><button class="kf-btn${on ? ' is-on' : ''}" data-kf-watch="${prop}" title="${on ? 'ปิดแอนิเมชัน (ลบคีย์ทั้งหมด)' : 'เริ่มทำแอนิเมชัน (ใส่คีย์แรกที่หัวอ่าน)'}">${icon('stopwatch')}</button><span class="kf-label">${PROP_LABEL[prop]}</span><span class="kf-val" data-val="${prop}">${fmtVal(prop, api.valueAt(el, prop, playhead))}</span><button class="kf-btn kf-diamond-btn${here ? ' is-on' : ''}" data-kf-here="${prop}" title="เพิ่ม / ลบคีย์ที่หัวอ่าน">${icon('diamond', here ? 'ic-fill-all' : '')}</button></div><div class="kf-track" data-kf-track="${prop}">${pspan}${keys.map(k => `<i class="kf-key${k.e === 'hold' ? ' is-hold' : ''}${selectedKey && selectedKey.id === el.id && selectedKey.prop === prop && selectedKey.t === k.t ? ' is-selected' : ''}" data-kf-key="${prop}" data-t="${k.t}" style="left:${pct(k.t)}" title="${fmtTime(k.t)} · ${fmtVal(prop, k.v)} · ${k.e}"></i>`).join('')}</div></div>`;
      }
    }
    const scrollToSel = renderTimeline.lastSel !== selectedId; renderTimeline.lastSel = selectedId;
    $('#kf-rows').innerHTML = html || '<div class="kf-empty">Scene นี้ยังไม่มีชิ้นงาน — เพิ่ม Text / Shape / Image จากแผงซ้าย แล้วกดนาฬิกาจับเวลาที่คุณสมบัติเพื่อเริ่มทำแอนิเมชัน</div>';
    if (selectedKey && selectedKey.id !== selectedId) selectedKey = null;
    const key = selectedKeyObj();
    if (selectedKey && !key) selectedKey = null;
    $('#kf-ease').disabled = $('#kf-delkey').disabled = !key;
    if (key) $('#kf-ease').value = key.e;
    $('#kf-addkey').disabled = $('#kf-preset').disabled = !selectedElement();
    // เลือกชิ้นใหม่ → เลื่อนไทม์ไลน์ให้เห็นแถวคุณสมบัติของชิ้นนั้น
    if (scrollToSel && selectedId) { const sc = $('#kf-scroll'), row = $('#kf-rows .is-layer.is-selected'); if (row && sc.clientHeight) sc.scrollTop = Math.max(0, row.offsetTop - 24); }
    updatePlayhead();
  }
  const timeAt = clientX => { const r = $('#kf-ruler').getBoundingClientRect(); return (clientX - r.left) / Math.max(1, r.width) * duration(); };
  const kfInner = $('#kf-inner');
  kfInner.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    const btn = event.target.closest('button'); if (btn) return;
    // ปล่อยโฟกัสช่องตัวเลข เพื่อให้ค่าใน Properties เปลี่ยนตามหัวอ่าน
    if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) document.activeElement.blur();
    const keyNode = event.target.closest('[data-kf-key]');
    if (keyNode) {
      event.preventDefault(); stopPlay();
      const prop = keyNode.dataset.kfKey, t = +keyNode.dataset.t;
      selectedKey = { id: selectedId, prop, t }; checkpoint();
      kfDrag = { kind: 'key', pointerId: event.pointerId, prop, from: t, cur: t, x0: event.clientX, moved: false };
      kfInner.setPointerCapture(event.pointerId); renderTimeline(); return;
    }
    const layer = event.target.closest('[data-kf-layer] .kf-name');
    if (layer) { selectedId = layer.parentElement.dataset.kfLayer; selectedKey = null; renderAll(); return; }
    if (event.target.closest('.kf-track')) {
      event.preventDefault(); stopPlay();
      kfDrag = { kind: 'scrub', pointerId: event.pointerId }; kfInner.setPointerCapture(event.pointerId); seek(timeAt(event.clientX));
    }
  });
  kfInner.addEventListener('pointermove', event => {
    if (!kfDrag || kfDrag.pointerId !== event.pointerId) return;
    if (kfDrag.kind === 'scrub') { seek(timeAt(event.clientX)); return; }
    if (!kfDrag.moved && Math.abs(event.clientX - kfDrag.x0) < 3) return;
    kfDrag.moved = true;
    // ลากคีย์: จับกริดเฟรม · ดูดเข้าหัวอ่านเมื่อใกล้ · ห้ามทับคีย์อื่น
    let t = snapT(timeAt(event.clientX));
    const r = $('#kf-ruler').getBoundingClientRect();
    if (Math.abs(t - playhead) / duration() * r.width < 6) t = Math.round(playhead);
    const el = selectedElement(), keys = el?.anim?.[kfDrag.prop];
    if (!keys || t === kfDrag.cur || keys.some(k => k.t === t)) return;
    const prev = kfDrag.cur; kfDrag.cur = t;
    mutate(next => { const k = findElementIn(next, selectedId).anim[kfDrag.prop].find(item => item.t === prev); if (k) k.t = t; findElementIn(next, selectedId).anim[kfDrag.prop].sort((a, b) => a.t - b.t); }, { history: false, localRender: false, sync: false });
    selectedKey = { id: selectedId, prop: kfDrag.prop, t };
    drawPreview(); positionSelection(); renderTimeline(); renderInspector();
  });
  function endKfDrag(event) {
    if (!kfDrag || (event && kfDrag.pointerId !== event.pointerId)) return;
    const was = kfDrag; kfDrag = null;
    if (was.kind === 'key') {
      if (!was.moved) { undoStack.pop(); refreshHistoryButtons(); seek(was.from); renderTimeline(); }
      else queueSync();
    }
  }
  kfInner.addEventListener('pointerup', endKfDrag); kfInner.addEventListener('pointercancel', endKfDrag); kfInner.addEventListener('lostpointercapture', endKfDrag);
  kfInner.addEventListener('click', event => {
    const watch = event.target.closest('[data-kf-watch]'); if (watch) { stopPlay(); toggleStopwatch(selectedId, watch.dataset.kfWatch); return; }
    const here = event.target.closest('[data-kf-here]'); if (here) { stopPlay(); toggleKeyHere(selectedId, here.dataset.kfHere); }
  });
  // ดับเบิลคลิกบนแถวคุณสมบัติ = ใส่คีย์ ณ จุดนั้น
  kfInner.addEventListener('dblclick', event => {
    const track = event.target.closest('[data-kf-track]'); if (!track || event.target.closest('[data-kf-key]')) return;
    const prop = track.dataset.kfTrack, t = snapT(timeAt(event.clientX));
    seek(t); mutate(next => { const el = findElementIn(next, selectedId); if (el) upsertKey(el, prop, t, api.valueAt(el, prop, t)); }); selectedKey = { id: selectedId, prop, t }; renderTimeline();
  });
  $('#kf-play').addEventListener('click', togglePlay);
  $('#kf-setout').addEventListener('click', () => {
    const tl = sceneTl(), at = snapT(playhead), remove = tl.outAt && Math.abs(tl.outAt - at) < FRAME;
    if (!remove && (at <= 0 || at >= tl.duration)) { tell('เลื่อนหัวอ่านไปยังจุดที่ต้องการให้เริ่มขาออกก่อน (ระหว่างต้นกับท้ายไทม์ไลน์)'); return; }
    mutate(next => { const scene = next.scenes.find(item => item.id === next.activeSceneId); const t = { ...(scene.timeline || { duration: 3000 }) }; if (remove) delete t.outAt; else t.outAt = at; scene.timeline = t; });
    tell(remove ? 'ลบจุด Out แล้ว' : 'ตั้งจุด Out แล้ว — Take เล่นถึงจุดนี้แล้วค้าง · Clear เล่นช่วงที่เหลือก่อนเอาออก');
  });
  $('#kf-start').addEventListener('click', () => { stopPlay(); seek(0); });
  $('#kf-duration').addEventListener('change', event => {
    const ms = Math.round(Math.max(0.5, Math.min(60, Number(event.target.value) || 3)) * 1000);
    mutate(next => { const scene = next.scenes.find(item => item.id === next.activeSceneId); scene.timeline = { ...(scene.timeline || {}), duration: ms }; });
  });
  $('#kf-loop').addEventListener('change', event => mutate(next => { const scene = next.scenes.find(item => item.id === next.activeSceneId); scene.timeline = { ...(scene.timeline || { duration: 3000 }), loop: event.target.checked }; }));
  $('#kf-ease').addEventListener('change', event => {
    if (!selectedKey) return; const { id, prop, t } = selectedKey;
    mutate(next => { const k = findElementIn(next, id)?.anim?.[prop]?.find(item => item.t === t); if (k) k.e = event.target.value; });
  });
  $('#kf-delkey').addEventListener('click', deleteKey);
  $('#kf-addkey').addEventListener('click', () => { stopPlay(); keyAllHere(); });
  $('#kf-preset').addEventListener('change', event => { const v = event.target.value; event.target.value = ''; if (v) { stopPlay(); applyPreset(v); } });
  $$('.dock-tab').forEach(tab => tab.addEventListener('click', () => {
    $$('.dock-tab').forEach(item => item.classList.toggle('is-active', item === tab));
    $('#kf-panel').hidden = tab.dataset.dock !== 'timeline'; $('#scenes-panel').hidden = tab.dataset.dock !== 'scenes';
  }));
  $('#save-project').addEventListener('click', saveLibrary);
  $('#library').addEventListener('change', event => {
    if (!event.target.value) return;
    try { const item = JSON.parse(localStorage.getItem('webmix:cg-projects') || '[]').find(entry => entry.id === event.target.value); if (item) replaceDocument(item.document || item, { history: true }); }
    catch { tell('เปิดแบบที่บันทึกไว้ไม่ได้'); }
    event.target.value = '';
  });
  $('#export-project').addEventListener('click', exportDocument); $('#import-project').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', event => { importDocument(event.target.files?.[0]); event.target.value = ''; });
  $('#preview-webmix').addEventListener('click', () => {
    if (isStaged) { send('preview:clear', { slot: currentSlot }); isStaged = false; tell('นำกราฟิกออกจาก Preview แล้ว'); }
    else { send('preview:set', { slot: currentSlot, sceneId: doc.activeSceneId }); isStaged = true; tell(`ส่งไป Preview · Overlay ${currentSlot + 1}`); }
    renderAll();
  });
  $('#take').addEventListener('click', () => send('take', { slot: currentSlot, effect: doc.playback.in, duration: doc.playback.durationMs }));
  $('#clear').addEventListener('click', () => send('clear', { slot: currentSlot, effect: doc.playback.out, duration: doc.playback.durationMs }));

  channel?.addEventListener('message', event => {
    const msg = event.data; if (!msg || msg.channel !== channelId) return;
    if (msg.type === 'snapshot' || msg.type === 'init') {
      connected = true; doc = api.sanitize(msg.document || msg.design || doc); revision = Number(msg.revision) || revision; resetEdits();
      currentSlot = Number.isInteger(msg.slot) ? Math.max(0, Math.min(7, msg.slot)) : currentSlot; isOnAir = !!msg.visible; isStaged = !!msg.staged;
      setSaveState('บันทึกแล้ว'); renderConnectionState(); renderAll(); persistDraft();
    } else if (msg.type === 'document:ack') { inflightEdits.shift(); revision = Math.max(revision, Number(msg.revision) || revision); setSaveState('บันทึกแล้ว'); }
    else if (msg.type === 'document:update' && msg.document) {
      // WebMix ยังไม่ได้รับการแก้บางส่วนของเรา → แก้ซ้ำบนเอกสารใหม่ แล้วส่งกลับให้ตรงกัน
      const pending = [...inflightEdits.flat(), ...unsentEdits];
      doc = pending.length ? replayEdits(api.sanitize(msg.document), pending) : api.sanitize(msg.document);
      revision = Math.max(revision, Number(msg.revision) || revision); renderAll();
      if (pending.length) { persistDraft(); queueSync(); }
    }
    else if (msg.type === 'document:rollback') { resetEdits(); doc = api.sanitize(msg.document || doc); renderAll(); persistDraft(); tell(msg.message || 'WebMix ปฏิเสธการบันทึก CG'); }
    else if (msg.type === 'onair:state' || msg.type === 'state') { isOnAir = !!msg.visible; isStaged = !!msg.staged; if (msg.outro) tell('กำลังเล่นแอนิเมชันขาออก — กด Clear อีกครั้งเพื่อเอาออกทันที'); if (Number.isInteger(msg.slot) && msg.slot >= 0) currentSlot = msg.slot; renderAll(); }
    else if (msg.type === 'disconnect') { connected = false; isOnAir = false; isStaged = false; renderConnectionState(); renderAll(); tell(msg.message || 'ตัดการเชื่อมต่อจาก WebMix'); }
    else if (msg.type === 'error') { tell(msg.message || 'WebMix ทำรายการไม่สำเร็จ'); }
  });
  $('#library').addEventListener('focus', fillLibrary);
  if (channel) {
    renderConnectionState(); setTimeout(() => { if (!connected) { $('#connection-text').textContent = 'ไม่พบ WebMix'; tell('เปิด CG Studio จากแหล่งภาพ CG Studio ใน WebMix เพื่อเชื่อมต่อ'); } }, 2200);
    send('hello', { protocolVersion: 1 });
  } else {
    try { const draft = localStorage.getItem(storageKey()); if (draft) doc = api.sanitize(JSON.parse(draft)); } catch {}
  }
  renderAll(); fillLibrary();
  addEventListener('webmix-cg-image-ready', drawPreview);
  addEventListener('resize', positionSelection);
  // ปรับขนาดเลย์เอาต์: ลากขอบแผงซ้าย / ขวา / ไทม์ไลน์ · ลูกศรเมื่อโฟกัส · ดับเบิลคลิก = ค่าเริ่มต้น · จำไว้ในเครื่อง
  (() => {
    const KEY = 'webmix:cg-layout', root = document.documentElement.style;
    const LIM = { left: [200, 480, '--left-w'], right: [240, 520, '--right-w'], dock: [120, 560, '--dock-h'] };
    let v = {}; try { v = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch {}
    const max = k => {
      const shell = $('.app-shell').getBoundingClientRect(), other = k === 'left' ? 'right' : 'left';
      if (k === 'dock') return Math.min(LIM.dock[1], $('.center-panel').getBoundingClientRect().height - 48 - 26 - 68 - 26 - 160);
      const otherW = $(other === 'left' ? '.left-panel' : '.inspector-panel').getBoundingClientRect().width;
      return Math.min(LIM[k][1], shell.width - otherW - 420 - 16);
    };
    const apply = () => {
      for (const [k, [lo, , cssVar]] of Object.entries(LIM)) {
        if (Number.isFinite(v[k])) root.setProperty(cssVar, `${Math.round(Math.max(lo, Math.min(v[k], Math.max(lo, max(k)))))}px`); else root.removeProperty(cssVar);
      }
      requestAnimationFrame(positionSelection);
    };
    const save = () => { try { localStorage.setItem(KEY, JSON.stringify(v)); } catch {} apply(); };
    const size = k => k === 'left' ? $('.left-panel').getBoundingClientRect().width : k === 'right' ? $('.inspector-panel').getBoundingClientRect().width : $('.bottom-dock').getBoundingClientRect().height;
    $$('.split').forEach(h => {
      const k = h.dataset.split;
      h.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault(); h.setPointerCapture(e.pointerId); h.classList.add('is-drag');
        document.body.classList.add('is-resizing', k === 'dock' ? 'ry' : 'rx');
        const start = k === 'dock' ? e.clientY : e.clientX, base = size(k);
        const move = ev => {
          const d = (k === 'dock' ? ev.clientY : ev.clientX) - start;
          v[k] = base + (k === 'left' ? d : -d); apply();
        };
        const up = () => { h.removeEventListener('pointermove', move); h.classList.remove('is-drag'); document.body.classList.remove('is-resizing', 'rx', 'ry'); v[k] = Math.round(size(k)); save(); };
        h.addEventListener('pointermove', move); h.addEventListener('pointerup', up, { once: true }); h.addEventListener('pointercancel', up, { once: true });
      });
      h.addEventListener('dblclick', () => { delete v[k]; save(); });
      h.addEventListener('keydown', e => {
        const step = e.shiftKey ? 40 : 10;
        const dir = { ArrowLeft: k === 'left' ? -1 : 1, ArrowRight: k === 'left' ? 1 : -1, ArrowUp: 1, ArrowDown: -1 }[e.key];
        if (!dir || (k === 'dock') !== (e.key === 'ArrowUp' || e.key === 'ArrowDown')) return;
        e.preventDefault(); v[k] = Math.round(size(k)) + dir * step; save(); v[k] = Math.round(size(k)); save();
      });
    });
    addEventListener('resize', apply);
    apply();
    return { get: () => ({ ...v }), reset() { v = {}; save(); } };
  })();
})();
