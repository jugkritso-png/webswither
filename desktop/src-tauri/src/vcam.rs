//! กล้องเสมือน "WebMix Camera": ส่งภาพ Program ไปเป็นกล้องของ Zoom / Teams / Meet / OBS ฯลฯ
//! หน้า WebMix ส่งเฟรม RGBA (ขนาดคงที่ตามที่ start) มาที่ vcam_frame ทีละเฟรม → ส่งต่อให้ตัวส่งของแต่ละระบบ
//!   Linux: v4l2loopback (/dev/videoN) ผ่าน ffmpeg (แปลงเป็น YUYV ที่ทุกแอปอ่านได้)
//!   Windows 11 / macOS: กำลังทำ (macOS ต้องเซ็นแอปด้วยบัญชี Apple Developer)
use super::{body_bytes, find_ffmpeg, AppState};
use tauri::ipc::Request;
use tauri::{AppHandle, State};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

#[derive(Default)]
pub struct Vcam {
    sink: Mutex<Option<Sink>>,
}

struct Sink {
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    frame_len: usize,
    device: String,
}

#[derive(serde::Serialize)]
pub struct VcamInfo {
    /// ระบบนี้มีตัวส่งกล้องเสมือนแล้วหรือยัง
    supported: bool,
    /// อุปกรณ์ที่จะใช้ (Linux: /dev/videoN) — ว่าง = ยังไม่พร้อม (ดู reason)
    device: String,
    /// ทำไมยังใช้ไม่ได้ / ต้องทำอะไรก่อน
    reason: String,
    running: bool,
}

/// Linux: หาอุปกรณ์ v4l2loopback (ชื่อที่ตั้งด้วย card_label หรือชื่อเริ่มต้นของโมดูล)
#[cfg(target_os = "linux")]
fn find_device() -> Result<String, String> {
    let mut found = Vec::new();
    if let Ok(dir) = std::fs::read_dir("/sys/class/video4linux") {
        for e in dir.flatten() {
            let name = std::fs::read_to_string(e.path().join("name")).unwrap_or_default();
            let name = name.trim().to_string();
            let dev = format!("/dev/{}", e.file_name().to_string_lossy());
            if name.contains("WebMix") {
                return Ok(dev);
            }
            if name.contains("Dummy") || name.to_lowercase().contains("loopback") {
                found.push(dev);
            }
        }
    }
    found.sort();
    found.into_iter().next().ok_or_else(|| {
        "ยังไม่มีกล้องเสมือนในเครื่อง — ติดตั้งครั้งเดียว: sudo apt install v4l2loopback-dkms แล้ว \
         sudo modprobe v4l2loopback card_label=\"WebMix Camera\" exclusive_caps=1"
            .into()
    })
}

#[cfg(not(target_os = "linux"))]
fn find_device() -> Result<String, String> {
    if cfg!(target_os = "macos") {
        Err("Mac: กล้องเสมือนต้องเซ็นแอปด้วยบัญชี Apple Developer — ระหว่างนี้ใช้ “ห้องประชุม → เปิดหน้าต่างสำหรับแชร์”".into())
    } else {
        Err("Windows: กล้องเสมือนกำลังพัฒนา — ระหว่างนี้ใช้ “ห้องประชุม → เปิดหน้าต่างสำหรับแชร์”".into())
    }
}

#[tauri::command]
pub async fn vcam_info(vcam: State<'_, Vcam>) -> Result<VcamInfo, String> {
    let running = vcam.sink.lock().await.is_some();
    Ok(match find_device() {
        Ok(device) => VcamInfo { supported: true, device, reason: String::new(), running },
        Err(reason) => VcamInfo { supported: cfg!(target_os = "linux"), device: String::new(), reason, running },
    })
}

/// เริ่มส่งภาพ: ขนาดเฟรม (คู่) และเฟรมเรต · เริ่มซ้ำ = ปิดตัวเดิมก่อน → ชื่ออุปกรณ์ที่ใช้
#[tauri::command]
pub async fn vcam_start(app: AppHandle, state: State<'_, AppState>, vcam: State<'_, Vcam>, width: u32, height: u32, fps: u32) -> Result<String, String> {
    if !(160..=3840).contains(&width) || !(90..=2160).contains(&height) || width % 2 != 0 || height % 2 != 0 || !(1..=60).contains(&fps) {
        return Err("ขนาดภาพหรือเฟรมเรตไม่ถูกต้อง".into());
    }
    let device = find_device()?;
    let (ffmpeg, _) = state.ffmpeg.get_or_init(|| find_ffmpeg(&app)).await.clone()?;
    stop(&vcam).await;
    let mut child = tokio::process::Command::new(&ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba"])
        .args(["-s", &format!("{width}x{height}"), "-r", &fps.to_string(), "-i", "-"])
        .args(["-f", "v4l2", "-pix_fmt", "yuyv422", &device])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("เปิดตัวส่งกล้องเสมือนไม่ได้: {e}"))?;
    let stdin = child.stdin.take().ok_or("no stdin")?;
    *vcam.sink.lock().await = Some(Sink { child, stdin, frame_len: (width * height * 4) as usize, device: device.clone() });
    Ok(device)
}

/// หนึ่งเฟรม RGBA (binary) · ขนาดไม่ตรง = ข้าม · ตัวส่งปิดไปแล้ว = แจ้งกลับให้หน้าเว็บหยุด
#[tauri::command]
pub async fn vcam_frame(vcam: State<'_, Vcam>, request: Request<'_>) -> Result<bool, String> {
    let data = body_bytes(&request)?;
    let mut guard = vcam.sink.lock().await;
    let Some(sink) = guard.as_mut() else { return Ok(false) };
    if data.len() != sink.frame_len {
        return Ok(true);
    }
    if let Err(e) = sink.stdin.write_all(&data).await {
        let dev = sink.device.clone();
        *guard = None;
        return Err(format!("ส่งภาพไป {dev} ไม่สำเร็จ: {e}"));
    }
    Ok(true)
}

#[tauri::command]
pub async fn vcam_stop(vcam: State<'_, Vcam>) -> Result<(), String> {
    stop(&vcam).await;
    Ok(())
}

async fn stop(vcam: &Vcam) {
    if let Some(mut s) = vcam.sink.lock().await.take() {
        let _ = s.stdin.shutdown().await;
        drop(s.stdin);
        if tokio::time::timeout(std::time::Duration::from_secs(2), s.child.wait()).await.is_err() {
            let _ = s.child.kill().await;
        }
    }
}
