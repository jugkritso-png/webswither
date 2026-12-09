//! แปลงวิดีโอที่ใหญ่กว่าเอาต์พุต (เช่น 4K) เป็นไฟล์เล็กลง ด้วย ffmpeg ที่มากับแอป + ชิปของเครื่อง
//! หน้าเว็บเขียนไฟล์ต้นฉบับลงโฟลเดอร์ชั่วคราว (rec_open/rec_write) → media_convert → อ่านผลกลับทีละก้อน (media_read)
//! แตะได้เฉพาะไฟล์ในโฟลเดอร์ชั่วคราวของแอป

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;

use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, BufReader};

use crate::AppState;

static JOBS: std::sync::Mutex<Option<HashMap<u32, u32>>> = std::sync::Mutex::new(None);

/// ไฟล์ต้องอยู่ในโฟลเดอร์ชั่วคราวของแอปเท่านั้น
fn inside_scratch(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    let root = crate::scratch_dir(app)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let p = Path::new(path)
        .canonicalize()
        .map_err(|_| "ไม่พบไฟล์".to_string())?;
    if p.starts_with(&root) && p.is_file() {
        Ok(p)
    } else {
        Err("ใช้ได้เฉพาะไฟล์ชั่วคราวของแอป".into())
    }
}

fn encoder_args(encoder: &str, kbps: u32) -> Vec<String> {
    let rate = [
        "-b:v".to_string(),
        format!("{kbps}k"),
        "-maxrate".into(),
        format!("{}k", kbps * 3 / 2),
        "-bufsize".into(),
        format!("{}k", kbps * 2),
    ];
    let mut v: Vec<String> = match encoder {
        "h264_videotoolbox" | "h264_nvenc" | "h264_amf" | "h264_qsv" | "h264_mediacodec" => {
            vec!["-c:v".into(), encoder.into()]
        }
        _ => ["-c:v", "libx264", "-preset", "veryfast"]
            .map(String::from)
            .to_vec(),
    };
    if encoder != "h264_mediacodec" {
        v.extend(["-profile:v".into(), "high".into()]);
    }
    v.extend(rate);
    v
}

/// แปลง `input` เป็น MP4 (H.264 + AAC) สูงไม่เกิน `height` และไม่เกิน 60 fps · ส่งความคืบหน้าเป็นเหตุการณ์ "media-convert"
/// { id, sec } (วินาทีที่แปลงไปแล้ว) · คืน { path, bytes }
#[tauri::command]
pub async fn media_convert(
    app: AppHandle,
    state: State<'_, AppState>,
    id: u32,
    input: String,
    height: u32,
) -> Result<serde_json::Value, String> {
    let src = inside_scratch(&app, &input)?;
    let ffmpeg = match state.ffmpeg.get() {
        Some(Ok((p, _))) => p.clone(),
        _ => return Err("ไม่พบ ffmpeg".into()),
    };
    let encoder = match state.gateway.get() {
        Some(Ok(h)) => h.encoder.clone(),
        _ => "libx264".into(),
    };
    let height = height.clamp(360, 2160) & !1;
    let out = crate::scratch_dir(&app).join(format!("webmix-conv-{}-{id}.mp4", std::process::id()));
    let kbps = if height >= 1440 {
        16000
    } else if height >= 1080 {
        8000
    } else {
        5000
    };
    let mut args: Vec<String> = ["-hide_banner", "-loglevel", "error", "-nostats", "-y"]
        .map(String::from)
        .to_vec();
    if let Some(hw) = webmix_gateway::hw_decoder(&ffmpeg) {
        args.extend(["-hwaccel".into(), hw.into()]);
    }
    args.extend(["-i".into(), src.to_string_lossy().into_owned()]);
    args.extend([
        "-map".into(),
        "0:v:0".into(),
        "-map".into(),
        "0:a:0?".into(),
        "-vf".into(),
        format!("scale=-2:'min({height},ih)':flags=bicubic,format=yuv420p"),
    ]);
    args.extend(encoder_args(&encoder, kbps));
    args.extend(
        [
            "-fpsmax",
            "60",
            "-g",
            "60",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ac",
            "2",
            "-movflags",
            "+faststart",
            "-progress",
            "pipe:1",
        ]
        .map(String::from),
    );
    args.push(out.to_string_lossy().into_owned());

    let mut cmd = tokio::process::Command::new(&ffmpeg);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let mut child = cmd.spawn().map_err(|e| format!("เปิด ffmpeg ไม่ได้: {e}"))?;
    if let Some(pid) = child.id() {
        JOBS.lock()
            .unwrap()
            .get_or_insert_with(HashMap::new)
            .insert(id, pid);
    }
    let stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let app2 = app.clone();
    let progress = tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            if let Some(us) = l
                .strip_prefix("out_time_us=")
                .and_then(|v| v.trim().parse::<i64>().ok())
            {
                let _ = app2.emit(
                    "media-convert",
                    serde_json::json!({ "id": id, "sec": us as f64 / 1e6 }),
                );
            }
        }
    });
    let mut err = String::new();
    let _ = stderr.read_to_string(&mut err).await;
    let status = child.wait().await.map_err(|e| e.to_string())?;
    let _ = progress.await;
    let cancelled = JOBS
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .remove(&id)
        .is_none();
    if cancelled || !status.success() {
        let _ = tokio::fs::remove_file(&out).await;
        return Err(if cancelled {
            "ยกเลิกแล้ว".into()
        } else {
            format!(
                "แปลงไม่สำเร็จ: {}",
                err.lines().last().unwrap_or("ffmpeg error")
            )
        });
    }
    let bytes = tokio::fs::metadata(&out)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    Ok(serde_json::json!({ "path": out.to_string_lossy(), "bytes": bytes, "encoder": encoder }))
}

/// ยกเลิกงานแปลง (หยุด ffmpeg)
#[tauri::command]
pub fn media_convert_cancel(id: u32) {
    let pid = JOBS
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .remove(&id);
    if let Some(pid) = pid {
        kill(pid);
    }
}

#[cfg(unix)]
fn kill(pid: u32) {
    unsafe {
        libc::kill(pid as i32, libc::SIGKILL);
    }
}

#[cfg(windows)]
fn kill(pid: u32) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .creation_flags(0x0800_0000)
        .status();
}

/// อ่านไฟล์ชั่วคราวทีละช่วง (ไบต์ดิบ)
#[tauri::command]
pub async fn media_read(
    app: AppHandle,
    path: String,
    offset: u64,
    len: u32,
) -> Result<tauri::ipc::Response, String> {
    let p = inside_scratch(&app, &path)?;
    let mut f = tokio::fs::File::open(&p).await.map_err(|e| e.to_string())?;
    f.seek(std::io::SeekFrom::Start(offset))
        .await
        .map_err(|e| e.to_string())?;
    let mut buf = Vec::with_capacity(len.min(32 << 20) as usize);
    f.take(len.min(32 << 20) as u64)
        .read_to_end(&mut buf)
        .await
        .map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(buf))
}

/// ลบไฟล์ชั่วคราว
#[tauri::command]
pub async fn media_remove(app: AppHandle, path: String) -> Result<(), String> {
    let p = inside_scratch(&app, &path)?;
    tokio::fs::remove_file(p).await.map_err(|e| e.to_string())
}
