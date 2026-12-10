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

  Object.assign(WM, { createGpu });
})(window.WebMix);
