/* WebMix — ทดสอบประสิทธิภาพเครื่องนี้ (ตั้งค่า → ระบบและอัปเดต) · โหลดเมื่อกดใช้ (core.js: LAZY)
   สถานการณ์คงที่ ~60–90 วินาที บนเครื่องจริงของผู้ใช้ — ไม่แตะโชว์ถาวร:
     จำสถานะ (Program / Preview, ตัววาดภาพ, Overlay, ป้ายชื่อ / PIP / KEY, เอาต์พุตภายนอก) → เพิ่มแหล่งภาพทดสอบชั่วคราว
     (ภาพเคลื่อนไหวที่วาดด้วย canvas + กราฟิก 3 ชิ้น — ไม่ใช้ไฟล์หรือเน็ต) → วัด → ลบทุกอย่างแล้วคืนสถานะเดิม
   ตัววาด CPU แล้ว GPU (มีการ์ดจอจริงเท่านั้น) × (Program อย่างเดียว · กราฟิก 3 ชั้น · + ส่ง NDI 2 ช่อง เฉพาะแอปเดสก์ท็อป)
   ค่าที่วัดเหมือนชุดทดสอบ perfbench: fps, เวลาวาดต่อเฟรม (เฉลี่ย / p50 / p95), แยกส่วน, เฟรมตก, long task, อ่านภาพกลับต่อเฟรม, หน่วยความจำ JS
   ไม่ยอมทดสอบระหว่างไลฟ์ / บันทึก · ผลส่งออกเป็น JSON (คัดลอก / บันทึกไฟล์) */
(function (WM) {
  'use strict';
  const { esc, uid, toast, downloadBlob, stamp, FONT } = WM;

  const LOADS = {
    plain: 'ภาพ Program อย่างเดียว',
    gfx3: 'กราฟิก 3 ชั้น',
    ext2: 'กราฟิก 3 ชั้น + ส่ง NDI 2 ช่อง'
  };
  const VERDICT = { ok: 'ลื่น', heavy: 'หนัก', overload: 'เกินกำลัง', skipped: 'ข้าม', error: 'ผิดพลาด' };
  const SUMMARY = {
    ok: 'เครื่องนี้รองรับงานมาตรฐานได้สบาย',
    heavy: 'เครื่องนี้ทำได้แต่เริ่มหนัก — ถ้าภาพกระตุก ลดความละเอียด / เฟรมเรต หรือจำนวนกราฟิก',
    overload: 'เครื่องนี้วาดภาพไม่ทันในงานมาตรฐาน — ลดเป็น 720p / 30 fps หรือใช้เครื่องที่แรงกว่า',
    none: 'วัดผลไม่ได้'
  };
  const REFUSE = {
    live: 'กำลังไลฟ์อยู่ — ทดสอบไม่ได้ระหว่างไลฟ์หรือบันทึก เพราะการทดสอบเปลี่ยนภาพ Program ชั่วคราวและทำให้เครื่องทำงานหนัก หยุดก่อนแล้วค่อยทดสอบ',
    rec: 'กำลังบันทึกอยู่ — ทดสอบไม่ได้ระหว่างไลฟ์หรือบันทึก เพราะการทดสอบเปลี่ยนภาพ Program ชั่วคราวและทำให้เครื่องทำงานหนัก หยุดก่อนแล้วค่อยทดสอบ'
  };
  const SRC_W = 1280, SRC_H = 720;
  let running = false;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const r2 = v => typeof v === 'number' && isFinite(v) ? Math.round(v * 100) / 100 : v;

  // ภาพเคลื่อนไหวแทนกล้อง: canvas 720p → captureStream (เส้นทางเดียวกับกล้อง / จอที่แชร์ในแอป)
  function movingSource(hue, label, fps) {
    const c = document.createElement('canvas');
    c.width = SRC_W; c.height = SRC_H;
    const g = c.getContext('2d');
    const t0 = performance.now();
    const draw = () => {
      const t = (performance.now() - t0) / 1000, w = SRC_W, h = SRC_H;
      const grd = g.createLinearGradient(0, 0, w, h);
      grd.addColorStop(0, `hsl(${(hue + t * 40) % 360} 65% 32%)`);
      grd.addColorStop(1, `hsl(${(hue + 140 + t * 40) % 360} 65% 16%)`);
      g.fillStyle = grd; g.fillRect(0, 0, w, h);
      for (let i = 0; i < 24; i++) {
        const a = t * (0.5 + i * 0.07) + i;
        g.fillStyle = `hsla(${(hue + i * 15) % 360} 80% 60% / .8)`;
        g.beginPath();
        g.arc(w / 2 + Math.cos(a) * w * 0.38 * ((i % 5 + 1) / 5), h / 2 + Math.sin(a * 1.3) * h * 0.38, h * (0.04 + (i % 4) * 0.01), 0, Math.PI * 2);
        g.fill();
      }
      g.fillStyle = 'rgba(255,255,255,.9)';
      g.fillRect((t * w * 0.25) % (w + 200) - 200, h * 0.86, 200, h * 0.04);
      g.font = `600 ${Math.round(h * 0.07)}px ${FONT}`;
      g.fillText(`${label} ${t.toFixed(2)}`, w * 0.05, h * 0.14);
    };
    draw();
    const timer = setInterval(draw, 1000 / fps);
    const stream = c.captureStream(fps);
    return { stream, stop() { clearInterval(timer); stream.getTracks().forEach(t => t.stop()); c.width = c.height = 0; } };
  }

  function environment(S) {
    const d = S.desktop, info = (d && d.info) || {}, g = S.localGpu, { W, H } = S.size(), hw = S.hwAvc || {};
    return {
      app: d ? (d.mobile ? 'mobile' : 'desktop') : 'web',
      version: info.version || null,
      build: S.webBuild || null,
      os: info.os || null, arch: info.arch || null,
      platform: (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '',
      userAgent: navigator.userAgent,
      gpu: { renderer: (g && g.rendererName) || null, webgl: !!(g && g.ok), software: !!(g && g.software) },
      deviceMemoryGB: navigator.deviceMemory || null,
      cores: navigator.hardwareConcurrency || null,
      devicePixelRatio: window.devicePixelRatio || 1,
      screen: window.screen ? `${screen.width}x${screen.height}` : null,
      output: { width: W, height: H, fps: +S.settings.fps, resolution: S.settings.resolution || null },
      rendererSetting: S.settings.renderer || 'auto',
      rendererActive: S.renderer.active,
      workerRender: !!S.settings.workerRender,
      zeroCopy: { setting: S.settings.zeroCopy || 'auto', capable: !!(window.webmix && window.webmix.zcState && window.webmix.zcState().capable) },
      hwEncoder: {
        webCodecsH264: hw.key ? { checked: hw.key, ok: !!hw.ok, fps: hw.fps || null } : null,
        desktopEncoder: info.encoder || null,
        desktopEncoderNote: info.encoderNote || null
      },
      extOutputs: { available: canExt(S), userActive: S.extout ? S.extout.list().filter(o => o.on).length : 0 },
      inputsInShow: S.inputs.length
    };
  }
  const canExt = S => !!(S.extout && S.desktop && !S.desktop.mobile && S.desktop.outStart);
  const gpuUsable = S => !!(S.localGpu && S.localGpu.ok && !S.localGpu.software);

  function plan(S) {
    const list = [];
    for (const r of ['cpu', 'gpu']) {
      for (const load of ['plain', 'gfx3', 'ext2']) {
        const sc = { id: `${r}.${load}`, renderer: r, load, label: LOADS[load] };
        if (r === 'gpu' && !gpuUsable(S)) Object.assign(sc, { status: 'skipped', reason: !S.localGpu || !S.localGpu.ok ? 'ไม่มีการ์ดจอ (WebGL)' : 'การ์ดจอจำลองด้วยซอฟต์แวร์' });
        else if (load === 'ext2' && !canExt(S)) Object.assign(sc, { status: 'skipped', reason: 'ส่ง NDI ได้ในแอปเดสก์ท็อปเท่านั้น' });
        list.push(sc);
      }
    }
    return list;
  }

  function verdictOf(m) {
    const budget = 1000 / m.targetFps, ratio = m.fps / m.targetFps, dropMin = m.seconds ? m.dropped / m.seconds * 60 : 0;
    if (ratio >= 0.95 && m.p95 <= budget * 0.75 && dropMin < 30) return 'ok';
    if (ratio >= 0.85 && m.p95 <= budget * 1.1) return 'heavy';
    return 'overload';
  }

  // ---- จำ / คืนสถานะโชว์ ----
  function saveState(S) {
    return {
      programId: S.state.programId, previewId: S.state.previewId,
      renderer: S.settings.renderer, hadRenderer: Object.prototype.hasOwnProperty.call(S.settings, 'renderer'),
      ovl: S.ovl.map(c => ({ ...c })),
      title: S.overlays.title.on, pip: S.overlays.pip.on, key: S.overlays.key.on,
      outputs: S.extout ? JSON.parse(JSON.stringify(S.extout.list())) : null,
      playing: S.inputs.filter(i => i.el && i.el.tagName === 'VIDEO' && !i.el.paused).map(i => i.id),
      showReady: S.show.ready, toldAt: S.load ? S.load.toldAt : 0
    };
  }

  // ทุกขั้นแยกกัน: ขั้นไหนพัง (เช่นหน้าจอสถานะ) ขั้นอื่นยังคืนค่าครบ
  async function restoreState(S, saved, temp) {
    const errors = [];
    const step = async fn => { try { await fn(); } catch (e) { errors.push(String(e && e.message || e)); } };
    for (const t of temp.gens) await step(() => t.stop());
    if (S.extout && saved.outputs && temp.outSlots.length) {
      for (const i of temp.outSlots) {
        await step(() => {
          const o = S.extout.list()[i];
          for (const k of Object.keys(o)) delete o[k];
          Object.assign(o, saved.outputs[i]);
          return S.extout.apply(o);
        });
      }
      temp.outSlots = [];
    }
    for (const id of temp.ids) await step(() => S.removeQuiet(id));
    await step(() => S.ovl.forEach((c, i) => { for (const k of Object.keys(c)) if (!(k in saved.ovl[i])) delete c[k]; Object.assign(c, saved.ovl[i]); }));
    for (const k of ['title', 'pip', 'key']) await step(() => S.setOverlay(k, !!saved[k]));
    S.state.programId = saved.programId;
    S.state.previewId = saved.previewId;
    await step(() => S.setRenderer(saved.renderer));
    if (saved.hadRenderer) S.settings.renderer = saved.renderer; else delete S.settings.renderer;
    S.renderer.resolve();
    for (const id of saved.playing) { const i = S.inputs.find(x => x.id === id); if (i && i.el && i.el.paused) i.el.play().catch(() => {}); }
    if (S.load) S.load.toldAt = saved.toldAt;
    await step(() => S.refresh());
    await step(() => S.saveSettings());
    S.show.ready = saved.showReady;
    if (S.show.ready) await step(() => S.show.autosave());
    return errors;
  }

  // ---- วัดหนึ่งช่วง (เหมือน tests/suites/perfbench.js) ----
  async function measure(S, opts, check) {
    await check(opts.warmSec * 1000);
    const ps = S.pstat, frameMs = [], longs = [], add = ps.add;
    const hook = function (seg) { if (frameMs.length < 50000) frameMs.push(seg.total); return add.call(this, seg); };
    ps.add = hook;
    let obs = new PerformanceObserver(l => { for (const e of l.getEntries()) longs.push(e.duration); });
    try { obs.observe({ type: 'longtask' }); } catch (e) { obs = null; } // เบราว์เซอร์นี้ไม่มี long task
    ps.reset();
    if (WM.readback) WM.readback.reset();
    const t0 = performance.now(), samples = [];
    let hidden = false, maxLevel = 0;
    try {
      const n = Math.max(1, Math.round(opts.measureSec));
      for (let i = 0; i < n; i++) {
        await check(opts.measureSec * 1000 / n);
        samples.push(S.perf());
        if (document.hidden) hidden = true;
        if (S.load) maxLevel = Math.max(maxLevel, S.load.level);
      }
    } finally {
      if (ps.add === hook) ps.add = add;
      if (obs) obs.disconnect();
    }
    const secs = (performance.now() - t0) / 1000;
    const avg = k => samples.reduce((a, s) => a + (+s[k] || 0), 0) / samples.length;
    const sorted = [...frameMs].sort((a, b) => a - b), q = f => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))] : 0;
    const rb = WM.readback ? WM.readback.snap() : null;
    const mem = performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null;
    const m = {
      seconds: secs, targetFps: Math.min(60, +S.settings.fps || 30), fps: avg('fps'), framesPerSec: frameMs.length / secs, frames: frameMs.length,
      mean: frameMs.length ? frameMs.reduce((a, b) => a + b, 0) / frameMs.length : 0, p50: q(0.5), p95: q(0.95), max: sorted.length ? sorted[sorted.length - 1] : 0,
      pgm: avg('pgm'), thumbs: avg('thumbs'), out: avg('out'), dropped: samples.length ? samples[samples.length - 1].dropped || 0 : 0,
      longTasks: longs.length, longMs: longs.reduce((a, b) => a + b, 0), busy: avg('busy'),
      readbacksPerFrame: rb ? rb.perFrame : null, readbacks: rb ? rb.avg : null, zeroCopy: !!(window.webmix && window.webmix.zcState && window.webmix.zcState().on), heapMB: mem, loadLevel: maxLevel,
      rendererActive: S.renderer.active, hidden
    };
    for (const k of Object.keys(m)) m[k] = r2(m[k]);
    if (m.readbacks) for (const k of Object.keys(m.readbacks)) m.readbacks[k] = r2(m.readbacks[k]);
    return m;
  }

  // ---- ตัวทดสอบ ----
  async function run(S, opts, ui) {
    const saved = saveState(S);
    const temp = { ids: [], gens: [], outSlots: [] };
    const scenarios = plan(S);
    const result = { tool: 'webmix-benchmark', schema: 1, startedAt: new Date().toISOString(), env: environment(S), scenarios, durationSec: 0, completed: false };
    const t0 = performance.now();
    // ทุกช่วงที่รอ: ผู้ใช้กดหยุด / เริ่มไลฟ์หรือบันทึกจากที่อื่น (รีโมต / ปุ่มลัด) → หยุดทันทีแล้วคืนสถานะ
    const check = async ms => {
      const end = performance.now() + ms;
      do {
        if (ui.cancelled) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
        const b = S.busy();
        if (b) throw Object.assign(new Error(b), { code: b });
        await sleep(Math.min(200, Math.max(0, end - performance.now())));
      } while (performance.now() < end);
    };
    S.show.ready = false;    // ไม่บันทึกโชว์อัตโนมัติระหว่างทดสอบ — ปิดแอปกลางคันแล้วโชว์ที่บันทึกไว้ยังเป็นของเดิม
    if (S.load) S.load.toldAt = performance.now(); // ไม่เตือน "เครื่องไม่ทัน" ระหว่างทดสอบ
    try {
      const fps = Math.min(60, +S.settings.fps || 30);
      ui.step('เตรียมแหล่งภาพทดสอบ');
      const add = (hue, label) => {
        const gen = movingSource(hue, label, fps);
        temp.gens.push(gen);
        const inp = S.addStream(gen.stream, { type: 'screen', name: `BENCH ${label}` });
        temp.ids.push(inp.id);
        return inp;
      };
      const a = add(210, 'A'), b = add(20, 'B');
      const gfx = [
        { type: 'title', title: { headline: 'WebMix Benchmark', subtitle: 'Performance test', style: 'lower', color: '#ef4444' } },
        { type: 'timer', timer: { mode: 'up', duration: 600, label: 'BENCH', style: 'corner', color: '#22c55e' } },
        { type: 'ticker', ticker: { label: 'BENCH', items: ['WebMix performance benchmark — moving ticker text', 'Temporary source, removed after the test'], speed: 90, color: '#3b82f6' } }
      ].map((raw, i) => {
        const id = uid();
        S.restoreInput(raw, { id, name: `BENCH GFX ${i + 1}` });
        const inp = S.inputs.find(x => x.id === id);
        if (!inp) throw new Error('could not add graphics source');
        temp.ids.push(id);
        if (inp.timer) Object.assign(inp.timer, { running: true, since: Date.now() });
        return inp;
      });
      // ปิด Overlay / ป้ายชื่อ / PIP / KEY ของผู้ใช้ระหว่างทดสอบ — ทุกเครื่องวัดงานเดียวกัน
      S.ovl.forEach(c => Object.assign(c, { on: false, staged: false }));
      S.setOverlay('title', false); S.setOverlay('pip', false); S.setOverlay('key', false);
      S.state.programId = a.id; S.state.previewId = b.id;
      S.refresh();

      const todo = scenarios.filter(s => !s.status);
      let n = 0;
      for (const sc of scenarios) {
        if (sc.status) continue;
        n++;
        ui.step(`${n}/${todo.length} · ${sc.renderer.toUpperCase()} · ${sc.label}`, (n - 1) / todo.length);
        try {
          S.setRenderer(sc.renderer);
          if (S.renderer.active !== sc.renderer) { Object.assign(sc, { status: 'skipped', reason: 'เปิดตัววาด GPU ไม่ได้' }); continue; }
          const wantGfx = sc.load !== 'plain';
          S.ovl.forEach((c, i) => {
            const on = wantGfx && i < 3;
            if (on) Object.assign(c, { inputId: gfx[i].id, staged: false });
            else if (i < 3) c.inputId = null;
            c.on = on;
          });
          if (sc.load === 'ext2') await startOutputs(S, temp);
          else await stopOutputs(S, saved, temp);
          S.refresh();
          sc.metrics = await measure(S, opts, check);
          sc.status = 'ok';
          sc.verdict = verdictOf(sc.metrics);
        } catch (e) {
          if (e.code) throw e;
          Object.assign(sc, { status: 'error', reason: String(e && e.message || e) });
        }
      }
      result.completed = true;
    } catch (e) {
      result.aborted = e.code || 'error';
      if (!e.code) result.error = String(e && e.message || e);
    } finally {
      ui.step('คืนสถานะโชว์');
      const errs = await restoreState(S, saved, temp);
      if (errs.length) result.restoreErrors = errs;
      result.durationSec = r2((performance.now() - t0) / 1000);
    }
    for (const sc of scenarios) if (!sc.status) Object.assign(sc, { status: 'skipped', reason: 'หยุดก่อนถึงขั้นนี้' });
    result.summary = summarize(scenarios);
    return result;
  }

  // NDI 2 ช่อง (แอปเดสก์ท็อป): Program + กราฟิกโปร่งใส ในช่องที่ผู้ใช้ไม่ได้เปิดไว้
  async function startOutputs(S, temp) {
    if (!canExt(S) || temp.outSlots.length) return;
    const l = S.extout.list();
    const free = l.map((o, i) => (o.on ? -1 : i)).filter(i => i >= 0).slice(0, 2);
    if (free.length < 2) throw new Error('no free external output slots');
    temp.outSlots = free;
    const cfg = [{ src: 'program', alpha: false, ndiName: 'WebMix Benchmark PGM', audio: 'none' }, { src: 'gfx', alpha: true, ndiName: 'WebMix Benchmark GFX', audio: 'none' }];
    for (let k = 0; k < 2; k++) {
      Object.assign(l[free[k]], { on: true, auto: false, res: 'main', half: false, display: false, ndi: true, omt: false, ...cfg[k] });
      await S.extout.apply(l[free[k]]);
    }
  }
  async function stopOutputs(S, saved, temp) {
    if (!temp.outSlots.length) return;
    const l = S.extout.list();
    for (const i of temp.outSlots) { Object.assign(l[i], saved.outputs[i]); await S.extout.apply(l[i]); }
    temp.outSlots = [];
  }

  function summarize(scenarios) {
    const rank = { ok: 0, heavy: 1, overload: 2 };
    const by = r => scenarios.filter(s => s.renderer === r && s.status === 'ok');
    const worst = list => list.reduce((w, s) => (w == null || rank[s.verdict] > rank[w] ? s.verdict : w), null);
    const p95 = list => { const s = list.find(x => x.load === 'gfx3') || list[0]; return s ? s.metrics.p95 : Infinity; };
    const cpu = by('cpu'), gpu = by('gpu');
    let best = null;
    if (cpu.length && gpu.length) best = rank[worst(gpu)] < rank[worst(cpu)] || (worst(gpu) === worst(cpu) && p95(gpu) < p95(cpu)) ? 'gpu' : 'cpu';
    else if (cpu.length || gpu.length) best = cpu.length ? 'cpu' : 'gpu';
    const verdict = best ? worst(by(best)) : 'none';
    return { verdict, recommendedRenderer: best, text: SUMMARY[verdict] };
  }

  // ---- หน้าจอ ----
  function refuseText(S) { const b = S.busy(); return b ? REFUSE[b] || REFUSE.live : ''; }

  function resultHtml(res) {
    const e = res.env;
    const rows = res.scenarios.map(s => {
      const m = s.metrics;
      const v = s.status === 'ok' ? s.verdict : s.status;
      return `<tr class="bm-${v}"><td>${s.renderer.toUpperCase()}</td><td>${esc(s.label)}</td>${m
        ? `<td>${m.fps.toFixed(1)}</td><td>${m.mean.toFixed(1)}</td><td>${m.p95.toFixed(1)}</td><td>${m.dropped}</td><td>${m.longTasks}</td>`
        : `<td colspan="5" class="bm-reason">${esc(s.reason || '')}</td>`}<td><b class="bm-v">${VERDICT[v] || v}</b></td></tr>`;
    }).join('');
    const sum = res.summary;
    return `<div class="bm">
      <p class="bm-sum bm-${sum.verdict}"><b>${esc(sum.text)}</b>${sum.recommendedRenderer ? `<span>แนะนำตัววาดภาพ: ${sum.recommendedRenderer.toUpperCase()}</span>` : ''}</p>
      ${res.aborted ? `<p class="note warn">${res.aborted === 'cancelled' ? 'หยุดทดสอบก่อนครบทุกขั้น — ผลไม่ครบ' : res.aborted === 'live' || res.aborted === 'rec' ? 'หยุดทดสอบเพราะเริ่มไลฟ์หรือบันทึก — ผลไม่ครบ' : 'ทดสอบไม่สำเร็จ — ผลไม่ครบ'}</p>` : ''}
      <div class="bm-table-wrap"><table class="bm-table"><thead><tr><th>ตัววาด</th><th>สถานการณ์</th><th>fps</th><th>เฉลี่ย ms</th><th>p95 ms</th><th>เฟรมตก</th><th>งานยาว</th><th>ผล</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="note">เครื่องนี้: <span translate="no">${esc(e.gpu.renderer || 'WebGL —')}</span> · ${e.cores || '?'} cores · RAM ${e.deviceMemoryGB ? e.deviceMemoryGB + ' GB' : '?'} · เอาต์พุต ${e.output.width}×${e.output.height} @ ${e.output.fps} fps</p>
      <p class="note">เป้าหมายแต่ละเฟรมไม่เกิน ${(1000 / Math.min(60, e.output.fps || 30)).toFixed(1)} ms · “ลื่น” = ทันเฟรมเรตและมีเวลาเหลือ · “หนัก” = ทันพอดี อาจกระตุกเมื่อเพิ่มแหล่งภาพ · “เกินกำลัง” = วาดไม่ทัน</p>
      <div class="bm-actions"><button type="button" class="btn btn-sm" data-bm="copy">คัดลอก JSON</button><button type="button" class="btn btn-sm" data-bm="save">บันทึกไฟล์ .json</button></div>
    </div>`;
  }

  WM.openBenchmark = async function (S, opts = {}) {
    opts = { warmSec: 3, measureSec: 12, ...opts };
    const title = 'ทดสอบประสิทธิภาพเครื่องนี้';
    if (running) { toast('กำลังทดสอบอยู่แล้ว', 'warn'); return null; }
    const refuse = refuseText(S);
    if (refuse) {
      S.dialog({ title, body: `<p class="modal-text bm-refuse">${esc(refuse)}</p>` });
      return { refused: S.busy() };
    }
    const sc = plan(S), todo = sc.filter(s => !s.status).length;
    const secs = Math.round(todo * (opts.warmSec + opts.measureSec) + 3);
    if (!opts.autoStart) {
      const go = await S.dialog({
        title,
        body: `<p class="modal-text">วัดว่าเครื่องนี้วาดภาพทันแค่ไหนในงานมาตรฐานชุดเดียวกันทุกเครื่อง ใช้เวลาราว ${secs} วินาที</p>
          <ul class="bm-list">${sc.map(s => `<li>${s.renderer.toUpperCase()} · ${esc(s.label)}${s.status ? ` — <i>${esc(s.reason)}</i>` : ''}</li>`).join('')}</ul>
          <p class="note">ระหว่างทดสอบจะเพิ่มแหล่งภาพทดสอบชั่วคราวและเปลี่ยนภาพ Program — จอภายนอก / NDI / กล้องเสมือนที่เปิดอยู่จะเห็นภาพทดสอบ · เสร็จแล้วลบออกและคืนโชว์ของคุณเหมือนเดิม (Program / Preview, Overlay, ตัววาดภาพ)</p>`,
        actions: [{ label: 'ยกเลิก' }, { label: 'เริ่มทดสอบ', primary: true, value: true }]
      });
      if (!go || !go.value) return null;
      const again = refuseText(S);
      if (again) { S.dialog({ title, body: `<p class="modal-text bm-refuse">${esc(again)}</p>` }); return { refused: S.busy() }; }
    }

    running = true;
    const ui = { cancelled: false, close: null, modal: null, step() {} };
    let finished = false;
    S.dialog({
      title,
      body: `<div class="bm-run"><p class="bm-step">เตรียมแหล่งภาพทดสอบ</p><div class="bm-bar"><i></i></div>
        <p class="note">อย่าเพิ่งใช้งานแอประหว่างทดสอบ — โชว์ของคุณจะกลับเป็นเหมือนเดิมเมื่อเสร็จ</p></div>`,
      actions: [{ label: 'หยุดทดสอบ', value: 'stop' }],
      onOpen: (modal, close) => { ui.modal = modal; ui.close = close; }
    }).then(() => { if (!finished) ui.cancelled = true; });
    ui.step = (text, frac) => {
      if (!ui.modal) return;
      const p = ui.modal.querySelector('.bm-step'), bar = ui.modal.querySelector('.bm-bar i');
      if (p) p.textContent = text;
      if (bar && frac != null) bar.style.width = `${Math.round(frac * 100)}%`;
    };
    let res;
    try {
      res = await run(S, opts, ui);
    } finally {
      finished = true;
      running = false;
      if (ui.close) ui.close();
    }
    WM.benchmarkLast = res;
    const json = JSON.stringify(res, null, 2);
    S.dialog({
      title: 'ผลทดสอบประสิทธิภาพ',
      wide: true,
      body: resultHtml(res),
      onOpen: modal => {
        modal.querySelector('[data-bm="copy"]').addEventListener('click', () => {
          (navigator.clipboard ? navigator.clipboard.writeText(json) : Promise.reject())
            .then(() => toast('คัดลอกผลทดสอบแล้ว', 'success'), () => toast('คัดลอกไม่ได้ — ใช้ปุ่มบันทึกไฟล์แทน', 'warn'));
        });
        modal.querySelector('[data-bm="save"]').addEventListener('click', () => {
          const name = `webmix-benchmark-${stamp()}.json`;
          downloadBlob(new Blob([json], { type: 'application/json' }), name)
            .then(r => { if (r) toast('บันทึกผลทดสอบแล้ว', 'success'); });
        });
      }
    });
    return res;
  };
})(window.WebMix);
