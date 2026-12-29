/* Auto reframe — โหมดแนวตั้ง 9:16: เลื่อนกรอบครอปตามคนในภาพให้อัตโนมัติ (inp.vx)
 ไม่ใช้โมเดลจากเน็ต: ย่อภาพเหลือ 96×54 แล้วให้คะแนนแต่ละคอลัมน์จาก
   - โทนผิว (YCbCr) — หน้า/มือคน · ครึ่งบนของภาพได้น้ำหนักมากกว่า (ศีรษะ)
   - การเคลื่อนไหว (ต่างจากเฟรมก่อน) — คนที่กำลังพูด/ขยับ
   - ใบหน้าจาก FaceDetector ของเบราว์เซอร์ (ถ้ามี) — น้ำหนักมากที่สุด
 หาช่วงกว้างเท่ากรอบครอปที่คะแนนรวมสูงสุด แล้วเลื่อนกล้องแบบคนคุมกล้อง:
   ไม่ขยับถ้าคนยังอยู่ในกรอบ (dead zone) · เร่ง-ผ่อนนุ่ม ๆ · ไม่มีคนในภาพ = ค้างไว้
   ภาพเปลี่ยนทั้งเฟรม (ตัดช็อต) หรือช่องไม่ได้ออกอากาศ = กระโดดไปตำแหน่งใหม่ทันที */
(function (WM) {
  'use strict';
  const GW = 96, GH = 54;
  // ความเร็วกล้อง: เวลาเข้าใกล้เป้า (วินาที) · ระยะที่ยอมให้คนขยับโดยกล้องไม่ตาม
  const SPEEDS = { slow: { tau: 1.4, dead: 0.11 }, normal: { tau: 0.75, dead: 0.08 }, fast: { tau: 0.35, dead: 0.05 } };

  // studio: inputs() · active() (โหมดแนวตั้งเปิดอยู่) · frame(inp) → {src,w,h} หรือ null
  //         frac(inp) สัดส่วนความกว้างกรอบครอป (0–1) · onAir(inp) · changed() เรียกเมื่อ vx เปลี่ยน
  WM.createReframe = function (studio) {
    const cv = document.createElement('canvas'); cv.width = GW; cv.height = GH;
    const g = cv.getContext('2d', { willReadFrequently: true });
    const st = new Map();   // inp.id → { prev: Uint8Array, target, vel, seen, faces, faceAt }
    const rf = { speed: 'normal', fd: null, busy: false };
    try { if ('FaceDetector' in window) rf.fd = new window.FaceDetector({ fastMode: true, maxDetectedFaces: 4 }); } catch (e) { rf.fd = null; }

    const stateOf = inp => { let s = st.get(inp.id); if (!s) { s = { prev: null, target: inp.vx ?? 0.5, vel: 0, seen: 0, faces: [], faceAt: 0, snap: true }; st.set(inp.id, s); } return s; };

    // คะแนนแต่ละคอลัมน์ของภาพย่อ
    function analyse(inp, s, fr) {
      g.drawImage(fr.src, 0, 0, GW, GH);
      let px;
      try { px = g.getImageData(0, 0, GW, GH).data; } catch (e) { return null; }   // ภาพข้ามโดเมน
      const col = new Float32Array(GW), luma = new Uint8Array(GW * GH);
      let moved = 0, total = 0;
      for (let y = 0; y < GH; y++) {
        const wy = y < GH * 0.7 ? 1.25 : 0.55;       // ครึ่งบน = ศีรษะ/ลำตัว
        for (let x = 0; x < GW; x++) {
          const i = (y * GW + x) * 4, r = px[i], gg = px[i + 1], b = px[i + 2];
          const Y = 0.299 * r + 0.587 * gg + 0.114 * b, cb = 128 - 0.1687 * r - 0.3313 * gg + 0.5 * b, cr = 128 + 0.5 * r - 0.4187 * gg - 0.0813 * b;
          luma[y * GW + x] = Y;
          let v = 0;
          if (Y > 45 && Y < 245 && cr > 136 && cr < 175 && cb > 77 && cb < 127) v += 1;
          if (s.prev) { const d = Math.abs(Y - s.prev[y * GW + x]); if (d > 20) { v += 1.4; moved++; } }
          col[x] += v * wy; total += v * wy;
        }
      }
      const cut = !!s.prev && moved > GW * GH * 0.55;   // เปลี่ยนทั้งภาพ = ตัดช็อต/เปลี่ยนคลิป
      s.prev = luma;
      // ใบหน้า (ถ้าเบราว์เซอร์รองรับ) — ใช้ผลล่าสุดไม่เกิน 1 วินาที
      if (s.faces.length && performance.now() - s.faceAt < 1000) {
        for (const f of s.faces) {
          const x0 = Math.max(0, Math.floor(f.x * GW)), x1 = Math.min(GW, Math.ceil((f.x + f.w) * GW)), wgt = 40 * Math.max(0.3, f.w * 4);
          for (let x = x0; x < x1; x++) { col[x] += wgt; total += wgt; }
        }
      }
      return { col, total, cut };
    }

    // ช่วงกว้างเท่ากรอบที่คะแนนรวมสูงสุด → ตำแหน่ง vx (0 = ซ้ายสุด · 1 = ขวาสุด)
    function pick(col, frac, cur) {
      const win = Math.max(1, Math.round(frac * GW));
      if (win >= GW) return 0.5;
      let sum = 0; for (let x = 0; x < win; x++) sum += col[x];
      let best = -1, bx = 0;
      for (let x = 0; x + win <= GW; x++) {
        if (x) sum += col[x + win - 1] - col[x - 1];
        // เอนไปทางตำแหน่งเดิมเล็กน้อย — คะแนนใกล้กันไม่สลับไปมา
        const lx = (1 - frac) * cur * GW, s2 = sum * (1 - 0.15 * Math.abs(x - lx) / GW);
        if (s2 > best) { best = s2; bx = x; }
      }
      // จุดศูนย์ถ่วงภายในช่วงนั้น — คนอยู่กลางกรอบ
      let m = 0, w = 0; for (let x = bx; x < bx + win; x++) { m += col[x] * (x + 0.5); w += col[x]; }
      const c = w > 0 ? m / w / GW : (bx + win / 2) / GW;
      return Math.min(1, Math.max(0, (c - frac / 2) / (1 - frac)));
    }

    async function faces(inp, s, fr) {
      if (!rf.fd || rf.busy || performance.now() - s.faceAt < 300) return;
      rf.busy = true;
      try {
        const list = await rf.fd.detect(fr.src);
        s.faces = list.map(f => ({ x: f.boundingBox.x / fr.w, w: f.boundingBox.width / fr.w }));
        s.faceAt = performance.now();
      } catch (e) { rf.fd = null; }   // ใช้ไม่ได้บนเครื่องนี้ — ใช้โทนผิว + การเคลื่อนไหวอย่างเดียว
      rf.busy = false;
    }

    const autoOn = inp => !!inp.vauto;
    // วิเคราะห์ภาพ ~8 ครั้ง/วินาที ต่อช่อง (ช่องที่ไม่ได้ออกอากาศ 3 ครั้ง/วินาที)
    let turn = 0;
    function scan() {
      if (!studio.active()) return;
      const list = studio.inputs().filter(autoOn);
      if (!list.length) return;
      turn++;
      for (const inp of list) {
        const on = studio.onAir(inp);
        if (!on && turn % 3) continue;
        const fr = studio.frame(inp);
        if (!fr || !fr.w) continue;
        const frac = studio.frac(inp);
        if (frac >= 0.999) continue;
        const s = stateOf(inp), a = analyse(inp, s, fr);
        faces(inp, s, fr);
        if (!a) continue;
        if (a.total < GW * 0.6) continue;              // ไม่มีคน/ไม่มีอะไรขยับ = ค้างไว้
        const cur = inp.vx ?? 0.5, t = pick(a.col, frac, cur);
        // dead zone วัดเป็นสัดส่วนของภาพเต็ม
        const dz = SPEEDS[rf.speed].dead / Math.max(0.05, 1 - frac);
        if (a.cut || s.snap || !on) { s.target = t; s.snap = false; if (a.cut || !on) { inp.vx = t; s.vel = 0; studio.changed(); } }
        else if (Math.abs(t - s.target) > dz * 0.5 && Math.abs(t - cur) > dz) s.target = t;
      }
    }
    // เลื่อนกล้องนุ่ม ๆ 30 ครั้ง/วินาที (critically damped spring)
    let last = performance.now();
    function step() {
      const now = performance.now(), dt = Math.min(0.1, (now - last) / 1000); last = now;
      if (!studio.active()) return;
      const k = SPEEDS[rf.speed].tau, w = 2 / k;
      let moved = false;
      for (const inp of studio.inputs()) {
        if (!autoOn(inp)) continue;
        const s = st.get(inp.id); if (!s) continue;
        const x = inp.vx ?? 0.5, d = x - s.target;
        if (Math.abs(d) < 0.0005 && Math.abs(s.vel) < 0.001) { if (x !== s.target) { inp.vx = s.target; moved = true; } s.vel = 0; continue; }
        const acc = -w * w * d - 2 * w * s.vel;
        s.vel += acc * dt;
        inp.vx = Math.min(1, Math.max(0, x + s.vel * dt));
        moved = true;
      }
      if (moved) studio.changed();
    }
    setInterval(scan, 125);
    setInterval(step, 33);

    return {
      rf,
      speeds: Object.keys(SPEEDS),
      setSpeed(v) { if (SPEEDS[v]) rf.speed = v; },
      // เปิด/ปิดต่อช่อง · เปิดใหม่ = หาคนแล้วไปที่นั่นทันที
      set(inp, on) { inp.vauto = !!on; const s = stateOf(inp); s.snap = true; s.vel = 0; s.prev = null; },
      forget(id) { st.delete(id); },
      faceDetector: () => !!rf.fd,
      _pick: pick
    };
  };
})(window.WebMix = window.WebMix || {});
