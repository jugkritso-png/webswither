/* WebMix — เชื่อมกับแอปเดสก์ท็อป (Tauri / Rust) เมื่อเปิดหน้าในแอป: Gateway ในเครื่อง, บันทึกลงโฟลเดอร์, ทดสอบตัวเอง
   เปิดในเบราว์เซอร์ทั่วไป WebMix.desktop = null และหน้าทำงานเหมือนเดิมทุกอย่าง */
(function (WM) {
  'use strict';

  const T = window.__TAURI__;
  if (!T || !T.core || typeof T.core.invoke !== 'function') { WM.desktop = null; return; }
  const invoke = T.core.invoke;

  // หน้าเว็บสาธารณะของ WebMix — ลิงก์/QR ที่ส่งให้มือถือและแขกรับเชิญต้องเปิดได้จากเครื่องอื่น
  // (หน้าในแอปเป็นที่อยู่ภายในเครื่อง เช่น tauri://localhost ซึ่งมือถือเปิดไม่ได้)
  const PUBLIC_PAGE = 'https://jugkritso-png.github.io/webswither/';

  async function toBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (data && typeof data.arrayBuffer === 'function') return new Uint8Array(await data.arrayBuffer());
    throw new Error('ข้อมูลไม่ใช่ไฟล์');
  }

  const desktop = {
    info: null,
    error: '',
    publicPage: PUBLIC_PAGE,
    ready: null,
    // แอป Android: ไม่มีหน้าต่างแยก (Output / Multiview) และไม่มีหน้าต่างเลือกโฟลเดอร์ — บันทึกลง Movies/WebMix
    mobile: /Android/i.test(navigator.userAgent),

    pickFolder: () => invoke('pick_folder'),
    // ดึงข้อความจากเว็บฝั่ง Rust (ฟีด RSS / JSON / CSV ของกราฟิก CG — ไม่ติด CORS) · Android ใช้ fetch ของหน้าเว็บ
    fetchText: url => invoke('net_fetch_text', { url: String(url) }),
    // พื้นที่ว่างของดิสก์ที่บันทึก → { free, total, dir } (ไบต์) หรือ null
    // การใช้เครื่อง → { cpu, app, ffmpeg, ffmpegCount, appMem, memUsed, memTotal, cores } (CPU เป็น % ของทั้งเครื่อง) หรือ null
    sysUsage: () => invoke('sys_usage').catch(() => null),
    diskFree: dir => invoke('disk_free', { dir: dir || null }).catch(() => null),
    // อัปเดตแอป (Windows / macOS / Linux AppImage): ตรวจ → { version, current, notes } หรือ null · ติดตั้งแล้วแอปเปิดใหม่เอง
    updateCheck: () => invoke('update_check'),
    updateInstall: () => invoke('update_install'),
    // ดาวน์โหลดเก็บไว้ก่อน (onProgress({ done, total })) แล้วค่อยติดตั้งด้วย updateApply หรือปล่อยให้ติดตั้งตอนปิดแอป
    updateDownload: onProgress => { const ch = new T.core.Channel(); ch.onmessage = m => onProgress && onProgress(m); return invoke('update_download', { onProgress: ch }); },
    updateApply: () => invoke('update_apply'),
    // Android: บริการเบื้องหน้า (แจ้งเตือน "กำลังไลฟ์") ให้กล้อง ไมค์ และการสตรีมทำงานต่อตอนปิดจอ/สลับแอป
    // หน้าต่าง Save As ของระบบ: เสนอชื่อไฟล์และโฟลเดอร์ที่บันทึกครั้งก่อน → { path, dir } หรือ null ถ้ายกเลิก
    async saveAs(blob, name) {
      let dir = ''; try { dir = localStorage.getItem('webmix:save-dir') || ''; } catch (e) { /* ไม่มีที่เก็บ */ }
      const headers = { 'x-name': encodeURIComponent(name) };
      if (dir) headers['x-dir'] = encodeURIComponent(dir);
      const r = await invoke('save_as', await toBytes(blob), { headers });
      if (r && r.dir) try { localStorage.setItem('webmix:save-dir', r.dir); } catch (e) { /* ไม่มีที่เก็บ */ }
      return r;
    },
    // กล้องเสมือน WebMix Camera: info → { supported, device, reason, running } · frame(RGBA ขนาด width×height×4)
    vcamInfo: () => invoke('vcam_info').catch(e => ({ supported: false, device: '', reason: String(e), running: false })),
    vcamStart: (width, height, fps) => invoke('vcam_start', { width, height, fps: Math.round(+fps) || 30 }),
    vcamFrame: bytes => invoke('vcam_frame', bytes),
    vcamStop: () => invoke('vcam_stop').catch(() => {}),
    // Windows: ลงทะเบียนกล้องกับระบบครั้งแรก (ขึ้นหน้าต่างขอสิทธิ์ผู้ดูแล)
    vcamInstall: () => invoke('vcam_install'),
    setLive: (active, text) => invoke('set_live', { active: !!active, text: String(text || '') }).catch(() => {}),
    // จอที่ต่ออยู่ → [{ index, name, width, height, x, y, scale, primary }] · หน้าต่างแยก (หาจากชื่อหน้าต่าง) เต็มจอบนจอที่เลือก
    monitors: () => invoke('monitors').catch(() => []),
    windowFullscreen: (title, on, monitor) => invoke('window_fullscreen', { title, on: !!on, monitor: monitor == null ? null : monitor }),
    // [เต็มจออยู่ไหม, ชื่อจอที่หน้าต่างอยู่] หรือ null ถ้ายังไม่พบหน้าต่าง
    windowState: title => invoke('window_state', { title }).catch(() => null),

    // ภาพ Program ตรงเข้า NDI / OMT (ไม่ผ่าน H.264): เปิด/ปิด · ภาพ UYVY ดิบ · เสียง f32 สเตอริโอสลับช่อง
    programFeed: on => invoke('program_feed', { on: !!on }),
    programFrame: (uyvy, w, h) => invoke('program_frame', uyvy, { headers: { 'x-w': String(w), 'x-h': String(h) } }),
    programAudio: (f32, rate) => invoke('program_audio', new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength), { headers: { 'x-rate': String(rate) } }),

    // เอาต์พุตภายนอก (หลายช่อง): เปิดผู้ส่ง NDI / OMT ต่อช่อง · ภาพ uyvy | bgra | bgra-alpha · เสียง f32 สเตอริโอสลับช่อง
    outStart: (id, ndi, omt, fps) => invoke('out_start', { id, ndi: ndi || null, omt: omt || null, fps: Math.min(120, Math.max(1, +fps || 30)) }),
    outStop: id => invoke('out_stop', { id }),
    outFrame: (id, buf, w, h, fmt) => invoke('out_frame', buf, { headers: { 'x-id': id, 'x-w': String(w), 'x-h': String(h), 'x-fmt': fmt } }),
    outAudio: (id, f32, rate) => invoke('out_audio', new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength), { headers: { 'x-id': id, 'x-rate': String(rate) } }),
    outStatus: () => invoke('out_status').catch(() => ({})),

    // แปลงวิดีโอให้เล็กลง (เช่น 4K → 1080p) ด้วย ffmpeg ของแอป + ชิปของเครื่อง → { done: Promise<File>, cancel() }
    // onProgress({ stage: 'copy' | 'convert' | 'read', pct }) · ไฟล์ชั่วคราวถูกลบเมื่อเสร็จ/ล้มเหลว
    convertVideo(file, height, onProgress = () => {}) {
      const id = Math.floor(Math.random() * 2e9);
      let cancelled = false, unlisten = null;
      const done = (async () => {
        const dir = desktop.info && desktop.info.tempDir;
        if (!dir) throw new Error('แอปยังไม่พร้อม');
        const ext = (/\.[a-z0-9]{1,5}$/i.exec(file.name || '') || ['.mp4'])[0];
        const temps = [];
        try {
          const w = await desktop.createFile(`webmix-src-${id}${ext}`, dir);
          temps.push(w.path);
          const CH = 8 << 20;
          for (let o = 0; o < file.size; o += CH) {
            if (cancelled) throw new Error('ยกเลิกแล้ว');
            await w.write(file.slice(o, o + CH));
            onProgress({ stage: 'copy', pct: Math.min(1, (o + CH) / file.size) });
          }
          await w.close();
          const dur = await new Promise(res => {
            const v = document.createElement('video');
            v.preload = 'metadata';
            const url = URL.createObjectURL(file);
            v.onloadedmetadata = () => { res(v.duration); URL.revokeObjectURL(url); };
            v.onerror = () => { res(0); URL.revokeObjectURL(url); };
            v.src = url;
          });
          if (T.event && T.event.listen) {
            unlisten = await T.event.listen('media-convert', e => {
              if (e.payload && e.payload.id === id && dur > 0) onProgress({ stage: 'convert', pct: Math.min(1, e.payload.sec / dur) });
            });
          }
          if (cancelled) throw new Error('ยกเลิกแล้ว');
          const out = await invoke('media_convert', { id, input: w.path, height });
          temps.push(out.path);
          const parts = [], RD = 16 << 20;
          for (let o = 0; o < out.bytes; o += RD) {
            if (cancelled) throw new Error('ยกเลิกแล้ว');
            parts.push(await invoke('media_read', { path: out.path, offset: o, len: RD }));
            onProgress({ stage: 'read', pct: Math.min(1, (o + RD) / out.bytes) });
          }
          const name = (file.name || 'video').replace(/\.[^.]+$/, '') + `-${height}p.mp4`;
          return new File(parts, name, { type: 'video/mp4' });
        } finally {
          if (unlisten) unlisten();
          for (const p of temps) invoke('media_remove', { path: p }).catch(() => {});
        }
      })();
      return { done, cancel: () => { cancelled = true; invoke('media_convert_cancel', { id }).catch(() => {}); } };
    },

    // เปิดไฟล์ใหม่ในโฟลเดอร์ แล้วคืนตัวเขียนแบบเดียวกับ FileSystemWritableFileStream
    // write(ข้อมูล) ต่อท้ายไฟล์ · write({ type: 'write', position, data }) เขียนทับตามตำแหน่ง · close()
    async createFile(name, dir) {
      const f = await invoke('rec_open', { name, dir: dir || null });
      const headers = { 'x-rec-id': String(f.id) };
      return {
        path: f.path,
        dir: f.dir,
        async write(chunk) {
          if (chunk && chunk.type === 'write') {
            const data = await toBytes(chunk.data);
            return invoke('rec_patch', data, { headers: { ...headers, 'x-position': String(chunk.position) } });
          }
          return invoke('rec_write', await toBytes(chunk), { headers });
        },
        close: () => invoke('rec_close', { id: f.id })
      };
    }
  };

  desktop.ready = invoke('desktop_info')
    .then(info => { desktop.info = info; return info; })
    .catch(e => { desktop.error = String(e && e.message || e); return null; });

  /* ---- โหมดทดสอบตัวเอง (WEBMIX_SELFTEST=1) — ใช้ใน CI ของทุกระบบปฏิบัติการ ----
     ตรวจว่าหน้า WebMix เปิดได้ เรียก Rust ได้ เชื่อม Gateway ในเครื่องได้ เขียนไฟล์ได้
     และรายงานความสามารถของ webview (WebGL / MediaRecorder / WebRTC) แล้วแอปปิดตัวเอง */
  // ขั้นที่กำลังทำ — ถ้าค้าง รายงานบอกได้ว่าค้างที่ไหน (ดูท้ายไฟล์)
  const progress = { step: 'เริ่ม', checks: [] };
  async function selfTest(info) {
    const checks = progress.checks;
    const add = (name, ok, detail = '', required = true) => { checks.push({ name, ok: !!ok, detail: String(detail), required }); progress.step = `หลัง ${name}`; };
    const wait = ms => new Promise(r => setTimeout(r, ms));

    for (let i = 0; i < 50 && !window.webmix; i++) await wait(200);
    add('studio', !!window.webmix, window.webmix ? 'หน้า WebMix เริ่มทำงาน' : 'app.js ไม่เริ่มทำงาน');
    add('ipc', !!info, info ? `${info.os}/${info.arch} v${info.version}` : desktop.error);
    if (!info) return { ok: false, checks };

    // Android: ffmpeg มากับแอป ต้องมีเสมอ · เดสก์ท็อป: ผู้ใช้ติดตั้งเอง (ไม่มีก็ใช้ส่วนอื่นได้)
    add('ffmpeg', !!info.ffmpeg, info.ffmpeg ? info.ffmpeg.version : (info.ffmpegError || 'ไม่พบ ffmpeg'), desktop.mobile);
    add('gateway-start', !!info.gateway, info.gateway ? info.gateway.url.replace(/token=[^&]+/, 'token=…') : info.gatewayError);
    if (info.gateway) {
      const ok = await new Promise(resolve => {
        let ws;
        const done = v => { try { ws.close(); } catch (e) {} resolve(v); };
        const t = setTimeout(() => done(false), 5000);
        try {
          ws = new WebSocket(info.gateway.url);
          ws.onopen = () => { clearTimeout(t); done(true); };
          ws.onerror = () => { clearTimeout(t); done(false); };
        } catch (e) { clearTimeout(t); done(false); }
      });
      add('gateway-connect', ok, ok ? 'เชื่อม WebSocket ได้' : 'เชื่อม WebSocket ไม่ได้');
      // NDI / OMT: โหลดไลบรารีได้ไหม (OMT มากับแอปบน Windows / macOS · NDI ต้องติดตั้ง NDI Tools เอง)
      for (const proto of ['omt', 'ndi']) {
        const r = await new Promise(resolve => {
          let ws;
          const t = setTimeout(() => { try { ws.close(); } catch (e) {} resolve({ error: 'Gateway ไม่ตอบ' }); }, 8000);
          try {
            const u = new URL(info.gateway.url); u.pathname = '/srt-in';
            ws = new WebSocket(u.toString());
            ws.onopen = () => ws.send(JSON.stringify({ type: 'sources', proto }));
            ws.onmessage = e => { clearTimeout(t); try { ws.close(); } catch (x) {} try { resolve(JSON.parse(e.data)); } catch (x) { resolve({ error: 'ตอบกลับไม่ถูกต้อง' }); } };
            ws.onerror = () => { clearTimeout(t); resolve({ error: 'เชื่อม Gateway ไม่ได้' }); };
          } catch (e) { clearTimeout(t); resolve({ error: e.message }); }
        });
        add(proto, !r.error, r.error || `โหลดไลบรารีได้ · พบ ${(r.list || []).length} แหล่งในวง LAN`, false);
      }
    }

    try {
      const w = await desktop.createFile(`webmix-selftest-${Date.now()}.bin`, info.tempDir);
      await w.write(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      await w.write(new Blob([new Uint8Array([9, 10])]));
      await w.write({ type: 'write', position: 2, data: new Uint8Array([0xaa, 0xbb]) });
      const res = await w.close();
      const ok = res && res.bytes === 10;
      await invoke('selftest_cleanup', { path: w.path }).catch(() => {});
      add('native-file', ok, ok ? 'เขียน/เขียนทับ/ปิดไฟล์ได้' : JSON.stringify(res));
    } catch (e) { add('native-file', false, e); }

    // บันทึกลงโฟลเดอร์จริงของแอป (เดสก์ท็อป: วิดีโอ/WebMix · Android: Movies/WebMix)
    try {
      const w = await desktop.createFile(`webmix-selftest-${Date.now()}.webm`);
      await w.write(new Uint8Array(4096));
      const res = await w.close();
      await invoke('selftest_cleanup', { path: w.path }).catch(() => {});
      add('rec-folder', res && res.bytes === 4096, w.dir, false);
    } catch (e) { add('rec-folder', false, e, false); }

    // หน้าต่าง Program Output / Multiview (window.open แล้วหน้าหลักเขียนเนื้อหาเข้าไป) — Android ไม่มีหน้าต่างแยก
    if (!desktop.mobile) try {
      const w = window.open('about:blank', 'webmix-selftest', 'width=320,height=200');
      let ok = false;
      for (let i = 0; i < 25 && w && !ok; i++) {
        try { w.document.body.innerHTML = '<p id="t">ok</p>'; ok = w.document.getElementById('t') !== null; } catch (e) {}
        if (!ok) await wait(200);
      }
      if (w) w.close();
      add('popup-window', ok, ok ? 'เปิดหน้าต่างและเขียนเนื้อหาได้' : 'เปิดหน้าต่าง Output ไม่ได้' + (w ? '' : ' (window.open คืน null)'), false);
    } catch (e) { add('popup-window', false, e, false); }

    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    add('webgl', !!gl, gl ? (gl.getParameter(gl.VERSION) || '') : 'ไม่มี WebGL — ใช้ CPU', false);
    add('captureStream', typeof c.captureStream === 'function', '', false);
    const mr = typeof MediaRecorder === 'function';
    const mrType = mr ? ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find(t => MediaRecorder.isTypeSupported(t)) : '';
    add('mediaRecorder', mr && !!mrType, mrType || (mr ? 'มี MediaRecorder แต่ไม่รองรับ WebM/MP4 (ขาดปลั๊กอิน GStreamer?)' : 'ไม่มี MediaRecorder — บันทึก/สตรีมไม่ได้'), false);
    // อัดวิดีโอจริง 2 วินาทีจากแคนวาส (ทางเดียวกับปุ่ม REC และการสตรีม)
    if (mr && mrType && typeof c.captureStream === 'function') {
      try {
        const src = document.createElement('canvas');
        src.width = 320; src.height = 180;
        const g = src.getContext('2d');
        let n = 0; const tick = setInterval(() => { g.fillStyle = `hsl(${(n++ * 20) % 360} 80% 50%)`; g.fillRect(0, 0, 320, 180); }, 33);
        const useWc = WM.wcrec && WM.wcrec.preferred();
        const r = useWc
          ? WM.wcrec.recorder({ canvas: src, audioNode: null, fps: 30, videoBitsPerSecond: 1000000, audioBitsPerSecond: 128000 })
          : new MediaRecorder(src.captureStream(30), { mimeType: mrType });
        const parts = []; r.ondataavailable = e => { parts.push(e.data); };
        const stopped = new Promise(res => { r.onstop = res; });
        r.start(500); await wait(2000); r.stop();
        const stoppedOk = await Promise.race([stopped.then(() => true), wait(8000).then(() => false)]);
        clearInterval(tick);
        if (!stoppedOk) throw new Error('ตัวบันทึกไม่หยุดภายใน 8 วินาที');
        // ไฟล์ต้องเปิดเล่นได้จริง (ไม่ใช่แค่มีข้อมูล) — webview ถอดรหัสและเลื่อนหาตำแหน่ง
        const blob = new Blob(parts, { type: r.mimeType });
        const v = document.createElement('video'); v.muted = true; v.src = URL.createObjectURL(blob);
        const played = await new Promise(res => {
          const t = setTimeout(() => res(false), 8000);
          v.onloadeddata = () => { clearTimeout(t); res(v.videoWidth === 320); };
          v.onerror = () => { clearTimeout(t); res(false); };
        });
        add('record-sample', blob.size > 1000 && played, `${blob.size} bytes ใน 2 วินาที · ${r.mimeType}${useWc ? ' (WebCodecs)' : ''} · ${played ? 'เปิดเล่นได้' : 'เปิดเล่นไม่ได้'}`, false);
      } catch (e) { add('record-sample', false, e, false); }
    }
    add('webrtc', typeof RTCPeerConnection === 'function', '', false);
    add('getUserMedia', !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia), '', false);
    add('webaudio', typeof (window.AudioContext || window.webkitAudioContext) === 'function', '', false);
    add('encoder', !!info.encoder, (info.encoder || 'ไม่ทราบ') + (info.encoderNote ? ` · ฮาร์ดแวร์ใช้ไม่ได้: ${info.encoderNote}` : ''), false);
    // ระยะ 7: วาด Program ในเธรดแยก / WebGPU ได้ไหมบนเครื่องนี้ (รายงานอย่างเดียว ไม่ทำให้ self-test ไม่ผ่าน)
    // Android: ข้ามไว้ก่อน — emulator ใน CI ค้างทั้งหน้าระหว่างตรวจ (ไม่เกี่ยวกับการใช้งานจริง: แอปยังไม่ใช้การวาดในเธรดแยก)
    if (WM.renderProbe && !desktop.mobile) {
      progress.step = 'render-probe';
      try {
        const rp = await Promise.race([WM.renderProbe(), wait(20000).then(() => ({ ok: false, checks: [{ name: 'timeout', ok: false, detail: 'over 20 s' }] }))]);
        for (const c of rp.checks) add(`r7-${c.name}`, c.ok, c.detail, false);
        add('r7-worker-render', rp.ok, rp.ok ? 'Program can render in a worker' : 'worker rendering not usable — main-thread path stays', false);
        // ลองสวิตช์ “วาดภาพในเธรดแยก” ของจริง 3 วินาที (บังคับใช้ GPU ชั่วคราว) แล้วคืนค่าเดิม — ดูว่าเครื่องนี้ใช้ได้และเร็วแค่ไหน
        const w = window.webmix;
        if (rp.ok && w && w.workerRender && w.workerRender.canUse()) {
          progress.step = 'worker-render';
          const prevR = w.settings.renderer, prevW = w.settings.workerRender;
          try {
            w.setRenderer('gpu');
            await wait(1500);
            const f0 = w.perf().frameNo, t0 = performance.now(); await wait(2000);
            const mainFps = (w.perf().frameNo - f0) / ((performance.now() - t0) / 1000);
            w.settings.workerRender = true;
            await w.workerRender.apply();
            const g = w.gpu;
            if (g && g.remote) {
              await wait(1000);
              const n0 = g.frames, t1 = performance.now(); await wait(3000);
              const wfps = (g.frames - n0) / ((performance.now() - t1) / 1000);
              add('r7-worker-live', wfps > 5 && w.gpu === g, `worker ${wfps.toFixed(1)} fps (page GPU ${mainFps.toFixed(1)} fps) · ${g.lastMs.toFixed(1)} ms round trip · ${g.rendererName}`, false);
            } else add('r7-worker-live', false, `did not start: ${w.workerRender.failed || 'unknown'}`, false);
          } catch (e) { add('r7-worker-live', false, e, false); }
          w.settings.workerRender = prevW;
          await w.workerRender.apply();
          w.setRenderer(prevR);
        }
      } catch (e) { add('r7-worker-render', false, e, false); }
    }
    if (info.selftestStream && info.gateway) { progress.step = 'สตรีม'; await streamTest(info, add, wait); }
    // ความเร็ววาดภาพของสตูดิโอบนเครื่องนี้ (ใช้ดูว่าเครื่องวาดทันเฟรมเรตไหม)
    const pf = window.webmix && window.webmix.perf ? window.webmix.perf() : null;
    if (pf) add('render', true, `${window.webmix.renderer ? window.webmix.renderer.active : ''} · ${pf.fps ? pf.fps.toFixed(1) : '-'} fps · ${pf.renderMs.toFixed(1)} ms/เฟรม · ${pf.inputs} แหล่งภาพ`, false);

    return { ok: checks.every(c => c.ok || !c.required), ua: navigator.userAgent, checks };
  }

  /* สตรีมจริงผ่าน Gateway ในแอป: ภาพเคลื่อนไหว 720p + เสียง → ffmpeg ของแอป → ปลายทาง RTMP/SRT ที่ CI เปิดรอรับ
     (เส้นทางเดียวกับปุ่มสตรีมในหน้า WebMix) */
  async function streamTest(info, add, wait) {
    const types = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm', 'video/mp4'];
    // เส้นทางเดียวกับแอป: H.264 จาก WebCodecs (ชิปของเครื่อง) ส่งต่อโดย Gateway ไม่เข้ารหัสซ้ำ
    // ใช้เกณฑ์เดียวกับแอป: รองรับ และเข้ารหัสทันเฟรมเรต (วัดจริง) · คอมพิวเตอร์ต้องเป็นชิปเข้ารหัส (prefer-hardware) เหมือนในแอป
    const hw = !desktop.mobile;
    const supported = !!(WM.wcrec && await WM.wcrec.avcSupported(1280, 720, 30, 2500000, hw));
    const bench = supported ? await WM.wcrec.avcBenchmark(1280, 720, 30, 2500000, 2500, hw) : { ok: false, fps: 0 };
    const vcopy = bench.ok;
    const probe = !vcopy && WM.wcrec && WM.wcrec.avcProbe ? ` · ลอง: ${await WM.wcrec.avcProbe(1280, 720, 30, 2500000)}` : '';
    add('webcodecs-h264', vcopy, !supported ? `ไม่รองรับ (VideoEncoder: ${typeof VideoEncoder}) — Gateway เข้ารหัสเอง${probe}`
      : vcopy ? `เข้ารหัส H.264 ด้วยชิปของเครื่องได้ ${bench.fps} fps` : `รองรับแต่ช้า (${bench.fps} fps) — Gateway เข้ารหัสเอง${probe}`, false);
    const useWc = vcopy || (WM.wcrec && WM.wcrec.preferred());
    const type = useWc ? 'webcodecs' : typeof MediaRecorder === 'function' ? types.find(t => MediaRecorder.isTypeSupported(t)) : '';
    if (!type) { add('stream', false, 'ไม่มี MediaRecorder / WebCodecs'); return; }
    const canvas = document.createElement('canvas');
    canvas.width = 1280; canvas.height = 720;
    const g = canvas.getContext('2d');
    let n = 0;
    // วาดด้วยตัวจับเวลาใน Worker แบบเดียวกับแอป — ตอนปิดจอ setInterval ของหน้าเว็บถูกลดเหลือวินาทีละครั้ง
    const draw = () => {
      g.fillStyle = `hsl(${(n * 6) % 360} 70% 45%)`; g.fillRect(0, 0, 1280, 720);
      g.fillStyle = '#fff'; g.font = 'bold 96px sans-serif'; g.fillText(`WebMix ${n++}`, 80 + (n * 8) % 600, 380);
    };
    const stopDraw = WM.wcrec ? WM.wcrec.every(draw, 33) : (id => () => clearInterval(id))(setInterval(draw, 33));
    // ค้างสตรีมไว้กี่วินาที (ทดสอบไลฟ์เบื้องหลัง): ส่งมาท้าย URL "#hold=45" — ค่าเดียวกับ URL จึงมาถึงพร้อมกันเสมอ
    const holdTag = /#hold=(\d+)$/.exec(info.selftestStream || '');
    const hold = holdTag ? Math.min(600, +holdTag[1]) : info.selftestHold || 0;
    const streamUrl = (info.selftestStream || '').replace(/#hold=\d+$/, '');
    const stream = useWc ? null : canvas.captureStream(30);
    let actx = null, osc = null;
    try {
      actx = new (window.AudioContext || window.webkitAudioContext)();
      osc = actx.createOscillator(); const dst = actx.createMediaStreamDestination();
      osc.connect(dst); osc.start();
      if (stream) dst.stream.getAudioTracks().forEach(t => stream.addTrack(t));
      actx.resume().catch(() => {});
    } catch (e) {}
    const url = `${info.gateway.url}&fps=30&vb=2500&res=720${vcopy ? '&vcopy=1' : ''}`;
    const statuses = [];
    let live = false, error = '', encoder = null, mimeUsed = type;
    // บันทึกเหตุการณ์ระหว่างค้างสตรีม (ทดสอบไลฟ์เบื้องหลัง) — ถ้าสตรีมหยุดก่อนเวลา CI จะได้รู้ว่าฝั่งไหนหยุด
    const t0 = performance.now(), sec = () => ((performance.now() - t0) / 1000).toFixed(1);
    const events = [];
    let lastSend = 0, sentBytes = 0;
    const note = e => { if (events.length < 40) events.push(`${sec()}s ${e}`); };
    if (hold) document.addEventListener('visibilitychange', () => note('visibility=' + document.visibilityState));
    await new Promise(resolve => {
      let rec = null;
      const ws = new WebSocket(url);
      const finish = () => {
        if (rec) mimeUsed = rec.mimeType + (rec.droppedFrames ? ` · ทิ้ง ${rec.droppedFrames} เฟรม` : '') + (rec.encoderRestarts ? ` · เริ่มตัวเข้ารหัสใหม่ ${rec.encoderRestarts} ครั้ง` : '');
        try { rec && rec.state !== 'inactive' && rec.stop(); } catch (e) {}
        try { ws.send(JSON.stringify({ type: 'stop', id: 'selftest' })); } catch (e) {}
        setTimeout(() => { try { ws.close(); } catch (e) {} resolve(); }, 1500);
      };
      const timer = setTimeout(finish, 40000);
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'start', destinations: [{ id: 'selftest', name: 'selftest', url: streamUrl }] }));
        // เหมือนแอปจริง: เปิดบริการเบื้องหน้าทันทีที่เริ่มสตรีม (ระหว่างที่แอปยังอยู่บนหน้าจอ — Android ไม่ให้เริ่มจากเบื้องหลัง)
        if (hold && desktop.mobile) desktop.setLive(true, 'ทดสอบไลฟ์เบื้องหลัง');
        rec = useWc
          ? WM.wcrec.recorder({ canvas, audioNode: osc, fps: 30, videoBitsPerSecond: 2500000, audioBitsPerSecond: 128000, preferAvc: true, requireAvc: vcopy, constantBitrate: vcopy, requireHw: vcopy && hw })
          : new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 2500000 });
        rec.ondataavailable = e => { if (e.data.size && ws.readyState === 1) { ws.send(e.data); lastSend = performance.now(); sentBytes += e.data.size; } };
        rec.onrestart = e => note('encoder restart ' + (e && e.message || ''));
        if (rec.addEventListener) { rec.addEventListener('stop', () => note('recorder stop')); rec.addEventListener('error', ev => note('recorder error ' + (ev.error && ev.error.message || ''))); }
        rec.start(1000);
      };
      ws.onmessage = ev => {
        if (typeof ev.data !== 'string') return;
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.encoder) encoder = m.encoder;
        if (m.type === 'error') error = m.message;
        for (const d of m.destinations || []) {
          if (hold && d.state !== statuses[statuses.length - 1]) note(`dest ${d.state}${d.message ? ' ' + d.message.slice(0, 120) : ''}`);
          statuses.push(d.state);
          if (d.state === 'error') error = d.message;
          // LIVE แล้วส่งต่ออีก 8 วินาทีให้ปลายทางได้ไฟล์ที่ตรวจได้ (หรือค้างไว้ตาม selftestHold พร้อมเปิดบริการเบื้องหน้า
          // เหมือนตอนไลฟ์จริง — CI กดปุ่มโฮมและปิดจอระหว่างนี้)
          if (d.state === 'live' && !live) {
            live = true; clearTimeout(timer);
            setTimeout(finish, hold ? hold * 1000 : 8000);
          }
        }
      };
      ws.onclose = ev => { note(`ws close ${ev.code} ${ev.reason || ''}`); if (!live && !error) error = `gateway ปิดการเชื่อมต่อ (${ev.code} ${ev.reason || ''})`; };
    });
    stopDraw();
    if (hold && desktop.mobile) desktop.setLive(false, '');
    if (stream) stream.getTracks().forEach(t => t.stop());
    if (actx) actx.close().catch(() => {});
    const speed = (encoder ? ` · encoder ${encoder.speed}x ${encoder.fps} fps` : '')
      + (hold ? ` · hold ${hold}s · ส่ง ${(sentBytes / 1e6).toFixed(1)} MB ครั้งสุดท้ายที่ ${lastSend ? ((lastSend - t0) / 1000).toFixed(1) : '-'}s · ${events.join(' | ')}` : '');
    add('stream', live, live ? `LIVE ผ่าน ${vcopy ? 'H.264 จาก WebCodecs (ไม่เข้ารหัสซ้ำ)' : info.encoder} (${mimeUsed}${useWc ? ' · WebCodecs' : ''})${speed}` : (error || `ไม่ขึ้น LIVE (${statuses.slice(-5).join(',')})`));
  }

  // Linux: MediaRecorder ของ WebKitGTK เขียน MP4 ที่เสีย — แอปใช้ WebCodecs + ตัวเขียน WebM เอง (wcrec.js) แทน
  // WebKitGTK รุ่นเก่าที่ไม่มี WebCodecs ยังบันทึก/สตรีมไม่ได้ → แจ้งผู้ใช้
  desktop.ready.then(info => {
    if (!info || info.os !== 'linux' || info.selftest || (WM.wcrec && WM.wcrec.hasApi())) return;
    setTimeout(() => WM.toast && WM.toast('WebKitGTK ในเครื่องนี้ไม่มี WebCodecs จึงบันทึก/สตรีมไม่ได้ — อัปเดตระบบ (WebKitGTK 2.44 ขึ้นไป) หรือใช้หน้าเว็บ WebMix ใน Chrome', 'warn', 12000), 1500);
  });

  desktop.ready.then(async info => {
    if (!info || !info.selftest) return;
    if (document.readyState !== 'complete') await new Promise(r => window.addEventListener('load', r, { once: true }));
    let report;
    // ค้างเกิน 150 วินาที (ตัวเข้ารหัส/ไฟล์ไม่ตอบ): ส่งผลเท่าที่ได้พร้อมขั้นที่ค้าง แทนที่ CI จะไม่ได้อะไรเลย
    const stuck = new Promise(r => setTimeout(() => r({ ok: false, error: `ค้างที่ขั้น "${progress.step}" เกิน 150 วินาที`, ua: navigator.userAgent, checks: progress.checks }), 150000));
    try { report = await Promise.race([selfTest(info), stuck]); } catch (e) { report = { ok: false, error: String(e), checks: progress.checks }; }
    invoke('selftest_report', { report });
  });

  WM.desktop = desktop;
})(window.WebMix = window.WebMix || {});
