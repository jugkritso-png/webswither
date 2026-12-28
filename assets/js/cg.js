/* WebMix CG document model + safe Canvas renderer. */
(function (root) {
  'use strict';

  const SCHEMA_VERSION = 2;
  const MAX_SCENES = 30;
  const MAX_ELEMENTS = 500;
  const MAX_ELEMENTS_PER_SCENE = 100;
  const MAX_IMAGE_DATA = 3_000_000;
  const ALLOWED_FONTS = ['Inter', 'IBM Plex Sans Thai', 'system-ui', 'Arial', 'sans-serif'];
  const MOTIONS = ['cut', 'fade', 'zoom', 'slide-left', 'slide-right', 'slide-up', 'slide-down', 'wipe'];
  const LEGACY_TEMPLATES = ['lower-third', 'top-banner', 'live-bug', 'ticker', 'score-card', 'full-screen', 'clock-bug', 'countdown', 'scoreboard'];
  // ชนิดชิ้นงาน: ข้อความ · ตัววิ่ง · รูปทรง · ภาพ · นาฬิกา · ตัวจับเวลา · ป้าย (LIVE / REC) · แถบความคืบหน้า
  const TYPES = ['text', 'ticker', 'shape', 'image', 'clock', 'timer', 'badge', 'progress'];
  const TEXTUAL = ['text', 'ticker', 'clock', 'timer', 'badge', 'progress'];
  const CLOCK_FORMATS = ['HH:mm', 'HH:mm:ss', 'h:mm a', 'h:mm:ss a', 'date', 'day-date', 'date-time'];
  const TIMER_FORMATS = ['auto', 'mm:ss', 'hh:mm:ss', 'ss'];
  // ชิ้นที่เปิดเป็นช่องแก้สดได้ · ปุ่มลัดต่อ Scene
  const FIELD_TYPES = ['text', 'ticker', 'badge'];
  const DATA_REFRESH = [0, 10, 30, 60, 300];
  const webUrl = v => { const u = String(v || '').trim(); return u.length <= 2048 && /^https?:\/\/[^\s/$.?#][^\s]*$/i.test(u) ? u : ''; };
  const HOTKEYS = Array.from({ length: 12 }, (_, i) => `F${i + 1}`);
  // คีย์เฟรม: คุณสมบัติที่ทำแอนิเมชันได้ · ชนิดการเร่ง/ผ่อน (ใช้กับช่วงจากคีย์นี้ไปคีย์ถัดไป)
  const ANIM_PROPS = ['x', 'y', 'width', 'height', 'rotation', 'opacity', 'scale', 'progress'];
  const EASES = ['linear', 'ease', 'in', 'out', 'hold', 'back'];
  const MAX_KEYS = 60;
  const uid = () => `cg-${Math.random().toString(36).slice(2, 10)}`;
  // ข้อความตัวอย่างของแบบใหม่ — ตามภาษาหน้าจอตอนสร้าง (ผู้ใช้แก้เองได้)
  const tr = s => (root.WebMix && root.WebMix.i18n ? root.WebMix.i18n.t(s) : s);
  const sanitizedCache = new WeakMap();
  let assetRevision = 0;
  const clamp = (value, min, max, fallback) => Number.isFinite(+value) ? Math.max(min, Math.min(max, +value)) : fallback;
  const cleanText = (value, max, fallback = '') => String(value ?? fallback).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);
  const color = (value, fallback) => /^(#[\da-f]{3,8}|rgba?\([\d\s.,%]+\))$/i.test(String(value || '')) ? String(value) : fallback;
  // สีเดิม + ความโปร่ง (ใช้ไล่สีพื้นเทมเพลต) — สีที่ไม่ใช่ hex คืนค่าเดิม
  const withAlpha = (c, a) => {
    const m = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(c || '');
    if (!m) return c;
    const h = m[1].length === 3 ? m[1].replace(/./g, x => x + x) : m[1];
    return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${a})`;
  };
  const defaults = () => ({
    schemaVersion: SCHEMA_VERSION, id: uid(), name: tr('กราฟิกใหม่'), output: { width: 1920, height: 1080 }, activeSceneId: 'scene-main', playback: { in: 'fade', out: 'fade', durationMs: 500 },
    scenes: [{ id: 'scene-main', name: 'Lower Third', elements: templateElements('lower-third', { headline: tr('ชื่อผู้พูด'), subtitle: tr('หัวข้อ / ตำแหน่ง'), accent: '#ef4444', secondary: '#111827', text: '#ffffff' }) }]
  });
  function makeElement(type, name, x, y, width, height, style = {}, content = {}, tr2 = {}) {
    return { id: uid(), type, name: tr(name), visible: true, locked: false, transform: { x, y, width, height, rotation: 0, ...tr2 }, style, content };
  }
  // เทมเพลตแบบงานข่าว / ถ่ายทอดสด: อยู่ในเขต Title Safe 90% (x 96–1824, y 54–1026) · พื้นไล่สีโปร่งเล็กน้อย · แถบสีเน้น
  // ตัวอักษรย่อให้พอดีช่อง (ไม่บีบให้ผิดรูป) และอยู่กึ่งกลางแนวตั้ง · คำกำกับตัวพิมพ์ใหญ่ เว้นระยะตัวอักษร
  function templateElements(template, v = {}) {
    const accent = color(v.accent, '#e11d2e'), secondary = color(v.secondary, '#0f172a'), text = color(v.text, '#ffffff');
    const headline = cleanText(v.headline, 100, tr('ชื่อผู้พูด')), subtitle = cleanText(v.subtitle, 140, tr('หัวข้อ / ตำแหน่ง'));
    const label = cleanText(v.label, 24, 'LIVE'), ticker = cleanText(v.ticker, 240, tr('ข้อความวิ่งสำหรับไลฟ์'));
    const shape = (name, x, y, width, height, fill, radius = 0, extra = {}) => makeElement('shape', name, x, y, width, height, { fill, radius, ...extra });
    const panel = (name, x, y, width, height, radius = 0, angle = 0) => shape(name, x, y, width, height, secondary, radius, { fill2: withAlpha(secondary, 0.78), gradAngle: angle, shadow: true });
    const bar = (name, x, y, width, height, radius = 0) => shape(name, x, y, width, height, accent, radius, { fill2: withAlpha(accent, 0.82), gradAngle: 0 });
    const txt = (name, value, x, y, width, height, size, o = {}) => makeElement('text', name, x, y, width, height, {
      color: o.color || text, fontFamily: 'IBM Plex Sans Thai', fontSize: size, fontWeight: o.weight || 700, align: o.align || 'left', lineHeight: 1.15,
      vAlign: 'middle', fit: 'shrink', letterSpacing: o.spacing || 0, uppercase: !!o.upper, padding: o.pad ?? 0, shadow: !!o.shadow
    }, { value });
    if (template === 'top-banner') return [
      panel('แถบพื้นหลัง', 96, 54, 1728, 120, 6, 0), bar('แถบสีด้านล่าง', 96, 168, 1728, 6),
      bar('ป้ายคำกำกับ', 96, 54, 220, 120, 6), txt('คำกำกับ', label, 96, 54, 220, 120, 34, { weight: 800, align: 'center', upper: true, spacing: 3 }),
      txt('หัวข้อ', headline, 344, 62, 1450, 62, 44, { weight: 800 }), txt('ข้อความรอง', subtitle, 344, 120, 1450, 44, 28, { weight: 500, color: withAlpha(text, 0.86) })];
    if (template === 'live-bug') return [
      bar('พื้นป้าย LIVE', 1640, 54, 184, 60, 8), shape('จุด LIVE', 1662, 75, 18, 18, '#ffffff', 9),
      txt('LIVE', label, 1690, 54, 120, 60, 28, { weight: 800, upper: true, spacing: 4 }),
      panel('พื้นหัวข้อ', 1504, 122, 320, 52, 8, 0), txt('หัวข้อ', headline || subtitle, 1518, 122, 292, 52, 24, { weight: 700, align: 'right' })];
    if (template === 'ticker') return [
      panel('แถบพื้นหลัง', 0, 958, 1920, 68, 0, 0), bar('เส้นบน', 0, 952, 1920, 6),
      bar('ป้ายข่าว', 96, 958, 250, 68), txt('คำกำกับ', label || 'ข่าวด่วน', 96, 958, 250, 68, 30, { weight: 800, align: 'center', upper: true, spacing: 2 }),
      makeElement('ticker', 'ข้อความวิ่ง', 370, 958, 1454, 68, { color: text, fontFamily: 'IBM Plex Sans Thai', fontSize: 32, fontWeight: 600, align: 'left', lineHeight: 1.2, padding: 0, vAlign: 'middle', tickerSpeed: clamp(v.speed, 20, 180, 90) }, { value: ticker })];
    if (template === 'score-card') return [
      panel('กรอบคะแนน', 96, 54, 640, 72, 8, 0),
      txt('ทีม A', cleanText(v.teamA, 24, 'ทีม A'), 106, 54, 210, 72, 30, { weight: 800, upper: true, spacing: 1, align: 'center' }),
      bar('พื้นคะแนน', 326, 62, 160, 56, 6), txt('คะแนน', `${cleanText(v.scoreA, 4, '2')} – ${cleanText(v.scoreB, 4, '1')}`, 326, 62, 160, 56, 38, { weight: 800, align: 'center' }),
      txt('ทีม B', cleanText(v.teamB, 24, 'ทีม B'), 496, 54, 230, 72, 30, { weight: 800, upper: true, spacing: 1, align: 'center' }),
      panel('พื้นเวลา', 96, 126, 220, 44, 8, 0), txt('สถานะ', label, 96, 126, 220, 44, 22, { weight: 700, align: 'center', upper: true, spacing: 2, color: withAlpha(text, 0.9) })];
    // กระดานคะแนนสำเร็จรูป (ระลอก 3): ทุกช่องเป็นช่องแก้สด + นาฬิกาการแข่งแบบกดเริ่มเอง — คุมจากแผงควบคุม CG หรือผูกกับ Google Sheets
    if (template === 'scoreboard') {
      const live = (el, key, label, kind = 'text') => Object.assign(el, { field: { key, label: tr(label), kind } });
      const num = { weight: 800, align: 'center' };
      return [
        panel('กรอบคะแนน', 96, 54, 680, 76, 8, 0),
        live(txt('ทีม A', cleanText(v.teamA, 24, tr('ทีม A')), 106, 54, 220, 76, 30, { weight: 800, upper: true, spacing: 1, align: 'center' }), 'team_a', 'ทีม A'),
        bar('พื้นคะแนน A', 334, 62, 90, 60, 6), live(txt('คะแนน A', '0', 334, 62, 90, 60, 40, num), 'score_a', 'คะแนน A', 'number'),
        bar('พื้นคะแนน B', 432, 62, 90, 60, 6), live(txt('คะแนน B', '0', 432, 62, 90, 60, 40, num), 'score_b', 'คะแนน B', 'number'),
        live(txt('ทีม B', cleanText(v.teamB, 24, tr('ทีม B')), 530, 54, 236, 76, 30, { weight: 800, upper: true, spacing: 1, align: 'center' }), 'team_b', 'ทีม B'),
        panel('พื้นช่วงเวลา', 96, 134, 150, 46, 8, 0), live(txt('ช่วงเวลา', 'Q1', 96, 134, 150, 46, 24, { weight: 800, align: 'center', upper: true, spacing: 2 }), 'period', 'ช่วงเวลา'),
        panel('พื้นนาฬิกา', 252, 134, 172, 46, 8, 0),
        makeElement('timer', 'นาฬิกาการแข่ง', 252, 134, 172, 46, { color: text, fontFamily: 'IBM Plex Sans Thai', fontSize: 28, fontWeight: 700, align: 'center', vAlign: 'middle', fit: 'shrink', letterSpacing: 1 }, { mode: 'up', seconds: 0, format: 'auto', endText: '', start: 'manual' })];
    }
    if (template === 'full-screen') return [
      panel('พื้นประกาศ', 240, 300, 1440, 480, 14, 90), bar('เส้นเน้นบน', 240, 300, 1440, 10, 0),
      txt('หัวข้อ', headline, 300, 380, 1320, 150, 76, { weight: 800, align: 'center' }),
      shape('เส้นคั่น', 860, 556, 200, 4, accent, 2),
      txt('ข้อความรอง', subtitle, 300, 580, 1320, 120, 40, { weight: 600, align: 'center', color: withAlpha(text, 0.9) })];
    if (template === 'clock-bug') return [
      makeElement('badge', 'ป้าย LIVE', 1404, 62, 130, 48, { fill: accent, color: text, fontFamily: 'IBM Plex Sans Thai', fontSize: 24, fontWeight: 800, letterSpacing: 2, uppercase: true, dot: true, dotColor: '#ffffff', blink: true, radius: 6 }, { value: label }),
      panel('พื้นนาฬิกา', 1544, 54, 280, 64, 8, 0),
      makeElement('clock', 'นาฬิกา', 1544, 54, 280, 64, { color: text, fontFamily: 'IBM Plex Sans Thai', fontSize: 38, fontWeight: 700, align: 'center', vAlign: 'middle', fit: 'shrink', letterSpacing: 1 }, { format: 'HH:mm:ss', tz: 'local' })];
    if (template === 'countdown') return [
      panel('พื้นนับถอยหลัง', 560, 330, 800, 420, 16, 90), bar('เส้นเน้นบน', 560, 330, 800, 8, 0),
      txt('หัวข้อ', tr('เริ่มรายการใน'), 600, 380, 720, 80, 44, { weight: 700, align: 'center', upper: true, spacing: 3 }),
      makeElement('timer', 'ตัวนับถอยหลัง', 600, 470, 720, 200, { color: text, fontFamily: 'IBM Plex Sans Thai', fontSize: 170, fontWeight: 800, align: 'center', vAlign: 'middle', fit: 'shrink', warnAt: 10, warnColor: accent }, { mode: 'down', seconds: 300, format: 'auto', endText: '' }),
      makeElement('progress', 'แถบเวลา', 640, 690, 640, 14, { fill: withAlpha(text, 0.18), fill2: accent, radius: 7 }, {}, { progress: 100 })];
    // Lower Third: แผ่นชื่อ (พื้นเข้มไล่สี + แถบสีด้านซ้าย) ซ้อนแถบตำแหน่งสีเน้น
    return [
      panel('แผ่นชื่อ', 96, 812, 820, 100, 0, 0), bar('แถบเน้น', 96, 812, 12, 100),
      txt('ชื่อ', headline, 136, 812, 760, 100, 54, { weight: 800 }),
      bar('แถบตำแหน่ง', 96, 912, 640, 54), txt('ตำแหน่ง', subtitle, 136, 912, 580, 54, 28, { weight: 600, upper: true, spacing: 1.5 })];
  }
  function migrateLegacy(raw) {
    const template = LEGACY_TEMPLATES.includes(raw?.template) ? raw.template : 'lower-third';
    const motion = { slide: 'slide-left', wipe: 'wipe', fade: 'fade', none: 'cut' }[raw?.motion] || 'fade';
    return {
      schemaVersion: SCHEMA_VERSION, id: cleanText(raw?.id, 80, uid()), name: cleanText(raw?.name, 80, 'กราฟิกใหม่'),
      output: { width: 1920, height: 1080 }, activeSceneId: 'scene-main', playback: { in: motion, out: motion === 'cut' ? 'fade' : motion, durationMs: 500 },
      scenes: [{ id: 'scene-main', name: template, elements: templateElements(template, raw || {}) }]
    };
  }
  // ฟอนต์ที่ฝังในโปรเจกต์ (ระลอก 4): ชื่อภายใน wmf-xxxx ไม่ชนฟอนต์ระบบ · data URL ของ ttf / otf / woff / woff2
  const MAX_FONTS = 6, MAX_FONT_DATA = 1_400_000;
  function sanitizeFonts(raw) {
    const out = [], seen = new Set();
    for (const f of Array.isArray(raw) ? raw : []) {
      if (out.length >= MAX_FONTS || !f || typeof f !== 'object') continue;
      const family = /^wmf-[a-z\d]{4,16}$/.test(f.family) ? f.family : '';
      const src = typeof f.src === 'string' && f.src.length <= MAX_FONT_DATA && /^data:(font\/(ttf|otf|woff2?|sfnt)|application\/(font-woff2?|x-font-(ttf|otf)|vnd\.ms-opentype|octet-stream));base64,[a-z\d+/=]+$/i.test(f.src) ? f.src : '';
      if (!family || !src || seen.has(family)) continue;
      seen.add(family);
      out.push({ family, name: cleanText(f.name, 60, 'Custom font') || 'Custom font', src });
    }
    return out;
  }
  // ไกด์ที่ลากเอง: ตำแหน่งบนเฟรม 1920×1080 (เฉพาะตอนออกแบบ ไม่ออกอากาศ)
  function sanitizeGuides(raw) {
    const pick = (list, max) => [...new Set((Array.isArray(list) ? list : []).filter(v => Number.isFinite(+v)).map(v => Math.round(clamp(v, 0, max, 0))))].sort((a, b) => a - b).slice(0, 30);
    const g = raw && typeof raw === 'object' ? raw : {};
    return { x: pick(g.x, 1920), y: pick(g.y, 1080) };
  }
  function sanitizeElement(raw, index, families) {
    const type = TYPES.includes(raw?.type) ? raw.type : 'text';
    const tr = raw?.transform && typeof raw.transform === 'object' ? raw.transform : {};
    const st = raw?.style && typeof raw.style === 'object' ? raw.style : {};
    const content = raw?.content && typeof raw.content === 'object' ? raw.content : {};
    const result = {
      id: cleanText(raw?.id, 80, uid()), type, name: cleanText(raw?.name, 80, `${type} ${index + 1}`),
      visible: raw?.visible !== false, locked: !!raw?.locked,
      transform: {
        x: clamp(tr.x, -1920, 3840, 100), y: clamp(tr.y, -1080, 2160, 100),
        width: clamp(tr.width, 1, 3840, 400), height: clamp(tr.height, 1, 2160, 100), rotation: clamp(tr.rotation, -360, 360, 0), zIndex: clamp(tr.zIndex, -1000, 1000, index),
        opacity: clamp(tr.opacity, 0, 100, 100), scale: clamp(tr.scale, 1, 1000, 100)
      }, style: {}, content: {}
    };
    if (type === 'progress') result.transform.progress = clamp(tr.progress, 0, 100, 60);
    const anim = sanitizeAnim(raw?.anim);
    if (anim) { if (type !== 'progress') delete anim.progress; if (Object.keys(anim).length) result.anim = anim; }
    // ช่องแก้สด (ระลอก 2): ผู้คุมรายการแก้ค่าได้จากแผงควบคุม โดยไม่ต้องเปิดตัวออกแบบ
    if (FIELD_TYPES.includes(type) && raw?.field && typeof raw.field === 'object') {
      const key = String(raw.field.key || '').toLowerCase().replace(/[^a-z\d_-]+/g, '').slice(0, 32);
      result.field = { key: key || `f${index + 1}`, label: cleanText(raw.field.label, 40, result.name), kind: raw.field.kind === 'number' ? 'number' : 'text' };
      // ผูกกับคอลัมน์ในชีต (ระลอก 3): ชื่อหัวคอลัมน์ หรืออักษรคอลัมน์ A–Z
      const column = cleanText(raw.field.column, 40, '');
      if (column) result.field.column = column;
    }
    if (TEXTUAL.includes(type)) {
      const font = ALLOWED_FONTS.includes(st.fontFamily) || families?.has(st.fontFamily) ? st.fontFamily : 'IBM Plex Sans Thai';
      result.style = {
        color: color(st.color, '#ffffff'), backgroundColor: st.backgroundColor === 'transparent' ? 'transparent' : color(st.backgroundColor, 'transparent'),
        fontFamily: font, fontSize: clamp(st.fontSize, 8, 240, 48), fontWeight: [400, 500, 600, 700, 800, 900].includes(+st.fontWeight) ? +st.fontWeight : 700,
        align: ['left', 'center', 'right'].includes(st.align) ? st.align : 'left', lineHeight: clamp(st.lineHeight, 0.8, 2.5, 1.2), padding: clamp(st.padding, 0, 80, 0), radius: clamp(st.radius, 0, 80, 0),
        shadow: !!st.shadow, tickerSpeed: clamp(st.tickerSpeed, 20, 300, 80), strokeColor: color(st.strokeColor, '#000000'), strokeWidth: clamp(st.strokeWidth, 0, 40, 0),
        // ระยะห่างตัวอักษร · ตัวพิมพ์ใหญ่ · ย่อให้พอดีช่อง (shrink) หรือบีบแนวนอนแบบเดิม (squash) · จัดแนวตั้ง
        letterSpacing: clamp(st.letterSpacing, -5, 40, 0), uppercase: !!st.uppercase, fit: st.fit === 'shrink' ? 'shrink' : 'squash', vAlign: st.vAlign === 'middle' ? 'middle' : 'top'
      };
      result.content = { mode: 'static', value: cleanText(content.value ?? raw?.text, 4000, type === 'badge' ? 'LIVE' : 'ข้อความ') };
      if (type === 'ticker') result.style.direction = st.direction === 'up' ? 'up' : 'left';
      // ตัววิ่งจากฟีด RSS / JSON (ระลอก 3): WebMix ดึงใหม่ทุก n นาที แล้วเขียนหัวข้อลง content.value
      if (type === 'ticker' && content.feed && typeof content.feed === 'object') {
        const url = webUrl(content.feed.url);
        if (url) result.content.feed = { url, every: Math.round(clamp(content.feed.every, 1, 30, 5)), max: Math.round(clamp(content.feed.max, 1, 30, 10)) };
      }
      if (type === 'clock') {
        const tz = content.tz === 'local' || content.tz == null ? 'local' : Math.round(clamp(content.tz, -720, 840, 0) / 15) * 15;
        result.content = { format: CLOCK_FORMATS.includes(content.format) ? content.format : 'HH:mm', tz };
      }
      if (type === 'timer') {
        result.content = { mode: content.mode === 'up' ? 'up' : 'down', seconds: Math.round(clamp(content.seconds, 0, 86400, 60)), format: TIMER_FORMATS.includes(content.format) ? content.format : 'auto', endText: cleanText(content.endText, 40, ''), start: content.start === 'manual' ? 'manual' : 'take' };
        result.style.warnAt = Math.round(clamp(st.warnAt, 0, 3600, 0)); result.style.warnColor = color(st.warnColor, '#ef4444');
      }
      if (type === 'badge') Object.assign(result.style, { fill: color(st.fill, '#e11d2e'), dot: st.dot !== false, dotColor: color(st.dotColor, '#ffffff'), blink: st.blink !== false, radius: clamp(st.radius, 0, 300, 6) });
      if (type === 'progress') { Object.assign(result.style, { fill: color(st.fill, 'rgba(255,255,255,0.18)'), fill2: color(st.fill2, '#e11d2e'), radius: clamp(st.radius, 0, 300, 6), showLabel: !!st.showLabel }); result.content = {}; }
    } else if (type === 'shape') {
      result.style = { kind: st.kind === 'ellipse' ? 'ellipse' : 'rect', fill: color(st.fill, '#ef4444'), fill2: st.fill2 ? color(st.fill2, '') : '', gradAngle: clamp(st.gradAngle, 0, 360, 0), radius: clamp(st.radius, 0, 300, 0), borderColor: st.borderColor === 'transparent' ? 'transparent' : color(st.borderColor, 'transparent'), borderWidth: clamp(st.borderWidth, 0, 24, 0), shadow: !!st.shadow };
    } else {
      const src = typeof content.src === 'string' && content.src.length <= MAX_IMAGE_DATA && /^data:image\/(png|jpeg|webp);base64,[a-z\d+/=]+$/i.test(content.src) ? content.src : '';
      result.style = { fit: st.fit === 'contain' ? 'contain' : 'cover', radius: clamp(st.radius, 0, 300, 0) };
      result.content = { src, alt: cleanText(content.alt, 120, '') };
    }
    return result;
  }
  const PROP_RANGE = { progress: [0, 100], x: [-3840, 5760], y: [-2160, 3240], width: [1, 3840], height: [1, 2160], rotation: [-3600, 3600], opacity: [0, 100], scale: [1, 1000] };
  function sanitizeAnim(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const out = {};
    for (const prop of ANIM_PROPS) {
      if (!Array.isArray(raw[prop])) continue;
      const [lo, hi] = PROP_RANGE[prop], seen = new Set();
      const keys = raw[prop].filter(k => k && Number.isFinite(+k.t) && Number.isFinite(+k.v))
        .map(k => ({ t: Math.round(clamp(k.t, 0, 60000, 0)), v: clamp(k.v, lo, hi, 0), e: EASES.includes(k.e) ? k.e : 'ease' }))
        .sort((a, b) => a.t - b.t).filter(k => !seen.has(k.t) && seen.add(k.t)).slice(0, MAX_KEYS);
      if (keys.length) out[prop] = keys;
    }
    return Object.keys(out).length ? out : null;
  }
  const easeFn = {
    linear: p => p, hold: () => 0, in: p => p * p * p, out: p => 1 - (1 - p) ** 3,
    ease: p => p < 0.5 ? 4 * p * p * p : 1 - (-2 * p + 2) ** 3 / 2,
    back: p => { const c = 1.70158; return 1 + (c + 1) * (p - 1) ** 3 + c * (p - 1) ** 2; }
  };
  // ค่าของคุณสมบัติ ณ เวลา t (ms) — ไม่มีคีย์ = ค่าคงที่ใน transform
  function valueAt(el, prop, t) {
    const keys = el.anim?.[prop];
    if (!keys || !keys.length) return el.transform[prop];
    if (!(t > keys[0].t)) return keys[0].v;
    const last = keys[keys.length - 1];
    if (t >= last.t) return last.v;
    let i = 0; while (keys[i + 1].t <= t) i++;
    const a = keys[i], b = keys[i + 1], p = (t - a.t) / (b.t - a.t);
    return a.v + (b.v - a.v) * easeFn[a.e](p);
  }
  // ความยาวแอนิเมชันของ Scene: ตั้งเอง หรือถึงคีย์สุดท้าย
  function sceneTimeline(scene) {
    const tl = scene?.timeline || {};
    let lastKey = 0;
    for (const el of scene?.elements || []) for (const keys of Object.values(el.anim || {})) lastKey = Math.max(lastKey, keys[keys.length - 1].t);
    const duration = tl.duration || 3000, outAt = tl.outAt > 0 && tl.outAt < duration ? tl.outAt : 0;
    return { duration, outAt, loop: !!tl.loop, lastKey, hasKeys: lastKey > 0 || (scene?.elements || []).some(el => el.anim) };
  }
  // เวลาจริงที่ใช้วาด: วน (loop) หรือค้างที่ท้าย · ไม่ระบุเวลา = ท่าค้าง
  // มีจุด Out: ช่วง 0→Out คือขาเข้า (วนได้) แล้วค้างที่ Out · เมื่อสั่ง Clear เล่น Out→ท้าย (outTime = เวลาตั้งแต่กด Clear)
  function localTime(scene, time, outTime) {
    const { duration, loop, outAt } = sceneTimeline(scene);
    if (outAt && Number.isFinite(outTime)) return Math.min(duration, outAt + Math.max(0, outTime));
    if (!Number.isFinite(time)) return outAt || Infinity;
    const hold = outAt || duration;
    return loop ? time % hold : Math.min(time, hold);
  }
  // ยังเคลื่อนไหวอยู่ไหม (ใช้ตัดสินใจวาดใหม่ทุกเฟรม)
  function animating(raw, sceneId, time, outTime) {
    const doc = sanitize(raw), scene = doc.scenes.find(item => item.id === (sceneId || doc.activeSceneId)) || doc.scenes[0];
    const tl = sceneTimeline(scene);
    if (tl.hasKeys && tl.outAt && Number.isFinite(outTime)) return outTime <= tl.duration - tl.outAt + 40;
    return tl.hasKeys && Number.isFinite(time) && (tl.loop || time <= Math.min(tl.outAt || tl.duration, tl.lastKey) + 40);
  }
  function sanitize(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    if (source.schemaVersion === SCHEMA_VERSION && sanitizedCache.has(source)) return sanitizedCache.get(source);
    const migrated = source.schemaVersion === SCHEMA_VERSION ? source : migrateLegacy(source);
    let remainingElements = MAX_ELEMENTS;
    const fonts = sanitizeFonts(migrated.fonts), families = new Set(fonts.map(f => f.family));
    const scenes = (Array.isArray(migrated.scenes) ? migrated.scenes : []).slice(0, MAX_SCENES).map((scene, sceneIndex) => {
      const safeElements = (Array.isArray(scene?.elements) ? scene.elements : []).slice(0, Math.min(MAX_ELEMENTS_PER_SCENE, remainingElements)).map((el, i) => sanitizeElement(el, i, families));
      remainingElements -= safeElements.length;
      const tl = scene?.timeline && typeof scene.timeline === 'object' ? scene.timeline : {};
      const hotkey = HOTKEYS.includes(scene?.hotkey) ? scene.hotkey : '';
      return { id: cleanText(scene?.id, 80, uid()), name: cleanText(scene?.name, 80, `Scene ${sceneIndex + 1}`), elements: safeElements, ...(hotkey ? { hotkey } : {}), timeline: (() => { const duration = Math.round(clamp(tl.duration, 500, 60000, 3000)), outAt = Math.round(clamp(tl.outAt, 0, 60000, 0)); return outAt > 0 && outAt < duration ? { duration, loop: !!tl.loop, outAt } : { duration, loop: !!tl.loop }; })() };
    });
    if (!scenes.length) scenes.push({ id: 'scene-main', name: 'Scene 1', elements: [] });
    const activeSceneId = scenes.some(scene => scene.id === migrated.activeSceneId) ? migrated.activeSceneId : scenes[0].id;
    const playback = migrated.playback && typeof migrated.playback === 'object' ? migrated.playback : {};
    const result = {
      schemaVersion: SCHEMA_VERSION, id: cleanText(migrated.id, 80, uid()), name: cleanText(migrated.name, 80, 'กราฟิกใหม่'),
      output: { width: 1920, height: 1080 }, activeSceneId, scenes,
      playback: { in: MOTIONS.includes(playback.in) ? playback.in : 'fade', out: MOTIONS.includes(playback.out) ? playback.out : 'fade', durationMs: clamp(playback.durationMs, 150, 3000, 500) }
    };
    if (fonts.length) result.fonts = fonts;
    // แหล่งข้อมูลของเอกสาร (ระลอก 3): Google Sheets / CSV · refresh = วินาที (0 = ดึงเมื่อกดเท่านั้น)
    const data = migrated.data && typeof migrated.data === 'object' ? migrated.data : null, dataUrl = data && webUrl(data.url);
    if (dataUrl) result.data = { url: dataUrl, header: data.header !== false, refresh: DATA_REFRESH.includes(+data.refresh) ? +data.refresh : 30 };
    const guides = sanitizeGuides(migrated.guides);
    if (guides.x.length || guides.y.length) result.guides = guides;
    sanitizedCache.set(source, result);
    return result;
  }
  function createTemplate(template, name) {
    const doc = defaults();
    const selected = LEGACY_TEMPLATES.includes(template) ? template : 'lower-third';
    doc.name = cleanText(name, 80, selected);
    doc.scenes[0].name = selected;
    doc.scenes[0].elements = templateElements(selected, {});
    return sanitize(doc);
  }
  function addScene(doc, name) {
    const next = sanitize(doc), scene = { id: uid(), name: cleanText(name, 80, `Scene ${next.scenes.length + 1}`), elements: [] };
    next.scenes.push(scene); next.activeSceneId = scene.id; return next;
  }
  function roundedRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(x, y, w, h, radius); else ctx.rect(x, y, w, h); ctx.closePath();
  }
  const imageCache = new Map();
  // โหลดฟอนต์ที่ฝังไว้ (ครั้งเดียวต่อหน้าต่าง) → วาดใหม่เมื่อพร้อม (เหมือนภาพ)
  const fontState = new Map();
  function ensureFonts(doc) {
    if (!doc.fonts || typeof FontFace === 'undefined' || typeof document === 'undefined' || !document.fonts) return;
    for (const f of doc.fonts) {
      const key = `${f.family}|${f.src.length}|${f.src.slice(-32)}`;
      if (fontState.has(key)) continue;
      fontState.set(key, 'loading');
      try {
        const face = new FontFace(f.family, `url(${f.src})`);
        face.load().then(loaded => { document.fonts.add(loaded); fontState.set(key, 'ready'); assetRevision++; root.dispatchEvent(new Event('webmix-cg-image-ready')); })
          .catch(() => { fontState.set(key, 'error'); root.dispatchEvent(new Event('webmix-cg-font-error')); });
      } catch (e) { fontState.set(key, 'error'); }
    }
  }
  const fontReady = f => [...fontState.entries()].some(([k, v]) => k.startsWith(f.family + '|') && v === 'ready');
  function getImage(src) {
    if (!src) return null;
    let img = imageCache.get(src);
    if (!img) { img = new Image(); img.onload = () => { assetRevision++; root.dispatchEvent(new Event('webmix-cg-image-ready')); }; img.src = src; imageCache.set(src, img); }
    return img.complete && img.naturalWidth ? img : null;
  }
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const two = n => String(n).padStart(2, '0');
  // นาฬิกา: เวลาเครื่อง หรือเขตเวลาที่ตั้ง (นาทีจาก UTC)
  function clockText(c, now = Date.now()) {
    const local = c.tz === 'local', d = new Date(local ? now : now + c.tz * 60000);
    const g = local ? { h: d.getHours(), m: d.getMinutes(), s: d.getSeconds(), D: d.getDate(), M: d.getMonth(), Y: d.getFullYear(), W: d.getDay() }
      : { h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds(), D: d.getUTCDate(), M: d.getUTCMonth(), Y: d.getUTCFullYear(), W: d.getUTCDay() };
    const h12 = g.h % 12 || 12, ap = g.h < 12 ? 'AM' : 'PM', date = `${g.D} ${MONTHS[g.M]} ${g.Y}`;
    switch (c.format) {
      case 'HH:mm:ss': return `${two(g.h)}:${two(g.m)}:${two(g.s)}`;
      case 'h:mm a': return `${h12}:${two(g.m)} ${ap}`;
      case 'h:mm:ss a': return `${h12}:${two(g.m)}:${two(g.s)} ${ap}`;
      case 'date': return date;
      case 'day-date': return `${DAYS[g.W]} ${date}`;
      case 'date-time': return `${date} · ${two(g.h)}:${two(g.m)}`;
      default: return `${two(g.h)}:${two(g.m)}`;
    }
  }
  // ตัวจับเวลา: นับจากตอนขึ้นจอ (ms) · นับถอยหลังปัดขึ้น (แสดง 0 เมื่อหมดจริง)
  function timerState(c, ms) {
    // ms ติดลบได้เมื่อทดเวลาเพิ่มให้นับถอยหลัง (+10 วิ จากแผงควบคุม)
    const raw = Number.isFinite(ms) ? ms / 1000 : 0, el = c.mode === 'up' ? Math.max(0, raw) : raw;
    const v = c.mode === 'up' ? (c.seconds > 0 ? Math.min(el, c.seconds) : el) : Math.max(0, c.seconds - el);
    const secs = c.mode === 'up' ? Math.floor(v) : Math.ceil(v - 1e-6);
    const hh = Math.floor(secs / 3600), mm = Math.floor(secs % 3600 / 60), ss = secs % 60;
    let text;
    if (c.mode === 'down' && secs === 0 && c.endText) text = c.endText;
    else if (c.format === 'ss') text = String(secs);
    else if (c.format === 'hh:mm:ss' || (c.format === 'auto' && hh > 0)) text = `${two(hh)}:${two(mm)}:${two(ss)}`;
    else text = `${two(Math.floor(secs / 60))}:${two(ss)}`;
    return { text, secs };
  }
  // ตัวจับเวลาแบบกดเริ่มเอง: เวลาที่ WebMix ส่งมา (options.timers[id] = ms) · ไม่มี = นับจากตอนขึ้นจอเหมือนเดิม
  function timerMs(el, rawTime, options) {
    const v = options.timers && options.timers[el.id];
    if (Number.isFinite(v)) return v;
    if (el.content.start === 'manual' && !options.edit) return 0;
    return rawTime;
  }
  // รายการช่องแก้สดของ Scene (สำหรับแผงควบคุม)
  function fieldsOf(scene) {
    return (scene?.elements || []).filter(el => el.field).map(el => ({ id: el.id, key: el.field.key, label: el.field.label, kind: el.field.kind, type: el.type, value: el.content.value, column: el.field.column || '' }));
  }
  // เขียนค่าลงช่องแก้สด → เอกสารใหม่ (ของเดิมไม่ถูกแก้)
  function setField(raw, sceneId, elementId, value) {
    const doc = sanitize(raw), sc = doc.scenes.find(s => s.id === sceneId), el = sc && sc.elements.find(e => e.id === elementId);
    if (!el || !el.field) return null;
    const next = JSON.parse(JSON.stringify(doc));
    const t = next.scenes.find(s => s.id === sceneId).elements.find(e => e.id === elementId);
    t.content.value = cleanText(value, 4000, '');
    if (!t.content.value && el.field.kind === 'number') t.content.value = '0';
    return sanitize(next);
  }
  /* ---------------------------------------------- ผูกข้อมูลภายนอก (ระลอก 3) */
  // ช่องที่ผูกคอลัมน์ไว้ (ทุก Scene) · ตัววิ่งที่ดึงจากฟีด
  function bindingsOf(raw) {
    const doc = sanitize(raw);
    return doc.scenes.flatMap(sc => sc.elements.filter(el => el.field && el.field.column).map(el => ({ sceneId: sc.id, elementId: el.id, column: el.field.column, label: el.field.label })));
  }
  function feedsOf(raw) {
    const doc = sanitize(raw);
    return doc.scenes.flatMap(sc => sc.elements.filter(el => el.type === 'ticker' && el.content.feed).map(el => ({ sceneId: sc.id, elementId: el.id, name: el.name, ...el.content.feed })));
  }
  // คอลัมน์: ชื่อหัวตาราง (ไม่สนตัวพิมพ์) ก่อน แล้วค่อยอักษร A, B, … AA หรือเลข 1, 2, …
  function columnIndex(headers, column) {
    const c = String(column || '').trim();
    if (!c) return -1;
    const lower = c.toLowerCase(), byName = (headers || []).findIndex(h => String(h).trim().toLowerCase() === lower);
    if (byName >= 0) return byName;
    if (/^[a-z]{1,2}$/i.test(c)) return c.toUpperCase().split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
    if (/^\d{1,3}$/.test(c) && +c >= 1) return +c - 1;
    return -1;
  }
  // หัวข้อจากฟีด: JSON (อาร์เรย์ข้อความ / วัตถุที่มี title · headline · text · name / { items | articles | data | entries: [...] }) หรือ RSS / Atom
  function parseFeed(text, max = 30) {
    const src = String(text || '').replace(/^\uFEFF/, '').trim(), out = [];
    const pick = o => typeof o === 'string' || typeof o === 'number' ? String(o) : o && typeof o === 'object' ? String(o.title?.rendered ?? o.title ?? o.headline ?? o.text ?? o.name ?? o.summary ?? '') : '';
    const decode = t => t.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').replace(/&(#x?[\da-f]+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => {
      const k = e.toLowerCase(); if (k[0] === '#') { const n = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[k];
    });
    if (/^[[{]/.test(src)) {
      let data = null; try { data = JSON.parse(src); } catch (e) { throw new Error('json', { cause: e }); }
      const list = Array.isArray(data) ? data : ['items', 'articles', 'data', 'entries', 'results', 'news'].map(k => data && data[k]).find(Array.isArray) || [];
      for (const item of list) out.push(pick(item));
    } else if (/<(rss|feed|rdf:RDF|channel)[\s>]/i.test(src)) {
      const blocks = src.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
      for (const b of blocks) { const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(b); if (m) out.push(decode(m[1])); }
    } else throw new Error('format');
    const seen = new Set();
    return out.map(t => t.replace(/\s+/g, ' ').trim().slice(0, 300)).filter(t => t && !seen.has(t) && seen.add(t)).slice(0, max);
  }
  // เขียนค่าหลายช่องพร้อมกัน ({ elementId: ข้อความ }) → เอกสารใหม่ หรือ null ถ้าไม่มีอะไรเปลี่ยน
  function setValues(raw, updates) {
    const doc = sanitize(raw); let changed = false;
    const next = JSON.parse(JSON.stringify(doc));
    for (const sc of next.scenes) for (const el of sc.elements) {
      if (!Object.prototype.hasOwnProperty.call(updates, el.id) || !(FIELD_TYPES.includes(el.type))) continue;
      let v = cleanText(updates[el.id], 4000, '');
      if (!v && el.field && el.field.kind === 'number') v = '0';
      if (el.content.value !== v) { el.content.value = v; changed = true; }
    }
    return changed ? sanitize(next) : null;
  }
  function draw(ctx, raw, w, h, options = {}) {
    const doc = sanitize(raw), scene = doc.scenes.find(item => item.id === (options.sceneId || doc.activeSceneId)) || doc.scenes[0];
    ensureFonts(doc);
    if (!scene) return;
    const sx = w / 1920, sy = h / 1080, time = options.edit ? (Number.isFinite(options.time) ? options.time : Infinity) : localTime(scene, options.time, options.outTime), rawTime = options.time;
    ctx.save(); ctx.scale(sx, sy);
    for (const el of [...scene.elements].sort((a, b) => (a.transform.zIndex || 0) - (b.transform.zIndex || 0))) {
      if (!el.visible) continue;
      const t = resolve(el, time), x = t.x, y = t.y, ew = t.width, eh = t.height;
      if (t.opacity <= 0 || t.scale <= 0) continue;
      ctx.save(); ctx.globalAlpha *= t.opacity / 100;
      ctx.translate(x + ew / 2, y + eh / 2); ctx.rotate(t.rotation * Math.PI / 180); if (t.scale !== 100) ctx.scale(t.scale / 100, t.scale / 100); ctx.translate(-ew / 2, -eh / 2);
      if (el.type === 'shape') {
        if (el.style.fill2) {
          // ไล่สีตามมุม (0 = ซ้าย→ขวา · 90 = บน→ล่าง)
          const a = el.style.gradAngle * Math.PI / 180, dx = Math.cos(a) * ew / 2, dy = Math.sin(a) * eh / 2;
          const g = ctx.createLinearGradient(ew / 2 - dx, eh / 2 - dy, ew / 2 + dx, eh / 2 + dy);
          g.addColorStop(0, el.style.fill); g.addColorStop(1, el.style.fill2);
          ctx.fillStyle = g;
        } else ctx.fillStyle = el.style.fill;
        if (el.style.shadow) { ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = 18; ctx.shadowOffsetY = 5; }
        if (el.style.kind === 'ellipse') { ctx.beginPath(); ctx.ellipse(ew / 2, eh / 2, ew / 2, eh / 2, 0, 0, Math.PI * 2); } else roundedRect(ctx, 0, 0, ew, eh, el.style.radius);
        ctx.fill();
        if (el.style.borderWidth > 0 && el.style.borderColor !== 'transparent') { ctx.strokeStyle = el.style.borderColor; ctx.lineWidth = el.style.borderWidth; ctx.stroke(); }
      } else if (el.type === 'progress') {
        const st = el.style, r = Math.min(st.radius, eh / 2), p = Math.max(0, Math.min(100, t.progress ?? 0)) / 100;
        ctx.fillStyle = st.fill; roundedRect(ctx, 0, 0, ew, eh, r); ctx.fill();
        if (p > 0) { ctx.save(); roundedRect(ctx, 0, 0, ew, eh, r); ctx.clip(); ctx.fillStyle = st.fill2; roundedRect(ctx, 0, 0, Math.max(r * 2, ew * p), eh, r); ctx.fill(); ctx.restore(); }
        if (st.showLabel) {
          ctx.font = `${st.fontWeight} ${Math.min(st.fontSize, eh * 0.8)}px "${st.fontFamily}"`; ctx.fillStyle = st.color; ctx.textBaseline = 'middle';
          ctx.textAlign = st.align; ctx.fillText(`${Math.round(p * 100)}%`, st.align === 'center' ? ew / 2 : st.align === 'right' ? ew - 8 : 8, eh / 2);
        }
      } else if (el.type === 'badge') {
        // ป้าย LIVE / REC: พื้นมน · จุดกะพริบ · ข้อความกึ่งกลางพื้นที่ที่เหลือ
        const st = el.style, r = Math.min(st.radius, eh / 2);
        ctx.fillStyle = st.fill; roundedRect(ctx, 0, 0, ew, eh, r); ctx.fill();
        let left = 0;
        if (st.dot) {
          const dr = eh * 0.16, on = !st.blink || Math.floor(Date.now() / 600) % 2 === 0;
          ctx.save(); ctx.globalAlpha *= on ? 1 : 0.25; ctx.fillStyle = st.dotColor; ctx.beginPath(); ctx.arc(eh * 0.5, eh / 2, dr, 0, Math.PI * 2); ctx.fill(); ctx.restore();
          left = eh * 0.5 + dr;
        }
        const label = st.uppercase ? el.content.value.toLocaleUpperCase() : el.content.value;
        let size = Math.min(st.fontSize, eh * 0.7);
        const setFont = px => { ctx.font = `${st.fontWeight} ${px}px "${st.fontFamily}"`; if ('letterSpacing' in ctx) ctx.letterSpacing = `${st.letterSpacing * px / st.fontSize}px`; };
        setFont(size);
        const room = ew - left - eh * 0.3, tw = ctx.measureText(label).width;
        if (tw > room && room > 0) { size = Math.max(size * 0.5, size * room / tw); setFont(size); }
        ctx.fillStyle = st.color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(label, left + (ew - left) / 2, eh / 2 + size * 0.04);
      } else if (TEXTUAL.includes(el.type)) {
        if (el.style.backgroundColor !== 'transparent') { ctx.fillStyle = el.style.backgroundColor; roundedRect(ctx, 0, 0, ew, eh, el.style.radius); ctx.fill(); }
        const pad = el.style.padding, st = el.style, avail = Math.max(1, ew - pad * 2);
        ctx.beginPath(); ctx.rect(pad, 0, avail, eh); ctx.clip();
        const up = l => st.uppercase ? l.toLocaleUpperCase() : l;
        const roll = el.type === 'ticker' && st.direction === 'up';
        let warn = false;
        const lines = el.type === 'clock' ? [up(clockText(el.content))]
          : el.type === 'timer' ? (() => { const tsx = timerState(el.content, timerMs(el, rawTime, options)); warn = el.content.mode === 'down' && st.warnAt > 0 && tsx.secs <= st.warnAt; return [up(tsx.text)]; })()
          : el.type === 'ticker' && !roll ? [up(el.content.value)] : el.content.value.split('\n').slice(0, roll ? 300 : 12).map(up);
        let size = st.fontSize;
        const setFont = px => { ctx.font = `${st.fontWeight} ${px}px "${st.fontFamily}"`; if ('letterSpacing' in ctx) ctx.letterSpacing = `${st.letterSpacing * px / st.fontSize}px`; };
        setFont(size);
        // ย่อขนาดให้บรรทัดที่ยาวที่สุดพอดีช่อง (ไม่บีบตัวอักษรให้ผอม) — ไม่ต่ำกว่าครึ่งของขนาดที่ตั้ง
        if (el.type !== 'ticker' && st.fit === 'shrink') {
          const widest = Math.max(...lines.map(l => ctx.measureText(l).width));
          if (widest > avail) { size = Math.max(st.fontSize * 0.5, st.fontSize * avail / widest); setFont(size); }
        }
        ctx.fillStyle = warn ? st.warnColor : st.color; ctx.textAlign = st.align;
        if (st.shadow) { ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 8; ctx.shadowOffsetY = 2; }
        const middle = st.vAlign === 'middle', lh = size * st.lineHeight;
        ctx.textBaseline = middle ? 'middle' : 'top';
        const yOf = i => middle ? eh / 2 + (i - (lines.length - 1) / 2) * lh : i * lh;
        const tx = st.align === 'center' ? ew / 2 : st.align === 'right' ? ew - pad : pad;
        const maxW = st.fit === 'shrink' ? undefined : avail;
        // เส้นขอบตัวอักษร (วาดก่อนตัวเติม ให้ขอบอยู่ด้านนอก) · ช่วยให้อ่านง่ายบนภาพสว่าง
        const sw = st.strokeWidth * size / st.fontSize;
        const put = (l, x, y, m) => {
          if (sw > 0) { ctx.save(); ctx.strokeStyle = st.strokeColor; ctx.lineWidth = sw * 2; ctx.lineJoin = 'round'; m ? ctx.strokeText(l, x, y, m) : ctx.strokeText(l, x, y); ctx.restore(); ctx.shadowColor = 'transparent'; }
          m ? ctx.fillText(l, x, y, m) : ctx.fillText(l, x, y);
        };
        if (roll) {
          // ตัวเลื่อนขึ้น (เครดิต): วนจากล่างขึ้นบน
          const total = lines.length * lh, cycle = total + eh, off = (Date.now() / 1000 * st.tickerSpeed) % cycle;
          ctx.textBaseline = 'top';
          lines.forEach((line, i) => { const ly = eh - off + i * lh; if (ly > -lh && ly < eh) put(line, tx, ly); });
        } else if (el.type === 'ticker') {
          const line = lines[0], tw = ctx.measureText(line).width, gap = 90, cycle = tw + gap;
          const offset = cycle > 0 ? (Date.now() / 1000 * st.tickerSpeed) % cycle : 0;
          ctx.textAlign = 'left';
          for (let px = ew - offset; px < ew; px += cycle) put(line, px, yOf(0));
          if (ew - offset + tw < ew) put(line, ew - offset + cycle, yOf(0));
        } else {
          lines.forEach((line, i) => put(line, tx, yOf(i), maxW));
        }
      } else if (el.type === 'image') {
        const img = getImage(el.content.src);
        if (img) {
          ctx.save(); roundedRect(ctx, 0, 0, ew, eh, el.style.radius); ctx.clip();
          const ratio = img.naturalWidth / img.naturalHeight, box = ew / eh;
          let dw = ew, dh = eh;
          if ((el.style.fit === 'contain' && ratio > box) || (el.style.fit === 'cover' && ratio < box)) dh = ew / ratio;
          else dw = eh * ratio;
          ctx.drawImage(img, (ew - dw) / 2, (eh - dh) / 2, dw, dh); ctx.restore();
        }
      }
      ctx.restore();
    }
    ctx.restore();
  }
  // transform ณ เวลา t (รวมคีย์เฟรม)
  function resolve(el, time) {
    if (!el.anim) return el.transform;
    const out = { ...el.transform };
    for (const prop of ANIM_PROPS) if (el.anim[prop]) out[prop] = valueAt(el, prop, time);
    out.width = Math.max(1, out.width); out.height = Math.max(1, out.height);
    return out;
  }
  // ชิ้นที่ต้องวาดใหม่ทุกเฟรมแม้ไม่มีคีย์เฟรม (ตัววิ่ง นาฬิกา ตัวจับเวลา ป้ายกะพริบ)
  const isLive = el => el.visible && (el.type === 'ticker' || el.type === 'clock' || el.type === 'timer' || (el.type === 'badge' && el.style?.dot && el.style?.blink !== false));
  root.WebMixCG = { bindingsOf, feedsOf, columnIndex, parseFeed, setValues, dataRefresh: DATA_REFRESH, ensureFonts, fontReady, maxFonts: MAX_FONTS, maxFontData: MAX_FONT_DATA, allowedFonts: ALLOWED_FONTS, fieldTypes: FIELD_TYPES, hotkeys: HOTKEYS, fieldsOf, setField, types: TYPES, clockFormats: CLOCK_FORMATS, clockText, timerState, isLive, animProps: ANIM_PROPS, eases: EASES, valueAt, resolve, sceneTimeline, localTime, animating, schemaVersion: SCHEMA_VERSION, templates: LEGACY_TEMPLATES, defaults, sanitize, draw, createTemplate, addScene, migrateLegacy, get assetRevision() { return assetRevision; } };
})(window);
