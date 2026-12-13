/* WebMix — ส่วนกลางที่ทุกส่วนใช้ร่วมกัน: ตัวช่วยทั่วไป, localStorage, toast, กันจอดับ, ค่าการเชื่อมต่อ WebRTC */
window.WebMix = window.WebMix || {};
(function (WM) {
  'use strict';

  /* ------------------------------------------------------------------ utils */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const uid = () => Math.random().toString(36).slice(2, 10);
  const pad2 = n => String(n).padStart(2, '0');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = name => `<svg class="i"><use href="#i-${name}"/></svg>`;
  const fmtDuration = ms => {
    const t = Math.max(0, Math.floor(ms / 1000));
    return `${pad2(Math.floor(t / 3600))}:${pad2(Math.floor((t % 3600) / 60))}:${pad2(t % 60)}`;
  };
  const fmtBytes = b => b < 1048576 ? `${Math.round(b / 1024)} KB`
    : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`;
  const stamp = () => {
    const d = new Date();
    return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  };
  const easeInOut = t => t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  const easeOut = t => 1 - Math.pow(1 - t, 3);
  const isIOS = /iP(hone|od|ad)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  const FONT = 'Inter, "IBM Plex Sans Thai", system-ui, sans-serif';
  const MONO = '"JetBrains Mono", ui-monospace, monospace';

  // แอปบนคอมพิวเตอร์: เปิดหน้าต่าง "Save As" ของระบบ (WebView บน Mac ดาวน์โหลดแบบเบราว์เซอร์ไม่ได้)
  // คืน Promise → { path, dir } เมื่อบันทึกแล้ว · null เมื่อกดยกเลิกหรือบันทึกไม่สำเร็จ
  function downloadBlob(blob, filename) {
    const d = window.WebMix && window.WebMix.desktop;
    if (d && d.saveAs && !d.mobile) return d.saveAs(blob, filename).catch(e => { toast(`บันทึกไฟล์ไม่สำเร็จ: ${e && e.message || e}`, 'error', 6000); return null; });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    return Promise.resolve({ path: filename, dir: '' });
  }

  /* ---------------------------------------------------------------- storage */
  const store = {
    get(key, fallback) {
      try { const raw = localStorage.getItem('webmix:' + key); return raw == null ? fallback : JSON.parse(raw); }
      catch (e) { return fallback; }
    },
    set(key, value) { try { localStorage.setItem('webmix:' + key, JSON.stringify(value)); } catch (e) {} },
    raw(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
    setRaw(key, value) { try { localStorage.setItem(key, value); } catch (e) {} }
  };

  /* ---------------------------------------------------------------- toasts */
  // action = { label, run } → ปุ่มในข้อความ (เช่น "เลิกทำ")
  function toast(message, type = 'info', ms = 4200, action = null) {
    const box = $('#toasts');
    if (!box) return;
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    if (action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = action.label;
      btn.addEventListener('click', () => { action.run(); el.remove(); });
      el.classList.add('has-action');
      el.appendChild(btn);
    }
    box.appendChild(el);
    setTimeout(() => { el.classList.add('is-leaving'); setTimeout(() => el.remove(), 300); }, ms);
  }

  /* ---------------------------------------------------------- screen wake */
  let wakeLock = null, wantWakeLock = false;
  async function keepScreenOn(on) {
    wantWakeLock = on;
    try {
      if (on && !wakeLock && 'wakeLock' in navigator) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } else if (!on && wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch (e) {}
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && wantWakeLock) keepScreenOn(true);
  });

  /* ---------------------------------------------------- WebRTC signaling */
  // ข้อมูลเซิร์ฟเวอร์ที่ฝังในลิงก์/QR กล้องมือถือ (sig): PeerJS ของ Gateway + TURN แบบรหัสชั่วคราว
  // ไม่มี token ของ Gateway อยู่ในลิงก์ — มีแค่รหัส TURN ที่หมดอายุเอง
  const b64url = str => btoa(unescape(encodeURIComponent(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64url = str => decodeURIComponent(escape(atob(str.replace(/-/g, '+').replace(/_/g, '/'))));
  function peerOptionsFromSig(sig) {
    const iceServers = [];
    if (sig && sig.th) {
      const tp = sig.tp || 3478;
      iceServers.push({ urls: `stun:${sig.th}:${tp}` });
      if (sig.u) iceServers.push({ urls: [`turn:${sig.th}:${tp}?transport=udp`, `turn:${sig.th}:${tp}?transport=tcp`], username: sig.u, credential: sig.c });
    }
    iceServers.push({ urls: 'stun:stun.l.google.com:19302' });
    // ไม่มี TURN ของ Gateway → ใช้ TURN สาธารณะของ PeerJS สำรอง (คนละเครือข่าย / Wi-Fi ที่กั้นเครื่องในวงเดียวกัน)
    if (!sig || !sig.u) iceServers.push({ urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' });
    const config = { iceServers };
    // สำหรับทดสอบ: บังคับให้ส่งผ่าน TURN เท่านั้น (localStorage webmix:forceRelay = true)
    if (store.get('forceRelay', false)) config.iceTransportPolicy = 'relay';
    if (!sig || !sig.h) return { config };
    return { host: sig.h, port: sig.p, path: sig.pa || '/peerjs', secure: !!sig.s, config };
  }

  /* ------------------------------------------------- โหลดสคริปต์เมื่อใช้ */
  // ไม่ใส่ใน index.html เพื่อให้เปิดแอปเร็ว (ไม่รอเน็ต / ไม่โหลดของที่หน้านี้ไม่ใช้) — โหลดตอนจะใช้จริง
  const scripts = new Map();
  // ?v=<รุ่น> ของ core.js เอง (GitHub Pages ต่อท้ายไฟล์ใน index.html) ต่อให้ไฟล์ของเราที่โหลดทีหลังด้วย — ไม่ได้ไฟล์เก่าจากแคช
  const VER = (() => { try { return new URL(document.currentScript.src).search; } catch (e) { return ''; } })();
  function loadScript(src) {
    if (/^assets\//.test(src) && VER && !src.includes('?')) src += VER;
    if (!scripts.has(src)) {
      scripts.set(src, new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.async = false;   // หลายไฟล์ที่ขอพร้อมกันทำงานตามลำดับที่ขอ
        s.onload = () => resolve();
        s.onerror = () => { scripts.delete(src); s.remove(); reject(new Error('load failed: ' + src)); };
        document.head.appendChild(s);
      }));
    }
    return scripts.get(src);
  }
  // PeerJS (สัญญาณ WebRTC ของกล้องมือถือ/รีโมต/แขก) อยู่บนอินเทอร์เน็ต — ไม่ให้หน้าเว็บรอตอนเปิด
  // คืน true เมื่อมี window.Peer · โหลดไม่ได้ (ออฟไลน์) = false แล้วลองใหม่ได้ครั้งหน้า
  const PEERJS_SRC = 'https://unpkg.com/peerjs@1.5.2/dist/peerjs.min.js';
  function loadPeer(timeoutMs = 20000) {
    if (typeof window.Peer !== 'undefined') return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(typeof window.Peer !== 'undefined'), timeoutMs);
      loadScript(PEERJS_SRC).then(() => true, () => false).then(() => { clearTimeout(timer); resolve(typeof window.Peer !== 'undefined'); });
    });
  }
  // หน้ากล้องมือถือ (?call=) ใช้ caller.js + procam.js — หน้าสตูดิโอไม่ต้องโหลด · ตัวจริงเขียนทับ WM.initCaller เมื่อโหลดเสร็จ
  // ทดสอบประสิทธิภาพเครื่องนี้ (ตั้งค่า → ระบบและอัปเดต) ใช้ benchmark.js — ไม่โหลดจนกว่าจะกด
  const LAZY = { initCaller: ['assets/js/procam.js', 'assets/js/caller.js'], openBenchmark: ['assets/js/benchmark.js'] };
  for (const [name, files] of Object.entries(LAZY)) {
    const stub = function (...args) {
      return Promise.all(files.map(loadScript)).then(() => {
        if (WM[name] === stub) throw new Error(name + ' missing after load');
        return WM[name](...args);
      }, () => { toast('โหลดส่วนประกอบของหน้าไม่สำเร็จ — ตรวจการเชื่อมต่อแล้วรีเฟรช', 'error', 60000); });
    };
    if (!WM[name]) WM[name] = stub;
  }

  Object.assign(WM, { $, $$, clamp, uid, pad2, esc, icon, fmtDuration, fmtBytes, stamp, easeInOut, easeOut, isIOS, FONT, MONO,
    downloadBlob, store, toast, keepScreenOn, b64url, unb64url, peerOptionsFromSig, loadScript, loadPeer });
})(window.WebMix);
