/* WebMix — เลือกภาษาหน้าจอ ไทย / English
   ข้อความต้นฉบับในโค้ดเป็นภาษาไทย · โหมด English แปลข้อความบนหน้าจอตอนแสดงผล (ไม่ต้องแก้ทุกจุดที่สร้างหน้าจอ):
   - ข้อความในหน้า (text node) และแอตทริบิวต์ title / placeholder / aria-label / alt / label
   - ข้อความที่มีค่าแทรก เช่น `ลบ “${name}” แล้ว` ใช้รูปแบบ "ลบ “{}” แล้ว" → "Deleted “{1}”"
   - ข้อความที่คั่นด้วย " · " แปลทีละส่วน
   - ส่วนที่ผู้ใช้พิมพ์เอง (ชื่อแหล่งภาพ ข้อความแชท ฯลฯ) อยู่ใน [translate="no"] — ไม่แปล
   สลับภาษาได้ทันทีโดยไม่โหลดหน้าใหม่ (ปลอดภัยระหว่างไลฟ์) — กลับเป็นไทยคืนข้อความต้นฉบับที่จำไว้
   คำเฉพาะของวงการ (PGM, PVW, CUT, AUTO, NDI, SRT …) เป็นภาษาอังกฤษในทั้งสองภาษา */
(function (WM) {
  'use strict';
  const KEY = 'webmix:lang';
  const TH = /[฀-๿]/;
  const ATTRS = ['title', 'placeholder', 'aria-label', 'alt', 'label'];
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'NOSCRIPT', 'CODE', 'PRE']);
  // ไม่มีข้อความให้แปลข้างใน (ภาพ/วิดีโอ) — แปลแค่แอตทริบิวต์ของตัวเอง ไม่ไล่ลงไปข้างใน
  const NO_TEXT = new Set(['CANVAS', 'VIDEO', 'AUDIO', 'IFRAME', 'OBJECT']);
  const ATTR_SEL = ATTRS.map(a => `[${a}]`).join(',');

  // ภาษาที่ผู้ใช้เลือก (want) กับภาษาที่หน้าจอใช้อยู่จริง (lang) ต่างกันได้ชั่วครู่ระหว่างโหลดพจนานุกรม
  let want = 'th';
  try { if (localStorage.getItem(KEY) === 'en') want = 'en'; } catch (e) {}
  const q = /[?&]lang=(en|th)\b/.exec(location.search);
  if (q) want = q[1];
  let lang = 'th';

  // พจนานุกรมอังกฤษ (~400 KB) โหลดเมื่อใช้ภาษาอังกฤษเท่านั้น — โหมดไทยไม่ต้องโหลดเลย
  // หน้าที่โหลด i18n-en.js ไว้ก่อนแล้ว (เช่น cg-studio.html) ใช้ได้ทันที
  const me = document.currentScript;
  // ใช้ ?v=<รุ่น> เดียวกับ i18n.js (GitHub Pages ต่อท้ายให้ไฟล์ใน index.html — ไฟล์ที่โหลดเองต้องต่อเองด้วย ไม่งั้นได้ไฟล์เก่าจากแคช)
  const DICT_SRC = me && me.src ? (u => { u.search = new URL(me.src).search; return u.href; })(new URL('i18n-en.js', me.src)) : 'assets/js/i18n-en.js';
  let dictP = null;
  function loadDict() {
    if (WM.I18N_EN) return Promise.resolve(true);
    if (!dictP) {
      dictP = new Promise(resolve => {
        const s = document.createElement('script');
        s.src = DICT_SRC;
        s.async = false;
        s.onload = () => resolve(!!WM.I18N_EN);
        s.onerror = () => { dictP = null; resolve(false); };   // โหลดไม่ได้ = อยู่ภาษาไทยต่อ · ลองใหม่ได้ตอนสลับภาษาครั้งหน้า
        (document.head || document.documentElement).appendChild(s);
      });
    }
    return dictP;
  }

  // ---- พจนานุกรม ----
  let exact = null, pats = null;
  const cache = new Map();
  const norm = s => s.replace(/\s+/g, ' ').trim();
  const EDGE = /^[\s—–·•:]+|[\s—–·•:]+$/g;
  function build() {
    exact = new Map(); pats = [];
    const d = WM.I18N_EN || {};
    for (const k of Object.keys(d)) {
      const v = d[k];
      if (!v) continue;
      if (!k.includes('{}')) {
        exact.set(k, v);
        // ข้อความที่ถูกแยกตอนแปลทีละส่วนจะไม่มีเครื่องหมายหัว-ท้าย ("— ยังไม่ได้เลือก…" → "ยังไม่ได้เลือก…")
        const ck = k.replace(EDGE, ''), cv = v.replace(EDGE, '');
        if (ck && ck !== k && !d[ck] && !exact.has(ck)) exact.set(ck, cv);
        continue;
      }
      const raw = k.split('{}');
      const parts = raw.map(x => x.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&'));
      // ช่องที่อยู่ในเครื่องหมายคำพูด/วงเล็บ = ชื่อที่ผู้ใช้ตั้ง (รับอะไรก็ได้) · ช่องอื่นต้องเป็นตัวเลข/อังกฤษ หรือแปลได้
      const quoted = raw.slice(1).map((after, i) => /[“"'(‹«]$/.test(raw[i]) && /^[”"')›»]/.test(after));
      pats.push({ re: new RegExp('^' + parts.join('(.*?)') + '$'), v, n: parts.length - 1, quoted });
    }
    // คำยาวก่อน — รูปแบบที่เจาะจงกว่าชนะ
    pats.sort((a, b) => b.re.source.length - a.re.source.length);
  }
  function one(s) {
    if (exact.has(s)) return exact.get(s);
    for (const p of pats) {
      const m = p.re.exec(s);
      if (!m) continue;
      const caps = [];
      let fits = true;
      for (let i = 1; i <= p.n; i++) {
        const c = m[i] || '';
        const tc = p.quoted[i - 1] ? c : translate(c);
        // เช่น "เลือก {}" ต้องไม่กลืน "เลือก / ย้าย" (ส่วนที่เหลือเป็นไทยที่แปลไม่ได้ = รูปแบบนี้ไม่ใช่)
        if (!p.quoted[i - 1] && TH.test(tc)) { fits = false; break; }
        caps.push(tc);
      }
      if (!fits) continue;
      let out = p.v;
      for (let i = p.n; i >= 1; i--) out = out.split(`{${i}}`).join(caps[i - 1]);
      return out.replace(/ {2,}/g, ' ').trim();
    }
    return null;
  }
  // แปลข้อความหนึ่งก้อน (คงช่องว่างหัว-ท้ายไว้) · ไม่เจอทั้งก้อน → ลองทีละส่วนที่คั่นด้วย " · " / " — " / ": "
  function translate(s) {
    if (lang !== 'en' || !s || !TH.test(s)) return s;
    if (cache.has(s)) return cache.get(s);
    if (!exact) { if (!WM.I18N_EN) return s; build(); }
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
    const core = norm(m[2]);
    let out = one(core);
    if (out == null) {
      for (const sep of [' · ', ' — ', ' – ', ' | ', ' → ']) {
        if (!core.includes(sep)) continue;
        const bits = core.split(sep);
        const tr = bits.map(b => (TH.test(b) ? one(b.trim()) ?? translateLoose(b.trim()) : b));
        if (tr.some(x => x == null)) continue;
        out = tr.join(sep);
        break;
      }
    }
    if (out == null) out = translateLoose(core);
    // สุดท้าย: แปลเฉพาะวงเล็บที่มีภาษาไทย เช่น "ANGLE (…) (เป็นการ์ดจอจำลอง…)"
    if (out == null && /\([^()]*[\u0E00-\u0E7F][^()]*\)/.test(core)) {
      let all = true;
      const r = core.replace(/\(([^()]*[\u0E00-\u0E7F][^()]*)\)/g, (m0, inner) => {
        const tr = one(m0) ?? one(inner.trim());
        if (tr == null) { all = false; return m0; }
        return /^\(.*\)$/.test(tr) ? tr : `(${tr})`;
      });
      if (all && !TH.test(r.replace(/\([^()]*\)/g, ''))) out = r;
    }
    const res = out == null ? s : m[1] + out + m[3];
    if (cache.size > 6000) cache.clear();
    cache.set(s, res);
    return res;
  }
  // ข้อความที่ลงท้าย/ขึ้นต้นด้วยเครื่องหมาย เช่น "ชื่อ:" "กำลังโหลด…" "(ไม่บังคับ)"
  function translateLoose(s) {
    const m = /^([(\[“"'•●▸›‹←→+\-–—*#]*\s*)([\s\S]*?)(\s*[)\]”"':：…!?.,;。]*)$/.exec(s);
    if (!m || (!m[1] && !m[3])) return null;
    const mid = one(m[2]);
    return mid == null ? null : m[1] + mid + m[3];
  }

  // ---- แปลหน้าจอ ----
  const origText = new WeakMap();   // text node → ข้อความไทยต้นฉบับ
  const origAttr = new WeakMap();   // element → { attr: ต้นฉบับ }
  const doneText = new WeakMap();   // text node → ข้อความที่เราเขียนลงไป (กันแปลซ้ำ)
  const skipEl = el => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      if (SKIP_TAGS.has(e.tagName) || e.isContentEditable) return true;
      if (e.getAttribute('translate') === 'no') return true;
    }
    return false;
  };
  // inTree = มาจากการไล่ทั้งก้อน (ตรวจบรรพบุรุษไปแล้ว) ไม่ต้องไล่ขึ้นไปตรวจซ้ำทุกโหนด
  function doText(node, inTree) {
    const v = node.data;
    if (doneText.get(node) === v || !TH.test(v)) return;
    if (!node.parentElement || (!inTree && skipEl(node.parentElement))) return;
    const out = translate(v);
    origText.set(node, v);
    if (out !== v) { doneText.set(node, out); node.data = out; }
  }
  function doAttrs(el, inTree) {
    if (!el.hasAttributes()) return;
    let o = origAttr.get(el), checked = inTree;
    for (const a of ATTRS) {
      const v = el.getAttribute(a);
      if (!v || !TH.test(v)) continue;
      if (!checked) { if (skipEl(el)) return; checked = true; }
      if (o && o['$' + a] === v) continue;     // ค่าที่เราเขียนเอง
      const out = translate(v);
      if (out === v) continue;
      if (!o) { o = {}; origAttr.set(el, o); }
      o[a] = v; o['$' + a] = out;
      el.setAttribute(a, out);
    }
  }
  const reject = n => SKIP_TAGS.has(n.tagName) || n.getAttribute('translate') === 'no' || n.isContentEditable;
  function doTree(root) {
    if (lang !== 'en' || !root) return;
    if (root.nodeType === 3) { doText(root); return; }
    if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return;
    if (root.nodeType === 1) {
      if (skipEl(root)) return;
      doAttrs(root);
      if (NO_TEXT.has(root.tagName)) return;
      // ก้อนที่ไม่มีภาษาไทยในข้อความเลย (ตัวเลข สถานะ ไอคอน) — ตรวจแค่แอตทริบิวต์ ไม่ต้องไล่ทีละโหนด
      if (!TH.test(root.textContent)) { for (const el of root.querySelectorAll(ATTR_SEL)) doAttrs(el); return; }
    }
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: n => {
        if (n.nodeType !== 1) return NodeFilter.FILTER_ACCEPT;
        if (reject(n)) return NodeFilter.FILTER_REJECT;
        if (NO_TEXT.has(n.tagName)) { doAttrs(n, true); return NodeFilter.FILTER_REJECT; }
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    for (let n = w.nextNode(); n; n = w.nextNode()) n.nodeType === 3 ? doText(n, true) : doAttrs(n, true);
  }
  // เฝ้าดูการเปลี่ยนแปลงเฉพาะตอนเป็นภาษาอังกฤษ (โหมดไทยไม่เฝ้าเลย — ไม่มีงานต่อการเปลี่ยนข้อความทุกครั้ง)
  // ในหนึ่งรอบ: รวมโหนดซ้ำ · ข้ามโหนดที่ถูกถอดออกไปแล้ว · ข้ามโหนดลูกของก้อนที่กำลังแปลทั้งก้อนอยู่แล้ว
  const mo = new MutationObserver(recs => {
    if (lang !== 'en') return;
    const roots = new Set(), texts = new Set(), attrs = new Set();
    for (const r of recs) {
      if (r.type === 'childList') { for (const n of r.addedNodes) if (n.isConnected) roots.add(n); }
      else if (r.type === 'characterData') texts.add(r.target);
      else if (r.type === 'attributes') attrs.add(r.target);
    }
    const covered = n => { for (let p = n.parentNode; p; p = p.parentNode) if (roots.has(p)) return true; return false; };
    for (const n of roots) if (roots.size === 1 || !covered(n)) doTree(n);
    for (const n of texts) if (n.isConnected && !roots.has(n)) doText(n);
    for (const el of attrs) if (el.isConnected && !roots.has(el)) doAttrs(el);
    mo.takeRecords();   // ทิ้งการเปลี่ยนแปลงที่เราเพิ่งเขียนเอง (คำแปล) — ไม่ต้องวนกลับมาตรวจอีกรอบ
  });
  const MO_OPTS = { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS };
  let watching = false;
  function watch(on) {
    if (on === watching) return;
    watching = on;
    if (on) mo.observe(document.documentElement, MO_OPTS); else { mo.takeRecords(); mo.disconnect(); }
  }

  // กลับเป็นไทย: คืนข้อความต้นฉบับทุกจุดที่แปลไว้ (ข้อความที่โค้ดเขียนใหม่ภายหลังเป็นไทยอยู่แล้ว)
  function restoreTree(root) {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let n = w.currentNode; n; n = w.nextNode()) {
      if (n.nodeType === 3) { const o = origText.get(n); if (o != null && doneText.get(n) === n.data) n.data = o; doneText.delete(n); }
      else if (n.nodeType === 1) { const o = origAttr.get(n); if (o) { for (const a of ATTRS) if (a in o && n.getAttribute(a) === o['$' + a]) n.setAttribute(a, o[a]); origAttr.delete(n); } }
    }
  }
  const listeners = new Set();
  // เปลี่ยนภาษาของหน้าจอจริง (เรียกเมื่อมีพจนานุกรมแล้วเท่านั้นสำหรับภาษาอังกฤษ)
  function apply(v) {
    if (v === lang) return;
    lang = v;
    document.documentElement.lang = v;
    cache.clear();
    if (v === 'en') { watch(true); doTree(document.documentElement); mo.takeRecords(); } else { watch(false); restoreTree(document.documentElement); }
    if (document.title) document.title = t(TITLE);
    listeners.forEach(fn => { try { fn(v); } catch (e) {} });
  }
  function setLang(v) {
    v = v === 'en' ? 'en' : 'th';
    want = v;
    try { localStorage.setItem(KEY, v); } catch (e) {}
    if (v === 'en' && !WM.I18N_EN) { loadDict().then(okd => { if (okd && want === 'en') apply('en'); }); return; }
    apply(v);
  }
  const t = s => translate(s);
  const TITLE = document.title;

  // เปิดแอปเป็นภาษาอังกฤษ: ซ่อนหน้าไว้จนกว่าพจนานุกรมมาถึง (ไม่เห็นภาษาไทยแวบก่อน) แล้วค่อยให้แอปเริ่มทำงาน
  // (app.js รอผ่าน WebMix.i18n.whenReady) · โหลดช้าผิดปกติ/ไม่สำเร็จ → เริ่มเป็นไทยไปก่อน มาถึงทีหลังค่อยสลับ
  let isReady = true;
  const waiting = [];
  const markReady = () => {
    if (isReady) return;
    isReady = true;
    document.documentElement.classList.remove('i18n-wait');
    waiting.splice(0).forEach(fn => { try { fn(); } catch (e) { setTimeout(() => { throw e; }); } });
  };
  if (want === 'en') {
    if (WM.I18N_EN) apply('en');
    else {
      isReady = false;
      document.documentElement.lang = 'en';
      document.documentElement.classList.add('i18n-wait');
      const st = document.createElement('style');
      st.textContent = 'html.i18n-wait body{visibility:hidden}';
      (document.head || document.documentElement).appendChild(st);
      const timer = setTimeout(markReady, 5000);
      loadDict().then(okd => {
        clearTimeout(timer);
        if (okd && want === 'en') apply('en'); else document.documentElement.lang = lang;
        markReady();
      });
    }
  }
  const readyP = new Promise(r => { if (isReady) r(); else waiting.push(r); });
  // หน้าต่างอื่นของ WebMix (CG Studio · จอออกอากาศ · แผงควบคุม) เปลี่ยนภาษาตามที่ตั้งในหน้าหลักทันที ไม่ต้องเปิดใหม่
  addEventListener('storage', e => {
    if (e.key !== KEY || (e.newValue !== 'en' && e.newValue !== 'th') || e.newValue === want) return;
    want = e.newValue;
    if (want === 'en' && !WM.I18N_EN) { loadDict().then(okd => { if (okd && want === 'en') apply('en'); }); return; }
    apply(want);
  });

  WM.i18n = {
    get lang() { return lang; },
    setLang, t,
    // พร้อมใช้ (ภาษาเริ่มต้นตั้งเสร็จ รวมถึงโหลดพจนานุกรมถ้าเปิดเป็นอังกฤษ): เรียกทันทีถ้าพร้อมแล้ว ไม่งั้นรอ
    whenReady(fn) { if (isReady) fn(); else waiting.push(fn); },
    ready: readyP,
    loadDict,
    onChange: fn => listeners.add(fn),
    // ตรวจความครบ (ชุดทดสอบ): ข้อความไทยที่ยังเหลืออยู่บนหน้าจอ
    leftovers(root = document.body) {
      const out = new Set();
      const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: n => (n.nodeType === 1 && (SKIP_TAGS.has(n.tagName) || n.getAttribute('translate') === 'no') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
      });
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (n.nodeType === 3) { if (TH.test(n.data) && n.parentElement && !skipEl(n.parentElement)) out.add(norm(n.data)); }
        else for (const a of ATTRS) { const v = n.getAttribute(a); if (v && TH.test(v)) out.add('@' + a + ': ' + norm(v)); }
      }
      return [...out];
    }
  };
})(window.WebMix = window.WebMix || {});
