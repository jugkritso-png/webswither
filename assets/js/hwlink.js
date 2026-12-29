/* hwlink — อุปกรณ์จอสัมผัสในวง LAN (บอร์ด ESP32-2432S028 ฯลฯ): ไฟ Tally · แผงปุ่ม · จอสถานะ · รีโมตเสียง
   ทางเชื่อม: หน้านี้ ↔ Gateway ในแอปเดสก์ท็อป (WebSocket /hw) ↔ อุปกรณ์ (TCP ในวง LAN) — ดู desktop/gateway/src/hwlink.rs
   การจับคู่: อุปกรณ์ใหม่ขึ้นรหัส 4 หลักบนจอ → กด “จับคู่” ที่นี่ → อุปกรณ์ได้รหัสลับเก็บไว้ ครั้งต่อไปเชื่อมเอง
   ข้อความภาษาไทยบนจอ: วาดเป็นบิตแมปขาวดำที่หน้านี้ (บอร์ดไม่มีฟอนต์ไทย) */
(function (WM) {
  'use strict';
  const { $, esc, store, toast } = WM;

  const MODES = { tally: 'ไฟ Tally', control: 'แผงปุ่มสลับภาพ', status: 'จอสถานะ', audio: 'รีโมตเสียง', return: 'ดูภาพ Return', clock: 'นาฬิกาพิธีกร', multi: 'ภาพรวมกล้อง' };
  // คำสั่งที่แต่ละโหมดสั่งได้ — Tally / จอสถานะ ดูอย่างเดียว · ไม่มีคำสั่งเริ่ม/หยุดไลฟ์ (กันกดพลาด)
  const ALLOW = { tally: ['callme'], status: [], return: [], clock: [], multi: ['call'], control: ['pvw', 'take', 'cut', 'auto', 'ftb', 'ovl', 'macro', 'rec'], audio: ['mute', 'mg', 'pad', 'talk'] };
  const N = 8;
  // ภาพ Return: JPEG 320×180 ส่งเป็นจังหวะคงที่ตามระดับคุณภาพ และรอบอร์ดตอบ ack ก่อนส่งภาพถัดไป
  // ภาพเล็ก 80×45 ของอีกบัสแทรกทุก 12 ภาพ (ไม่นับเวลา) · Wi-Fi อ่อน → ลดคุณภาพเอง
  const RET_WAIT_MS = 700, RET_SMALL_EVERY = 12, RSSI_WEAK = -70;
  const RET_PRESETS = { xsmooth: { fps: 25, q: 0.6, half: true, label: 'ลื่นพิเศษ · 25 fps (ภาพเล็กขยาย)' }, smooth: { fps: 15, q: 0.4, label: 'ลื่น · 15 fps' }, balanced: { fps: 20, q: 0.5, label: 'สมดุล · 20 fps' }, sharp: { fps: 12, q: 0.7, label: 'คม · 12 fps' } };
  const retPreset = d => RET_PRESETS[d && d.retq] || RET_PRESETS.balanced;
  // เฟรมเรตที่เลือกเอง (0 = ตามระดับคุณภาพ) · บอร์ดรับได้จริงขึ้นกับ Wi-Fi และขนาดภาพ
  const RET_FPS = [5, 8, 10, 12, 15, 20, 25, 30];
  // 0 = อัตโนมัติ: ไม่เกินค่าของระดับคุณภาพ และไม่เกินที่บอร์ดวาดทัน (บอร์ด 1.3.11+ บอกเวลาวาดมากับ ack)
  // ส่งช้ากว่าที่บอร์ดวาดได้เล็กน้อย → บอร์ดไม่ต้องทิ้งภาพ ภาพไหลสม่ำเสมอ
  const retFps = (d, c) => {
    if (RET_FPS.includes(+(d && d.retfps))) return +d.retfps;
    const top = retPreset(d).fps;
    return c && c.dms > 0 ? Math.max(5, Math.min(top, Math.floor(1000 / (c.dms * 1.15)))) : top;
  };
  // โหมดลื่นพิเศษ: ภาพ 160×90 ให้บอร์ดขยายเอง — เฉพาะเฟิร์มแวร์ที่รองรับ
  const retHalf = (d, c) => !!(retPreset(d).half && c && c.fw && verNum(c.fw) >= verNum('1.3.11'));
  // อัปเดตเฟิร์มแวร์: ไฟล์ app.bin จากหน้าเว็บของโปรเจกต์ (สร้างโดย CI) · ส่งทีละ 3 KB ผ่านทางเดิม
  const FW_BASE = 'https://jugkritso-png.github.io/webswither/firmware/', OTA_CHUNK = 3072;
  const verNum = v => String(v || '0').split('.').map(x => +x || 0).reduce((a, x) => a * 1000 + x, 0);
  // รายละเอียดฮาร์ดแวร์จาก hello — ตัดให้สั้นและเป็นชนิดที่คาดไว้ (ข้อมูลมาจากอุปกรณ์ในวง LAN)
  const hwInfo = h => {
    if (!h || typeof h !== 'object') return null;
    const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
    const num = v => Number.isFinite(+v) ? Math.max(0, Math.floor(+v)) : 0;
    return { chip: str(h.chip, 24), rev: num(h.rev), cores: num(h.cores), mhz: num(h.mhz), flash: num(h.flash), app: num(h.app), slot: num(h.slot),
      mac: /^[0-9A-F:]{17}$/i.test(h.mac) ? h.mac.toUpperCase() : '', sdk: str(h.sdk, 32), built: str(h.built, 24), reset: num(h.reset), ssid: str(h.ssid, 32) };
  };
  // esp_reset_reason_t → ข้อความ
  const RESET = ['ไม่ทราบ', 'เปิดเครื่อง', 'ขาภายนอก', 'สั่งรีสตาร์ต / อัปเดต', 'โปรแกรมผิดพลาด (panic)', 'watchdog (interrupt)', 'watchdog (task)', 'watchdog อื่น', 'ตื่นจาก deep sleep', 'ไฟตก (brownout)', 'SDIO'];
  const VARIANT = { cyd: 'ESP32-2432S028R · จอ ILI9341 · USB 1 พอร์ต', cyd2usb: 'ESP32-2432S028 · จอ ST7789 · USB 2 พอร์ต (micro + USB-C)' };
  const mb = b => b >= 1048576 ? (b / 1048576).toFixed(b % 1048576 ? 1 : 0) + ' MB' : Math.round(b / 1024) + ' KB';

  WM.createHwLink = function (studio) {
    const devices = () => { const d = store.get('hwDevices', []); return Array.isArray(d) ? d.slice(0, 16) : []; };
    const saveDevices = list => { store.set('hwDevices', list); };
    const randHex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, '0')).join('');
    const safeId = s => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);

    const hw = {
      ws: null, status: 'off', error: '', port: 0, ip: '', retry: null,
      conns: new Map(),   // conn → { conn, ip, id, name, fw, ok, code, sent: Map(key→hash), last }
      msg: '', msgSeq: 0, lastSt: '', timer: null, render: null,
      // นาฬิกาพิธีกร: name ช่วงปัจจุบัน · next ช่วงถัดไป · dur วินาที · left วินาทีที่เหลือตอนหยุด · endAt เวลาสิ้นสุดตอนเดิน
      clock: { name: '', next: '', dur: 0, left: 0, endAt: 0 },
      fwBase: FW_BASE, fwLatest: {}, fwLog: null, seen: {}, detail: new Set(),  // var → { version, at }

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
        ws.binaryType = 'arraybuffer';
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
        if (m.type === 'hw-ready') { this.status = 'ready'; this.port = m.port | 0; this.ip = String(m.ip || ''); this.error = ''; this.bin = m.bin === true;
          this.ips = (Array.isArray(m.ips) ? m.ips : []).filter(x => typeof x === 'string' && /^[0-9.]{7,15}$/.test(x)).slice(0, 6); this.tick(); this.changed(); return; }
        if (m.type === 'hw-open') { this.conns.set(m.conn, { conn: m.conn, ip: String(m.ip || ''), via: /^[0-9.]{7,15}$/.test(m.via) ? m.via : '', sent: new Map(), last: '' }); return; }
        if (m.type === 'hw-close') { const c = this.conns.get(m.conn); this.conns.delete(m.conn); if (c && c.ok) this.changed(); else if (c && c.code) this.changed(); return; }
        if (m.type !== 'hw' || !m.msg) return;
        const c = this.conns.get(m.conn);
        if (!c) return;
        this.onDevice(c, m.msg);
      },
      onDevice(c, msg) {
        if (msg.t === 'hello') {
          c.id = safeId(msg.id); c.name = String(msg.name || c.id).slice(0, 32); c.fw = String(msg.fw || '').slice(0, 16);
          c.variant = /^[a-z0-9]{2,16}$/.test(msg.var) ? msg.var : 'cyd';
          this.checkFw(c.variant);
          c.hw = hwInfo(msg.hw);
          c.bin = msg.bin === 1;  // เฟิร์มแวร์ 1.3.8+ รับภาพ JPEG ดิบได้ (ไม่ต้อง base64)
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
        if (msg.t === 'ack') { if (msg.d > 0) c.dms = Math.min(1000, Math.max(5, msg.d | 0)); c.busy = false; this.frame(c); return; }
        if (msg.t === 'info') {
          c.info = { rssi: Math.max(-120, Math.min(0, msg.rssi | 0)), ip: /^[0-9.]{7,15}$/.test(msg.ip) ? msg.ip : '', up: Math.max(0, msg.up | 0), heap: Math.max(0, msg.heap | 0), bat: Number.isInteger(msg.bat) && msg.bat >= 0 && msg.bat <= 100 ? msg.bat : null, bv: Math.max(0, Math.min(5000, msg.bv | 0)), at: Date.now() };
          // แบตอ่อน: เตือนครั้งเดียวต่อรอบ (≤15%) · ชาร์จกลับขึ้นเกิน 25% แล้วเตือนใหม่ได้
          if (c.info.bat != null && c.info.bat <= 15 && !c.batWarned) { c.batWarned = true; const d = this.dev(c); toast(`🔋 แบตบอร์ด ${d?.name || c.name} เหลือ ${c.info.bat}%`, 'warn', 6000); }
          if (c.info.bat == null || c.info.bat > 25) c.batWarned = false;
          // สัญญาณ Wi-Fi อ่อน (ภาพ Return จะกระตุก): เตือนครั้งเดียว · กลับมาดีกว่า −65 dBm แล้วเตือนใหม่ได้
          if (c.info.rssi <= RSSI_WEAK && c.info.rssi > -120 && !c.rssiWarned && this.dev(c)?.mode === 'return') { c.rssiWarned = true; toast(`📶 สัญญาณ Wi-Fi บอร์ด ${this.dev(c)?.name || c.name} อ่อน (${c.info.rssi} dBm) — ย้ายบอร์ดเข้าใกล้เราเตอร์ หรือเปลี่ยนช่อง Wi-Fi ภาพจะลื่นขึ้น`, 'warn', 8000); }
          if (c.info.rssi > -65) c.rssiWarned = false;
          this.seen[c.id] = { hw: c.hw, fw: c.fw, variant: c.variant, info: c.info, at: Date.now() };
          if (this.render) this.render();
          return;
        }
        if (msg.t === 'view') { c.view = msg.s === 'pvw' ? 'pvw' : 'pgm'; c.sent.delete('rn'); c.sent.delete('rx'); this.push(c, false); return; }
        if (msg.t === 'otn' || msg.t === 'ota') { this.otaStep(c, msg); return; }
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
      // เรียกตากล้อง: บอร์ด Tally / Return ที่ผูกกับกล้องนี้กะพริบ
      call(inputId) {
        let n = 0;
        for (const c of this.conns.values()) { const d = c.ok && this.dev(c); if (d && d.input === inputId && (d.mode === 'tally' || d.mode === 'return')) { this.sendTo(c, { t: 'blink' }); n++; } }
        return n;
      },
      identify(id) { for (const c of this.conns.values()) if (c.ok && c.id === id) this.sendTo(c, { t: 'blink' }); },
      clockLeft(now = Date.now()) { const k = this.clock; return k.endAt ? Math.ceil((k.endAt - now) / 1000) : k.left; },
      setClock(patch) {
        const k = this.clock;
        if (patch.name !== undefined) k.name = String(patch.name).trim().slice(0, 40);
        if (patch.next !== undefined) k.next = String(patch.next).trim().slice(0, 40);
        if (patch.min !== undefined) { const sec = Math.round(Math.max(0, Math.min(600, +patch.min || 0)) * 60); k.dur = sec; k.left = sec; k.endAt = 0; }
        if (patch.run === true && k.dur && !k.endAt) k.endAt = Date.now() + k.left * 1000;
        if (patch.run === false && k.endAt) { k.left = this.clockLeft(); k.endAt = 0; }
        if (patch.reset) { k.left = k.dur; k.endAt = 0; }
        if (patch.add) { if (k.endAt) k.endAt += patch.add * 1000; else k.left += patch.add; }
        this.tick(); this.changed();
      },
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
          case 'call': { const inp = studio.inputs[n]; if (inp) this.call(inp.id); break; }
          case 'callme': {
            // ตากล้องแตะจอ Tally = เรียกผู้กำกับ
            const inp = studio.byId(d.input);
            c.callAt = Date.now();
            toast(`📣 ${d.name}${inp ? ` (${inp.name})` : ''} เรียกผู้กำกับ`, 'warn', 6000);
            this.changed();
            break;
          }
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
          tk: !!studio.remoteCtl?.hostTalking, ms: this.msg ? this.msgSeq : 0,
          ...(this.clock.dur ? { ck: this.clockLeft(now), cd: this.clock.dur, cr: !!this.clock.endAt } : {})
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
        if (d.mode === 'multi') studio.inputs.concat(Array(N).fill(null)).slice(0, N).forEach((i, k) => L.push([`in${k}`, i ? i.name : '', 76, 36, 15]));
        if (d.mode === 'return') {
          const pgm = studio.inputs.find(i => studio.isOnAir(i.id)), pvw = studio.byId(studio.state.previewId);
          const mine = d.input && pgm && pgm.id === d.input;
          L.push(['rn', mine ? 'กล้องคุณกำลังออกอากาศ' : pgm ? `PGM: ${pgm.name}` : 'ยังไม่มีภาพออกอากาศ', 180, 26, 17]);
          L.push(['rx', pvw ? `ถัดไป: ${pvw.name}` : '', 180, 22, 14]);
        }
        if (d.mode === 'clock') {
          L.push(['cs', this.clock.name || 'นาฬิกาพิธีกร', 230, 24, 17]);
          L.push(['cx', this.clock.next ? `ถัดไป: ${this.clock.next}` : '', 300, 48, 24]);
        }
        if (d.mode === 'tally' || d.mode === 'status' || d.mode === 'clock') L.push(['msg', this.msg, 300, 48, 28]);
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
        if (d.mode === 'tally' || d.mode === 'return') { const inp = studio.byId(d.input); st.ts = !inp ? 'off' : studio.isOnAir(inp.id) ? 'pgm' : inp.id === studio.state.previewId ? 'pvw' : 'off'; st.tn = inp ? studio.inputs.indexOf(inp) + 1 : 0; }
        const j = JSON.stringify(st);
        if (!force && j === c.last) return;
        c.last = j;
        this.sendTo(c, { t: 'st', ...st });
      },
      tick() { for (const c of this.conns.values()) if (c.ok) { this.push(c, false); this.frame(c); } },

      // ---- ภาพ Return ----
      frame(c) {
        const d = this.dev(c), now = performance.now();
        if (!d || d.mode !== 'return' || c.ota) return;
        if (c.busy && now - c.busyAt < RET_WAIT_MS) return;
        const pr = retPreset(d), gap = 1000 / retFps(d, c), half = retHalf(d, c);
        // บอร์ดไม่ตอบทันเวลา (ภาพใหญ่เกิน / Wi-Fi อ่อน) → ลดคุณภาพลงทีละขั้น · ตอบปกติแล้วค่อยเพิ่มกลับ
        if (c.busy) c.q = Math.max(0.25, (c.q || pr.q) - 0.1);
        else if (!c.q || c.q > pr.q) c.q = pr.q;
        else if (c.q < pr.q) c.q = Math.min(pr.q, c.q + 0.01);
        c.fn = (c.fn || 0);
        const small = (c.fn + 1) % RET_SMALL_EVERY === 0;
        // จังหวะคงที่: ภาพหลักห่างกันเท่ากัน (ไม่วูบเร็วสลับช้า) · ถึงเวลาเมื่อไรค่อยส่ง
        const wait = small ? 0 : gap - (now - (c.frameAt || 0));
        if (wait > 1) {
          if (!c.retT) c.retT = setTimeout(() => { c.retT = null; if (this.conns.get(c.conn) === c) this.frame(c); }, wait);
          return;
        }
        c.fn++;
        const pgm = studio.pgmCanvas, pvw = studio.pvwCanvas;
        const src = small ? (c.view === 'pvw' ? pgm : pvw) : (c.view === 'pvw' ? pvw : pgm);
        c.busy = true; c.busyAt = now;
        // ภาพเล็กไม่นับเวลา · ภาพหลักนับจากจังหวะเดิม (ไม่สะสมความคลาดเคลื่อน)
        if (!small) c.frameAt = now - (c.frameAt || 0) < gap * 2 ? c.frameAt + gap : now;
        const gen = c.busyGen = (c.busyGen || 0) + 1;
        const bin = !!(this.bin && c.bin);
        // บีบอัดแยกงาน (Worker) ไม่ให้หน้าสลับภาพสะดุด · ถ้าเครื่องไม่รองรับ ใช้วิธีเดิม
        jpegAsync(src, small ? 80 : half ? 160 : 320, small ? 45 : half ? 90 : 180, small ? 0.7 : c.q, bin).then(out => {
          if (c.busyGen !== gen || this.conns.get(c.conn) !== c) return;
          if (!out || !out.length) { c.busy = false; return; }
          if (bin) {
            // ไบนารี: [conn 4 ไบต์][ภาพเล็ก?][JPEG] → Gateway ส่งไบต์ดิบให้บอร์ด (เล็กกว่า base64 ~25%)
            const pkt = new Uint8Array(5 + out.length);
            new DataView(pkt.buffer).setUint32(0, c.conn >>> 0);
            pkt[4] = small ? 1 : 0; pkt.set(out, 5);
            if (this.ws && this.ws.readyState === 1) this.ws.send(pkt.buffer);
          } else this.sendTo(c, { t: 'jpg', s: small ? 'sm' : 'big', d: out });
        });
      },

      // ---- อัปเดตเฟิร์มแวร์ผ่าน Wi-Fi ----
      async checkFw(variant, force) {
        const have = this.fwLatest[variant];
        if (have && !force && Date.now() - have.at < 600000) return have.version;
        this.fwLatest[variant] = { version: have?.version || '', at: Date.now() };
        try {
          const r = await fetch(`${this.fwBase}${variant}/manifest.json`, { cache: 'no-store' });
          const m = r.ok ? await r.json() : null;
          if (m && /^[0-9.]{1,16}$/.test(m.version)) { this.fwLatest[variant].version = m.version; this.changed(); }
          if (!this.fwLog || force) {
            const r2 = await fetch(`${this.fwBase}changelog.json`, { cache: 'no-store' });
            const j = r2.ok ? await r2.json() : null;
            if (j && Array.isArray(j.versions)) {
              this.fwLog = j.versions.slice(0, 20).filter(x => x && /^[0-9.]{1,16}$/.test(x.v)).map(x => ({ v: x.v, date: String(x.date || '').slice(0, 10), items: (Array.isArray(x.items) ? x.items : []).slice(0, 12).map(t => String(t).slice(0, 200)) }));
              if (this.render) this.render();
            }
          }
        } catch (e) { /* ออฟไลน์ — ไม่ขึ้นปุ่มอัปเดต */ }
        return this.fwLatest[variant].version;
      },
      fwUpdatable(c) { const v = this.fwLatest[c.variant]?.version; return !!(c.ok && c.fw && v && verNum(v) > verNum(c.fw)); },
      async otaStart(id) {
        const c = [...this.conns.values()].find(x => x.ok && x.id === id);
        if (!c || c.ota) return;
        c.ota = { state: 'download', pct: 0 }; this.changed();
        try {
          const r = await fetch(`${this.fwBase}${c.variant}/app.bin`, { cache: 'no-store' });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const buf = new Uint8Array(await r.arrayBuffer());
          // ไฟล์โปรแกรม ESP32 ขึ้นต้นด้วย 0xE9 — กันส่งไฟล์ผิด (หน้า 404 ฯลฯ) ลงบอร์ด
          if (buf.length < 100000 || buf.length > 1900000 || buf[0] !== 0xE9) throw new Error('ไฟล์เฟิร์มแวร์ไม่ถูกต้อง');
          c.ota = { state: 'send', pct: 0, buf, at: Date.now() };
          this.sendTo(c, { t: 'ota', size: buf.length });
        } catch (e) {
          c.ota = null; toast(`ดาวน์โหลดเฟิร์มแวร์ไม่สำเร็จ: ${e.message}`, 'error');
        }
        this.changed();
      },
      otaStep(c, msg) {
        const o = c.ota;
        if (!o || !o.buf) return;
        if (msg.t === 'otn') {
          const off = Math.max(0, msg.o | 0);
          if (off >= o.buf.length) return;
          const part = o.buf.subarray(off, off + OTA_CHUNK);
          let bin = ''; for (const b of part) bin += String.fromCharCode(b);
          this.sendTo(c, { t: 'otc', o: off, d: btoa(bin) });
          const pct = Math.floor((off + part.length) * 100 / o.buf.length);
          if (pct !== o.pct) { o.pct = pct; this.changed(); }
          return;
        }
        c.ota = null;
        if (msg.ok) toast(`อัปเดตเฟิร์มแวร์ “${c.name}” แล้ว — บอร์ดกำลังเริ่มใหม่`, 'success');
        else toast(`อัปเดตเฟิร์มแวร์ “${c.name}” ไม่สำเร็จ: ${String(msg.e || '').slice(0, 80)}`, 'error');
        this.changed();
      },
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

    // ---- ภาพจาก canvas → JPEG base64 (ย่อพอดีกรอบ ขอบดำ) ----
    // ตัวบีบอัด JPEG แยกงาน: ย่อภาพด้วย createImageBitmap แล้ว Worker วาดลง OffscreenCanvas + แปลงเป็น JPEG
    let jw = null, jwOff = false, jwSeq = 0;
    const jwWait = new Map();
    const JW_SRC = `let cv=null,g=null;
self.onmessage=async e=>{const m=e.data;try{
if(!cv||cv.width!==m.w||cv.height!==m.h){cv=new OffscreenCanvas(m.w,m.h);g=cv.getContext('2d');}
g.fillStyle='#000';g.fillRect(0,0,m.w,m.h);g.drawImage(m.bmp,m.x,m.y);m.bmp.close();
const b=new Uint8Array(await (await cv.convertToBlob({type:'image/jpeg',quality:m.q})).arrayBuffer());
if(m.bin){self.postMessage({id:m.id,d:b},[b.buffer]);return;}
let s='';for(let i=0;i<b.length;i+=32768)s+=String.fromCharCode.apply(null,b.subarray(i,i+32768));
self.postMessage({id:m.id,d:btoa(s)});}catch(err){self.postMessage({id:m.id,d:''});}};`;
    function jpegWorker() {
      if (jw || jwOff) return jw;
      try {
        if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap !== 'function') throw new Error('no offscreen');
        const url = URL.createObjectURL(new Blob([JW_SRC], { type: 'text/javascript' }));
        jw = new Worker(url);
        URL.revokeObjectURL(url);
        jw.onmessage = e => { const r = jwWait.get(e.data.id); if (r) { jwWait.delete(e.data.id); r(e.data.d); } };
        jw.onerror = () => { jwOff = true; jw = null; for (const r of jwWait.values()) r(''); jwWait.clear(); };
      } catch (e) { jwOff = true; jw = null; }
      return jw;
    }
    const b64bytes = s => { const t = atob(s), u = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) u[i] = t.charCodeAt(i); return u; };
    // bin = คืนไบต์ JPEG (Uint8Array) แทนข้อความ base64
    async function jpegAsync(src, w, h, q, bin) {
      if (!src || !src.width || !src.height) return '';
      const sync = () => { const d = jpeg(src, w, h, q); return bin && d ? b64bytes(d) : d; };
      const wk = jpegWorker();
      if (!wk) return sync();
      const s = Math.min(w / src.width, h / src.height), dw = Math.max(1, Math.round(src.width * s)), dh = Math.max(1, Math.round(src.height * s));
      let bmp;
      try { bmp = await createImageBitmap(src, { resizeWidth: dw, resizeHeight: dh, resizeQuality: 'medium' }); } catch (e) { return sync(); }
      const id = ++jwSeq;
      return new Promise(res => {
        jwWait.set(id, res);
        setTimeout(() => { if (jwWait.delete(id)) res(''); }, 2000);
        wk.postMessage({ id, bmp, w, h, x: (w - dw) >> 1, y: (h - dh) >> 1, q, bin: !!bin }, [bmp]);
      });
    }
    let jc = null;
    function jpeg(src, w, h, q) {
      if (!src || !src.width || !src.height) return '';
      if (!jc) jc = document.createElement('canvas');
      jc.width = w; jc.height = h;
      const g = jc.getContext('2d');
      g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
      const s = Math.min(w / src.width, h / src.height), dw = Math.round(src.width * s), dh = Math.round(src.height * s);
      try { g.drawImage(src, (w - dw) >> 1, (h - dh) >> 1, dw, dh); } catch (e) { return ''; }
      const url = jc.toDataURL('image/jpeg', q);
      return url.slice(url.indexOf(',') + 1);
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
        <div class="hw-table"></div>
        <div class="hw-list"></div>
        <div class="hw-clock"><h4 class="hw-h">นาฬิกาพิธีกร</h4>
          <div class="hw-row"><input class="input hw-ck-name" maxlength="40" placeholder="ช่วงนี้ เช่น สัมภาษณ์แขก" aria-label="ชื่อช่วง"><input class="input hw-ck-min" type="number" min="0" max="600" step="0.5" placeholder="นาที" aria-label="ความยาว (นาที)" style="width:80px"><input class="input hw-ck-next" maxlength="40" placeholder="ช่วงถัดไป" aria-label="ช่วงถัดไป"><button type="button" class="btn btn-sm hw-ck-set">ตั้ง</button></div>
          <div class="hw-row"><span class="mono hw-ck-left">--:--</span><button type="button" class="btn btn-sm hw-ck-run">เริ่ม</button><button type="button" class="btn btn-sm" data-ck="reset">เริ่มใหม่</button><button type="button" class="btn btn-sm" data-ck="-60">−1 นาที</button><button type="button" class="btn btn-sm" data-ck="60">+1 นาที</button></div>
        </div>
        <div class="hw-msg"><label class="field"><span>ข้อความขึ้นจอ (โหมด Tally, จอสถานะ และนาฬิกาพิธีกร)</span><div class="hw-row"><input class="input" maxlength="80" placeholder="เช่น อีก 1 นาที · เข้าโฆษณา"><button type="button" class="btn btn-sm hw-send">ส่ง</button><button type="button" class="btn btn-sm hw-clear">ล้าง</button></div></label></div>
        <p class="note">ยังไม่มีบอร์ด? ติดตั้งโปรแกรมลงบอร์ด ESP32-2432S028 ผ่านเบราว์เซอร์ Chrome / Edge ได้ที่ <a href="${esc(studio.flashUrl())}" target="_blank" rel="noopener">หน้าติดตั้งโปรแกรมลงบอร์ด</a> · ครั้งแรกจอบอร์ดขึ้น QR โค้ด ให้สแกนด้วยมือถือเพื่อต่อ Wi-Fi ของบอร์ด แล้วสแกนอีกอันเพื่อเลือก Wi-Fi ของคุณ (ต้องอยู่วงเดียวกับเครื่องนี้)</p>
      </div>`;
      studio.dialog({
        title: 'อุปกรณ์จอสัมผัส (ESP32)', wide: true, body, actions: [{ label: 'ปิด', primary: true }],
        onOpen(modal) {
          const paint = () => {
            if (!modal.isConnected) { hw.render = null; return; }
            const st = $('.hw-st', modal);
            st.innerHTML = !hw.available() ? '<span class="hw-dot bad"></span>ใช้ได้ในแอปเดสก์ท็อป (Windows / macOS / Linux) — เบราว์เซอร์เปิดพอร์ตรับอุปกรณ์ในวง LAN เองไม่ได้'
              : hw.status === 'ready' ? `<span class="hw-dot ok"></span>พร้อมรับอุปกรณ์ · เครื่องนี้ ${((hw.ips && hw.ips.length ? hw.ips : [hw.ip]).map(x => `<b class="mono">${esc(x)}:${hw.port}</b>`)).join(' / ')} <span class="note">(บอร์ดหาเครื่องนี้เอง — ถ้าหาไม่เจอ เช่น Wi-Fi องค์กรที่กันอุปกรณ์คุยกัน ให้ใส่ที่อยู่วงเดียวกับบอร์ดในหน้าตั้งค่าของบอร์ด${hw.ips && hw.ips.length > 1 ? ' · เครื่องนี้ต่อหลายวง (สาย LAN + Wi-Fi)' : ''})</span>`
                : hw.status === 'error' ? `<span class="hw-dot bad"></span>${esc(hw.error)}` : '<span class="hw-dot"></span>กำลังเปิดช่องรับอุปกรณ์…';
            // ตารางสถานะบอร์ดที่ออนไลน์: สัญญาณ Wi-Fi · IP · เฟิร์มแวร์ · เวลาทำงาน
            const live = [...hw.conns.values()].filter(c => c.ok);
            const bars = r => r >= -55 ? 4 : r >= -65 ? 3 : r >= -75 ? 2 : r > -120 ? 1 : 0;
            const viaTip = v => `บอร์ดต่อเข้าเครื่องนี้ทาง ${v}`;
            const upTxt = u => u >= 3600 ? `${Math.floor(u / 3600)} ชม. ${Math.floor(u / 60) % 60} น.` : `${Math.floor(u / 60)} น.`;
            $('.hw-table', modal).innerHTML = live.length ? `<h4 class="hw-h">สถานะบอร์ด</h4><table class="hw-tbl"><thead><tr><th>บอร์ด</th><th>โหมด</th><th>สัญญาณ Wi-Fi</th><th>IP</th><th>แบต</th><th>เฟิร์มแวร์</th><th>ทำงานมา</th></tr></thead><tbody>${live.map(c => {
              const d = hw.dev(c), i = c.info, b = i ? bars(i.rssi) : 0, calling = c.callAt && Date.now() - c.callAt < 15000;
              return `<tr${calling ? ' class="is-call"' : ''}><td>${esc(d?.name || c.name)}${calling ? ' <b class="hw-call">เรียก!</b>' : ''}</td><td>${esc(MODES[d?.mode] || '')}</td>`
                + `<td>${i ? `<span class="hw-bars b${b}" aria-hidden="true"><i></i><i></i><i></i><i></i></span> <span class="mono">${i.rssi} dBm</span>${i.rssi <= RSSI_WEAK ? ' <span class="note hw-low" title="ย้ายบอร์ดเข้าใกล้เราเตอร์ หรือเปลี่ยนช่อง Wi-Fi">อ่อน — ภาพ Return อาจกระตุก</span>' : ''}` : '<span class="note">—</span>'}</td>`
                + `<td class="mono"${c.via ? ' title="' + esc(viaTip(c.via)) + '"' : ''}>${esc(i?.ip || c.ip)}</td><td>${i && i.bat != null ? `<span class="mono${i.bat <= 15 ? ' hw-low' : ''}" title="${(i.bv / 1000).toFixed(2)} V">${i.bat}%</span>` : '<span class="note" title="ไม่ได้ต่อแบต หรือยังไม่เปิด BATTERY ในหน้าตั้งค่าบอร์ด">—</span>'}</td><td class="mono">${esc(c.fw ? 'v' + c.fw : '—')}${hw.fwUpdatable(c) ? ' <span class="note">มีรุ่นใหม่</span>' : ''}</td><td>${i ? upTxt(i.up) : '—'}</td></tr>`;
            }).join('')}</tbody></table>` : '';
            const pend = [...hw.conns.values()].filter(c => !c.ok && c.code);
            const list = devices();
            const fwCell = d => {
              const c = [...hw.conns.values()].find(x => x.ok && x.id === d.id);
              if (!c || !c.fw) return '';
              if (c.ota) return `<span class="note hw-fw">${c.ota.state === 'download' ? 'กำลังดาวน์โหลดเฟิร์มแวร์…' : `กำลังอัปเดต ${c.ota.pct}%`}</span>`;
              return hw.fwUpdatable(c) ? `<button type="button" class="btn btn-sm" data-ota title="อัปเดตผ่าน Wi-Fi ไม่ต้องเสียบสาย">อัปเดตเป็น v${esc(hw.fwLatest[c.variant].version)}</button>` : `<span class="note hw-fw mono">v${esc(c.fw)}</span>`;
            };
            // หน้ารายละเอียดอุปกรณ์ + เฟิร์มแวร์ (ออฟไลน์ = ข้อมูลล่าสุดที่เห็น)
            const detail = d => {
              const c = [...hw.conns.values()].find(x => x.ok && x.id === d.id), last = hw.seen[d.id];
              const h = c?.hw || last?.hw, i = c?.info || last?.info, fw = c?.fw || last?.fw || '', variant = c?.variant || last?.variant || '';
              const latest = hw.fwLatest[variant]?.version || '', newer = fw && latest && verNum(latest) > verNum(fw);
              const row = (k, v) => v === '' || v == null ? '' : `<dt>${k}</dt><dd>${v}</dd>`;
              const input = studio.inputs.find(x => x.id === d.input);
              const dev = [
                row('สถานะ', c ? '<span class="hw-dot ok"></span> ออนไลน์' : `<span class="hw-dot"></span> ออฟไลน์${last ? ` · เห็นล่าสุด ${new Date(last.at).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })}` : ''}`),
                row('ID', `<span class="mono">${esc(d.id)}</span>`),
                row('รุ่นบอร์ด', esc(VARIANT[variant] || variant || '—')),
                row('ชิป', h?.chip ? esc(`${h.chip} rev ${h.rev} · ${h.cores} คอร์ · ${h.mhz} MHz`) : ''),
                row('หน่วยความจำแฟลช', h?.flash ? mb(h.flash) : ''),
                row('MAC', h?.mac ? `<span class="mono">${esc(h.mac)}</span>` : ''),
                row('IP', i?.ip || c?.ip ? `<span class="mono">${esc(i?.ip || c.ip)}</span>` : ''),
                row('Wi-Fi', i ? `${h?.ssid ? esc(h.ssid) + ' · ' : ''}<span class="mono">${i.rssi} dBm</span>` : ''),
                row('หน่วยความจำว่าง', i?.heap ? mb(i.heap) : ''),
                row('ทำงานมา', i ? upTxt(i.up) : ''),
                row('รีสตาร์ตล่าสุดเพราะ', h ? esc(RESET[h.reset] || 'ไม่ทราบ') : ''),
                row('แบต', i && i.bat != null ? `${i.bat}% · ${(i.bv / 1000).toFixed(2)} V` : 'ไม่ได้ต่อ / ปิดอยู่'),
                row('โหมด', esc(MODES[d.mode] || d.mode)),
                row('แหล่งภาพ', d.mode === 'tally' || d.mode === 'return' ? (input ? esc(input.name) : 'ยังไม่เลือก') : ''),
              ].join('');
              const fwRows = [
                row('ติดตั้งอยู่', fw ? `<span class="mono">v${esc(fw)}</span>` : '—'),
                row('สร้างเมื่อ', h?.built ? `<span class="mono">${esc(h.built)}</span>` : ''),
                row('ESP-IDF', h?.sdk ? `<span class="mono">${esc(h.sdk)}</span>` : ''),
                row('ขนาดโปรแกรม', h?.app ? `${mb(h.app)} จากที่ว่าง ${mb(h.app + h.slot)}` : ''),
                row('รุ่นล่าสุดบนเว็บ', latest ? `<span class="mono">v${esc(latest)}</span> ${newer ? '<span class="note">มีรุ่นใหม่</span>' : fw ? '<span class="note">ล่าสุดแล้ว</span>' : ''}` : '<span class="note">ตรวจไม่ได้ (ออฟไลน์?)</span>'),
              ].join('');
              const log = (hw.fwLog || []).slice(0, 6).map(x => `<li class="${fw && verNum(x.v) > verNum(fw) ? 'is-new' : ''}${x.v === fw ? ' is-cur' : ''}"><b class="mono">v${esc(x.v)}</b>${x.v === fw ? ' <span class="note">ติดตั้งอยู่</span>' : fw && verNum(x.v) > verNum(fw) ? ' <span class="note">ใหม่</span>' : ''} <small>${esc(x.date)}</small><ul>${x.items.map(t => `<li>${esc(t)}</li>`).join('')}</ul></li>`).join('');
              const act = c && hw.fwUpdatable(c) && !c.ota ? `<button type="button" class="btn btn-sm btn-primary" data-ota-id="${esc(d.id)}">อัปเดตเป็น v${esc(latest)} ผ่าน Wi-Fi</button>`
                : c?.ota ? `<span class="note">${c.ota.state === 'download' ? 'กำลังดาวน์โหลดเฟิร์มแวร์…' : `กำลังอัปเดต ${c.ota.pct}%`}</span>` : '';
              return `<div class="hw-detail" data-for="${esc(d.id)}"><section><h5>อุปกรณ์</h5><dl>${dev}</dl></section>
                <section><h5>เฟิร์มแวร์</h5><dl>${fwRows}</dl>${act}${log ? `<h5>มีอะไรใหม่</h5><ol class="hw-log">${log}</ol>` : ''}</section></div>`;
            };
            const inOpts = d => `<option value="">— เลือกแหล่งภาพ —</option>${studio.inputs.map((i, k) => `<option value="${esc(i.id)}" ${i.id === d.input ? 'selected' : ''}>${k + 1}. ${esc(i.name)}</option>`).join('')}`;
            $('.hw-list', modal).innerHTML = (pend.length ? `<h4 class="hw-h">รอจับคู่</h4>${pend.map(c => `<div class="hw-item is-pend" data-conn="${c.conn}"><span class="hw-code mono" title="รหัสต้องตรงกับบนจอบอร์ด">${c.code}</span><div><b>${esc(c.name)}</b><small>${esc(c.ip)} · ตรวจว่ารหัสตรงกับบนจอบอร์ด</small></div><button type="button" class="btn btn-sm btn-primary" data-pair>จับคู่</button><button type="button" class="btn btn-sm" data-reject>ปฏิเสธ</button></div>`).join('')}` : '')
              + `<h4 class="hw-h">อุปกรณ์ที่จับคู่แล้ว</h4>`
              + (list.length ? list.map(d => `<div class="hw-item" data-id="${esc(d.id)}">
                  <span class="hw-dot ${hw.online(d.id) ? 'ok' : ''}" title="${hw.online(d.id) ? 'ออนไลน์' : 'ออฟไลน์'}"></span>
                  <input class="input hw-name" maxlength="24" value="${esc(d.name)}" aria-label="ชื่ออุปกรณ์">
                  <select class="select hw-mode" aria-label="โหมด">${Object.entries(MODES).map(([k, n]) => `<option value="${k}" ${k === d.mode ? 'selected' : ''}>${n}</option>`).join('')}</select>
                  ${d.mode === 'return' ? `<select class="select hw-retq" aria-label="คุณภาพภาพ Return" title="ลื่นพิเศษ = ภาพเล็กขยายเต็มจอ ลื่นที่สุด (บอร์ด 1.3.11+) · ลื่น = ภาพต่อเนื่อง · คม = ภาพชัดแต่น้อยภาพ">${Object.entries(RET_PRESETS).map(([k, x]) => `<option value="${k}" ${retPreset(d) === x ? 'selected' : ''}>${x.label}</option>`).join('')}</select>
                  <select class="select hw-retfps" aria-label="เฟรมเรตภาพ Return" title="${'อัตโนมัติ = ส่งเท่าที่บอร์ดวาดทัน (ภาพไหลสม่ำเสมอ) · เลือกเลขเอง = ส่งตามนั้น — ดูตัวเลข fps มุมจอบอร์ด'}"><option value="0" ${RET_FPS.includes(+d.retfps) ? '' : 'selected'}>${'fps อัตโนมัติ'}</option>${RET_FPS.map(f => `<option value="${f}" ${+d.retfps === f ? 'selected' : ''}>${f} fps</option>`).join('')}</select>` : ''}
                  ${d.mode === 'tally' || d.mode === 'return' ? `<select class="select hw-input" aria-label="กล้องของบอร์ดนี้">${inOpts(d)}</select>` : '<span class="note hw-desc">' + ({ control: 'กล้อง 1–8 · CUT · AUTO · FTB · Overlay · Macro · REC', status: 'ON AIR · เวลา · ความดัง LUFS · ข้อความ', audio: 'ปิดเสียง 8 ช่อง · Mute group · เสียงเอฟเฟกต์ · ทอล์กแบ็ก', clock: 'นับถอยหลังช่วงรายการ · ตั้งเวลาด้านล่าง', multi: 'สถานะ 8 กล้อง · แตะเพื่อเรียกตากล้อง' }[d.mode] || '') + '</span>'}
                  ${fwCell(d)}
                  <button type="button" class="btn btn-sm" data-info aria-expanded="${hw.detail.has(d.id)}" title="ข้อมูลอุปกรณ์และเฟิร์มแวร์">รายละเอียด</button>
                  <button type="button" class="btn btn-sm" data-blink title="ให้จอบอร์ดกะพริบ เพื่อดูว่าเป็นตัวไหน">ระบุตัว</button>
                  <button type="button" class="btn btn-sm btn-ghost" data-del aria-label="ลบ ${esc(d.name)}">ลบ</button></div>${hw.detail.has(d.id) ? detail(d) : ''}`).join('')
                : '<p class="note">ยังไม่มีอุปกรณ์ — เปิดบอร์ดที่ติดตั้งโปรแกรมแล้ว บอร์ดจะขึ้นมาในหัวข้อ “รอจับคู่” เอง</p>');
          };
          const ck = () => {
            const k = hw.clock, left = hw.clockLeft(), el = $('.hw-ck-left', modal);
            if (!el) return;
            el.textContent = k.dur ? `${left < 0 ? '-' : ''}${String(Math.floor(Math.abs(left) / 60)).padStart(2, '0')}:${String(Math.abs(left) % 60).padStart(2, '0')}` : '--:--';
            $('.hw-ck-run', modal).textContent = k.endAt ? 'หยุด' : 'เริ่ม';
          };
          const ckTimer = setInterval(() => { if (!modal.isConnected) clearInterval(ckTimer); else ck(); }, 250);
          const k0 = hw.clock;
          $('.hw-ck-name', modal).value = k0.name; $('.hw-ck-next', modal).value = k0.next; if (k0.dur) $('.hw-ck-min', modal).value = k0.dur / 60;
          $('.hw-ck-set', modal).addEventListener('click', () => { hw.setClock({ name: $('.hw-ck-name', modal).value, next: $('.hw-ck-next', modal).value, min: $('.hw-ck-min', modal).value }); ck(); });
          $('.hw-ck-run', modal).addEventListener('click', () => { hw.setClock({ run: !hw.clock.endAt }); ck(); });
          modal.querySelectorAll('[data-ck]').forEach(b => b.addEventListener('click', () => { const v = b.dataset.ck; hw.setClock(v === 'reset' ? { reset: true } : { add: +v }); ck(); }));
          hw.render = () => { paint(); ck(); }; paint(); ck();
          const box = $('.hw-list', modal);
          box.addEventListener('click', e => {
            const up = e.target.closest('[data-ota-id]');
            if (up) { hw.otaStart(up.dataset.otaId); return; }
            const it = e.target.closest('.hw-item');
            if (!it) return;
            if (e.target.closest('[data-pair]')) hw.pair(+it.dataset.conn);
            else if (e.target.closest('[data-reject]')) hw.reject(+it.dataset.conn);
            else if (e.target.closest('[data-blink]')) hw.identify(it.dataset.id);
            else if (e.target.closest('[data-del]')) hw.remove(it.dataset.id);
            else if (e.target.closest('[data-ota]')) hw.otaStart(it.dataset.id);
            else if (e.target.closest('[data-info]')) { const id = it.dataset.id; if (hw.detail.has(id)) hw.detail.delete(id); else { hw.detail.add(id); const c = [...hw.conns.values()].find(x => x.ok && x.id === id); if (c) hw.checkFw(c.variant, true); } paint(); }
          });
          box.addEventListener('change', e => {
            const it = e.target.closest('.hw-item[data-id]');
            if (!it) return;
            if (e.target.matches('.hw-mode')) hw.update(it.dataset.id, { mode: e.target.value });
            else if (e.target.matches('.hw-input')) hw.update(it.dataset.id, { input: e.target.value });
            else if (e.target.matches('.hw-retfps')) hw.update(it.dataset.id, { retfps: RET_FPS.includes(+e.target.value) ? +e.target.value : 0 });
            else if (e.target.matches('.hw-retq')) hw.update(it.dataset.id, { retq: RET_PRESETS[e.target.value] ? e.target.value : 'balanced' });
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
