//! เอาต์พุตภายนอก (แบบ Outputs ของ vMix): แต่ละเอาต์พุตส่ง NDI / OMT ของตัวเองตรงจากแอป ไม่ผ่าน Gateway และไม่ต้องไลฟ์
//! หน้าเว็บวาดภาพของเอาต์พุต → แปลงด้วย GPU (UYVY หรือ BGRA ถ้ามีพื้นหลังโปร่งใส) → out_frame → เธรดของเอาต์พุตส่งออก

use std::collections::HashMap;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};

use tauri::ipc::Request;
use webmix_gateway::netvideo::{Proto, Sender};

enum Msg {
    Video {
        data: Vec<u8>,
        w: u32,
        h: u32,
        bgra: bool,
        alpha: bool,
    },
    Audio {
        samples: Vec<f32>,
        rate: u32,
    },
}

struct Out {
    tx: SyncSender<Msg>,
    /// จำนวนเครื่องรับ [NDI, OMT] (-1 = ไม่ได้เปิดช่องนั้น)
    conns: Arc<[AtomicI32; 2]>,
    dropped: Arc<AtomicI32>,
    /// ที่อยู่สำหรับต่อตรง omt://IP:พอร์ต (แอป Android — ไม่ประกาศชื่อในวง LAN)
    omt_url: Option<String>,
}

static OUTS: Mutex<Option<HashMap<String, Out>>> = Mutex::new(None);

fn with<R>(f: impl FnOnce(&mut HashMap<String, Out>) -> R) -> R {
    f(OUTS.lock().unwrap().get_or_insert_with(HashMap::new))
}

/// เริ่ม (หรือเริ่มใหม่) เอาต์พุต `id` · ndi / omt = ชื่อที่จะเห็นในเครือข่าย (null = ไม่ส่งช่องนั้น)
#[tauri::command]
pub async fn out_start(
    id: String,
    ndi: Option<String>,
    omt: Option<String>,
    fps: f64,
) -> Result<(), String> {
    with(|m| m.remove(&id));
    if ndi.is_none() && omt.is_none() {
        return Ok(());
    }
    let (tx, rx) = sync_channel::<Msg>(3);
    let conns = Arc::new([AtomicI32::new(-1), AtomicI32::new(-1)]);
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<Option<String>, String>>();
    let c2 = conns.clone();
    // 29.97 / 59.94 (NTSC) → 30000/1001 · 60000/1001
    let f = fps.clamp(1.0, 120.0);
    let rate = if (f - f.round()).abs() > 0.001 {
        (f.round() as i32 * 1000, 1001)
    } else {
        (f.round() as i32, 1)
    };
    std::thread::spawn(move || run(rx, ndi, omt, rate, c2, ready_tx));
    let res = tokio::task::spawn_blocking(move || {
        ready_rx
            .recv()
            .unwrap_or_else(|_| Err("เริ่มเอาต์พุตไม่สำเร็จ".into()))
    })
    .await
    .map_err(|e| e.to_string())?;
    let omt_url = res?;
    with(|m| {
        m.insert(
            id,
            Out {
                tx,
                conns,
                dropped: Arc::new(AtomicI32::new(0)),
                omt_url,
            },
        )
    });
    Ok(())
}

fn run(
    rx: Receiver<Msg>,
    ndi: Option<String>,
    omt: Option<String>,
    fps: (i32, i32),
    conns: Arc<[AtomicI32; 2]>,
    ready: std::sync::mpsc::Sender<Result<Option<String>, String>>,
) {
    let mut senders: Vec<(usize, Sender)> = Vec::new();
    for (i, proto, name) in [(0, Proto::Ndi, ndi), (1, Proto::Omt, omt)] {
        let Some(name) = name else { continue };
        match Sender::new(proto, &name) {
            Ok(s) => {
                conns[i].store(0, Ordering::Relaxed);
                senders.push((i, s));
            }
            Err(e) => {
                let _ = ready.send(Err(format!("{}: {e}", proto.label())));
                return;
            }
        }
    }
    let url = senders.iter().find_map(|(_, s)| s.direct_url());
    let _ = ready.send(Ok(url));
    let mut checked = std::time::Instant::now();
    while let Ok(m) = rx.recv() {
        match m {
            Msg::Video {
                data,
                w,
                h,
                bgra,
                alpha,
            } => {
                for (_, s) in &senders {
                    if bgra {
                        s.video_bgra(&data, w, h, fps, alpha);
                    } else {
                        s.video(&data, w, h, fps);
                    }
                }
            }
            Msg::Audio { samples, rate } => {
                for (_, s) in &senders {
                    s.audio(&samples, rate);
                }
            }
        }
        if checked.elapsed().as_millis() > 1000 {
            checked = std::time::Instant::now();
            for (i, s) in &senders {
                conns[*i].store(s.connections(), Ordering::Relaxed);
            }
        }
    }
}

/// หยุดเอาต์พุต (ชื่อหายจากเครือข่าย)
// async = ไม่ทำบนเธรดหลักของหน้าต่าง
#[tauri::command(async)]
pub fn out_stop(id: String) {
    with(|m| m.remove(&id));
}

fn push(id: &str, msg: Msg) -> bool {
    with(|m| {
        let Some(o) = m.get(id) else { return false };
        match o.tx.try_send(msg) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => {
                o.dropped.fetch_add(1, Ordering::Relaxed);
                true
            }
            Err(TrySendError::Disconnected(_)) => false,
        }
    })
}

fn hdr<'a>(req: &'a Request<'_>, k: &str) -> Result<&'a str, String> {
    req.headers()
        .get(k)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("missing {k}"))
}

/// ภาพหนึ่งเฟรม · ส่วนหัว x-id, x-w, x-h, x-fmt (uyvy | bgra | bgra-alpha)
// async = ไม่ทำบนเธรดหลักของหน้าต่าง
#[tauri::command(async)]
pub fn out_frame(request: Request<'_>) -> Result<bool, String> {
    let id = hdr(&request, "x-id")?.to_string();
    let w: u32 = hdr(&request, "x-w")?.parse().map_err(|_| "bad width")?;
    let h: u32 = hdr(&request, "x-h")?.parse().map_err(|_| "bad height")?;
    let fmt = hdr(&request, "x-fmt")?;
    let (bgra, alpha) = match fmt {
        "uyvy" => (false, false),
        "bgra" => (true, false),
        "bgra-alpha" => (true, true),
        _ => return Err("bad format".into()),
    };
    let data = crate::body_bytes(&request)?.into_owned();
    if data.len() != (w * h * if bgra { 4 } else { 2 }) as usize {
        return Err("ขนาดเฟรมไม่ตรง".into());
    }
    Ok(push(
        &id,
        Msg::Video {
            data,
            w,
            h,
            bgra,
            alpha,
        },
    ))
}

/// เสียง f32 สเตอริโอสลับช่อง · ส่วนหัว x-id, x-rate
// async = ไม่ทำบนเธรดหลักของหน้าต่าง
#[tauri::command(async)]
pub fn out_audio(request: Request<'_>) -> Result<bool, String> {
    let id = hdr(&request, "x-id")?.to_string();
    let rate: u32 = hdr(&request, "x-rate")?.parse().map_err(|_| "bad rate")?;
    let data = crate::body_bytes(&request)?;
    let samples: Vec<f32> = data
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes(*b))
        .collect();
    Ok(push(&id, Msg::Audio { samples, rate }))
}

/// สถานะทุกเอาต์พุต: { id: { ndi, omt, dropped } } (ndi / omt = จำนวนเครื่องรับ, -1 = ไม่ได้ส่งช่องนั้น)
// async = ไม่ทำบนเธรดหลักของหน้าต่าง
#[tauri::command(async)]
pub fn out_status() -> serde_json::Value {
    with(|m| {
        serde_json::Value::Object(
            m.iter()
                .map(|(id, o)| {
                    (
                        id.clone(),
                        serde_json::json!({
                            "ndi": o.conns[0].load(Ordering::Relaxed),
                            "omt": o.conns[1].load(Ordering::Relaxed),
                            "dropped": o.dropped.load(Ordering::Relaxed),
                            "omtUrl": o.omt_url,
                        }),
                    )
                })
                .collect(),
        )
    })
}
