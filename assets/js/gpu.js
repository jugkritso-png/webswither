/* WebMix — ระบบวาดภาพด้วยการ์ดจอ (WebGL) ในหน้าเว็บ: สร้าง canvas + WebGL แล้วใช้แกนวาดภาพจาก gpu-core.js
   (แกนเดียวกันใช้ใน Worker ได้ — ระยะ 7 วาด Program ในเธรดแยก) */
(function (WM) {
  'use strict';

  const createGpu = () => {
    const canvas = document.createElement('canvas');
    let gl = null;
    try { gl = canvas.getContext('webgl', { alpha: false, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' }); } catch (e) {}
    if (!gl) return null;
    return window.WebMixGpuCore(gl, canvas);
  };

  /* นับการคัดลอกภาพข้าม GPU ↔ CPU ต่อเฟรม (WebMix.readback.snap()) — ใช้ดูว่าเอาต์พุตเสริม / NDI / คีย์ทำให้อ่านภาพกลับกี่ครั้ง
     readPixels = อ่านจาก GPU ตรง ๆ · getImageData = อ่านจาก canvas 2D · upload = ส่ง canvas เข้า WebGL อีกตัว (Mac/Linux มักต้องอ่านกลับก่อน)
     copy = คัดลอก canvas WebGL ลง canvas 2D (ปกติอยู่บน GPU) · ไม่สร้าง object ใหม่ทุกเฟรม */
  const KINDS = ['readPixels', 'getImageData', 'upload', 'copy'];
  const zero = () => ({ readPixels: 0, getImageData: 0, upload: 0, copy: 0 });
  const readback = {
    cur: zero(), last: zero(), sum: zero(), frames: 0,
    count(kind, n = 1) { this.cur[kind] += n; },
    frame() {
      for (const k of KINDS) { this.sum[k] += this.cur[k]; this.last[k] = this.cur[k]; this.cur[k] = 0; }
      this.frames++;
    },
    reset() { this.cur = zero(); this.last = zero(); this.sum = zero(); this.frames = 0; },
    // avg = ต่อเฟรม · perFrame = readPixels + getImageData + upload (ไม่รวม copy)
    snap() {
      const f = this.frames || 1, avg = {};
      for (const k of KINDS) avg[k] = this.sum[k] / f;
      return { frames: this.frames, last: { ...this.last }, avg, perFrame: avg.readPixels + avg.getImageData + avg.upload };
    }
  };

  Object.assign(WM, { createGpu, readback });
})(window.WebMix);
