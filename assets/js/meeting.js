/* ห้องประชุมออนไลน์ (Zoom / Google Meet / Microsoft Teams ฯลฯ)
   ส่งภาพ WebMix เข้าห้องประชุม: เปิดหน้าต่าง Program Output (ไม่มีแถบควบคุมบังภาพ) แล้วแชร์หน้าต่างนั้นในห้องประชุม
   ไม่ต้องติดตั้งกล้องเสมือน · ดึงห้องประชุมเข้า WebMix: จับภาพหน้าต่างห้องประชุมพร้อมเสียง หรือรับจาก Zoom ทาง RTMP */
(function (WM) {
  'use strict';
  const { $, esc } = WM;

  // ขั้นตอนแชร์หน้าต่างในแต่ละแอป · sound = วิธีส่งเสียงไปด้วย
  const APPS = {
    zoom: { name: 'Zoom', share: 'Zoom: กด Share Screen → เลือกหน้าต่าง “WebMix — Program Output”', sound: 'เสียง: ติ๊ก Share sound ก่อนกด Share · ติ๊ก Optimize for video clip ให้ภาพลื่น' },
    meet: { name: 'Google Meet', share: 'Google Meet: กด Present now (แชร์หน้าจอ) → A window (หน้าต่าง) → เลือก “WebMix — Program Output”', sound: 'เสียง: Meet ส่งเสียงไปกับการแชร์หน้าต่างไม่ได้ — พูดผ่านไมค์ตามปกติ หรือใช้ Chrome แชร์แท็บที่เปิด WebMix บนเว็บแล้วติ๊ก Share tab audio' },
    teams: { name: 'Microsoft Teams', share: 'Teams: กด Share → Window → เลือก “WebMix — Program Output”', sound: 'เสียง: เปิด Include computer sound' },
    other: { name: 'แอปอื่น ๆ', share: 'แอปอื่น ๆ: ใช้เมนูแชร์หน้าจอ แล้วเลือกหน้าต่าง “WebMix — Program Output” (ไม่ใช่ทั้งจอ)', sound: 'เสียง: ถ้าแอปมีตัวเลือก “แชร์เสียงคอมพิวเตอร์” ให้เปิด' }
  };

  WM.createMeeting = function (studio) {
    async function openMeetingDialog(app = 'zoom') {
      const steps = k => `<ol class="mt-steps">
          <li>กดปุ่ม “เปิดหน้าต่างสำหรับแชร์” ด้านล่าง — ลากไปจอที่สองได้ แต่ห้ามย่อหน้าต่างลง (ห้องประชุมจะได้ภาพดำ)</li>
          <li>${esc(APPS[k].share)}</li>
          <li>${esc(APPS[k].sound)}</li></ol>`;
      await studio.dialog({
        title: 'ห้องประชุมออนไลน์ — Zoom / Meet / Teams',
        wide: true,
        body: `
          <h3 class="set-h">กล้องเสมือน “WebMix Camera”</h3>
          <p class="note">เลือกกล้อง “WebMix Camera” ใน Zoom / Teams / Meet / OBS แล้วได้ภาพ Program เหมือนเว็บแคม — ล็อกอินและเข้าห้องประชุมในแอปนั้นตามปกติ</p>
          <div class="vc-row"><select class="select" data-vc-size>${studio.VCAM_SIZES.map(s => `<option value="${s}" ${s === studio.vcam.size ? 'selected' : ''}>${s.replace('x', '×')}</option>`).join('')}</select>
            <button type="button" class="btn btn-primary" data-vc="toggle" disabled>กำลังตรวจ…</button> <span class="vc-status note"></span> <button type="button" class="btn btn-sm vc-install" hidden>ติดตั้งกล้องเสมือน (ครั้งแรก)</button></div>
          <h3 class="set-h">ส่งภาพ WebMix เข้าห้องประชุม (แชร์หน้าต่าง)</h3>
          <p class="note">ผู้ร่วมประชุมเห็นภาพ Program (กราฟิก ไตเติล ภาพซ้อน ครบ) แทนการแชร์ทั้งจอ — ไม่ต้องติดตั้งโปรแกรมเพิ่ม</p>
          <div class="set-seg mt-apps">${Object.entries(APPS).map(([k, a]) => `<button type="button" data-mt-app="${k}" class="${k === app ? 'is-active' : ''}">${esc(a.name)}</button>`).join('')}</div>
          <div class="mt-howto">${steps(app)}</div>
          <p><button type="button" class="btn btn-primary" data-mt="share">เปิดหน้าต่างสำหรับแชร์</button></p>
          <h3 class="set-h">ดึงห้องประชุมเข้า WebMix</h3>
          <p class="note">ใช้ผู้ร่วมประชุมเป็นแหล่งภาพ แล้วไลฟ์ / บันทึก / ใส่ซีนได้เหมือนกล้อง</p>
          <p><button type="button" class="btn" data-mt="capture">เลือกหน้าต่างห้องประชุม (ภาพ + เสียง)</button>
             <button type="button" class="btn" data-mt="rtmp">รับจาก Zoom ทาง RTMP (ภาพคมกว่า)</button></p>
          <ul class="note mt-notes">
            <li>หน้าต่างห้องประชุม: ใช้ได้กับทุกแอป — เลือกหน้าต่าง Zoom / Meet / Teams แล้วเปิด “แชร์เสียง” (Mac ต้องอนุญาต “บันทึกหน้าจอ” ให้แอปนี้ในตั้งค่าระบบ)</li>
            <li>Zoom RTMP: เปิด Allow live streaming → Custom Live Streaming Service ในหน้าเว็บตั้งค่า Zoom · ระหว่างประชุมกด More → Live on Custom Live Streaming Service แล้ววาง URL และ Stream key จาก WebMix</li>
            <li>ฟังเสียงด้วยหูฟัง ไม่ให้เสียงห้องประชุมย้อนกลับเข้าไมค์ (เสียงสะท้อน)</li>
          </ul>`,
        actions: [{ label: 'ปิด', primary: true }],
        onOpen(modal) {
          const btn = $('[data-vc=toggle]', modal), st = $('.vc-status', modal);
          const paint = async () => {
            const i = await studio.vcamInfo();
            const on = studio.vcam.running;
            btn.disabled = !on && !i.device;
            btn.textContent = on ? 'หยุดกล้องเสมือน' : 'เริ่มกล้องเสมือน';
            btn.classList.toggle('btn-danger', on);
            st.textContent = on ? `กำลังส่งภาพไป ${studio.vcam.device}` : i.device ? `พร้อม · ${i.device}` : i.reason;
            const ins = $('.vc-install', modal);
            ins.hidden = !i.needs_install;
            ins.onclick = async () => { ins.disabled = true; await studio.vcamInstall(); ins.disabled = false; paint(); };
          };
          paint();
          btn.addEventListener('click', async () => {
            if (studio.vcam.running) { studio.vcamStop(); paint(); return; }
            btn.disabled = true;
            try { await studio.vcamStart($('[data-vc-size]', modal).value); studio.toast('เริ่มกล้องเสมือนแล้ว — เลือกกล้อง “WebMix Camera” ในแอปประชุม', 'success', 6000); } catch (err) { studio.toast(`เริ่มกล้องเสมือนไม่ได้: ${err && err.message || err}`, 'error', 7000); }
            paint();
          });
          modal.addEventListener('click', e => {
            const a = e.target.closest('[data-mt-app]');
            if (a) {
              modal.querySelectorAll('[data-mt-app]').forEach(b => b.classList.toggle('is-active', b === a));
              $('.mt-howto', modal).innerHTML = steps(a.dataset.mtApp);
              return;
            }
            const act = e.target.closest('[data-mt]')?.dataset.mt;
            if (act === 'share') studio.openOutputWindow({ clean: true });
            else if (act === 'capture') studio.addScreen(null, { name: 'MEETING', prefer: 'window' });
            else if (act === 'rtmp') studio.openRtmpInputDialog();
          });
        }
      });
    }
    return { openMeetingDialog };
  };
})(window.WebMix = window.WebMix || {});
