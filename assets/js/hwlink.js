/* hwlink — อุปกรณ์จอสัมผัสในวง LAN (บอร์ด ESP32-2432S028 ฯลฯ): ไฟ Tally · แผงปุ่ม · จอสถานะ · รีโมตเสียง
   ทางเชื่อม: หน้านี้ ↔ Gateway ในแอปเดสก์ท็อป (WebSocket /hw) ↔ อุปกรณ์ (TCP ในวง LAN) — ดู desktop/gateway/src/hwlink.rs
   การจับคู่: อุปกรณ์ใหม่ขึ้นรหัส 4 หลักบนจอ → กด “จับคู่” ที่นี่ → อุปกรณ์ได้รหัสลับเก็บไว้ ครั้งต่อไปเชื่อมเอง
   ข้อความภาษาไทยบนจอ: วาดเป็นบิตแมปขาวดำที่หน้านี้ (บอร์ดไม่มีฟอนต์ไทย) */
(function (WM) {
  'use strict';
  const { $, $$, esc, store, toast } = WM;

  const MODES = { tally: 'ไฟ Tally', control: 'แผงปุ่มสลับภาพ', status: 'จอสถานะ', audio: 'รีโมตเสียง' };
  // คำสั่งที่แต่ละโหมดสั่งได้ — Tally / จอสถานะ ดูอย่างเดียว · ไม่มีคำสั่งเริ่ม/หยุดไลฟ์ (กันกดพลาด)
  const ALLOW = { tally: [], status: [], control: ['pvw', 'take', 'cut', 'auto', 'ftb', 'ovl', 'macro', 'rec'], audio: ['mute', 'mg', 'pad', 'talk'] };
  const N = 8;

  WM.createHwLink = function (studio) {
    const devices = () => { const d = store.get('hwDevices', []); return Array.isArray(d) ? d.slice(0, 16) : []; };
    const saveDevices = list => { store.set('hwDevices', list); };
    const randHex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, '0')).join('');
    const safeId = s => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);

    const hw = {
      ws: null, status: 'off', error: '', port: 0, ip: '', retry: null,
      conns: new Map(),   // conn → { conn, ip, id, name, fw, ok, code, sent: Map(key→hash), last }
      msg: '', msgSeq: 0, lastSt: '', timer: null, render: null,

      url: '',  // ชุดทดสอบตั้งที่อยู่ Gateway เองได้
      gwUrl() { return this.url || studio.gatewayUrl(); },
      available() { return !!this.gwUrl(); },
      start() {
        if (this.ws || !this.available()) { this.status = this.available() ? this.status : 'unavailable'; return; }
        let url;
        try { url = new URL(this.gwUrl()); } catch (e) { this.status = 'unavailable'; return; }
        url.pathname = '/hw';
        this.status = 'connecting';
        const ws = this.ws = new WebSocket(url.href);
        ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch (x) { return; } this.onGateway(m); };
        ws.onclose = () => {
          if (this.ws !== ws) return;
          this.ws = null; this.conns.clear();
          if (this.status !== 'error') this.status = 'off';
          clearTimeout(this.retry);
          this.retry = setTimeout(() => { if (this.wanted()) this.start(); }, 5000);
          this.changed();
        };
      },
      wanted() { return this.available() && (devices().length > 0 || store.get('hwOn', false)); },
      gw(m) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(m)); },
      sendTo(c, msg) { this.gw({ type: 'hw-send', conn: c.conn, msg }); },
      onGateway(m) {
        if (m.type === 'hw-error') { this.status = 'error'; this.error = String(m.message || ''); this.changed(); return; }
        if (m.type === 'hw-ready') { this.status = 'ready'; this.port = m.port | 0; this.ip = String(m.ip || ''); this.error = ''; this.tick(); this.changed(); return; }
        if (m.type === 'hw-open') { this.conns.set(m.conn, { conn: m.conn, ip: String(m.ip || ''), sent: new Map(), last: '' }); return; }
        if (m.type === 'hw-close') { const c = this.conns.get(m.conn); this.conns.delete(m.conn); if (c && c.ok) this.changed(); else if (c && c.code) this.changed(); return; }
        if (m.type !== 'hw' || !m.msg) return;
        const c = this.conns.get(m.conn);
        if (!c) return;
        this.onDevice(c, m.msg);
      },
      onDevice(c, msg) {
        if (msg.t === 'hello') {
          c.id = safeId(msg.id); c.name = String(msg.name || c.id).slice(0, 32); c.fw = String(msg.fw || '').slice(0, 16);
          if (!c.id) return;
          const d = devices().find(x => x.id === c.id);
          if (d && typeof msg.key === 'string' && msg.key.length >= 16 && msg.key === d.key) { this.welcome(c, d); return; }
          // อุปกรณ์ใหม่ (หรือรหัสไม่ตรง): ขึ้นรหัสบนจอให้ตรวจก่อนจับคู่
          c.ok = false; c.code = String(1000 + (crypto.getRandomValues(new Uint16Array(1))[0] % 9000));
          this.sendTo(c, { t: 'pair', code: c.code });
          toast(`อุปกรณ์ใหม่ “${c.name}” ขอเชื่อมต่อ — เปิด ตั้งค่า → ควบคุม → อุปกรณ์จอสัมผัส เพื่อจับคู่`, 'info', 8000);
          this.changed();
          return;
        }
        if (!c.ok) return;
        if (msg.t === 'cmd') this.command(c, msg);
        else if (msg.t === 'mode') { const d = this.dev(c); if (d && MODES[msg.m]) { this.update(d.id, { mode: msg.m }); } }
      },
      dev(c) { return devices().find(x => x.id === c.id); },
      welcome(c, d) {
        c.ok = true; c.code = ''; c.sent = new Map(); c.last = '';
        this.sendTo(c, { t: 'welcome', key: d.key, name: d.name, mode: d.mode, bright: d.bright ?? 80 });
        this.push(c, true);
        this.changed();
      },
      pair(conn) {
        const c = this.conns.get(conn);
        if (!c || !c.id || c.ok) return;
        const list = devices().filter(x => x.id !== c.id);
        const d = { id: c.id, key: randHex(16), name: c.name || c.id, mode: 'tally', input: studio.inputs[list.length]?.id || '', bright: 80 };
        list.push(d); saveDevices(list);
        this.welcome(c, d);
        toast(`จับคู่ “${d.name}” แล้ว`, 'success');
      },
      reject(conn) { const c = this.conns.get(conn); if (c) { this.sendTo(c, { t: 'deny' }); this.gw({ type: 'hw-kick', conn }); this.conns.delete(conn); this.changed(); } },
      remove(id) {
        saveDevices(devices().filter(x => x.id !== id));
        for (const c of this.conns.values()) if (c.id === id) { this.sendTo(c, { t: 'forget' }); this.gw({ type: 'hw-kick', conn: c.conn }); }
        this.changed();
      },
      update(id, patch) {
        const list = devices(), d = list.find(x => x.id === id);
        if (!d) return;
        Object.assign(d, patch); saveDevices(list);
        for (const c of this.conns.values()) if (c.ok && c.id === id) { this.sendTo(c, { t: 'cfg', name: d.name, mode: d.mode, bright: d.bright ?? 80 }); c.sent = new Map(); c.last = ''; this.push(c, true); }
        this.changed();
      },
      identify(id) { for (const c of this.conns.values()) if (c.ok && c.id === id) this.sendTo(c, { t: 'blink' }); },
      setMessage(text) {
        this.msg = String(text || '').trim().slice(0, 80); this.msgSeq++;
        for (const c of this.conns.values()) if (c.ok) this.push(c, false);
      },

      command(c, m) {
        const d = this.dev(c);
        if (!d || !(ALLOW[d.mode] || []).includes(m.c)) return;
        const n = Math.max(0, Math.min(63, m.n | 0)), rc = studio.remoteCtl, who = { name: d.name, role: 'director' };
        const run = (cmd, extra) => rc.command({ type: 'r-cmd', cmd, ...extra }, who);
        studio.audio.ensure();
        switch (m.c) {
          case 'pvw': case 'take': { const inp = studio.inputs[n]; if (inp) run(m.c, { id: inp.id }); break; }
          case 'cut': case 'auto': case 'ftb': case 'rec': run(m.c); break;
          case 'ovl': if (n < studio.ovl.length) run('ovl', { v: n }); break;
          case 'macro': { const mc = studio.macros[n]; if (mc) run('macro', { v: mc.id }); break; }
          case 'mute': { const ch = studio.audio.channels[n]; if (ch) run('mute', { v: studio.chanKey(ch) || ch.id }); break; }
          case 'pad': { const pc = studio.padChannel(); if (pc && pc.pads[n]) run('sfx', { v: studio.chanKey(pc), i: n }); break; }
          case 'mg': { const g = studio.mixPro.mgs[n]; if (g) { g.on = !g.on; studio.mixPro.saveGroups(); studio.mixPro.reapplyAll(); studio.renderMixer(); } break; }
          case 'talk': studio.mixPro.talk(!!m.v); break;
        }
        this.tick();
      },

      // ---- สถานะที่ส่งให้อุปกรณ์ ----
      snapshot() {
        const s = studio.state, ins = studio.inputs.slice(0, N), now = Date.now();
        const inState = i => !i ? 0 : studio.isOnAir(i.id) ? 3 : i.id === s.previewId ? 2 : 1;
        const lu = v => isFinite(v) && v > -60 ? Math.round(v * 10) : null;
        const chans = studio.audio.channels.slice(0, N), pc = studio.padChannel();
        return {
          air: !!studio.onAirSince, ot: studio.onAirSince ? Math.floor((now - studio.onAirSince) / 1000) : 0,
          rec: !!studio.rec.active, rt: studio.rec.active && studio.rec.start ? Math.floor((now - studio.rec.start) / 1000) : 0,
          in: Array.from({ length: N }, (_, k) => inState(ins[k])), ftb: !!studio.ftb.target,
          ov: studio.ovl.slice(0, N).map(o => o.on ? 1 : 0),
          mc: studio.macros.slice(0, N).length, mr: studio.macros.findIndex(x => x.id === studio.macroRun.id),
          lu: [lu(studio.lufs.s), lu(studio.lufs.i)], lt: studio.lufs.target,
          lv: Math.round(studio.audio.masterStrip.level || -90),
          ch: chans.map(c => [c.muted ? 1 : 0, Math.round(c.level || -90)]),
          mg: studio.mixPro.mgs.map(g => g.on ? 1 : 0),
          pd: pc ? pc.pads.slice(0, N).map((p, i) => !p ? 0 : pc.playingPad(i) ? 2 : 1) : [],
          tk: !!studio.remoteCtl?.hostTalking, ms: this.msg ? this.msgSeq : 0
        };
      },
      labels(d) {
        // ข้อความที่อุปกรณ์โหมดนี้ต้องใช้ → [key, text, w, h, size]
        const L = [];
        const inName = (i, k) => i ? `${k + 1} ${i.name}` : '';
        if (d.mode === 'tally') {
          const inp = studio.byId(d.input);
          L.push(['tn', inp ? inp.name : 'ยังไม่ได้เลือกกล้อง', 300, 56, 40]);
        }
        if (d.mode === 'control') {
          studio.inputs.slice(0, N).forEach((i, k) => L.push([`in${k}`, inName(i, k), 76, 36, 15]));
          for (let k = studio.inputs.length; k < N; k++) L.push([`in${k}`, '', 76, 36, 15]);
          studio.ovl.slice(0, N).forEach((o, k) => L.push([`ov${k}`, studio.byId(o.inputId)?.name || '', 76, 36, 15]));
          for (let k = 0; k < N; k++) L.push([`mc${k}`, studio.macros[k]?.name || '', 76, 36, 15]);
        }
        if (d.mode === 'audio') {
          const chans = studio.audio.channels;
          for (let k = 0; k < N; k++) L.push([`ch${k}`, chans[k]?.name || '', 76, 18, 14]);
          const pc = studio.padChannel();
          for (let k = 0; k < N; k++) L.push([`pd${k}`, pc?.pads[k]?.name || '', 76, 18, 14]);
          studio.mixPro.mgs.forEach((g, k) => L.push([`mg${k}`, g.name, 76, 18, 14]));
        }
        if (d.mode === 'tally' || d.mode === 'status') L.push(['msg', this.msg, 300, 48, 28]);
        return L;
      },
      push(c, force) {
        const d = this.dev(c);
        if (!d) return;
        for (const [k, text, w, h, size] of this.labels(d)) {
          const sig = `${text}|${w}|${h}`;
          if (!force && c.sent.get(k) === sig) continue;
          c.sent.set(k, sig);
          this.sendTo(c, { t: 'bm', k, ...bitmap(text, w, h, size) });
        }
        const st = this.snapshot();
        if (d.mode === 'tally') { const inp = studio.byId(d.input); st.ts = !inp ? 'off' : studio.isOnAir(inp.id) ? 'pgm' : inp.id === studio.state.previewId ? 'pvw' : 'off'; st.tn = inp ? studio.inputs.indexOf(inp) + 1 : 0; }
        const j = JSON.stringify(st);
        if (!force && j === c.last) return;
        c.last = j;
        this.sendTo(c, { t: 'st', ...st });
      },
      tick() { for (const c of this.conns.values()) if (c.ok) this.push(c, false); },
      changed() { if (this.render) this.render(); },
      online(id) { return [...this.conns.values()].some(c => c.ok && c.id === id); }
    };

    // ---- ข้อความ → บิตแมปขาวดำ (แถวละ ceil(w/8) ไบต์ บิตซ้ายสุด = 0x80) แบบเดียวกับ drawBitmap ของ TFT_eSPI ----
    let cv = null;
    function bitmap(text, w, h, size) {
      if (!cv) cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const g = cv.getContext('2d', { willReadFrequently: true });
      g.clearRect(0, 0, w, h);
      g.fillStyle = '#fff'; g.textBaseline = 'middle';
      const font = px => `600 ${px}px "IBM Plex Sans Thai", "Noto Sans Thai", "Leelawadee UI", Tahoma, sans-serif`;
      let px = size; g.font = font(px);
      const words = String(text || '');
      // ปุ่มสูงพอ 2 บรรทัด: ตัดคำที่ช่องว่าง ไม่พอค่อยย่อ
      let lines = [words];
      const twoLine = h >= size * 2.2 && g.measureText(words).width > w - 4;
      if (twoLine) {
        const sp = words.lastIndexOf(' ', Math.ceil(words.length / 2) + 6);
        lines = sp > 0 ? [words.slice(0, sp), words.slice(sp + 1)] : [words];
      }
      while (px > 9 && Math.max(...lines.map(l => g.measureText(l).width)) > w - 4) { px--; g.font = font(px); }
      const lh = h / lines.length;
      lines.forEach((l, i) => { g.textAlign = 'center'; g.fillText(l, w / 2, lh * i + lh / 2 + 1, w - 2); });
      const px4 = g.getImageData(0, 0, w, h).data, bw = Math.ceil(w / 8), out = new Uint8Array(bw * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (px4[(y * w + x) * 4 + 3] > 110) out[y * bw + (x >> 3)] |= 0x80 >> (x & 7);
      let bin = ''; for (const b of out) bin += String.fromCharCode(b);
      return { w, h, d: btoa(bin) };
    }

    // ส่งสถานะ ~10 ครั้ง/วินาที เฉพาะตอนมีอุปกรณ์ต่ออยู่
    hw.timer = setInterval(() => { if (hw.conns.size) hw.tick(); }, 100);
    // เริ่มเองเมื่อมีอุปกรณ์จับคู่ไว้แล้ว
    setTimeout(() => { if (hw.wanted()) hw.start(); }, 1500);

    // ---- หน้าต่างจัดการ ----
    function openDialog() {
      store.set('hwOn', true);
      hw.start();
      const body = `<div class="hw">
        <div class="hw-st"></div>
        <div class="hw-list"></div>
        <div class="hw-msg"><label class="field"><span>ข้อความขึ้นจอ (โหมด Tally และจอสถานะ)</span><div class="hw-row"><input class="input" maxlength="80" placeholder="เช่น อีก 1 นาที · เข้าโฆษณา"><button type="button" class="btn btn-sm hw-send">ส่ง</button><button type="button" class="btn btn-sm hw-clear">ล้าง</button></div></label></div>
        <p class="note">ยังไม่มีบอร์ด? ติดตั้งโปรแกรมลงบอร์ด ESP32-2432S028 ผ่านเบราว์เซอร์ Chrome / Edge ได้ที่ <a href="${esc(studio.flashUrl())}" target="_blank" rel="noopener">หน้าติดตั้งโปรแกรมลงบอร์ด</a> · ครั้งแรกจอบอร์ดขึ้น QR โค้ด ให้สแกนด้วยมือถือเพื่อต่อ Wi-Fi ของบอร์ด แล้วสแกนอีกอันเพื่อเลือก Wi-Fi ของคุณ (ต้องอยู่วงเดียวกับเครื่องนี้)</p>
      </div>`;
      studio.dialog({
        title: 'อุปกรณ์จอสัมผัส (ESP32)', wide: true, body, actions: [{ label: 'ปิด', primary: true }],
        onOpen(modal) {
          const paint = () => {
            if (!modal.isConnected) { hw.render = null; return; }
            const st = $('.hw-st', modal);
            st.innerHTML = !hw.available() ? '<span class="hw-dot bad"></span>ใช้ได้ในแอปเดสก์ท็อป (Windows / macOS / Linux) — เบราว์เซอร์เปิดพอร์ตรับอุปกรณ์ในวง LAN เองไม่ได้'
              : hw.status === 'ready' ? `<span class="hw-dot ok"></span>พร้อมรับอุปกรณ์ · เครื่องนี้ <b class="mono">${esc(hw.ip)}:${hw.port}</b> <span class="note">(บอร์ดหาเครื่องนี้เอง — ถ้าหาไม่เจอให้ใส่ที่อยู่นี้ในหน้าตั้งค่าของบอร์ด)</span>`
                : hw.status === 'error' ? `<span class="hw-dot bad"></span>${esc(hw.error)}` : '<span class="hw-dot"></span>กำลังเปิดช่องรับอุปกรณ์…';
            const pend = [...hw.conns.values()].filter(c => !c.ok && c.code);
            const list = devices();
            const inOpts = d => `<option value="">— เลือกแหล่งภาพ —</option>${studio.inputs.map((i, k) => `<option value="${esc(i.id)}" ${i.id === d.input ? 'selected' : ''}>${k + 1}. ${esc(i.name)}</option>`).join('')}`;
            $('.hw-list', modal).innerHTML = (pend.length ? `<h4 class="hw-h">รอจับคู่</h4>${pend.map(c => `<div class="hw-item is-pend" data-conn="${c.conn}"><span class="hw-code mono" title="รหัสต้องตรงกับบนจอบอร์ด">${c.code}</span><div><b>${esc(c.name)}</b><small>${esc(c.ip)} · ตรวจว่ารหัสตรงกับบนจอบอร์ด</small></div><button type="button" class="btn btn-sm btn-primary" data-pair>จับคู่</button><button type="button" class="btn btn-sm" data-reject>ปฏิเสธ</button></div>`).join('')}` : '')
              + `<h4 class="hw-h">อุปกรณ์ที่จับคู่แล้ว</h4>`
              + (list.length ? list.map(d => `<div class="hw-item" data-id="${esc(d.id)}">
                  <span class="hw-dot ${hw.online(d.id) ? 'ok' : ''}" title="${hw.online(d.id) ? 'ออนไลน์' : 'ออฟไลน์'}"></span>
                  <input class="input hw-name" maxlength="24" value="${esc(d.name)}" aria-label="ชื่ออุปกรณ์">
                  <select class="select hw-mode" aria-label="โหมด">${Object.entries(MODES).map(([k, n]) => `<option value="${k}" ${k === d.mode ? 'selected' : ''}>${n}</option>`).join('')}</select>
                  ${d.mode === 'tally' ? `<select class="select hw-input" aria-label="กล้องของไฟ Tally นี้">${inOpts(d)}</select>` : '<span class="note hw-desc">' + ({ control: 'กล้อง 1–8 · CUT · AUTO · FTB · Overlay · Macro · REC', status: 'ON AIR · เวลา · ความดัง LUFS · ข้อความ', audio: 'ปิดเสียง 8 ช่อง · Mute group · เสียงเอฟเฟกต์ · ทอล์กแบ็ก' }[d.mode] || '') + '</span>'}
                  <button type="button" class="btn btn-sm" data-blink title="ให้จอบอร์ดกะพริบ เพื่อดูว่าเป็นตัวไหน">ระบุตัว</button>
                  <button type="button" class="btn btn-sm btn-ghost" data-del aria-label="ลบ ${esc(d.name)}">ลบ</button></div>`).join('')
                : '<p class="note">ยังไม่มีอุปกรณ์ — เปิดบอร์ดที่ติดตั้งโปรแกรมแล้ว บอร์ดจะขึ้นมาในหัวข้อ “รอจับคู่” เอง</p>');
          };
          hw.render = paint; paint();
          const box = $('.hw-list', modal);
          box.addEventListener('click', e => {
            const it = e.target.closest('.hw-item');
            if (!it) return;
            if (e.target.closest('[data-pair]')) hw.pair(+it.dataset.conn);
            else if (e.target.closest('[data-reject]')) hw.reject(+it.dataset.conn);
            else if (e.target.closest('[data-blink]')) hw.identify(it.dataset.id);
            else if (e.target.closest('[data-del]')) hw.remove(it.dataset.id);
          });
          box.addEventListener('change', e => {
            const it = e.target.closest('.hw-item[data-id]');
            if (!it) return;
            if (e.target.matches('.hw-mode')) hw.update(it.dataset.id, { mode: e.target.value });
            else if (e.target.matches('.hw-input')) hw.update(it.dataset.id, { input: e.target.value });
            else if (e.target.matches('.hw-name')) hw.update(it.dataset.id, { name: e.target.value.trim().slice(0, 24) || it.dataset.id });
          });
          const mi = $('.hw-msg input', modal);
          mi.value = hw.msg;
          $('.hw-send', modal).addEventListener('click', () => { hw.setMessage(mi.value); toast(hw.msg ? 'ส่งข้อความขึ้นจอแล้ว' : 'ล้างข้อความแล้ว'); });
          $('.hw-clear', modal).addEventListener('click', () => { mi.value = ''; hw.setMessage(''); });
          mi.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); $('.hw-send', modal).click(); } });
        }
      }).then(() => { hw.render = null; });
    }

    hw.openDialog = openDialog;
    hw.bitmap = bitmap;
    hw.devices = devices;
    return { hwLink: hw };
  };
})(window.WebMix = window.WebMix || {});
