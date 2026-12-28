//! WebMix Pro — แอปเดสก์ท็อป (Windows / macOS / Linux) และ Android
//!
//! หน้าตาและการทำงานทั้งหมดใช้หน้า WebMix เดิม (index.html + assets) ส่วน Rust ทำสิ่งที่เบราว์เซอร์ทำเองไม่ได้:
//! - Stream Gateway ในตัว (webmix-gateway): สตรีมไป YouTube/Facebook/SRT จากเครื่องนี้ได้เลย ไม่ต้องมีเซิร์ฟเวอร์
//! - บันทึกวิดีโอลงโฟลเดอร์โดยตรง (ทุกระบบปฏิบัติการ) พร้อมเขียนทับตามตำแหน่งสำหรับแก้ส่วนหัว WebM ตอนหยุด
//! - เลือกโฟลเดอร์ด้วยหน้าต่างของระบบ
//! - หน้าต่าง Program Output / Multiview เปิดเป็นหน้าต่างจริงของแอป (window.open) — เฉพาะเดสก์ท็อป
//! - Android: ffmpeg ที่คอมไพล์มากับแอป (libffmpeg.so) + ตัวเข้ารหัสฮาร์ดแวร์ของเครื่อง, บันทึกลง Movies/WebMix

mod convert;
mod outputs;
#[cfg(not(target_os = "android"))]
mod power;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{Mutex, OnceCell};

#[derive(Default)]
pub(crate) struct AppState {
    gateway: OnceCell<Result<webmix_gateway::Handle, String>>,
    ffmpeg: OnceCell<Result<(String, String), String>>,
    recordings: Mutex<HashMap<u32, Recording>>,
    next_id: AtomicU32,
    /// อัปเดตที่ดาวน์โหลดไว้แล้ว รอติดตั้ง (กด "รีสตาร์ทและติดตั้ง" หรือติดตั้งเองตอนปิดแอป)
    #[cfg(desktop)]
    pending_update: std::sync::Mutex<Option<(tauri_plugin_updater::Update, Vec<u8>)>>,
}

struct Recording {
    file: tokio::fs::File,
    path: PathBuf,
    len: u64,
}

#[derive(Serialize)]
struct GatewayInfo {
    url: String,
    srt: bool,
}

#[derive(Serialize)]
struct FfmpegInfo {
    path: String,
    version: String,
}

/// ผลการลองตัวเข้ารหัสฮาร์ดแวร์ตอนเปิด Gateway
static ENCODER_NOTE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopInfo {
    version: String,
    os: &'static str,
    arch: &'static str,
    gateway: Option<GatewayInfo>,
    encoder: String,
    /// ทำไมตัวเข้ารหัสฮาร์ดแวร์ใช้ไม่ได้ (ถ้าลองแล้วไม่ผ่าน)
    encoder_note: Option<String>,
    gateway_error: Option<String>,
    ffmpeg: Option<FfmpegInfo>,
    ffmpeg_error: Option<String>,
    rec_dir: String,
    temp_dir: String,
    selftest: bool,
    /// โหมดทดสอบตัวเองแบบสตรีมจริง: ปลายทาง RTMP/SRT ที่จะส่งภาพทดสอบไป
    selftest_stream: Option<String>,
    /// สตรีมทดสอบค้างไว้กี่วินาทีหลังขึ้น LIVE (ทดสอบไลฟ์เบื้องหลังตอนปิดจอ) — Android: debug.webmix.selftest_hold
    selftest_hold: u32,
}

fn selftest_hold() -> u32 {
    #[cfg(target_os = "android")]
    let v = android::system_property("debug.webmix.selftest_hold");
    #[cfg(not(target_os = "android"))]
    let v = std::env::var("WEBMIX_SELFTEST_HOLD").ok();
    v.and_then(|v| v.parse().ok()).unwrap_or(0).min(600)
}

/// ค่าโหมดทดสอบตัวเอง: เดสก์ท็อปใช้ตัวแปร WEBMIX_SELFTEST, Android ใช้ system property debug.webmix.selftest
/// (`adb shell setprop debug.webmix.selftest 1` หรือใส่ URL rtmp:// เพื่อทดสอบสตรีมจริงด้วย)
fn selftest_value() -> Option<String> {
    #[cfg(target_os = "android")]
    {
        android::system_property("debug.webmix.selftest").filter(|v| !v.is_empty() && v != "0")
    }
    #[cfg(not(target_os = "android"))]
    {
        std::env::var("WEBMIX_SELFTEST")
            .ok()
            .filter(|v| !v.is_empty())
    }
}

/// โฟลเดอร์ชั่วคราวที่แอปเขียนได้ (Android: cache ของแอป — /data/local/tmp เขียนไม่ได้)
pub(crate) fn scratch_dir(app: &AppHandle) -> PathBuf {
    if cfg!(target_os = "android") {
        app.path()
            .app_cache_dir()
            .unwrap_or_else(|_| std::env::temp_dir())
    } else {
        std::env::temp_dir()
    }
}

fn random_token() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("random");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// หา ffmpeg: ตัวแปร WEBMIX_FFMPEG → ไฟล์ที่วางคู่กับแอป → ตำแหน่งที่ติดตั้งบ่อย → PATH
/// (แอปที่เปิดจาก Finder บน macOS ไม่ได้ PATH ของ shell มา จึงต้องหาเองใน /opt/homebrew และ /usr/local)
fn ffmpeg_candidates(app: &AppHandle) -> Vec<String> {
    let exe = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    let mut list = Vec::new();
    // Android: ffmpeg มากับแอปในชื่อ libffmpeg.so (โฟลเดอร์ native library เป็นที่เดียวที่แอปรันโปรแกรมได้)
    #[cfg(target_os = "android")]
    if let Some(dir) = android::native_lib_dir() {
        list.push(dir.join("libffmpeg.so").to_string_lossy().into());
    }
    if let Ok(p) = std::env::var("WEBMIX_FFMPEG") {
        list.push(p);
    }
    if let Ok(dir) = app.path().resource_dir() {
        list.push(dir.join(exe).to_string_lossy().into());
        list.push(dir.join("ffmpeg").join(exe).to_string_lossy().into());
    }
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
    {
        list.push(dir.join(exe).to_string_lossy().into());
    }
    if cfg!(target_os = "macos") {
        list.extend(
            [
                "/opt/homebrew/bin/ffmpeg",
                "/usr/local/bin/ffmpeg",
                "/opt/local/bin/ffmpeg",
            ]
            .map(String::from),
        );
    } else if cfg!(windows) {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            list.push(format!("{local}\\Microsoft\\WinGet\\Links\\ffmpeg.exe"));
        }
        list.extend(
            [
                r"C:\ffmpeg\bin\ffmpeg.exe",
                r"C:\Program Files\ffmpeg\bin\ffmpeg.exe",
                r"C:\ProgramData\chocolatey\bin\ffmpeg.exe",
            ]
            .map(String::from),
        );
    } else {
        list.extend(
            [
                "/usr/bin/ffmpeg",
                "/usr/local/bin/ffmpeg",
                "/snap/bin/ffmpeg",
            ]
            .map(String::from),
        );
    }
    list.push("ffmpeg".into());
    list
}

/// คืน ffmpeg ที่ใช้ได้ หรือเหตุผลที่หาไม่เจอ (แสดงในการตั้งค่าและผลทดสอบตัวเอง)
async fn find_ffmpeg(app: &AppHandle) -> Result<(String, String), String> {
    let mut why = Vec::new();
    for cand in ffmpeg_candidates(app) {
        if cand != "ffmpeg" && !Path::new(&cand).exists() {
            continue;
        }
        if let Some((version, _)) = webmix_gateway::probe_ffmpeg(&cand).await {
            return Ok((cand, version));
        }
        let reason = match tokio::process::Command::new(&cand)
            .arg("-version")
            .output()
            .await
        {
            Err(e) => format!("เรียกไม่ได้: {e}"),
            Ok(o) => {
                let err = String::from_utf8_lossy(&o.stderr);
                format!(
                    "exit {:?}: {}",
                    o.status.code(),
                    err.chars()
                        .rev()
                        .take(200)
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect::<String>()
                )
            }
        };
        why.push(format!("{cand} — {reason}"));
    }
    #[cfg(target_os = "android")]
    match android::native_lib_dir() {
        Some(dir) => {
            let files: Vec<String> = std::fs::read_dir(&dir)
                .map(|r| {
                    r.filter_map(|e| e.ok())
                        .map(|e| e.file_name().to_string_lossy().into_owned())
                        .collect()
                })
                .unwrap_or_default();
            why.push(format!(
                "native lib dir {}: {}",
                dir.display(),
                files.join(", ")
            ));
        }
        None => why.push("ไม่พบโฟลเดอร์ native library ใน /proc/self/maps".into()),
    }
    Err(if why.is_empty() {
        "ไม่พบ ffmpeg".into()
    } else {
        why.join(" | ")
    })
}

fn default_rec_dir(app: &AppHandle) -> PathBuf {
    // Android: โฟลเดอร์ Movies ของเครื่อง (เห็นในแกลเลอรี/ตัวจัดการไฟล์) — ถ้าเขียนไม่ได้ rec_open ใช้โฟลเดอร์ของแอปแทน
    if cfg!(target_os = "android") {
        return PathBuf::from("/storage/emulated/0/Movies/WebMix");
    }
    app.path()
        .video_dir()
        .or_else(|_| app.path().home_dir())
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("WebMix")
}

/// ข้อมูลของแอปเดสก์ท็อป — หน้า WebMix เรียกตอนเปิดเพื่อตั้งค่า Gateway ในเครื่องให้อัตโนมัติ
#[tauri::command]
async fn desktop_info(app: AppHandle, state: State<'_, AppState>) -> Result<DesktopInfo, String> {
    let found = state.ffmpeg.get_or_init(|| find_ffmpeg(&app)).await.clone();
    let ffmpeg_error = found.as_ref().err().cloned();
    let ffmpeg = found.ok();
    let gw = state
        .gateway
        .get_or_init(|| async {
            let ffmpeg_path = ffmpeg
                .as_ref()
                .map(|f| f.0.clone())
                .unwrap_or_else(|| "ffmpeg".into());
            // ตัวเข้ารหัส: กำหนดเองด้วย WEBMIX_VIDEO_ENCODER หรือลองการ์ดจอ/ฮาร์ดแวร์ของเครื่อง (ไม่ได้ใช้ libx264)
            let video_encoder = match std::env::var("WEBMIX_VIDEO_ENCODER") {
                Ok(v) if v != "auto" => v,
                _ if ffmpeg.is_some() => {
                    let (enc, note) = webmix_gateway::pick_encoder_report(
                        &ffmpeg_path,
                        webmix_gateway::hardware_encoders(),
                    )
                    .await;
                    let _ = ENCODER_NOTE.set(note);
                    enc
                }
                _ => "libx264".into(),
            };
            let cfg = webmix_gateway::Config {
                token: random_token(),
                ffmpeg: ffmpeg_path,
                video_encoder,
                hw_lan: true,
                ..Default::default()
            };
            webmix_gateway::start(cfg).await.map_err(|e| e.to_string())
        })
        .await;
    Ok(DesktopInfo {
        version: app.package_info().version.to_string(),
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        gateway: gw.as_ref().ok().map(|h| GatewayInfo {
            url: h.url(),
            srt: h.srt_supported,
        }),
        encoder: gw.as_ref().map(|h| h.encoder.clone()).unwrap_or_default(),
        encoder_note: ENCODER_NOTE.get().cloned().flatten(),
        gateway_error: gw.as_ref().err().cloned(),
        ffmpeg: ffmpeg.map(|(path, version)| FfmpegInfo { path, version }),
        ffmpeg_error,
        rec_dir: default_rec_dir(&app).to_string_lossy().into(),
        temp_dir: scratch_dir(&app).to_string_lossy().into(),
        selftest: selftest_value().is_some(),
        selftest_stream: selftest_value()
            .filter(|v| v.starts_with("rtmp://") || v.starts_with("srt://")),
        selftest_hold: selftest_hold(),
    })
}

/// เลือกโฟลเดอร์ด้วยหน้าต่างของระบบ (Android ไม่มี — ใช้ Movies/WebMix)
#[cfg(mobile)]
#[tauri::command]
async fn pick_folder() -> Option<String> {
    None
}

#[cfg(desktop)]
#[tauri::command]
async fn pick_folder(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |p| {
        let _ = tx.send(p.map(|p| p.to_string()));
    });
    rx.await.ok().flatten()
}

/// ชื่อไฟล์/โฟลเดอร์ในส่วนหัว (หน้าเว็บส่งแบบ encodeURIComponent เพราะส่วนหัวรับได้แค่ ASCII)
#[cfg(desktop)]
fn uri_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// บันทึกไฟล์ด้วยหน้าต่าง "Save As" ของระบบ (เลือกโฟลเดอร์และตั้งชื่อเอง) → { path, dir } หรือ null ถ้ากดยกเลิก
/// ข้อมูลไฟล์มาเป็น binary · ส่วนหัว x-name = ชื่อที่เสนอ · x-dir = โฟลเดอร์ที่บันทึกครั้งก่อน (ถ้ามี)
#[cfg(desktop)]
#[tauri::command]
async fn save_as(
    app: AppHandle,
    request: Request<'_>,
) -> Result<Option<serde_json::Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    let name = safe_name(&uri_decode(header(&request, "x-name")?))?;
    let dir = request
        .headers()
        .get("x-dir")
        .and_then(|v| v.to_str().ok())
        .map(uri_decode)
        .map(PathBuf::from)
        .filter(|d| d.is_dir());
    let data = body_bytes(&request)?.into_owned();
    let start = dir
        .or_else(|| app.path().download_dir().ok())
        .filter(|d| d.is_dir());
    let mut dlg = app.dialog().file().set_file_name(name);
    if let Some(d) = start {
        dlg = dlg.set_directory(d);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    dlg.save_file(move |p| {
        let _ = tx.send(p);
    });
    let Some(picked) = rx.await.ok().flatten() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    tokio::fs::write(&path, &data)
        .await
        .map_err(|e| format!("บันทึกไฟล์ไม่สำเร็จ: {e}"))?;
    let parent = path
        .parent()
        .map(|d| d.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(Some(
        serde_json::json!({ "path": path.to_string_lossy(), "dir": parent }),
    ))
}

#[cfg(mobile)]
#[tauri::command]
async fn save_as() -> Result<Option<serde_json::Value>, String> {
    Err("ใช้ได้เฉพาะแอปบนคอมพิวเตอร์".into())
}

fn safe_name(name: &str) -> Result<String, String> {
    let ok = !name.is_empty()
        && name.len() <= 200
        && !name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        && !name.starts_with('.');
    if ok {
        Ok(name.to_string())
    } else {
        Err("ชื่อไฟล์ไม่ถูกต้อง".into())
    }
}

/// พื้นที่ว่างของดิสก์ที่บันทึก (ไบต์) — เตือนก่อนดิสก์เต็มระหว่างบันทึก
#[tauri::command]
fn disk_free(app: AppHandle, dir: Option<String>) -> Option<serde_json::Value> {
    let mut path = dir
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_rec_dir(&app));
    // โฟลเดอร์ยังไม่ถูกสร้าง → ใช้โฟลเดอร์แม่ที่มีอยู่จริง (อยู่บนดิสก์เดียวกัน)
    while !path.exists() {
        if !path.pop() {
            return None;
        }
    }
    let (free, total) = space_of(&path)?;
    Some(serde_json::json!({ "free": free, "total": total, "dir": path.to_string_lossy() }))
}

/// ส่งภาพ Program ตรงเข้า NDI / OMT (ไม่ผ่าน H.264) — เปิดก่อนเริ่มปลายทาง ปิดเมื่อหยุดไลฟ์
// async = ไม่ทำบนเธรดหลักของหน้าต่าง
#[tauri::command(async)]
fn program_feed(on: bool) {
    webmix_gateway::feed::set_enabled(on);
}

/// ภาพ Program หนึ่งเฟรม: UYVY ดิบ · ส่วนหัว x-w / x-h
// async = ไม่ทำบนเธรดหลักของหน้าต่าง
#[tauri::command(async)]
fn program_frame(request: Request<'_>) -> Result<bool, String> {
    let w: u32 = header(&request, "x-w")?.parse().map_err(|_| "bad width")?;
    let h: u32 = header(&request, "x-h")?.parse().map_err(|_| "bad height")?;
    let data = body_bytes(&request)?.into_owned();
    Ok(webmix_gateway::feed::push_video(data, w, h))
}

/// เสียง Program: f32 สเตอริโอสลับช่อง (little-endian) · ส่วนหัว x-rate
// async = ไม่ทำบนเธรดหลักของหน้าต่าง
#[tauri::command(async)]
fn program_audio(request: Request<'_>) -> Result<(), String> {
    let rate: u32 = header(&request, "x-rate")?
        .parse()
        .map_err(|_| "bad rate")?;
    let data = body_bytes(&request)?;
    let samples: Vec<f32> = data
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes(*b))
        .collect();
    webmix_gateway::feed::push_audio(samples, rate);
    Ok(())
}

/// การใช้เครื่อง: CPU ทั้งเครื่อง (%), CPU ของแอป+ลูก (ffmpeg, WebView ที่เป็นลูก) เทียบทั้งเครื่อง (%), หน่วยความจำ
/// เรียกซ้ำทุก ~2 วินาที — ค่า CPU คิดจากช่วงระหว่างสองครั้ง (ครั้งแรกเป็น 0)
// async = ไม่ทำบนเธรดหลักของหน้าต่าง
#[tauri::command(async)]
fn sys_usage() -> serde_json::Value {
    use sysinfo::{Pid, ProcessesToUpdate, System};
    static SYS: std::sync::Mutex<Option<System>> = std::sync::Mutex::new(None);
    let mut g = SYS.lock().unwrap();
    if g.is_none() {
        *g = System::new().ok();
    }
    let Some(sys) = g.as_mut() else {
        return serde_json::Value::Null;
    };
    sys.refresh_cpu_usage();
    sys.refresh_memory();
    sys.refresh_processes(ProcessesToUpdate::All, true);
    let me = Pid::from_u32(std::process::id());
    let cores = sys.cpus().len().max(1) as f32;
    let (mut app_cpu, mut app_mem, mut ff_cpu, mut ff_n) = (0f32, 0u64, 0f32, 0u32);
    for (pid, p) in sys.processes() {
        // เป็นตัวแอปเอง หรือมีบรรพบุรุษเป็นแอป (ลึกไม่เกิน 4 ชั้น)
        let mut cur = Some(*pid);
        let mut ours = false;
        for _ in 0..5 {
            match cur {
                Some(c) if c == me => {
                    ours = true;
                    break;
                }
                Some(c) => cur = sys.process(c).and_then(|x| x.parent()),
                None => break,
            }
        }
        if !ours {
            continue;
        }
        app_cpu += p.cpu_usage();
        app_mem += p.memory();
        if p.name()
            .to_string_lossy()
            .to_lowercase()
            .starts_with("ffmpeg")
        {
            ff_cpu += p.cpu_usage();
            ff_n += 1;
        }
    }
    serde_json::json!({
        "cpu": sys.global_cpu_usage(),
        "app": app_cpu / cores,
        "ffmpeg": ff_cpu / cores,
        "ffmpegCount": ff_n,
        "appMem": app_mem,
        "memUsed": sys.used_memory(),
        "memTotal": sys.total_memory(),
        "cores": cores as u32,
    })
}

#[cfg(unix)]
fn space_of(path: &std::path::Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    let frag = st.f_frsize as u64;
    Some((st.f_bavail as u64 * frag, st.f_blocks as u64 * frag))
}

#[cfg(windows)]
fn space_of(path: &std::path::Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            dir: *const u16,
            avail: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let (mut avail, mut total, mut free) = (0u64, 0u64, 0u64);
    if unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut avail, &mut total, &mut free) } == 0 {
        return None;
    }
    Some((avail, total))
}

/// เริ่มไฟล์บันทึกใหม่ในโฟลเดอร์ (ค่าเริ่มต้น: วิดีโอ/WebMix) — คืนเลขอ้างอิงของไฟล์
#[tauri::command]
async fn rec_open(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    dir: Option<String>,
) -> Result<serde_json::Value, String> {
    let name = safe_name(&name)?;
    let dir = dir
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| default_rec_dir(&app));
    let opened = match tokio::fs::create_dir_all(&dir).await {
        Ok(()) => tokio::fs::File::create(dir.join(&name))
            .await
            .map(|f| (f, dir.clone())),
        Err(e) => Err(e),
    };
    // Android รุ่นที่ไม่ให้เขียนโฟลเดอร์ Movies ตรง ๆ → ใช้ Movies ของแอปเอง (Android/data/<แอป>/files/Movies)
    #[cfg(target_os = "android")]
    let opened = match opened {
        Ok(v) => Ok(v),
        Err(_) => {
            let alt = app
                .path()
                .video_dir()
                .map_err(|e| e.to_string())?
                .join("WebMix");
            tokio::fs::create_dir_all(&alt)
                .await
                .map_err(|e| format!("สร้างโฟลเดอร์ {} ไม่ได้: {e}", alt.display()))?;
            tokio::fs::File::create(alt.join(&name))
                .await
                .map(|f| (f, alt))
        }
    };
    let (file, dir) = opened.map_err(|e| format!("สร้างไฟล์ใน {} ไม่ได้: {e}", dir.display()))?;
    let path = dir.join(&name);
    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    state.recordings.lock().await.insert(
        id,
        Recording {
            file,
            path: path.clone(),
            len: 0,
        },
    );
    Ok(
        serde_json::json!({ "id": id, "path": path.to_string_lossy(), "dir": dir.to_string_lossy() }),
    )
}

fn header<'a>(req: &'a Request<'_>, key: &str) -> Result<&'a str, String> {
    req.headers()
        .get(key)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("missing {key}"))
}

/// ข้อมูลไฟล์จากหน้าเว็บ: เดสก์ท็อปส่งเป็น binary ตรง ๆ · Android ส่งผ่าน JSON (อาร์เรย์ตัวเลข หรือ {"0":..,"1":..})
pub(crate) fn body_bytes<'a>(req: &'a Request<'_>) -> Result<std::borrow::Cow<'a, [u8]>, String> {
    use serde_json::Value;
    let byte = |v: &Value| {
        v.as_u64()
            .filter(|n| *n < 256)
            .map(|n| n as u8)
            .ok_or_else(|| "bad byte".to_string())
    };
    match req.body() {
        InvokeBody::Raw(b) => Ok(std::borrow::Cow::Borrowed(b)),
        InvokeBody::Json(Value::Array(a)) => a
            .iter()
            .map(byte)
            .collect::<Result<Vec<u8>, _>>()
            .map(std::borrow::Cow::Owned),
        InvokeBody::Json(Value::Object(o)) => {
            let mut out = vec![0u8; o.len()];
            for (k, v) in o {
                let i: usize = k.parse().map_err(|_| "bad index")?;
                *out.get_mut(i).ok_or("bad index")? = byte(v)?;
            }
            Ok(std::borrow::Cow::Owned(out))
        }
        _ => Err("expected binary body".into()),
    }
}

/// ต่อท้ายไฟล์ (ข้อมูลวิดีโอแบบ binary — ไม่แปลงเป็น JSON)
#[tauri::command]
async fn rec_write(state: State<'_, AppState>, request: Request<'_>) -> Result<u64, String> {
    let id: u32 = header(&request, "x-rec-id")?
        .parse()
        .map_err(|_| "bad id")?;
    let data = body_bytes(&request)?;
    let mut recs = state.recordings.lock().await;
    let rec = recs.get_mut(&id).ok_or("ไม่พบไฟล์บันทึก")?;
    rec.file
        .write_all(&data)
        .await
        .map_err(|e| format!("เขียนไฟล์ไม่สำเร็จ: {e}"))?;
    rec.len += data.len() as u64;
    Ok(rec.len)
}

/// เขียนทับตามตำแหน่ง (แก้ส่วนหัว WebM: ความยาว + ดัชนีเลื่อนหาตำแหน่ง) แล้วกลับไปท้ายไฟล์
#[tauri::command]
async fn rec_patch(state: State<'_, AppState>, request: Request<'_>) -> Result<(), String> {
    let id: u32 = header(&request, "x-rec-id")?
        .parse()
        .map_err(|_| "bad id")?;
    let pos: u64 = header(&request, "x-position")?
        .parse()
        .map_err(|_| "bad position")?;
    let data = body_bytes(&request)?;
    let mut recs = state.recordings.lock().await;
    let rec = recs.get_mut(&id).ok_or("ไม่พบไฟล์บันทึก")?;
    if pos + data.len() as u64 > rec.len {
        return Err("ตำแหน่งเกินขนาดไฟล์".into());
    }
    rec.file
        .seek(std::io::SeekFrom::Start(pos))
        .await
        .map_err(|e| e.to_string())?;
    rec.file.write_all(&data).await.map_err(|e| e.to_string())?;
    rec.file
        .seek(std::io::SeekFrom::End(0))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
async fn rec_close(state: State<'_, AppState>, id: u32) -> Result<serde_json::Value, String> {
    let mut rec = state
        .recordings
        .lock()
        .await
        .remove(&id)
        .ok_or("ไม่พบไฟล์บันทึก")?;
    rec.file.flush().await.map_err(|e| e.to_string())?;
    rec.file.sync_all().await.map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "path": rec.path.to_string_lossy(), "bytes": rec.len }))
}

/// โหมดทดสอบตัวเอง (WEBMIX_SELFTEST=1): หน้า WebMix ส่งผลตรวจความสามารถของ webview มาที่นี่ แล้วแอปปิดตัวเอง
#[tauri::command]
fn selftest_report(app: AppHandle, report: serde_json::Value) {
    let json = serde_json::to_string(&report).unwrap_or_default();
    println!("WEBMIX_SELFTEST {json}");
    #[cfg(target_os = "android")]
    android::log("WebMix", &format!("WEBMIX_SELFTEST {json}"));
    // บน Windows แอปไม่มีหน้าต่าง console ให้พิมพ์ — CI อ่านผลจากไฟล์แทน
    if let Ok(out) = std::env::var("WEBMIX_SELFTEST_OUT") {
        let tmp = format!("{out}.part");
        if std::fs::write(&tmp, &json).is_ok() {
            let _ = std::fs::rename(&tmp, &out);
        }
    }
    let ok = report
        .get("ok")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    app.exit(if ok { 0 } else { 1 });
}

/// WebKitGTK (Linux) ปิดกล้อง/ไมค์, WebRTC และ MediaRecorder ไว้เป็นค่าเริ่มต้น — เปิดให้หน้า WebMix ของแอปเอง
/// แล้วโหลดหน้าใหม่ (ความสามารถเหล่านี้มีผลกับหน้าที่โหลดหลังตั้งค่า) และอนุญาตคำขอใช้กล้อง/ไมค์/จับภาพหน้าจอ
/// (หน้าในแอปเป็นไฟล์ของแอปเท่านั้น)
#[cfg(target_os = "linux")]
fn enable_linux_media(window: &tauri::WebviewWindow) {
    let _ = window.with_webview(|pv| {
        use webkit2gtk::glib::prelude::{Cast, ObjectExt};
        use webkit2gtk::{
            PermissionRequestExt, SettingsExt, UserMediaPermissionRequest, WebViewExt,
        };
        let view = pv.inner();
        if let Some(settings) = WebViewExt::settings(&view) {
            settings.set_enable_media_stream(true);
            settings.set_enable_mediasource(true);
            settings.set_enable_media_capabilities(true);
            settings.set_javascript_can_open_windows_automatically(true);
            // enable-webrtc มีตั้งแต่ WebKitGTK 2.38 — ตั้งเฉพาะเมื่อเวอร์ชันที่ติดตั้งรองรับ
            for prop in ["enable-webrtc", "enable-media"] {
                if settings.find_property(prop).is_some() {
                    settings.set_property(prop, true);
                }
            }
            webkit_features::enable(
                &settings,
                &[
                    "MediaRecorder",
                    "MediaDevices",
                    "ScreenCapture",
                    "PeerConnection",
                ],
            );
        }
        view.connect_permission_request(|_, req| {
            if req.downcast_ref::<UserMediaPermissionRequest>().is_some() {
                req.allow();
                return true;
            }
            false
        });
        view.reload();
    });
}

mod vcam;

/// เปิด "feature" ของ WebKitGTK (API มีตั้งแต่ 2.42) — หาฟังก์ชันตอนรันด้วย dlsym
/// เพื่อให้แอปยังเปิดได้บน WebKitGTK รุ่นเก่าที่ไม่มี API นี้
#[cfg(target_os = "linux")]
mod webkit_features {
    use std::ffi::{c_char, c_void, CStr};
    use webkit2gtk::glib::translate::ToGlibPtr;

    extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    unsafe fn sym<T>(name: &CStr) -> Option<T> {
        // RTLD_DEFAULT (glibc) = 0: หาในไลบรารีที่โหลดอยู่แล้วทั้งหมด
        let p = dlsym(std::ptr::null_mut(), name.as_ptr());
        (!p.is_null()).then(|| std::mem::transmute_copy(&p))
    }

    pub fn enable(settings: &webkit2gtk::Settings, wanted: &[&str]) {
        type AllFeatures = unsafe extern "C" fn() -> *mut c_void;
        type ListLen = unsafe extern "C" fn(*mut c_void) -> usize;
        type ListGet = unsafe extern "C" fn(*mut c_void, usize) -> *mut c_void;
        type Ident = unsafe extern "C" fn(*mut c_void) -> *const c_char;
        type SetEnabled = unsafe extern "C" fn(*mut c_void, *mut c_void, i32);
        type Unref = unsafe extern "C" fn(*mut c_void);
        unsafe {
            let (Some(all), Some(len), Some(get), Some(ident), Some(set), Some(unref)) = (
                sym::<AllFeatures>(c"webkit_settings_get_all_features"),
                sym::<ListLen>(c"webkit_feature_list_get_length"),
                sym::<ListGet>(c"webkit_feature_list_get"),
                sym::<Ident>(c"webkit_feature_get_identifier"),
                sym::<SetEnabled>(c"webkit_settings_set_feature_enabled"),
                sym::<Unref>(c"webkit_feature_list_unref"),
            ) else {
                return;
            };
            let list = all();
            if list.is_null() {
                return;
            }
            let raw: *mut webkit2gtk::ffi::WebKitSettings = settings.to_glib_none().0;
            for i in 0..len(list) {
                let f = get(list, i);
                let id = ident(f);
                if !id.is_null()
                    && wanted
                        .iter()
                        .any(|w| CStr::from_ptr(id).to_bytes() == w.as_bytes())
                {
                    set(raw.cast(), f, 1);
                }
            }
            unref(list);
        }
    }
}

/// ลบไฟล์ทดสอบที่โหมดทดสอบตัวเองสร้างไว้ (เฉพาะไฟล์ webmix-selftest-* ในโฟลเดอร์ชั่วคราว)
#[tauri::command]
async fn selftest_cleanup(app: AppHandle, path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let in_temp = p.parent() == Some(scratch_dir(&app).as_path());
    let named = p
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with("webmix-selftest-"));
    if !in_temp || !named {
        return Err("ไม่ใช่ไฟล์ทดสอบ".into());
    }
    tokio::fs::remove_file(p).await.map_err(|e| e.to_string())
}

/// ส่วนเฉพาะ Android: system property, log (logcat) และตำแหน่ง native library ของแอป
#[cfg(target_os = "android")]
mod android {
    use std::ffi::{c_char, c_int, CStr, CString};
    use std::path::PathBuf;

    extern "C" {
        fn __system_property_get(name: *const c_char, value: *mut c_char) -> c_int;
    }
    #[link(name = "log")]
    extern "C" {
        fn __android_log_write(prio: c_int, tag: *const c_char, text: *const c_char) -> c_int;
    }

    pub fn system_property(name: &str) -> Option<String> {
        let name = CString::new(name).ok()?;
        let mut buf = [0 as c_char; 92]; // PROP_VALUE_MAX
        let n = unsafe { __system_property_get(name.as_ptr(), buf.as_mut_ptr()) };
        (n > 0).then(|| {
            unsafe { CStr::from_ptr(buf.as_ptr()) }
                .to_string_lossy()
                .into_owned()
        })
    }

    /// เขียนลง logcat — CI อ่านผลทดสอบตัวเองด้วย `adb logcat -s WebMix`
    pub fn log(tag: &str, text: &str) {
        let tag = CString::new(tag).unwrap();
        // logcat ตัดข้อความยาว — แบ่งเป็นช่วงละ 3000 ไบต์ (ตัดที่ขอบตัวอักษร)
        let mut rest = text;
        while !rest.is_empty() {
            let mut end = rest.len().min(3000);
            while !rest.is_char_boundary(end) {
                end -= 1;
            }
            if let Ok(msg) = CString::new(&rest[..end]) {
                unsafe { __android_log_write(4, tag.as_ptr(), msg.as_ptr()) };
            }
            rest = &rest[end..];
        }
    }

    /// Android ทิ้ง stderr — ส่งข้อความของ Gateway/ffmpeg (eprintln) ไป logcat (tag WebMixGateway) แทน
    pub fn stderr_to_logcat() {
        use std::io::BufRead;
        use std::os::fd::FromRawFd;
        extern "C" {
            fn pipe(fds: *mut c_int) -> c_int;
            fn dup2(old: c_int, new: c_int) -> c_int;
        }
        let mut fds = [0 as c_int; 2];
        unsafe {
            if pipe(fds.as_mut_ptr()) != 0 || dup2(fds[1], 2) < 0 {
                return;
            }
        }
        let read = unsafe { std::fs::File::from_raw_fd(fds[0]) };
        std::thread::spawn(move || {
            for line in std::io::BufReader::new(read).lines().map_while(Result::ok) {
                log("WebMixGateway", &line);
            }
        });
    }

    /// ไม่ให้จอดับระหว่างใช้งาน (FLAG_KEEP_SCREEN_ON) — จอดับแล้ว Android หยุดกล้องและการสตรีม
    pub fn keep_screen_on(window: &tauri::WebviewWindow) {
        let _ = window.with_webview(|pv| {
            pv.jni_handle().exec(|env, activity, _webview| {
                if let Ok(win) = env
                    .call_method(activity, "getWindow", "()Landroid/view/Window;", &[])
                    .and_then(|w| w.l())
                {
                    let _ = env.call_method(
                        &win,
                        "addFlags",
                        "(I)V",
                        &[jni::objects::JValue::Int(128)],
                    );
                }
            });
        });
    }

    /// เปิด/ปิดบริการเบื้องหน้า LiveService (Kotlin ที่ desktop/android/prepare.sh ใส่ไว้ในโปรเจกต์ Android)
    pub fn set_live(window: &tauri::WebviewWindow, active: bool, text: String) {
        let _ = window.with_webview(move |pv| {
            pv.jni_handle().exec(move |env, activity, _webview| {
                use jni::objects::{JClass, JString, JValue};
                let r = (|| -> jni::errors::Result<()> {
                    // หาคลาสผ่าน ClassLoader ของแอป (FindClass จากเธรด native ไม่เห็นคลาสของแอป)
                    let loader = env
                        .call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
                        .l()?;
                    let pkg = JString::from(
                        env.call_method(activity, "getPackageName", "()Ljava/lang/String;", &[])?
                            .l()?,
                    );
                    let pkg: String = env.get_string(&pkg)?.into();
                    let name = env.new_string(format!("{pkg}.LiveService"))?;
                    let cls = JClass::from(
                        env.call_method(
                            &loader,
                            "loadClass",
                            "(Ljava/lang/String;)Ljava/lang/Class;",
                            &[JValue::Object(&name)],
                        )?
                        .l()?,
                    );
                    if active {
                        let t = env.new_string(&text)?;
                        env.call_static_method(
                            &cls,
                            "start",
                            "(Landroid/app/Activity;Ljava/lang/String;)V",
                            &[JValue::Object(activity), JValue::Object(&t)],
                        )?;
                    } else {
                        env.call_static_method(
                            &cls,
                            "stop",
                            "(Landroid/app/Activity;)V",
                            &[JValue::Object(activity)],
                        )?;
                    }
                    Ok(())
                })();
                if let Err(e) = r {
                    let _ = env.exception_describe();
                    let _ = env.exception_clear();
                    log("WebMix", &format!("set_live({active}): {e}"));
                }
            });
        });
    }

    /// โฟลเดอร์ที่ระบบแตกไฟล์ native library ของแอปไว้ (หาจากไลบรารีของแอปเองที่โหลดอยู่ใน /proc/self/maps)
    pub fn native_lib_dir() -> Option<PathBuf> {
        let maps = std::fs::read_to_string("/proc/self/maps").ok()?;
        maps.lines()
            .filter_map(|l| l.split_whitespace().nth(5))
            .find(|p| p.ends_with("/libwebmix_desktop_lib.so"))
            .and_then(|p| PathBuf::from(p).parent().map(PathBuf::from))
    }
}

/// ดึงข้อความจากเว็บให้กราฟิก CG (ฟีด RSS / JSON, Google Sheets / CSV) — แทน fetch ของหน้าเว็บที่ติด CORS
/// http/https เท่านั้น · ไม่เกิน 2 MB · หมดเวลา 15 วินาที · Android ใช้ fetch ของหน้าเว็บแทน
#[tauri::command]
async fn net_fetch_text(url: String) -> Result<String, String> {
    #[cfg(desktop)]
    {
        const MAX: usize = 2 * 1024 * 1024;
        let lower = url.to_ascii_lowercase();
        if !(lower.starts_with("https://") || lower.starts_with("http://")) || url.len() > 2048 {
            return Err("bad url".into());
        }
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .user_agent("WebMix")
            .build()
            .map_err(|e| e.to_string())?;
        let mut res = client.get(&url).send().await.map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("HTTP {}", res.status().as_u16()));
        }
        let mut body: Vec<u8> = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
            if body.len() + chunk.len() > MAX {
                return Err("too large".into());
            }
            body.extend_from_slice(&chunk);
        }
        Ok(String::from_utf8_lossy(&body).into_owned())
    }
    #[cfg(not(desktop))]
    {
        let _ = url;
        Err("unsupported".into())
    }
}

/// อัปเดตแอป: ตรวจเวอร์ชันใหม่จาก GitHub Release (latest.json ที่ลงลายเซ็นไว้) — คืน null ถ้าเป็นเวอร์ชันล่าสุดแล้ว
/// Android ไม่มีตัวอัปเดตในแอป (หน้าเว็บเช็กจาก GitHub แล้วบอกให้ดาวน์โหลด APK เอง)
#[tauri::command]
async fn update_check(app: tauri::AppHandle) -> Result<Option<serde_json::Value>, String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_updater::UpdaterExt;
        let update = app
            .updater()
            .map_err(|e| e.to_string())?
            .check()
            .await
            .map_err(|e| e.to_string())?;
        Ok(update.map(|u| serde_json::json!({ "version": u.version, "current": u.current_version, "notes": u.body, "date": u.date.map(|d| d.to_string()) })))
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        Ok(None)
    }
}

/// ดาวน์โหลด ตรวจลายเซ็น ติดตั้ง แล้วเปิดแอปใหม่ (Windows: ตัวติดตั้งแบบไม่ต้องกดอะไรจะปิดแอปให้เอง)
#[tauri::command]
async fn update_install(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_updater::UpdaterExt;
        let update = app
            .updater()
            .map_err(|e| e.to_string())?
            .check()
            .await
            .map_err(|e| e.to_string())?;
        let Some(update) = update else {
            return Err("เป็นเวอร์ชันล่าสุดแล้ว".into());
        };
        update
            .download_and_install(|_, _| {}, || {})
            .await
            .map_err(|e| e.to_string())?;
        app.restart();
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        Err("อัปเดตในแอปใช้ได้บนคอมพิวเตอร์เท่านั้น".into())
    }
}

/// ดาวน์โหลดอัปเดตเก็บไว้ก่อน (ไลฟ์ต่อได้) — ส่งความคืบหน้า { done, total } กลับทาง channel
#[tauri::command]
async fn update_download(
    app: tauri::AppHandle,
    on_progress: tauri::ipc::Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    #[cfg(desktop)]
    {
        use tauri::Manager;
        use tauri_plugin_updater::UpdaterExt;
        let update = app
            .updater()
            .map_err(|e| e.to_string())?
            .check()
            .await
            .map_err(|e| e.to_string())?;
        let Some(update) = update else {
            return Err("เป็นเวอร์ชันล่าสุดแล้ว".into());
        };
        let mut done: u64 = 0;
        let bytes = update
            .download(
                |chunk, total| {
                    done += chunk as u64;
                    let _ = on_progress.send(serde_json::json!({ "done": done, "total": total }));
                },
                || {},
            )
            .await
            .map_err(|e| e.to_string())?;
        let version = update.version.clone();
        *app.state::<AppState>().pending_update.lock().unwrap() = Some((update, bytes));
        Ok(serde_json::json!({ "version": version }))
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, on_progress);
        Err("อัปเดตในแอปใช้ได้บนคอมพิวเตอร์เท่านั้น".into())
    }
}

/// ติดตั้งอัปเดตที่ดาวน์โหลดไว้ แล้วเปิดแอปใหม่
#[tauri::command]
fn update_apply(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri::Manager;
        let pending = app
            .state::<AppState>()
            .pending_update
            .lock()
            .unwrap()
            .take();
        let Some((update, bytes)) = pending else {
            return Err("ยังไม่ได้ดาวน์โหลดอัปเดต".into());
        };
        update.install(bytes).map_err(|e| e.to_string())?;
        app.restart();
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        Err("อัปเดตในแอปใช้ได้บนคอมพิวเตอร์เท่านั้น".into())
    }
}

/// จอที่ต่ออยู่ (หน้าต่าง Program Output เลือกจอเต็มจอได้) — ลำดับเดียวกับ available_monitors
#[derive(serde::Serialize)]
struct MonitorInfo {
    index: usize,
    name: String,
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    scale: f64,
    primary: bool,
}

#[tauri::command]
fn monitors(app: AppHandle) -> Vec<MonitorInfo> {
    #[cfg(desktop)]
    {
        let primary = app
            .primary_monitor()
            .ok()
            .flatten()
            .map(|m| (*m.position(), *m.size()));
        app.available_monitors()
            .unwrap_or_default()
            .iter()
            .enumerate()
            .map(|(index, m)| MonitorInfo {
                index,
                name: m.name().cloned().unwrap_or_default(),
                width: m.size().width,
                height: m.size().height,
                x: m.position().x,
                y: m.position().y,
                scale: m.scale_factor(),
                primary: primary.is_some_and(|(p, sz)| p == *m.position() && sz == *m.size()),
            })
            .collect()
    }
    #[cfg(not(desktop))]
    {
        let _ = app;
        Vec::new()
    }
}

/// หน้าต่างที่เปิดจาก window.open ของหน้า WebMix (popup-N) ที่มีชื่อหน้าต่างตรงกัน
#[cfg(desktop)]
fn popup_by_title(app: &AppHandle, title: &str) -> Option<tauri::WebviewWindow> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| label.starts_with("popup-"))
        .map(|(_, w)| w)
        .find(|w| w.title().is_ok_and(|t| t == title))
}

/// เต็มจอ / ออกจากเต็มจอ ให้หน้าต่างที่ชื่อ `title` (เช่น Program Output) — ระบุจอ = ย้ายไปจอนั้นก่อนแล้วเต็มจอ
/// คืนสถานะหลังเปลี่ยน (true = เต็มจออยู่) · ไม่พบหน้าต่าง = Err
#[tauri::command]
fn window_fullscreen(
    app: AppHandle,
    title: String,
    on: bool,
    monitor: Option<usize>,
) -> Result<bool, String> {
    #[cfg(desktop)]
    {
        let w = popup_by_title(&app, &title).ok_or("ไม่พบหน้าต่าง")?;
        if on {
            if let Some(i) = monitor {
                let list = app.available_monitors().map_err(|e| e.to_string())?;
                let m = list.get(i).ok_or("ไม่พบจอที่เลือก")?;
                // ออกจากเต็มจอก่อน (ย้ายหน้าต่างที่เต็มจออยู่ไม่ได้บน macOS) แล้วย้ายไปกลางจอนั้น
                if w.is_fullscreen().unwrap_or(false) {
                    w.set_fullscreen(false).map_err(|e| e.to_string())?;
                }
                let pos = tauri::PhysicalPosition::new(m.position().x + 40, m.position().y + 40);
                w.set_position(pos).map_err(|e| e.to_string())?;
            }
            w.set_fullscreen(true).map_err(|e| e.to_string())?;
            let _ = w.set_focus();
        } else {
            w.set_fullscreen(false).map_err(|e| e.to_string())?;
        }
        Ok(on)
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, title, on, monitor);
        Err("ใช้ได้เฉพาะแอปบนคอมพิวเตอร์".into())
    }
}

/// สถานะเต็มจอของหน้าต่างนั้น (ผู้ใช้อาจออกเองด้วย Esc / ปุ่มเขียวของ macOS) และจอที่หน้าต่างอยู่
#[tauri::command]
fn window_state(app: AppHandle, title: String) -> Option<(bool, Option<String>)> {
    #[cfg(desktop)]
    {
        let w = popup_by_title(&app, &title)?;
        let mon = w
            .current_monitor()
            .ok()
            .flatten()
            .and_then(|m| m.name().cloned());
        Some((w.is_fullscreen().unwrap_or(false), mon))
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, title);
        None
    }
}

/// ไลฟ์/บันทึกอยู่:
/// - Android: เปิดบริการเบื้องหน้าพร้อมแจ้งเตือน (ระบบไม่หยุดกล้อง/สตรีมตอนปิดจอหรือสลับแอป)
/// - macOS / Windows: ไม่ให้ระบบลดความเร็วแอป (App Nap / EcoQoS) — ดู power.rs
#[tauri::command]
fn set_live(window: tauri::WebviewWindow, active: bool, text: String) {
    #[cfg(target_os = "android")]
    android::set_live(&window, active, text);
    #[cfg(not(target_os = "android"))]
    {
        let _ = (window, text);
        power::set_active(active);
    }
}

/// สถานะกันลดความเร็ว (ทดสอบ / แสดงผล)
#[tauri::command]
fn power_state() -> bool {
    #[cfg(not(target_os = "android"))]
    return power::active();
    #[cfg(target_os = "android")]
    false
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .manage(AppState::default())
        .manage(vcam::Vcam::default())
        .invoke_handler(tauri::generate_handler![
            desktop_info,
            net_fetch_text,
            pick_folder,
            rec_open,
            disk_free,
            sys_usage,
            program_feed,
            outputs::out_start,
            outputs::out_stop,
            outputs::out_frame,
            outputs::out_audio,
            outputs::out_status,
            program_frame,
            program_audio,
            convert::media_convert,
            convert::media_convert_cancel,
            convert::media_read,
            convert::media_remove,
            rec_write,
            rec_patch,
            rec_close,
            selftest_report,
            selftest_cleanup,
            set_live,
            power_state,
            save_as,
            vcam::vcam_info,
            vcam::vcam_start,
            vcam::vcam_frame,
            vcam::vcam_stop,
            vcam::vcam_install,
            monitors,
            window_fullscreen,
            window_state,
            update_check,
            update_install,
            update_download,
            update_apply
        ])
        .setup(|app| {
            #[cfg(mobile)]
            {
                let _main =
                    WebviewWindowBuilder::new(app, "main", WebviewUrl::default()).build()?;
                #[cfg(target_os = "android")]
                {
                    android::stderr_to_logcat();
                    android::keep_screen_on(&_main);
                    // libomt เก็บค่าตั้งและ log ไว้ใน LocalApplicationData — บน Android ใช้โฟลเดอร์ข้อมูลของแอป
                    if let Ok(d) = app.path().app_data_dir() {
                        std::env::set_var("OMT_STORAGE_PATH", d.join("omt"));
                    }
                }
            }
            #[cfg(desktop)]
            create_desktop_window(app)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running WebMix Pro")
        .run(|_app, _event| {
            // ปิดแอปแล้วมีอัปเดตที่ดาวน์โหลดไว้ → ติดตั้งให้ (เปิดครั้งหน้าเป็นเวอร์ชันใหม่)
            #[cfg(desktop)]
            if let tauri::RunEvent::Exit = _event {
                use tauri::Manager;
                if let Some((update, bytes)) = _app
                    .state::<AppState>()
                    .pending_update
                    .lock()
                    .unwrap()
                    .take()
                {
                    let _ = update.install(bytes);
                }
            }
        });
}

/// Windows (WebView2): ไม่ให้ Chromium ลดความเร็วตัวจับเวลา / ลดลำดับงานของหน้าเว็บ เมื่อหน้าต่างถูกบังหรือย่อ
/// — ภาพ Program / NDI / สตรีมเดินต่อเต็มเฟรมเรต · ใส่ค่าเริ่มต้นของ wry ไว้ด้วย (ตั้งค่าเองแล้วค่าเริ่มต้นหายไป)
/// หน้าต่างย่อยต้องใช้ค่าเดียวกัน (WebView2 ที่ใช้โฟลเดอร์ข้อมูลร่วมกันต้องมีอาร์กิวเมนต์ตรงกัน)
#[cfg(windows)]
const WEBVIEW2_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion \
--autoplay-policy=no-user-gesture-required --disable-background-timer-throttling \
--disable-renderer-backgrounding --disable-backgrounding-occluded-windows";

/// หน้าต่างของแอป: ไม่ให้ WebView พัก/ลดความเร็วงานเมื่อถูกบัง (macOS 14+ · ระบบอื่นไม่มีผล)
#[cfg(desktop)]
fn no_throttle<'a, R: tauri::Runtime, M: Manager<R>>(
    b: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    let b = b.background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled);
    #[cfg(windows)]
    let b = b.additional_browser_args(WEBVIEW2_ARGS);
    b
}

#[cfg(desktop)]
fn create_desktop_window(app: &mut tauri::App) -> tauri::Result<()> {
    // หน้าต่างหลักสร้างที่นี่ (ไม่ใช่ใน tauri.conf.json) เพื่อรับ window.open ของหน้า WebMix
    // (หน้าต่าง Program Output / Multiview) แล้วเปิดเป็นหน้าต่างจริงที่ผูกกับหน้าหลัก —
    // หน้าหลักเขียนเนื้อหาและส่งภาพ (srcObject) เข้าไปได้เหมือนในเบราว์เซอร์
    let handle = app.handle().clone();
    let popups = AtomicU32::new(0);
    let main = no_throttle(WebviewWindowBuilder::new(
        app,
        "main",
        WebviewUrl::default(),
    ))
    .title("WebMix Pro")
    // ให้หน้าเว็บรับไฟล์ที่ลากมาจาก Explorer / Finder เอง (HTML5 drag & drop) — ตัวรับของ Tauri กินเหตุการณ์ไว้
    .disable_drag_drop_handler()
    .inner_size(1440.0, 900.0)
    .min_inner_size(1024.0, 640.0)
    .center()
    .on_new_window(move |url, features| {
        let n = popups.fetch_add(1, Ordering::Relaxed);
        let builder = no_throttle(WebviewWindowBuilder::new(
            &handle,
            format!("popup-{n}"),
            WebviewUrl::External(url.clone()),
        ))
        .title("WebMix Pro")
        .window_features(features)
        .on_document_title_changed(|w, title| {
            let _ = w.set_title(&title);
        });
        match builder.build() {
            Ok(window) => tauri::webview::NewWindowResponse::Create { window },
            Err(_) => tauri::webview::NewWindowResponse::Deny,
        }
    })
    .build()?;
    #[cfg(target_os = "linux")]
    enable_linux_media(&main);
    let _ = main;
    Ok(())
}

#[cfg(test)]
mod sys_usage_tests {
    #[test]
    fn reports_cpu_and_memory() {
        let _ = super::sys_usage();
        std::thread::sleep(std::time::Duration::from_millis(300));
        let v = super::sys_usage();
        assert!(v["cpu"].as_f64().is_some());
        assert!(v["memTotal"].as_u64().unwrap_or(0) > 0);
        assert!(v["appMem"].as_u64().unwrap_or(0) > 0, "{v}");
    }
}
