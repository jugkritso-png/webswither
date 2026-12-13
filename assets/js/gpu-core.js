/* WebMix — แกนวาดภาพด้วยการ์ดจอ (WebGL): shader, texture, วาดสี่เหลี่ยมพร้อมคีย์ / ครอป / ความทึบ / ปรับสี
   ไม่แตะ DOM — ใช้ได้ทั้งในหน้าเว็บ (gpu.js) และใน Worker (วาด Program ในเธรดแยก, ระยะ 7)
   WebMixGpuCore(gl, canvas) → api หรือ null ถ้าคอมไพล์ shader ไม่ได้ */
(function (G) {
  'use strict';
  G.WebMixGpuCore = function (gl, canvas) {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const rendererName = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
      return sh;
    };
    let prog;
    try {
      prog = gl.createProgram();
      gl.attachShader(prog, compile(gl.VERTEX_SHADER, `
        attribute vec2 a;uniform vec4 rect;uniform vec4 uv;uniform vec2 res;varying vec2 v;
        void main(){vec2 p=rect.xy+a*rect.zw;vec2 c=p/res*2.0-1.0;gl_Position=vec4(c.x,-c.y,0.0,1.0);v=mix(uv.xy,uv.zw,a);}`));
      gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, `precision mediump float;
        uniform sampler2D tex;uniform highp vec2 ds;uniform float alpha;uniform float key;uniform float hard;uniform float soft;uniform float solid;uniform vec4 color;uniform vec4 cc;varying vec2 v;
        void main(){
          if(solid>0.5){gl_FragColor=vec4(color.rgb,color.a*alpha);return;}
          // ย่อภาพคุณภาพสูง: ภาพต้นฉบับใหญ่กว่าพื้นที่วาด → เฉลี่ย 4 จุด (แต่ละจุดเฉลี่ย 2×2 พิกเซลอยู่แล้ว) ลดรอยหยัก/ภาพสั่น
          vec4 c=ds.x>0.0?(texture2D(tex,v+vec2(-ds.x,-ds.y))+texture2D(tex,v+vec2(ds.x,-ds.y))+texture2D(tex,v+vec2(-ds.x,ds.y))+texture2D(tex,v+vec2(ds.x,ds.y)))*0.25:texture2D(tex,v);
          if(key>0.5){
            float blue=key>1.5?1.0:0.0;
            float k=mix(c.g,c.b,blue);
            float o=mix(max(c.r,c.b),max(c.r,c.g),blue);
            float d=k-o;
            if(d>0.0){c.a*=1.0-smoothstep(soft,hard,d);if(blue>0.5){c.b=o;}else{c.g=o;}}
          }
          // ปรับสี: ความสว่าง (คูณ) · คอนทราสต์ (รอบ 0.5) · ความอิ่มสี · อุณหภูมิสี (อุ่น +, เย็น −) — เหมือน CSS filter
          c.rgb*=cc.x;
          c.rgb=(c.rgb-0.5)*cc.y+0.5;
          float l=dot(c.rgb,vec3(0.2126,0.7152,0.0722));
          c.rgb=mix(vec3(l),c.rgb,cc.z);
          c.rgb+=vec3(0.08,0.02,-0.08)*cc.w;
          gl_FragColor=vec4(clamp(c.rgb,0.0,1.0),c.a*alpha);
        }`));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
    } catch (e) { console.warn('GPU compositor unavailable', e); return null; }
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const aLoc = gl.getAttribLocation(prog, 'a');
    gl.enableVertexAttribArray(aLoc);
    gl.vertexAttribPointer(aLoc, 2, gl.FLOAT, false, 0, 0);
    const U = {};
    for (const n of ['rect', 'uv', 'ds', 'res', 'tex', 'alpha', 'key', 'hard', 'soft', 'solid', 'color', 'cc']) U[n] = gl.getUniformLocation(prog, n);
    gl.uniform1i(U.tex, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

    const textures = new Map(); // key → { tex, w, h, stamp, frame }
    let lost = false;
    if (canvas.addEventListener) canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); lost = true; });

    const api = {
      hq: true,
      canvas, rendererName,
      software: /swiftshader|llvmpipe|softpipe|software|basic render/i.test(rendererName),
      get ok() { return !lost && !gl.isContextLost(); },
      get textureCount() { return textures.size; },
      ensureSize(w, h) { if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; } },
      // เริ่มวาดลงพื้นที่ w×h มุมซ้ายบนของ canvas (ล้างทั้ง canvas)
      // oy = เริ่มที่แถว oy จากขอบบน แทน: ล้างเฉพาะพื้นที่นั้น (ใช้วาด Program + Preview ลง canvas เดียวกันใน Worker)
      begin(w, h, oy) {
        const y = canvas.height - (oy || 0) - h;
        gl.viewport(0, y, w, h);
        gl.uniform2f(U.res, w, h);
        if (oy === undefined) gl.disable(gl.SCISSOR_TEST);
        else { gl.enable(gl.SCISSOR_TEST); gl.scissor(0, y, w, h); }
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      },
      entry(key) {
        let e = textures.get(key);
        if (!e) {
          const tex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          e = { tex, w: 0, h: 0, stamp: null, frame: -1 };
          textures.set(key, e);
        }
        return e;
      },
      upload(e, src, w, h) {
        gl.bindTexture(gl.TEXTURE_2D, e.tex);
        try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src); } catch (err) { return false; }
        e.w = w; e.h = h;
        return true;
      },
      // วาด texture ลงสี่เหลี่ยม r โดยใช้ส่วน uv ของภาพ
      // cc = { b: ความสว่าง, c: คอนทราสต์, s: ความอิ่มสี, t: อุณหภูมิสี } (ไม่ส่ง = ไม่ปรับ)
      quad(e, r, uv, alpha = 1, key = null, cc = null) {
        if (r.w <= 0 || r.h <= 0 || alpha <= 0) return;
        gl.bindTexture(gl.TEXTURE_2D, e.tex);
        gl.uniform4f(U.cc, cc ? cc.b : 1, cc ? cc.c : 1, cc ? cc.s : 1, cc ? cc.t : 0);
        gl.uniform1f(U.solid, 0);
        gl.uniform4f(U.rect, r.x, r.y, r.w, r.h);
        gl.uniform4f(U.uv, uv[0], uv[1], uv[2], uv[3]);
        // ระยะห่างของจุดเฉลี่ย = ¼ ของพื้นที่ภาพต้นฉบับต่อ 1 พิกเซลที่วาด · ย่อไม่ถึง 1.4 เท่า → อ่านจุดเดียวเหมือนเดิม
        const du = (uv[2] - uv[0]) / r.w, dv = (uv[3] - uv[1]) / r.h;
        if (api.hq && e.w && Math.abs(du) * e.w > 1.4) gl.uniform2f(U.ds, du * 0.25, dv * 0.25); else gl.uniform2f(U.ds, 0, 0);
        gl.uniform1f(U.alpha, alpha);
        gl.uniform1f(U.key, key ? (key.color === 'blue' ? 2 : 1) : 0);
        if (key) { gl.uniform1f(U.hard, key.tolerance / 255); gl.uniform1f(U.soft, key.tolerance * 0.5 / 255); }
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      },
      solid(r, rgba, alpha = 1) {
        if (r.w <= 0 || r.h <= 0 || alpha <= 0) return;
        gl.uniform1f(U.solid, 1);
        gl.uniform4f(U.rect, r.x, r.y, r.w, r.h);
        gl.uniform4f(U.color, rgba[0], rgba[1], rgba[2], rgba[3]);
        gl.uniform1f(U.alpha, alpha);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      },
      drop(id) {
        for (const [k, e] of textures) if (k.endsWith(':' + id)) { gl.deleteTexture(e.tex); textures.delete(k); }
      },

      /* ---- ภาพสำหรับเอาต์พุตเสริม / NDI: วาดลง texture ของตัวเอง (FBO) แล้วแปลง + อ่านกลับในบริบทเดียวกัน ----
         ไม่ต้องส่งภาพ Program ข้ามไปบริบท WebGL อื่น (Mac/Linux ต้องอ่านกลับก่อนทุกครั้ง)
         texture ทั้งหมดในส่วนนี้เก็บแถวล่างของภาพไว้ก่อน (แบบเฟรมบัฟเฟอร์) — quad(e, r, FLIP) วาดกลับหัวให้ตรง */
      FLIP: [0, 1, 1, 0],
      // คัดลอกภาพที่วาดไว้มุมซ้ายบน w×h ของ canvas ไปเก็บเป็น texture (บน GPU ล้วน)
      grab(key, w, h) {
        const e = api.entry(key);
        gl.bindTexture(gl.TEXTURE_2D, e.tex);
        gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB, 0, canvas.height - h, w, h, 0);
        e.w = w; e.h = h;
        return e;
      },
      // ส่งภาพ (เช่น canvas Program ตอนวาดด้วย CPU) ขึ้นเป็น texture แบบแถวล่างก่อน ให้ใช้กับ packRead ได้
      uploadFlipped(e, src, w, h) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        try { return api.upload(e, src, w, h); } finally { gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); }
      },
      // เริ่มวาดลง texture ขนาด w×h แทน canvas · alpha = พื้นโปร่งใส (ผสมสีแบบ premultiplied — ตอนอ่านกลับค่อยแปลงคืน)
      target(key, w, h, alpha) {
        let t = targets.get(key);
        if (!t) { t = { e: api.entry('rt:' + key), fb: gl.createFramebuffer(), w: 0, h: 0 }; targets.set(key, t); }
        if (t.w !== w || t.h !== h) {
          gl.bindTexture(gl.TEXTURE_2D, t.e.tex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.e.tex, 0);
          t.w = t.e.w = w; t.h = t.e.h = h;
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb);
        gl.disable(gl.SCISSOR_TEST);
        gl.viewport(0, 0, w, h);
        gl.uniform2f(U.res, w, h);
        gl.clearColor(0, 0, 0, alpha ? 0 : 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (alpha) gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        t.e.alpha = !!alpha;
        return t.e;
      },
      // กลับไปวาดลง canvas
      endTarget() {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      },
      // วาด texture ของ target/grab ลงมุมซ้ายบนของ canvas (ใช้กับหน้าต่างจอภายนอก) · คืน false ถ้า canvas เล็กไป
      show(e, w, h) {
        if (w > canvas.width || h > canvas.height) return false;
        api.begin(w, h);
        api.quad(e, { x: 0, y: 0, w, h }, api.FLIP);
        return true;
      },
      /* แปลง texture src (w×h แถวล่างก่อน) เป็น UYVY 4:2:2 BT.709 ช่วงจำกัด หรือ BGRA (มี alpha) แล้วอ่านกลับ
         async (WebGL2): PBO + fence — คืนเฟรมก่อนหน้าที่อ่านเสร็จแล้ว (ช้ากว่าภาพจริง 1 เฟรม) ไม่หยุดรอ GPU
         tag: เรียกซ้ำด้วย tag เดิม (เฟรมเดียวกัน) → คืนผลเดิม ไม่อ่านซ้ำ — ผู้ใช้หลายรายใช้ภาพเดียวกันได้
         คืน { data, w, h, bgra, refs } หรือ null · ผู้ใช้ที่ส่งภาพแบบรอผล: refs++ ระหว่างส่ง แล้ว refs-- (บัฟเฟอร์นั้นจะไม่ถูกเขียนทับ) */
      packRead(key, src, w, h, bgra, async, tag) {
        let pk = packs.get(key);
        if (!pk) { pk = { e: api.entry('pk:' + key), fb: gl.createFramebuffer(), ow: 0, h: 0, bufs: [], tag: undefined, res: null, pbo: null }; packs.set(key, pk); }
        if (tag !== undefined && pk.tag === tag) return pk.res;
        const P = packProg();
        if (!P) return null;
        pk.tag = tag; pk.res = null;
        const ow = bgra ? w : w >> 1, n = ow * h * 4;
        const useAsync = async && gl2;
        if (!useAsync && pk.pbo) dropPbo(pk);
        if (useAsync) pk.res = collect(pk);
        // ช่องที่จะเขียนยังรอ GPU อ่านเฟรมเก่าไม่เสร็จ (GPU ช้ากว่า 2 เฟรม) → ข้ามเฟรมนี้ ไม่เขียนทับ
        // (เดิมลบ fence ที่รออยู่ทิ้งทุกเฟรม — GPU ช้าเมื่อไรภาพหยุดส่งเลย)
        if (useAsync && pk.pbo && pk.pbo.s[pk.pbo.i]) return pk.res;
        if (pk.ow !== ow || pk.h !== h) {
          gl.bindTexture(gl.TEXTURE_2D, pk.e.tex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, ow, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          gl.bindFramebuffer(gl.FRAMEBUFFER, pk.fb);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pk.e.tex, 0);
          pk.ow = ow; pk.h = h;
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, pk.fb);
        gl.disable(gl.SCISSOR_TEST);
        gl.disable(gl.BLEND);
        gl.viewport(0, 0, ow, h);
        gl.useProgram(P.prog);
        gl.bindTexture(gl.TEXTURE_2D, src.tex);
        gl.uniform2f(P.sz, src.w, src.h);
        gl.uniform1f(P.mode, bgra ? (src.alpha ? 2 : 1) : 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        try {
          if (useAsync) {
            let pb = pk.pbo;
            if (!pb) pb = pk.pbo = { b: [gl.createBuffer(), gl.createBuffer()], n: [0, 0], s: [null, null], m: [null, null], i: 0 };
            const i = pb.i;
            if (pb.s[i]) { gl.deleteSync(pb.s[i]); pb.s[i] = null; }
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb.b[i]);
            if (pb.n[i] !== n) { gl.bufferData(gl.PIXEL_PACK_BUFFER, n, gl.STREAM_READ); pb.n[i] = n; }
            gl.readPixels(0, 0, ow, h, gl.RGBA, gl.UNSIGNED_BYTE, 0);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            pb.s[i] = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
            pb.m[i] = { w, h, bgra: !!bgra };
            pb.i = i ^ 1;
            gl.flush();
          } else {
            const f = freeBuf(pk, n);
            if (f) {
              gl.readPixels(0, 0, ow, h, gl.RGBA, gl.UNSIGNED_BYTE, f.data);
              f.w = w; f.h = h; f.bgra = !!bgra;
              pk.res = f;
            }
          }
          if (api.onRead) api.onRead();
        } finally {
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.useProgram(prog);
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        }
        return pk.res;
      },
      // ลบ target / ตัวอ่านภาพของ key นั้น (ปิดเอาต์พุต)
      dropOut(key) {
        const t = targets.get(key);
        if (t) { gl.deleteFramebuffer(t.fb); gl.deleteTexture(t.e.tex); textures.delete('rt:' + key); targets.delete(key); }
        const pk = packs.get(key);
        if (pk) { dropPbo(pk); gl.deleteFramebuffer(pk.fb); gl.deleteTexture(pk.e.tex); textures.delete('pk:' + key); packs.delete(key); }
      },
      get gl2() { return gl2; },
      // แปลงภาพสำหรับเอาต์พุตได้ไหม (คอมไพล์ shader ครั้งแรกที่ถาม)
      get packOk() { return !!packProg(); }
    };

    const gl2 = typeof gl.fenceSync === 'function' && typeof gl.getBufferSubData === 'function';
    const targets = new Map(), packs = new Map();
    let pp = null;
    // shader แปลงภาพ: 0 = UYVY · 1 = BGRA · 2 = BGRA จาก texture แบบ premultiplied (แปลงคืนเป็นสีตรง)
    function packProg() {
      if (pp !== null) return pp;
      pp = false;
      try {
        const p = gl.createProgram();
        gl.attachShader(p, compile(gl.VERTEX_SHADER, 'attribute vec2 a;void main(){gl_Position=vec4(a*2.0-1.0,0.0,1.0);}'));
        gl.attachShader(p, compile(gl.FRAGMENT_SHADER, `#ifdef GL_FRAGMENT_PRECISION_HIGH
          precision highp float;
          #else
          precision mediump float;
          #endif
          uniform sampler2D tex;uniform vec2 sz;uniform float mode;
          vec4 px(float x,float y){return texture2D(tex,vec2(x+0.5,sz.y-0.5-y)/sz);}
          void main(){
            vec2 q=floor(gl_FragCoord.xy);
            if(mode>0.5){vec4 c=px(q.x,q.y);if(mode>1.5&&c.a>0.0)c.rgb=min(c.rgb/c.a,1.0);gl_FragColor=c.bgra;return;}
            vec3 a=px(q.x*2.0,q.y).rgb,b=px(q.x*2.0+1.0,q.y).rgb,c=(a+b)*0.5;
            const vec3 Y=vec3(0.1826,0.6142,0.0620);
            gl_FragColor=vec4(0.50196+dot(c,vec3(-0.1006,-0.3386,0.4392)),0.06275+dot(a,Y),0.50196+dot(c,vec3(0.4392,-0.3989,-0.0403)),0.06275+dot(b,Y));
          }`));
        gl.bindAttribLocation(p, aLoc, 'a');
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return pp;
        gl.useProgram(p);
        gl.uniform1i(gl.getUniformLocation(p, 'tex'), 0);
        pp = { prog: p, sz: gl.getUniformLocation(p, 'sz'), mode: gl.getUniformLocation(p, 'mode') };
      } catch (e) { console.warn('GPU output packer unavailable', e); }
      gl.useProgram(prog);
      return pp;
    }
    // บัฟเฟอร์ที่ไม่มีใครถือไว้ (สูงสุด 3 ใบต่อ key) · ทุกใบถูกถือ → null (ข้ามเฟรมนี้)
    function freeBuf(pk, n) {
      let f = pk.bufs.find(x => x.refs === 0 && x.data.length === n);
      if (!f) {
        pk.bufs = pk.bufs.filter(x => x.refs > 0 || x.data.length === n);
        if (pk.bufs.length >= 3) return null;
        f = { data: new Uint8Array(n), w: 0, h: 0, bgra: false, refs: 0 };
        pk.bufs.push(f);
      }
      return f;
    }
    function collect(pk) {
      const pb = pk.pbo;
      if (!pb) return null;
      for (const i of [pb.i, pb.i ^ 1]) {
        const sy = pb.s[i];
        if (!sy) continue;
        const st = gl.clientWaitSync(sy, 0, 0);
        if (st === gl.TIMEOUT_EXPIRED) return null;
        if (st === gl.WAIT_FAILED) { gl.deleteSync(sy); pb.s[i] = null; continue; }
        const f = freeBuf(pk, pb.n[i]);
        if (!f) return null;
        gl.deleteSync(sy); pb.s[i] = null;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb.b[i]);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, f.data);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        Object.assign(f, pb.m[i]);
        return f;
      }
      return null;
    }
    function dropPbo(pk) {
      const pb = pk.pbo;
      pk.pbo = null;
      if (!pb) return;
      for (const sy of pb.s) if (sy) gl.deleteSync(sy);
      for (const b of pb.b) gl.deleteBuffer(b);
    }
    return api;
  };
})(typeof self !== 'undefined' ? self : window);
