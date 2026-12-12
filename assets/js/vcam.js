/* กล้องเสมือน "WebMix Camera" (แอปบนคอมพิวเตอร์): ส่งภาพ Program ทีละเฟรมไปให้แอปสร้างเป็นกล้อง
   แล้วเลือกกล้องนี้ใน Zoom / Teams / Meet / OBS ได้เหมือนเว็บแคม · ย่อภาพตามขนาดที่เลือก (ค่าเริ่มต้น 1280×720)
   ส่งไม่ทัน (เฟรมก่อนยังไม่เสร็จ) → ข้ามเฟรม ไม่ให้งานค้างสะสม */
(function (WM) {
  'use strict';
  WM.createVcam = function (studio) {
    const SIZES = { '640x360': [640, 360], '1280x720': [1280, 720], '1920x1080': [1920, 1080] };
    const vcam = { running: false, device: '', size: '1280x720', fps: 30, sent: 0, skipped: 0, error: '' };
    let cv = null, g = null, timer = 0, busy = false;
    const desktop = () => studio.desktop && !studio.desktop.mobile ? studio.desktop : null;

    async function info() {
      const d = desktop();
      if (!d || !d.vcamInfo) return { supported: false, device: '', reason: 'กล้องเสมือนใช้ได้ในแอป WebMix Pro บนคอมพิวเตอร์', running: false };
      return d.vcamInfo();
    }
    function pump() {
      if (!vcam.running) return;
      if (busy) { vcam.skipped++; return; }
      const src = studio.pgmCanvas;
      g.drawImage(src, 0, 0, cv.width, cv.height);
      const px = g.getImageData(0, 0, cv.width, cv.height).data;
      if (WM.readback) WM.readback.count('getImageData');
      busy = true;
      desktop().vcamFrame(new Uint8Array(px.buffer, px.byteOffset, px.byteLength))
        .then(alive => { vcam.sent++; if (alive === false) stop(); })
        .catch(e => { vcam.error = String(e && e.message || e); stop(); studio.toast(`กล้องเสมือนหยุด: ${vcam.error}`, 'error', 7000); })
        .finally(() => { busy = false; });
    }
    async function start(size = vcam.size, fps = vcam.fps) {
      const d = desktop();
      if (!d) throw new Error('กล้องเสมือนใช้ได้ในแอป WebMix Pro บนคอมพิวเตอร์');
      const [w, h] = SIZES[size] || SIZES['1280x720'];
      vcam.device = await d.vcamStart(w, h, fps);
      vcam.size = size; vcam.fps = fps; vcam.sent = 0; vcam.skipped = 0; vcam.error = '';
      cv = document.createElement('canvas'); cv.width = w; cv.height = h;
      g = cv.getContext('2d', { willReadFrequently: true });
      vcam.running = true;
      clearInterval(timer); timer = setInterval(pump, 1000 / fps);
      return vcam.device;
    }
    function stop() {
      vcam.running = false;
      clearInterval(timer); timer = 0;
      const d = desktop(); if (d) d.vcamStop();
    }
    // Windows: ลงทะเบียนกล้องครั้งแรก — แจ้งผลเอง
    async function install() {
      const d = desktop();
      try { await d.vcamInstall(); studio.toast('ติดตั้งกล้องเสมือนแล้ว — กดเปิดกล้องเสมือนได้เลย', 'success', 6000); return true; } catch (e) { studio.toast(`ติดตั้งกล้องเสมือนไม่สำเร็จ: ${e && e.message || e}`, 'error', 8000); return false; }
    }
    return { vcam, vcamInfo: info, vcamStart: start, vcamStop: stop, vcamInstall: install, VCAM_SIZES: Object.keys(SIZES) };
  };
})(window.WebMix = window.WebMix || {});
