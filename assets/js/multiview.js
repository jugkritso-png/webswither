/* WebMix — Multiview: จอรวมสำหรับจอที่สอง (Preview/Program + ทุก Input พร้อม tally และมิเตอร์เสียง) */
(function (WM) {
  'use strict';
  const { toast, fitFont, FONT, MONO, store } = WM;
  // รูปแบบจอ (ทุกช่องเป็น 16:9 เต็มภาพ ไม่ครอบตัด)
  const LAYOUTS = [
    ['classic', 'Preview + Program ด้านบน'],
    ['pgm', 'Program ใหญ่'],
    ['grid', 'ตารางเท่ากันทั้งหมด'],
    ['main', 'Preview + Program อย่างเดียว'],
    ['inputs', 'แหล่งภาพอย่างเดียว']
  ];
  const GAP = 6;
  // สี่เหลี่ยม 16:9 ที่ใหญ่ที่สุดในพื้นที่ (กึ่งกลาง)
  const fit169 = (x, y, w, h) => { const ww = Math.min(w, h * 16 / 9), hh = ww * 9 / 16; return { x: x + (w - ww) / 2, y: y + (h - hh) / 2, w: ww, h: hh }; };
  // จัด n ช่อง 16:9 ให้ใหญ่ที่สุดในพื้นที่ (เลือกจำนวนคอลัมน์ที่ได้ช่องใหญ่สุด) · align: 'top' | 'center'
  const gridFit = (n, x, y, w, h, align = 'center') => {
    if (n <= 0 || w <= 0 || h <= 0) return [];
    let best = null;
    for (let cols = 1; cols <= n; cols++) {
      const rows = Math.ceil(n / cols);
      const tw = Math.min((w - GAP * (cols - 1)) / cols, ((h - GAP * (rows - 1)) / rows) * 16 / 9);
      if (tw > 0 && (!best || tw > best.tw + 0.5)) best = { cols, rows, tw };
    }
    if (!best) return [];
    const { cols, rows, tw } = best, th = tw * 9 / 16;
    const gw = cols * tw + GAP * (cols - 1), gh = rows * th + GAP * (rows - 1);
    const ox = x + (w - gw) / 2, oy = align === 'top' ? y : y + (h - gh) / 2;
    return Array.from({ length: n }, (_, i) => ({ x: ox + (i % cols) * (tw + GAP), y: oy + Math.floor(i / cols) * (th + GAP), w: tw, h: th }));
  };

  /* ------------------------------------------------------------ multiview */
  // จอรวมสำหรับผู้ควบคุม/ทีมงาน: Preview + Program ด้านบน, ทุก Input ด้านล่างพร้อม tally และมิเตอร์เสียง
  // วาดเฉพาะตอนเปิดหน้าต่าง Multiview ที่ 15 fps แล้วส่งภาพไปหน้าต่างนั้น (ลากไปจอที่สองแล้วกดปุ่มเต็มจอ)
  // สลับภาพจาก Multiview ได้: แตะแหล่งภาพครั้งแรก = Preview (กรอบเขียว) · แตะแหล่งภาพเดิมอีกครั้ง = ขึ้น Program (กรอบแดง)
  // แตะจอ PREVIEW ใหญ่ = ขึ้น Program · คีย์บอร์ด: 1–9 เลือก Preview, Space = Cut, Enter = Auto
  const createMultiview = ctx => (ctx.meterPct && (ctx_meterPct = ctx.meterPct), {
    canvas: null, ctx: null, win: null, track: null, timer: null, hover: -1, flash: null, inline: null, tiles: new Map(), skipped: 0,
    W: 1920, H: 1080, LAYOUTS,
    get mode() { const m = store.get('mv-layout', 'classic'); return LAYOUTS.some(l => l[0] === m) ? m : 'classic'; },
    setLayout(m) {
      if (!LAYOUTS.some(l => l[0] === m)) return;
      store.set('mv-layout', m);
      this.tiles.clear();
      for (const sel of this.layoutSelects || []) if (sel.value !== m) sel.value = m;
      if (this.ctx) this.draw();
    },
    nextLayout() { const i = LAYOUTS.findIndex(l => l[0] === this.mode); this.setLayout(LAYOUTS[(i + 1) % LAYOUTS.length][0]); },
    // ตัวเลือกรูปแบบจอ (ในหน้าต่าง Multiview หรือ Multiview เต็มจอในหน้าเดียวกัน)
    layoutSelect(doc) {
      const sel = doc.createElement('select');
      sel.className = 'mv-layout'; sel.setAttribute('aria-label', 'รูปแบบจอ Multiview');
      for (const [k, n] of LAYOUTS) { const o = doc.createElement('option'); o.value = k; o.textContent = n; sel.appendChild(o); }
      sel.value = this.mode;
      sel.addEventListener('change', () => this.setLayout(sel.value));
      (this.layoutSelects = this.layoutSelects || []).push(sel);
      return sel;
    },
    ensureCanvas() {
      if (this.canvas) return;
      this.canvas = document.createElement('canvas');
      this.canvas.width = this.W; this.canvas.height = this.H;
      this.ctx = this.canvas.getContext('2d');
    },
    // มือถือ/แอป Android เปิดหน้าต่างแยกไม่ได้ (หรือเบราว์เซอร์บล็อก pop-up) → เปิด Multiview เต็มจอในหน้าเดียวกัน
    open() {
      if (this.inline) return;
      if (this.win && !this.win.closed) { this.win.focus(); return; }
      // จอสัมผัส (มือถือ/แท็บเล็ต): หน้าต่างใหม่กลายเป็นแท็บใหม่ที่บังหน้าหลัก — เปิดเต็มจอในหน้าเดียวกันแทน
      const touch = matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches;
      if ((WM.desktop && WM.desktop.mobile) || touch) { this.openInline(); return; }
      const win = window.open('about:blank', 'webmix-multiview', 'width=1280,height=720');
      if (!win) { toast('เบราว์เซอร์บล็อกหน้าต่างใหม่ — เปิด Multiview ในหน้านี้แทน (อนุญาต Pop-up เพื่อลากไปจอที่สอง)', 'warn', 6000); this.openInline(); return; }
      this.ensureCanvas();
      this.draw();
      win.document.open();
      win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>WebMix — Multiview</title>
        <style>html,body{margin:0;height:100%;background:#000;overflow:hidden}video{width:100%;height:100%;object-fit:contain;display:block}
        video{cursor:pointer;touch-action:manipulation}
        p{position:fixed;left:0;right:0;bottom:12px;margin:0;text-align:center;font:13px system-ui;color:#8b94a7;transition:opacity 1s;pointer-events:none}
        button,select{position:fixed;bottom:10px;right:10px;padding:8px 14px;border-radius:8px;border:1px solid #3a4250;background:rgba(15,18,24,.85);color:#e8ecf1;font:600 13px system-ui;cursor:pointer;opacity:0;transition:opacity .3s}
        select{right:96px;padding:8px 10px}
        body:hover button,body:hover select,button:focus-visible,select:focus-visible{opacity:1}</style></head>
        <body><video autoplay muted playsinline></video><button type="button">เต็มจอ</button>
        <p>คลิกภาพ = Preview · ดับเบิลคลิก = ตัดเข้า Program · คีย์ 1–9 / Space / Enter · L = เปลี่ยนรูปแบบจอ · Esc = ปิด</p>
        <script>document.querySelector('button').addEventListener('click',()=>{document.fullscreenElement?document.exitFullscreen():document.documentElement.requestFullscreen()});setTimeout(()=>document.querySelector('p').style.opacity=0,6000)<\/script></body></html>`);
      win.document.close();
      this.track = this.canvas.captureStream(15).getVideoTracks()[0];
      const v = win.document.querySelector('video');
      win.document.body.appendChild(this.layoutSelect(win.document));
      v.srcObject = new MediaStream([this.track]);
      v.play().catch(() => {});
      this.bindControls(win, v);
      this.win = win;
      this.startTimer(() => {
        if (!this.win || this.win.closed) { this.close(); return; }
        // หน้าต่าง Multiview ถูกย่อ / ซ่อน → ไม่ต้องวาด (วาดต่อทันทีเมื่อกลับมาเห็น)
        if (this.win.document.hidden) { this.skipped++; return; }
        this.draw();
      });
    },
    // ตำแหน่งบนหน้าต่าง → ตำแหน่งบนภาพ 1920×1080 (วิดีโอแสดงแบบ contain จึงอาจมีขอบดำ)
    toCanvas(v, e) {
      const r = v.getBoundingClientRect();
      const k = Math.min(r.width / this.W, r.height / this.H);
      return { x: (e.clientX - r.left - (r.width - this.W * k) / 2) / k, y: (e.clientY - r.top - (r.height - this.H * k) / 2) / k };
    },
    hit(x, y) {
      const r = this.layout(ctx.inputs.length).rects.find(r => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
      return r ? r.k : null;
    },
    pick(target) {
      if (target === 'pvw') { if (ctx.state.previewId) ctx.cut(); return; }
      if (typeof target !== 'number') return;
      const inp = ctx.inputs[target];
      if (!inp) return;
      if (inp.id === ctx.state.programId) { this.flash = { i: target, at: performance.now() }; return; }
      if (inp.id === ctx.state.previewId) ctx.cut();
      else ctx.setPreview(inp.id);
      this.draw();
    },
    bindControls(win, v) {
      v.addEventListener('click', e => { const p = this.toCanvas(v, e); this.pick(this.hit(p.x, p.y)); });
      v.addEventListener('pointermove', e => {
        const p = this.toCanvas(v, e), h = this.hit(p.x, p.y);
        this.hover = typeof h === 'number' ? h : -1;
        v.style.cursor = h === null || h === 'pgm' ? 'default' : 'pointer';
      });
      v.addEventListener('pointerleave', () => { this.hover = -1; });
      if (!win) return;
      win.addEventListener('keydown', e => {
        if (e.target.tagName === 'BUTTON' && (e.key === ' ' || e.key === 'Enter')) return;
        if (/^[1-9]$/.test(e.key)) { const inp = ctx.inputs[+e.key - 1]; if (inp && inp.id !== ctx.state.programId) ctx.setPreview(inp.id); }
        else if (e.key === ' ') ctx.cut();
        else if (e.key === 'Enter') ctx.auto();
        else if (e.key === 'l' || e.key === 'L') this.nextLayout();
        else if (e.key === 'Escape' && !win.document.fullscreenElement) { win.close(); this.close(); }
        else return;
        e.preventDefault();
        this.draw();
      });
    },
    openInline() {
      this.ensureCanvas();
      this.draw();
      const el = document.createElement('div');
      el.className = 'mv-inline';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', 'Multiview');
      el.innerHTML = '<div class="mv-tools"><button type="button" class="btn mv-close">ปิด Multiview</button></div><p class="mv-hint">แตะแหล่งภาพ = Preview · แตะซ้ำ = ขึ้น Program</p>';
      const sel = this.layoutSelect(document); sel.classList.add('select');
      el.querySelector('.mv-tools').prepend(sel);
      el.prepend(this.canvas);
      document.body.appendChild(el);
      this.inline = el;
      const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); this.close(); } };
      el.querySelector('.mv-close').addEventListener('click', () => this.close());
      document.addEventListener('keydown', onKey);
      this.offKey = () => document.removeEventListener('keydown', onKey);
      // คีย์ลัดอื่น (1–9, Space, Enter) ใช้ของหน้าหลักอยู่แล้ว — ผูกเฉพาะการแตะ
      this.bindControls(null, this.canvas);
      setTimeout(() => el.querySelector('.mv-hint')?.classList.add('is-hidden'), 5000);
      this.startTimer(() => { if (document.hidden) { this.skipped++; return; } this.draw(); });
    },
    // จับเวลาด้วย Worker: หน้าหลักถูกบัง/อยู่เบื้องหลัง (หน้าต่าง Multiview ทับ หรือเปิดเป็นแท็บใหม่บนแท็บเล็ต)
    // เบราว์เซอร์จะชะลอ setInterval ของหน้าหลักเหลือ ≤ 1 ครั้ง/วินาที — ภาพ Multiview จะไม่อัปเดตหลังแตะสลับ
    startTimer(fn) {
      this.stopTimer();
      const every = WM.wcrec && WM.wcrec.every;
      const stop = every ? every(fn, 1000 / 15) : (id => () => clearInterval(id))(setInterval(fn, 1000 / 15));
      this.timer = stop;
    },
    stopTimer() {
      if (typeof this.timer === 'function') this.timer();
      this.timer = null;
    },
    close() {
      if (this.inline) { this.inline.remove(); this.inline = null; this.offKey?.(); this.offKey = null; this.canvas = null; this.ctx = null; }
      this.stopTimer();
      if (this.track) this.track.stop();
      this.track = null;
      this.win = null;
      this.layoutSelects = [];
      this.tiles.clear();
    },
    // แถบบน 54 · ทุกช่อง (Preview / Program / แหล่งภาพ) เป็น 16:9 เต็มภาพ ไม่ครอบตัด
    // rects: [{ k: 'pvw' | 'pgm' | ลำดับแหล่งภาพ, x, y, w, h }]
    layout(n, mode = this.mode) {
      const X = 6, Y = 60, AW = this.W - 12, AH = this.H - Y - 6;
      const ins = (list, base = 0) => list.map((r, i) => ({ k: base + i, ...r }));
      let rects = [];
      if (mode === 'grid') {
        const g = gridFit(n + 2, X, Y, AW, AH);
        rects = [{ k: 'pvw', ...g[0] }, { k: 'pgm', ...g[1] }, ...ins(g.slice(2))];
      } else if (mode === 'inputs') {
        rects = ins(gridFit(n, X, Y, AW, AH));
      } else if (mode === 'main' || (mode === 'classic' && !n)) {
        const g = gridFit(2, X, Y, AW, AH);
        rects = [{ k: 'pvw', ...g[0] }, { k: 'pgm', ...g[1] }];
      } else if (mode === 'pgm') {
        // Program ใหญ่ซ้าย · Preview ขวาบน · แหล่งภาพเต็มพื้นที่ที่เหลือ (ขวาใต้ Preview + แถวล่าง)
        const pw = Math.round(AW * 0.64), ph = pw * 9 / 16;
        const rw = AW - pw - GAP, rh = rw * 9 / 16;
        rects = [{ k: 'pgm', x: X, y: Y, w: pw, h: ph }, { k: 'pvw', x: X + pw + GAP, y: Y, w: rw, h: rh }];
        // วางแหล่งภาพในสองพื้นที่: ใต้ Preview (คอลัมน์ขวา) และใต้ Program (เต็มกว้าง) — เลือกแบบที่ช่องใหญ่สุด
        const side = { x: X + pw + GAP, y: Y + rh + GAP, w: rw, h: ph - rh - GAP };
        const bot = { x: X, y: Y + ph + GAP, w: AW, h: AH - ph - GAP };
        let best = null;
        for (let a = 0; a <= n; a++) {
          const s1 = gridFit(a, side.x, side.y, side.w, side.h, 'top'), s2 = gridFit(n - a, bot.x, bot.y, bot.w, bot.h, 'top');
          const size = Math.min(a ? s1[0]?.w || 0 : Infinity, n - a ? s2[0]?.w || 0 : Infinity);
          if (size > 0 && (!best || size > best.size + 0.5)) best = { size, list: [...s1, ...s2] };
        }
        rects.push(...ins(best ? best.list : []));
      } else {
        const g = gridFit(2, X, Y, AW, AH, 'top');
        const top = g.length ? g[0].y + g[0].h + GAP : Y;
        rects = [{ k: 'pvw', ...g[0] }, { k: 'pgm', ...g[1] }, ...ins(gridFit(n, X, top, AW, Y + AH - top, 'top'))];
      }
      return { mode, rects, rect: k => rects.find(r => r.k === k) || null };
    },
    // ภาพของแหล่งภาพในช่อง: ภาพที่ไม่ขยับ (คีย์จาก ctx.tileKey เดิม) ใช้ภาพที่วาดเก็บไว้ ไม่วาดแหล่งภาพใหม่ทุกรอบ (15 ครั้ง/วินาที)
    drawTile(g, inp, w, h) {
      const key = ctx.tileKey ? ctx.tileKey(inp) : '';
      if (!key) { this.tiles.delete(inp.id); ctx.drawSource(g, inp, w, h); return; }
      const cw = Math.round(w), chh = Math.round(h), k = `${key}|${cw}x${chh}`;
      let t = this.tiles.get(inp.id);
      if (!t) { t = { c: document.createElement('canvas'), k: '', n: 0 }; this.tiles.set(inp.id, t); }
      if (t.k !== k) {
        t.c.width = cw; t.c.height = chh;
        ctx.drawSource(t.c.getContext('2d'), inp, cw, chh);
        t.k = k; t.n++;
      }
      g.drawImage(t.c, 0, 0, w, h);
    },
    draw() {
      const g = this.ctx, Wm = this.W, Hm = this.H;
      // ลบภาพเก็บของแหล่งภาพที่ถูกลบไปแล้ว
      if (this.tiles.size > ctx.inputs.length) { const ids = new Set(ctx.inputs.map(i => i.id)); for (const id of this.tiles.keys()) if (!ids.has(id)) this.tiles.delete(id); }
      const L = this.layout(ctx.inputs.length);
      const C = { pgm: '#E5484D', pvw: '#2EA36B', pgmTag: '#C8323A', pvwTag: '#18794E', idle: '#1A1F28', mute: '#9AA4B2', amber: '#F0B44C' };
      g.fillStyle = '#000'; g.fillRect(0, 0, Wm, Hm);
      // แถบบน: ชื่อ · ON AIR + เวลาออกอากาศ · REC/บิตเรต/fps · วิธีใช้ · นาฬิกา
      g.fillStyle = '#0B0E13'; rr(g, 6, 6, Wm - 12, 48, 6); g.fill();
      g.textBaseline = 'middle'; g.textAlign = 'left';
      let x = 24; const y = 30;
      g.fillStyle = '#E8ECF1'; g.font = `700 19px ${FONT}`; g.fillText('WebMix · Multiview', x, y); x += g.measureText('WebMix · Multiview').width + 22;
      const live = ctx.streamer.active || ctx.streamer.reconnecting;
      if (live) {
        g.font = `700 16px ${FONT}`; const w = g.measureText('ON AIR').width + 40;
        g.fillStyle = C.pgmTag; rr(g, x, y - 14, w, 28, 5); g.fill();
        g.fillStyle = '#fff'; g.beginPath(); g.arc(x + 14, y, 4.5, 0, 7); g.fill();
        g.fillText('ON AIR', x + 26, y + 1); x += w + 16;
        g.fillStyle = C.amber; g.font = `600 22px ${MONO}`; const t = ctx.onAirText(); g.fillText(t, x, y + 1); x += g.measureText(t).width + 20;
      }
      const bits = [];
      if (ctx.rec.active) bits.push(`REC ${fmtClock(Date.now() - ctx.rec.start)}`);
      if (live) bits.push(`${(ctx.streamer.kbps / 1000).toFixed(1)} Mbps`);
      bits.push(`${ctx.fps} fps`);
      g.fillStyle = C.mute; g.font = `500 16px ${MONO}`; g.fillText(bits.join(' · '), x, y + 1);
      g.textAlign = 'right'; g.fillStyle = '#E8ECF1'; g.font = `600 24px ${MONO}`;
      const clock = new Date().toLocaleTimeString('th-TH', { hour12: false });
      g.fillText(clock, Wm - 24, y + 1);
      const cw = g.measureText(clock).width;
      g.fillStyle = C.mute; g.font = `500 16px ${FONT}`;
      g.fillText('คลิกภาพ = Preview · ดับเบิลคลิก = ตัดเข้า Program · L = รูปแบบจอ · Esc = ปิด', Wm - 24 - cw - 28, y + 1);
      // Preview / Program (เส้นกรอบบาง · แถบชื่อย่อตามขนาดช่อง)
      const box = (src, r, label, tagColor, border, name, ch) => {
        if (!r) return;
        g.drawImage(src, r.x, r.y, r.w, r.h);
        g.strokeStyle = border; g.lineWidth = 3; g.strokeRect(r.x + 1.5, r.y + 1.5, r.w - 3, r.h - 3);
        const bh = Math.max(26, Math.min(44, r.h * 0.085)), by = r.y + r.h - bh - 3, fs = Math.round(bh * 0.4);
        g.fillStyle = 'rgba(0,0,0,.72)'; g.fillRect(r.x + 3, by, r.w - 6, bh);
        g.font = `700 ${fs}px ${FONT}`; g.textAlign = 'left';
        const tw = g.measureText(label).width + fs * 1.2;
        g.fillStyle = tagColor; rr(g, r.x + 14, by + bh * 0.18, tw, bh * 0.64, 4); g.fill();
        g.fillStyle = '#fff'; g.fillText(label, r.x + 14 + fs * 0.6, by + bh / 2 + 1);
        let right = r.x + r.w - 14;
        if (ch) { meter(g, ch, right - 90, by + bh / 2 - 4, 90, 8); right -= 102; }
        fitFont(g, name, 700, Math.round(bh * 0.43), FONT, Math.max(40, right - (r.x + 14 + tw + 12)));
        g.fillText(name, r.x + 14 + tw + 12, by + bh / 2 + 1);
      };
      const pvw = ctx.byId(ctx.state.previewId), pgm = ctx.byId(ctx.state.programId);
      box(ctx.pvwCanvas, L.rect('pvw'), 'PREVIEW', C.pvwTag, C.pvw, pvw?.name || '—', null);
      box(ctx.pgmCanvas, L.rect('pgm'), 'PROGRAM', C.pgmTag, C.pgm, pgm?.name || '—', ctx.audio.channels.find(c => c.inputId === pgm?.id));
      // ทุกแหล่งภาพ
      ctx.inputs.forEach((inp, i) => {
        const R = L.rect(i);
        if (!R) return;
        const tw = R.w, th = R.h, tx = R.x, ty = R.y;
        g.fillStyle = '#0B0E13'; g.fillRect(tx, ty, tw, th);
        // ช่องเป็น 16:9 พอดี → เห็นภาพเต็ม ไม่ครอบตัด
        g.save(); g.translate(tx, ty);
        this.drawTile(g, inp, tw, th);
        g.restore();
        const isPgm = inp.id === ctx.state.programId, ov = ctx.ovl.findIndex(c => c.on && c.inputId === inp.id), isPvw = inp.id === ctx.state.previewId;
        const color = isPgm || ov >= 0 ? C.pgm : isPvw ? C.pvw : C.idle;
        g.strokeStyle = color; g.lineWidth = isPgm || ov >= 0 || isPvw ? 3 : 1;
        g.strokeRect(tx + g.lineWidth / 2, ty + g.lineWidth / 2, tw - g.lineWidth, th - g.lineWidth);
        // เมาส์ชี้อยู่ (ยังไม่ได้เลือก): กรอบประสีขาว บอกว่าแตะได้
        if (i === this.hover && !isPgm && !isPvw) {
          g.save(); g.setLineDash([12, 8]); g.strokeStyle = 'rgba(255,255,255,.8)'; g.lineWidth = 2;
          g.strokeRect(tx + 4, ty + 4, tw - 8, th - 8); g.restore();
        }
        // แตะภาพที่ออกอากาศอยู่แล้ว: กะพริบสั้น ๆ ให้รู้ว่าเป็น Program อยู่แล้ว
        if (this.flash && this.flash.i === i && performance.now() - this.flash.at < 500) {
          g.fillStyle = 'rgba(239,68,68,.25)'; g.fillRect(tx, ty, tw, th);
        }
        // เลขช่อง (มุมซ้ายบน)
        const nh = Math.max(20, Math.min(30, th * 0.12));
        g.font = `600 ${Math.round(nh * 0.6)}px ${MONO}`; g.textAlign = 'center';
        const nb = String(i + 1), nw = Math.max(nh, g.measureText(nb).width + 14);
        g.fillStyle = 'rgba(0,0,0,.7)'; rr(g, tx + 8, ty + 8, nw, nh, 4); g.fill();
        g.fillStyle = '#fff'; g.fillText(nb, tx + 8 + nw / 2, ty + 8 + nh / 2 + 1);
        // แถบชื่อ + สถานะ + มิเตอร์
        const lh = Math.min(38, Math.max(22, th * 0.15)), ly = ty + th - lh - 1;
        g.fillStyle = 'rgba(0,0,0,.72)'; g.fillRect(tx + 1, ly, tw - 2, lh);
        const ch = ctx.audio.channels.find(c => c.inputId === inp.id);
        const tag = isPgm ? 'PGM' : ov >= 0 ? `OV${ov + 1}` : isPvw ? 'PVW' : inp.status !== 'live' ? 'NO SIGNAL' : '';
        let right = tx + tw - 14;
        const mw = Math.min(80, tw * 0.18);
        if (ch) { meter(g, ch, right - mw, ly + lh / 2 - 4, mw, 8); right -= mw + 12; }
        if (tag) {
          g.font = `800 ${Math.round(lh * 0.48)}px ${MONO}`; g.textAlign = 'right';
          g.fillStyle = tag === 'NO SIGNAL' ? '#f87171' : color;
          g.fillText(tag, right, ly + lh / 2 + 1); right -= g.measureText(tag).width + 12;
        }
        g.textAlign = 'left'; g.fillStyle = '#fff';
        fitFont(g, inp.name, 600, lh * 0.5, FONT, Math.max(40, right - tx - 16));
        g.fillText(inp.name, tx + 14, ly + lh / 2 + 1);
      });
    }
  });
  // มิเตอร์แนวนอนตามดีไซน์ (เขียวบนพื้นเทา, เหลือง/แดงเมื่อดัง)
  const meter = (g, ch, x, y, w, h) => {
    const lvl = Math.max(0, Math.min(1, ctx_meterPct(ch.level)));
    g.fillStyle = '#2A313D'; rr(g, x, y, w, h, h / 2); g.fill();
    g.fillStyle = ch.level > -6 ? '#E5484D' : ch.level > -18 ? '#F0B44C' : '#2EA36B';
    if (lvl > 0) { rr(g, x, y, Math.max(h, w * lvl), h, h / 2); g.fill(); }
  };
  let ctx_meterPct = v => Math.max(0, Math.min(1, (v + 60) / 60));
  const rr = (g, x, y, w, h, r) => { g.beginPath(); g.roundRect ? g.roundRect(x, y, w, h, r) : g.rect(x, y, w, h); };
  const fmtClock = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return [s / 3600, (s % 3600) / 60, s % 60].map(v => String(Math.floor(v)).padStart(2, '0')).join(':'); };

  Object.assign(WM, { createMultiview });
})(window.WebMix);
