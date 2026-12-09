//! กล้องเสมือน "WebMix Camera": ส่งภาพ Program ไปเป็นกล้องของ Zoom / Teams / Meet / OBS ฯลฯ
//! หน้า WebMix ส่งเฟรม RGBA (ขนาดคงที่ตามที่ start) มาที่ vcam_frame ทีละเฟรม → ส่งต่อให้ตัวส่งของแต่ละระบบ
//!   Linux: v4l2loopback (/dev/videoN) ผ่าน ffmpeg (แปลงเป็น YUYV ที่ทุกแอปอ่านได้)
//!   Windows: webmix-vcam.dll (Softcam, MIT — ตัวกรอง DirectShow) มากับแอป · ลงทะเบียนครั้งแรกด้วย regsvr32 (ขอสิทธิ์ผู้ดูแล)
//!   macOS: ต้องเซ็นแอปด้วยบัญชี Apple Developer ก่อน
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
    out: Out,
    frame_len: usize,
    width: usize,
    device: String,
}

enum Out {
    Ffmpeg {
        child: tokio::process::Child,
        stdin: tokio::process::ChildStdin,
    },
    #[cfg(windows)]
    Softcam {
        lib: &'static win::Softcam,
        cam: usize,
        bgr: Vec<u8>,
    },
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
    /// Windows: มีกล้องมากับแอปแต่ยังไม่ได้ลงทะเบียนกับระบบ → แสดงปุ่ม "ติดตั้งกล้องเสมือน"
    needs_install: bool,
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

#[cfg(windows)]
fn find_device_for(app: &AppHandle) -> Result<String, String> {
    let dll = win::dll_path(app)
        .ok_or("ไม่พบไฟล์กล้องเสมือน (webmix-vcam.dll) ในแอปนี้ — ติดตั้งแอปเวอร์ชันล่าสุด")?;
    if !win::registered() {
        return Err(format!(
            "ติดตั้งกล้องเสมือนครั้งแรก: กด “ติดตั้งกล้องเสมือน” แล้วกดอนุญาต (ต้องใช้สิทธิ์ผู้ดูแลเครื่อง) · {}",
            dll.display()
        ));
    }
    Ok("WebMix Camera".into())
}

#[cfg(not(any(target_os = "linux", windows)))]
fn find_device() -> Result<String, String> {
    Err(
        "Mac: กล้องเสมือนต้องเซ็นแอปด้วยบัญชี Apple Developer — ระหว่างนี้ใช้ “ห้องประชุม → เปิดหน้าต่างสำหรับแชร์”"
            .into(),
    )
}

#[cfg(not(windows))]
fn find_device_for(_app: &AppHandle) -> Result<String, String> {
    find_device()
}

#[tauri::command]
pub async fn vcam_info(app: AppHandle, vcam: State<'_, Vcam>) -> Result<VcamInfo, String> {
    let running = vcam.sink.lock().await.is_some();
    #[cfg(windows)]
    let needs_install = win::dll_path(&app).is_some() && !win::registered();
    #[cfg(not(windows))]
    let needs_install = false;
    Ok(match find_device_for(&app) {
        Ok(device) => VcamInfo {
            supported: true,
            device,
            reason: String::new(),
            running,
            needs_install,
        },
        Err(reason) => VcamInfo {
            supported: cfg!(any(target_os = "linux", windows)),
            device: String::new(),
            reason,
            running,
            needs_install,
        },
    })
}

/// Windows: ลงทะเบียนกล้องเสมือนกับระบบ (regsvr32 ผ่านหน้าต่างขอสิทธิ์ผู้ดูแล — ทำครั้งเดียว)
#[tauri::command]
pub async fn vcam_install(app: AppHandle) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let dll = win::dll_path(&app).ok_or("ไม่พบไฟล์กล้องเสมือนในแอปนี้")?;
        let arg = format!("Start-Process -FilePath regsvr32.exe -Verb RunAs -Wait -ArgumentList @('/s', '\"{}\"')", dll.display());
        let st = tokio::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &arg])
            .status()
            .await
            .map_err(|e| format!("เปิดตัวติดตั้งไม่ได้: {e}"))?;
        if !win::registered() {
            return Err(if st.success() {
                "ยังไม่ได้ลงทะเบียน (อาจกดไม่อนุญาตในหน้าต่างขอสิทธิ์)".into()
            } else {
                "ยกเลิกหรือไม่ได้รับอนุญาต".into()
            });
        }
        Ok(true)
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("ไม่ต้องติดตั้งบนระบบนี้".into())
    }
}

/// เริ่มส่งภาพ: ขนาดเฟรม (คู่) และเฟรมเรต · เริ่มซ้ำ = ปิดตัวเดิมก่อน → ชื่ออุปกรณ์ที่ใช้
#[tauri::command]
pub async fn vcam_start(
    app: AppHandle,
    state: State<'_, AppState>,
    vcam: State<'_, Vcam>,
    width: u32,
    height: u32,
    fps: u32,
) -> Result<String, String> {
    if !(160..=3840).contains(&width)
        || !(90..=2160).contains(&height)
        || !width.is_multiple_of(4)
        || !height.is_multiple_of(2)
        || !(1..=60).contains(&fps)
    {
        return Err("ขนาดภาพหรือเฟรมเรตไม่ถูกต้อง".into());
    }
    let device = find_device_for(&app)?;
    stop(&vcam).await;
    #[cfg(windows)]
    {
        let _ = &state;
        let lib = win::load(&app)?;
        // เฟรมเรต 0 = ส่งทันที (หน้าเว็บคุมจังหวะเอง) · มีกล้องอื่นของ WebMix เปิดอยู่ (อีกหน้าต่าง/โปรแกรม) → สร้างไม่ได้
        let cam = unsafe { (lib.create)(width as i32, height as i32, 0.0) } as usize;
        if cam == 0 {
            return Err("เปิดกล้องเสมือนไม่ได้ — มีโปรแกรมอื่นใช้ WebMix Camera อยู่?".into());
        }
        let out = Out::Softcam {
            lib,
            cam,
            bgr: vec![0; (width * height * 3) as usize],
        };
        *vcam.sink.lock().await = Some(Sink {
            out,
            frame_len: (width * height * 4) as usize,
            width: width as usize,
            device: device.clone(),
        });
        let _ = fps;
        return Ok(device);
    }
    #[allow(unreachable_code)]
    let (ffmpeg, _) = state
        .ffmpeg
        .get_or_init(|| find_ffmpeg(&app))
        .await
        .clone()?;
    let mut child = tokio::process::Command::new(&ffmpeg)
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
        ])
        .args([
            "-s",
            &format!("{width}x{height}"),
            "-r",
            &fps.to_string(),
            "-i",
            "-",
        ])
        .args(["-f", "v4l2", "-pix_fmt", "yuyv422", &device])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("เปิดตัวส่งกล้องเสมือนไม่ได้: {e}"))?;
    let stdin = child.stdin.take().ok_or("no stdin")?;
    *vcam.sink.lock().await = Some(Sink {
        out: Out::Ffmpeg { child, stdin },
        frame_len: (width * height * 4) as usize,
        width: width as usize,
        device: device.clone(),
    });
    Ok(device)
}

/// หนึ่งเฟรม RGBA (binary) · ขนาดไม่ตรง = ข้าม · ตัวส่งปิดไปแล้ว = แจ้งกลับให้หน้าเว็บหยุด
#[tauri::command]
pub async fn vcam_frame(vcam: State<'_, Vcam>, request: Request<'_>) -> Result<bool, String> {
    let data = body_bytes(&request)?;
    let mut guard = vcam.sink.lock().await;
    let Some(sink) = guard.as_mut() else {
        return Ok(false);
    };
    if data.len() != sink.frame_len {
        return Ok(true);
    }
    let width = sink.width;
    match &mut sink.out {
        Out::Ffmpeg { stdin, .. } => {
            if let Err(e) = stdin.write_all(&data).await {
                let dev = sink.device.clone();
                *guard = None;
                return Err(format!("ส่งภาพไป {dev} ไม่สำเร็จ: {e}"));
            }
        }
        #[cfg(windows)]
        Out::Softcam { lib, cam, bgr } => {
            rgba_to_bgr_bottom_up(&data, width, bgr);
            unsafe {
                (lib.send)(
                    *cam as *mut std::ffi::c_void,
                    bgr.as_ptr() as *const std::ffi::c_void,
                )
            };
        }
    }
    let _ = width;
    Ok(true)
}

#[tauri::command]
pub async fn vcam_stop(vcam: State<'_, Vcam>) -> Result<(), String> {
    stop(&vcam).await;
    Ok(())
}

async fn stop(vcam: &Vcam) {
    let Some(s) = vcam.sink.lock().await.take() else {
        return;
    };
    match s.out {
        Out::Ffmpeg {
            mut child,
            mut stdin,
        } => {
            let _ = stdin.shutdown().await;
            drop(stdin);
            if tokio::time::timeout(std::time::Duration::from_secs(2), child.wait())
                .await
                .is_err()
            {
                let _ = child.kill().await;
            }
        }
        #[cfg(windows)]
        Out::Softcam { lib, cam, .. } => unsafe { (lib.delete)(cam as *mut std::ffi::c_void) },
    }
}

/// RGBA (บนลงล่าง) → BGR 24 บิต แถวล่างขึ้นก่อน (รูปแบบ DIB ที่ DirectShow ใช้) · ความกว้างหาร 4 ลงตัว จึงไม่มีช่องว่างท้ายแถว
#[allow(dead_code)]
fn rgba_to_bgr_bottom_up(rgba: &[u8], width: usize, out: &mut [u8]) {
    let rows = rgba.len() / (width * 4);
    for (y, src) in rgba.chunks_exact(width * 4).enumerate() {
        let dst = &mut out[(rows - 1 - y) * width * 3..][..width * 3];
        for (d, p) in dst.chunks_exact_mut(3).zip(src.chunks_exact(4)) {
            d[0] = p[2];
            d[1] = p[1];
            d[2] = p[0];
        }
    }
}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    use std::path::PathBuf;
    use std::sync::OnceLock;
    use tauri::{AppHandle, Manager};

    pub const CLSID: &str = "{7D3E6A41-5C2B-4F8E-9A61-3B0C52E1D7A9}";

    pub struct Softcam {
        _lib: libloading::Library,
        pub create: unsafe extern "C" fn(i32, i32, f32) -> *mut c_void,
        pub delete: unsafe extern "C" fn(*mut c_void),
        pub send: unsafe extern "C" fn(*mut c_void, *const c_void),
    }
    unsafe impl Send for Softcam {}
    unsafe impl Sync for Softcam {}

    pub fn dll_path(app: &AppHandle) -> Option<PathBuf> {
        let mut c = Vec::new();
        if let Ok(r) = app.path().resource_dir() {
            c.push(r.join("vcam").join("webmix-vcam.dll"));
        }
        if let Some(d) = std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(|p| p.to_path_buf()))
        {
            c.push(d.join("vcam").join("webmix-vcam.dll"));
        }
        c.into_iter().find(|p| p.exists())
    }

    /// ลงทะเบียนแล้วหรือยัง (regsvr32 เขียน CLSID ลงรีจิสทรีของเครื่อง)
    pub fn registered() -> bool {
        std::process::Command::new("reg")
            .args(["query", &format!("HKCR\\CLSID\\{CLSID}\\InprocServer32")])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    pub fn load(app: &AppHandle) -> Result<&'static Softcam, String> {
        static LIB: OnceLock<Result<Softcam, String>> = OnceLock::new();
        let path = dll_path(app).ok_or("ไม่พบไฟล์กล้องเสมือนในแอปนี้")?;
        LIB.get_or_init(|| unsafe {
            let lib =
                libloading::Library::new(&path).map_err(|e| format!("โหลดกล้องเสมือนไม่ได้: {e}"))?;
            let create = *lib.get(b"scCreateCamera\0").map_err(|e| e.to_string())?;
            let delete = *lib.get(b"scDeleteCamera\0").map_err(|e| e.to_string())?;
            let send = *lib.get(b"scSendFrame\0").map_err(|e| e.to_string())?;
            Ok(Softcam {
                _lib: lib,
                create,
                delete,
                send,
            })
        })
        .as_ref()
        .map_err(|e| e.clone())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn rgba_to_bgr_flips_rows_and_swaps_channels() {
        // 4×2: แถวบนแดง แถวล่างน้ำเงิน
        let mut rgba = Vec::new();
        for _ in 0..4 {
            rgba.extend_from_slice(&[255, 0, 0, 255]);
        }
        for _ in 0..4 {
            rgba.extend_from_slice(&[0, 0, 255, 255]);
        }
        let mut out = vec![0u8; 4 * 2 * 3];
        super::rgba_to_bgr_bottom_up(&rgba, 4, &mut out);
        assert_eq!(&out[0..3], &[255, 0, 0]); // แถวแรกในหน่วยความจำ = แถวล่าง (น้ำเงิน) ในรูปแบบ BGR
        assert_eq!(&out[12..15], &[0, 0, 255]); // แถวบน (แดง)
    }
}
