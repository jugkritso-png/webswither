//! WebMix Stream Gateway (Rust)
//!
//! รับวิดีโอ WebM จากหน้า WebMix ผ่าน WebSocket เข้ารหัสด้วย FFmpeg ครั้งเดียว (H.264 + AAC, MPEG-TS)
//! แล้วกระจายไปหลายปลายทาง RTMP/RTMPS/SRT พร้อมกัน — โปรโตคอลเดียวกับ `server/stream-gateway.js`
//!
//!   client → { "type": "start", "destinations": [{ "id", "name", "url" }] }
//!   client → { "type": "add", "destination": { "id", "name", "url" } }
//!   client → { "type": "stop", "id": "…" }
//!   client → { "type": "probe", "destination": { "id", "name", "url" } }  ตรวจการเชื่อมต่อและรหัสสตรีมโดยไม่ส่งภาพ (ไม่ขึ้นไลฟ์)
//!   server → { "type": "probe", "id", "ok", "message" }
//!   client → { "type": "start", "destinations": [] }  ทดสอบเข้ารหัสอย่างเดียว — status.rx = kbps ที่รับจากไคลเอนต์
//!   server → { "type": "status", "destinations": [{ "id", "name", "state", "message", "kbps", "lag", "drops", "dropped_ms" }], "encoder": { "speed", "fps" } | null }
//!
//! พารามิเตอร์ของ URL: fps, vb (kbps), res (ความสูง) · vcopy=1 = วิดีโอที่ส่งมาเป็น H.264 อยู่แล้ว (เช่นจาก WebCodecs
//! ด้วยชิปของมือถือ) → ใช้ต่อได้เลยไม่เข้ารหัสซ้ำ เข้ารหัสเฉพาะเสียงเป็น AAC
//!
//! รับสัญญาณเข้ามาเป็น Input (SRT / กล้อง IP RTSP / RTMP / NDI / OMT) ที่ /srt-in — ดู `ingest.rs`
//! ปลายทาง ndi://ชื่อ หรือ omt://ชื่อ = ส่ง Program ออกเป็นแหล่ง NDI / OMT ในวง LAN — ดู `netvideo.rs`
//!
//! ใช้ในแอปเดสก์ท็อป (ทำงานในเครื่องเดียวกับหน้า WebMix — ไม่ต้องมีเซิร์ฟเวอร์) และรันแยกเป็นโปรแกรม `webmix-gateway` ได้

pub mod feed;
mod hwlink;
mod ingest;
pub mod lanview;
pub mod netvideo;

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;

const MAX_KBPS: u32 = 51_000;
const RETRY: Duration = Duration::from_secs(5);
/// Channel slots per destination / vertical encoder feed. Only a safety net: the real limit is
/// bytes (`dest_backlog_cap`), and a full channel is handled like going over that limit.
const DEST_QUEUE: usize = 4096;
/// Output a slow destination (or the vertical encoder feed) may lag behind, in seconds of stream.
/// Over this the gateway drops whole chunks until the next keyframe (see `OutGate`).
const DEST_BACKLOG_SECS: u64 = 3;
/// Limit used when the stream bitrate is unknown (kbps = 0).
const DEST_BACKLOG_FALLBACK: u64 = 24 << 20;
/// Lower bound so a keyframe chunk always fits at very low bitrates.
const DEST_BACKLOG_MIN: u64 = 1 << 20;
/// ปลายทางที่ไลฟ์อยู่แล้วหลุด → ลองใหม่เร็ว (ปลายทางที่ยังไม่เคยขึ้นใช้ RETRY ตามเดิม กันยิงซ้ำตอนคีย์ผิด)
const RETRY_LIVE: Duration = Duration::from_secs(1);
/// ตัวเข้ารหัสล่มแล้วเริ่มใหม่ได้ไม่เกินกี่ครั้งต่อนาที (เกินนี้ = ปิดการเชื่อมต่อให้แอปต่อใหม่เองแบบเดิม)
const ENCODER_RESTARTS_PER_MIN: usize = 3;
const EBML_MAGIC: [u8; 4] = [0x1A, 0x45, 0xDF, 0xA3];
const WEBM_CLUSTER: [u8; 4] = [0x1F, 0x43, 0xB6, 0x75];
/// ส่วนหัว WebM ยาวเกินนี้ = ไม่ใช่สตรีมแบบที่รู้จัก ไม่เก็บไว้
const HEAD_MAX: usize = 1 << 20;
/// Input the encoder may lag behind before the WebSocket reader stops reading (backpressure),
/// in seconds of the incoming stream at the configured bitrate.
const INPUT_BACKLOG_SECS: usize = 3;
/// Cap used when the input bitrate is unknown (kbps = 0).
const INPUT_BACKLOG_FALLBACK: usize = 24 << 20;
/// Lower bound so a few large MediaRecorder chunks still fit at very low bitrates.
const INPUT_BACKLOG_MIN: usize = 512 << 10;
/// Longest a single backpressure wait may block the WebSocket reader. If ffmpeg is wedged
/// (alive but not reading stdin) the reader still makes slow progress, so control messages
/// such as "stop" and the socket close are not starved forever.
const INPUT_STALL: Duration = Duration::from_secs(5);

/// Bytes of the incoming stream (browser audio ~160 kbps on top of the video bitrate)
/// allowed to queue in front of the encoder.
fn input_backlog_cap(kbps: u32) -> usize {
    if kbps == 0 {
        return INPUT_BACKLOG_FALLBACK;
    }
    ((kbps as usize + 160) * 1000 / 8 * INPUT_BACKLOG_SECS).max(INPUT_BACKLOG_MIN)
}

/// Bytes of encoded output (video + 160 kbps of audio/overhead) that may wait for one destination.
fn dest_backlog_cap(kbps: u32) -> u64 {
    if kbps == 0 {
        return DEST_BACKLOG_FALLBACK;
    }
    ((kbps as u64 + 160) * 1000 / 8 * DEST_BACKLOG_SECS).max(DEST_BACKLOG_MIN)
}

/// Backlog control for one output (destination ffmpeg / LiveLan / vertical encoder) of the encoded
/// MPEG-TS. Encoded video cannot be thinned arbitrarily (a missing piece of a GOP = macroblocking /
/// decoder reset), so when the output's backlog goes over the limit the gate drops *whole chunks*
/// until a chunk that starts a video keyframe, and resumes there only once the backlog has fallen
/// below half the limit — with the cached PAT + PMT in front so the decoder can join cleanly.
#[derive(Default)]
struct OutGate {
    dropping: bool,
    /// Waiting for the first keyframe of a freshly started output (not counted as drops).
    starting: bool,
    /// Drop episodes (each one = a jump forward to a later keyframe).
    drops: u64,
    dropped_bytes: u64,
}

impl OutGate {
    /// A new output joins mid-stream: start it at a keyframe with PAT + PMT.
    fn starting() -> Self {
        Self {
            dropping: true,
            starting: true,
            ..Self::default()
        }
    }

    /// The output's process was (re)started: join at the next keyframe, keep the drop counters.
    fn restart(&mut self) {
        self.dropping = true;
        self.starting = true;
    }

    /// What (if anything) to queue for this output. `cut` = where the chunk begins (keyframe /
    /// PES start), `queued` = bytes already waiting for the output, `cap` = limit in bytes.
    fn admit(
        &mut self,
        chunk: &Bytes,
        cut: lanview::Cut,
        queued: u64,
        cap: u64,
        psi: &lanview::TsPsi,
    ) -> Option<Bytes> {
        let n = chunk.len() as u64;
        if self.dropping {
            // no video PID known (not TS / tables not seen yet) → keyframes cannot be found, resume anywhere
            let at_key = cut.key || !psi.has_video();
            if !at_key || queued > cap / 2 {
                if !self.starting {
                    self.dropped_bytes += n;
                }
                return None;
            }
            self.dropping = false;
            self.starting = false;
            if let (true, Some((pat, pmt))) = (cut.key, psi.tables()) {
                let mut v = Vec::with_capacity(pat.len() + pmt.len() + chunk.len());
                v.extend_from_slice(pat);
                v.extend_from_slice(pmt);
                v.extend_from_slice(chunk);
                return Some(Bytes::from(v));
            }
            return Some(chunk.clone());
        }
        // start dropping only where a PES begins (a continuation finishes its frame: over by ≤ 1 PES)
        if queued + n > cap && (cut.start || !psi.has_video()) {
            self.overflow(n);
            return None;
        }
        Some(chunk.clone())
    }

    /// Over the limit (or the channel is full): drop until the next keyframe.
    fn overflow(&mut self, n: u64) {
        self.dropping = true;
        self.drops += 1;
        self.dropped_bytes += n;
    }

    /// Admit and queue `chunk`; returns the bytes queued (0 = dropped).
    fn offer(
        &mut self,
        tx: &mpsc::Sender<Bytes>,
        queued: &AtomicU64,
        chunk: &Bytes,
        cut: lanview::Cut,
        cap: u64,
        psi: &lanview::TsPsi,
    ) -> u64 {
        let Some(c) = self.admit(chunk, cut, queued.load(Ordering::Relaxed), cap, psi) else {
            return 0;
        };
        let n = c.len() as u64;
        // count before sending so the writer's fetch_sub never runs ahead of the add
        queued.fetch_add(n, Ordering::Relaxed);
        match tx.try_send(c) {
            Ok(()) => n,
            Err(e) => {
                queued.fetch_sub(n, Ordering::Relaxed);
                if matches!(e, mpsc::error::TrySendError::Full(_)) {
                    self.overflow(chunk.len() as u64);
                }
                0
            }
        }
    }
}

/// Release `n` bytes from an output's backlog counter once they were written.
fn release(queued: &AtomicU64, n: usize) {
    let mut cur = queued.load(Ordering::Relaxed);
    loop {
        let next = cur.saturating_sub(n as u64);
        match queued.compare_exchange_weak(cur, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(actual) => cur = actual,
        }
    }
}

/// Recycled raw-frame buffers for NDI / OMT output from ffmpeg (a 4K UYVY frame is ~16 MB).
/// The reader takes a buffer, fills it and hands it to the sender thread, which puts it back
/// after the (synchronous) send — so steady state allocates nothing.
struct FramePool {
    size: usize,
    /// Buffers kept for reuse at most (more = freed, so a burst does not pin memory forever).
    keep: usize,
    free: Mutex<Vec<Vec<u8>>>,
    /// Buffers allocated so far (diagnostics / tests).
    allocated: AtomicUsize,
}

impl FramePool {
    fn new(size: usize, keep: usize) -> Self {
        Self {
            size,
            keep,
            free: Mutex::new(Vec::new()),
            allocated: AtomicUsize::new(0),
        }
    }

    /// A buffer of `size` bytes (contents unspecified: the caller overwrites all of it).
    fn take(&self) -> Vec<u8> {
        if let Some(b) = self.free.lock().unwrap().pop() {
            return b;
        }
        self.allocated.fetch_add(1, Ordering::Relaxed);
        vec![0u8; self.size]
    }

    fn put(&self, b: Vec<u8>) {
        let mut free = self.free.lock().unwrap();
        if b.len() == self.size && free.len() < self.keep {
            free.push(b);
        }
    }
}

/// Vertical (9:16) encoder fed with the Program MPEG-TS.
struct VerticalFeed {
    mode: String,
    tx: mpsc::Sender<Bytes>,
    queued: Arc<AtomicU64>,
    gate: OutGate,
}

/// Bytes queued for the encoder's stdin but not yet written to it.
/// Raw input is a container stream (WebM / MPEG-TS) so bytes are never dropped:
/// when over the cap the WebSocket reader waits instead (TCP backpressure to the browser).
#[derive(Default)]
struct InputBacklog {
    bytes: AtomicUsize,
    closed: AtomicBool,
    room: Notify,
}

impl InputBacklog {
    fn queued(&self) -> usize {
        self.bytes.load(Ordering::Relaxed)
    }
    fn add(&self, n: usize) {
        self.bytes.fetch_add(n, Ordering::Relaxed);
    }
    fn take(&self, n: usize) {
        let mut cur = self.bytes.load(Ordering::Relaxed);
        while let Err(now) = self.bytes.compare_exchange_weak(
            cur,
            cur.saturating_sub(n),
            Ordering::Relaxed,
            Ordering::Relaxed,
        ) {
            cur = now;
        }
        self.room.notify_waiters();
    }
    /// The encoder went away (restart / close / stdin broken): nobody will drain, stop waiting.
    fn close(&self) {
        self.closed.store(true, Ordering::Relaxed);
        self.room.notify_waiters();
    }
    /// Wait until the backlog is at or below `cap`, the encoder is gone, or `stall` passes.
    /// Returns false when it gave up because of `stall`.
    async fn wait_room(&self, cap: usize, stall: Duration) -> bool {
        let deadline = tokio::time::Instant::now() + stall;
        loop {
            let notified = self.room.notified();
            tokio::pin!(notified);
            // register before checking so a take() between the check and the await is not missed
            notified.as_mut().enable();
            if self.closed.load(Ordering::Relaxed) || self.queued() <= cap {
                return true;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return false;
            }
        }
    }
}

/// Encoder writer task: feed queued chunks to ffmpeg's stdin, releasing backlog as each is written.
async fn feed_encoder<W: AsyncWrite + Unpin>(
    mut rx: mpsc::UnboundedReceiver<Vec<u8>>,
    backlog: Arc<InputBacklog>,
    mut stdin: W,
) {
    while let Some(chunk) = rx.recv().await {
        let ok = stdin.write_all(&chunk).await.is_ok();
        backlog.take(chunk.len());
        if !ok {
            break;
        }
    }
    backlog.close();
}

/// Sender side of the encoder input, owned by `State`. Dropping it (restart, close)
/// closes stdin once drained and releases any reader waiting on backpressure.
struct EncoderInput {
    tx: mpsc::UnboundedSender<Vec<u8>>,
    backlog: Arc<InputBacklog>,
}

impl Drop for EncoderInput {
    fn drop(&mut self) {
        self.backlog.close();
    }
}

#[derive(Clone, Debug)]
pub struct Config {
    /// ที่อยู่ที่รับการเชื่อมต่อ (แอปเดสก์ท็อปใช้ 127.0.0.1)
    pub bind: IpAddr,
    /// 0 = ให้ระบบเลือกพอร์ตว่าง
    pub port: u16,
    /// ถ้าไม่ว่าง ไคลเอนต์ต้องส่ง ?token=… ให้ตรง (กันเว็บอื่นในเครื่องสั่งสตรีม)
    pub token: String,
    pub ffmpeg: String,
    pub max_destinations: usize,
    /// libx264 | h264_nvenc | h264_qsv | h264_videotoolbox | h264_amf | h264_mediacodec (Android)
    pub video_encoder: String,
    pub x264_preset: String,
    /// เปิดช่องรับอุปกรณ์ฮาร์ดแวร์ในวง LAN (ESP32 ฯลฯ) ที่ /hw — แอปเดสก์ท็อปเท่านั้น ดู hwlink.rs
    pub hw_lan: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: IpAddr::V4(Ipv4Addr::LOCALHOST),
            port: 0,
            token: String::new(),
            ffmpeg: "ffmpeg".into(),
            max_destinations: 6,
            video_encoder: "libx264".into(),
            x264_preset: String::new(),
            hw_lan: false,
        }
    }
}

/// Gateway ที่เปิดอยู่: พอร์ตจริงและ token
#[derive(Clone, Debug)]
pub struct Handle {
    pub addr: SocketAddr,
    pub token: String,
    pub srt_supported: bool,
    /// ตัวเข้ารหัสวิดีโอที่ใช้ (libx264 / h264_nvenc / h264_mediacodec …)
    pub encoder: String,
}

impl Handle {
    /// URL สำหรับใส่ในหน้า WebMix
    pub fn url(&self) -> String {
        let host = if self.addr.ip().is_unspecified() {
            "127.0.0.1".to_string()
        } else {
            self.addr.ip().to_string()
        };
        if self.token.is_empty() {
            format!("ws://{}:{}/", host, self.addr.port())
        } else {
            format!("ws://{}:{}/?token={}", host, self.addr.port(), self.token)
        }
    }
}

/// ตรวจว่ามี ffmpeg และรองรับ SRT หรือไม่: คืน (เวอร์ชัน, รองรับ SRT)
pub async fn probe_ffmpeg(ffmpeg: &str) -> Option<(String, bool)> {
    let version = quiet(Command::new(ffmpeg).args(["-hide_banner", "-version"]))
        .output()
        .await
        .ok()?;
    if !version.status.success() {
        return None;
    }
    let first = String::from_utf8_lossy(&version.stdout)
        .lines()
        .next()
        .unwrap_or("")
        .to_string();
    let protocols = quiet(Command::new(ffmpeg).args(["-hide_banner", "-protocols"]))
        .output()
        .await
        .ok();
    let srt = protocols
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .any(|l| l.trim() == "srt")
        })
        .unwrap_or(false);
    Some((first, srt))
}

/// สรุปข้อผิดพลาดของ ffmpeg ปลายทาง: บรรทัดสุดท้ายมักเป็นข้อความกว้าง ๆ ("Error opening output files: I/O error")
/// จึงเลือกบรรทัดที่บอกสาเหตุจริง และเติมคำอธิบายภาษาไทยสำหรับสาเหตุที่พบบ่อย
pub fn explain_ffmpeg_error(lines: &[String]) -> String {
    const GENERIC: [&str; 6] = [
        "Error opening output",
        "Conversion failed",
        "Error initializing",
        "Error writing trailer",
        "Error submitting",
        "Terminating thread",
    ];
    let strip = |l: &str| -> String {
        // "[tls @ 0x5555] ข้อความ" → "tls: ข้อความ"
        if let (Some(a), Some(b)) = (l.find('['), l.find(']')) {
            if a == 0 && b > a {
                let tag = l[1..b].split(" @").next().unwrap_or("").trim();
                return format!("{}: {}", tag, l[b + 1..].trim());
            }
        }
        l.to_string()
    };
    let specific = lines
        .iter()
        .rev()
        .find(|l| !GENERIC.iter().any(|g| l.contains(g)) && !l.contains("Last message repeated"));
    let last = lines.last().map(String::as_str).unwrap_or("");
    let detail = match specific {
        Some(s) if s.as_str() != last => format!(
            "{} ({})",
            strip(s),
            last.rsplit(": ").next().unwrap_or(last)
        ),
        Some(s) => strip(s),
        None => last.to_string(),
    };
    let all = lines.join("\n").to_lowercase();
    let hint = if all.contains("resolve hostname")
        || all.contains("name or service")
        || all.contains("no address associated")
    {
        "หาเซิร์ฟเวอร์ไม่เจอ (DNS) — ตรวจอินเทอร์เน็ตและที่อยู่ Server"
    } else if all.contains("mbedtls")
        || all.contains("ssl routines")
        || all.contains("tls") && (all.contains("handshake") || all.contains("certificate"))
    {
        "เชื่อมต่อแบบเข้ารหัส (RTMPS/TLS) ไม่สำเร็จ"
    } else if all.contains("connection refused") {
        "เซิร์ฟเวอร์ปฏิเสธการเชื่อมต่อ — ตรวจที่อยู่และพอร์ต"
    } else if all.contains("timed out") || all.contains("timeout") {
        "เชื่อมต่อไม่ทันเวลา — อินเทอร์เน็ตหรือไฟร์วอลล์อาจบล็อกพอร์ต"
    } else if all.contains("server error")
        || all.contains("unauthorized")
        || all.contains("publish") && all.contains("fail")
    {
        "เซิร์ฟเวอร์ไม่รับสตรีม — ตรวจ Stream Key (คีย์อาจหมดอายุหรือถูกรีเซ็ต)"
    } else {
        ""
    };
    // ไม่ให้ Stream Key หลุดไปในข้อความ (ffmpeg พิมพ์ URL ปลายทางเต็ม ๆ)
    let detail = detail
        .split(' ')
        .map(|w| {
            if ["rtmp://", "rtmps://", "srt://"]
                .iter()
                .any(|p| w.starts_with(p))
            {
                mask_url(w.trim_end_matches(':'))
            } else {
                w.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    let out = if hint.is_empty() {
        detail
    } else {
        format!("{hint} · {detail}")
    };
    out.chars().take(300).collect()
}

/// ตัวเข้ารหัสฮาร์ดแวร์ที่ควรลองบนระบบนี้ (เรียงตามลำดับที่อยากใช้)
pub fn hardware_encoders() -> &'static [&'static str] {
    if cfg!(target_os = "android") {
        &["h264_mediacodec"]
    } else if cfg!(target_os = "macos") {
        &["h264_videotoolbox"]
    } else if cfg!(windows) {
        &["h264_nvenc", "h264_qsv", "h264_amf"]
    } else {
        &["h264_nvenc", "h264_qsv"]
    }
}

/// ลองเข้ารหัสภาพ 720p 1 วินาทีด้วยตัวเข้ารหัสแต่ละตัว (ใช้อาร์กิวเมนต์ชุดเดียวกับตอนสตรีมจริง)
/// คืนตัวแรกที่ใช้ได้ — ถ้าไม่มีตัวไหนใช้ได้คืน libx264 (ซอฟต์แวร์ ใช้ได้ทุกเครื่อง)
pub async fn pick_encoder(ffmpeg: &str, candidates: &[&str]) -> String {
    pick_encoder_report(ffmpeg, candidates).await.0
}

/// เหมือน pick_encoder แต่คืนเหตุผลที่ตัวเข้ารหัสฮาร์ดแวร์ใช้ไม่ได้ด้วย (แสดงในหน้าตั้งค่า)
pub async fn pick_encoder_report(ffmpeg: &str, candidates: &[&str]) -> (String, Option<String>) {
    const KNOWN: [&str; 5] = [
        "h264_nvenc",
        "h264_qsv",
        "h264_videotoolbox",
        "h264_amf",
        "h264_mediacodec",
    ];
    let mut failures = Vec::new();
    for enc in candidates.iter().filter(|e| KNOWN.contains(e)) {
        let cfg = Config {
            video_encoder: enc.to_string(),
            ..Default::default()
        };
        let mut args: Vec<String> = [
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=1280x720:r=30",
            "-frames:v",
            "30",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        args.extend(video_args(&cfg, 720));
        args.extend(
            [
                "-pix_fmt",
                pix_fmt(enc),
                "-b:v",
                "2000k",
                "-g",
                "60",
                "-f",
                "null",
                "-",
            ]
            .iter()
            .map(|s| s.to_string()),
        );
        let run = quiet(Command::new(ffmpeg).args(&args))
            .stdin(Stdio::null())
            .output();
        match tokio::time::timeout(Duration::from_secs(20), run).await {
            Ok(Ok(out)) if out.status.success() => return (enc.to_string(), None),
            Ok(Ok(out)) => {
                let err = String::from_utf8_lossy(&out.stderr);
                let lines: Vec<&str> = err
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .collect();
                let tail = lines[lines.len().saturating_sub(2)..].join(" · ");
                failures.push(format!(
                    "{enc}: {}",
                    if tail.is_empty() {
                        format!("exit {}", out.status)
                    } else {
                        tail
                    }
                ));
            }
            Ok(Err(e)) => failures.push(format!("{enc}: {e}")),
            Err(_) => failures.push(format!("{enc}: ไม่ตอบสนองภายใน 20 วินาที")),
        }
    }
    let note = (!failures.is_empty()).then(|| failures.join(" | ").chars().take(400).collect());
    ("libx264".into(), note)
}

/// รูปแบบพิกเซลที่ส่งให้ตัวเข้ารหัส — MediaCodec ของ Android รองรับ NV12 (YUV420SemiPlanar) แทบทุกเครื่อง
/// แต่ตัวเข้ารหัสของ Qualcomm หลายรุ่นไม่รับ YUV420Planar (yuv420p)
/// ป้ายสีมาตรฐาน HD (BT.709 ช่วงจำกัด 16–235) ฝังในสตรีม — เครื่องเล่น / แพลตฟอร์มแสดงสีตรงกัน ไม่ซีดหรือดำทึบ
const COLOR_TAGS: [&str; 8] = [
    "-color_range",
    "tv",
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
];

fn pix_fmt(encoder: &str) -> &'static str {
    if encoder == "h264_mediacodec" {
        "nv12"
    } else {
        "yuv420p"
    }
}

/// ภาพแนวตั้ง 9:16 (TikTok / Reels / Shorts) สร้างจาก Program 16:9 ที่เข้ารหัสแล้ว — เข้ารหัสใหม่เฉพาะปลายทางแนวตั้ง
/// crop = ตัดกลางภาพให้เต็มจอแนวตั้ง · fit = ภาพเต็มกลางจอ พื้นหลังเป็นภาพเดิมขยายแล้วเบลอ
fn vertical_size(height: u32) -> (u32, u32) {
    if height >= 1080 {
        (1080, 1920)
    } else {
        (720, 1280)
    }
}
fn vertical_filter(mode: &str, w: u32, h: u32) -> String {
    if mode == "fit" {
        format!("split=2[bg][fg];[bg]scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},boxblur=20:2[b];[fg]scale={w}:-2[f];[b][f]overlay=0:(H-h)/2,setsar=1")
    } else {
        format!("crop=ih*9/16:ih,scale={w}:{h},setsar=1")
    }
}

/// Windows: ไม่ให้ ffmpeg เปิดหน้าต่าง console ขึ้นมา
fn quiet(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd.kill_on_drop(true)
}

/// เปิด Gateway แล้วทำงานเบื้องหลังจนกว่าโปรแกรมจะปิด
pub async fn start(cfg: Config) -> std::io::Result<Handle> {
    let listener = TcpListener::bind(SocketAddr::new(cfg.bind, cfg.port)).await?;
    let addr = listener.local_addr()?;
    let srt_supported = probe_ffmpeg(&cfg.ffmpeg)
        .await
        .map(|(_, s)| s)
        .unwrap_or(false);
    let handle = Handle {
        addr,
        token: cfg.token.clone(),
        srt_supported,
        encoder: cfg.video_encoder.clone(),
    };
    let cfg = Arc::new(cfg);
    tokio::spawn(async move {
        loop {
            let Ok((stream, peer)) = listener.accept().await else {
                continue;
            };
            let cfg = cfg.clone();
            tokio::spawn(async move {
                if let Err(e) = handle_conn(stream, peer, cfg, srt_supported).await {
                    eprintln!("[{peer}] {e}");
                }
            });
        }
    });
    Ok(handle)
}

fn same_secret(a: &str, b: &str) -> bool {
    // เทียบแบบใช้เวลาเท่ากันทุกตัวอักษร
    let (a, b) = (a.as_bytes(), b.as_bytes());
    let mut diff = (a.len() ^ b.len()) as u8;
    for i in 0..a.len().max(b.len()) {
        diff |= a.get(i).copied().unwrap_or(0) ^ b.get(i).copied().unwrap_or(0);
    }
    diff == 0
}

fn query_map(query: Option<&str>) -> HashMap<String, String> {
    url::form_urlencoded::parse(query.unwrap_or("").as_bytes())
        .into_owned()
        .collect()
}

// ชนิด Err ของ callback กำหนดโดย tokio-tungstenite (ตอบ HTTP error กลับได้) — ไม่ได้เลือกเอง
#[allow(clippy::result_large_err)]
async fn handle_conn(
    stream: TcpStream,
    peer: SocketAddr,
    cfg: Arc<Config>,
    srt_supported: bool,
) -> Result<(), String> {
    // คำขอ HTTP ธรรมดา (ไม่ใช่ WebSocket) = หน้าเช็กสถานะ
    let mut head = [0u8; 2048];
    let n = stream.peek(&mut head).await.map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&head[..n]).to_ascii_lowercase();
    if !text.contains("upgrade: websocket") {
        let mut stream = stream;
        let body = "WebMix Stream Gateway (Rust): OK\n";
        let resp = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: {}\r\naccess-control-allow-origin: *\r\nconnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes()).await;
        return Ok(());
    }

    let mut path = String::new();
    let mut query = None;
    let ws = tokio_tungstenite::accept_hdr_async(stream, |req: &Request, resp: Response| {
        path = req.uri().path().to_string();
        query = req.uri().query().map(str::to_string);
        Ok(resp)
    })
    .await
    .map_err(|e| e.to_string())?;
    let params = query_map(query.as_deref());
    let (mut sink, mut source) = ws.split();

    let reject = |reason: &'static str| {
        Message::Close(Some(CloseFrame {
            code: CloseCode::Policy,
            reason: reason.into(),
        }))
    };
    if !cfg.token.is_empty()
        && !same_secret(
            params.get("token").map(String::as_str).unwrap_or(""),
            &cfg.token,
        )
    {
        let _ = sink.send(reject("invalid token")).await;
        return Ok(());
    }
    // รับสัญญาณเข้ามาเป็น Input: SRT / กล้อง IP (RTSP) / RTMP — ดู ingest.rs
    if path == "/srt-in" {
        ingest::control(
            sink,
            source,
            cfg.clone(),
            srt_supported,
            format!("[{peer}]"),
        )
        .await;
        return Ok(());
    }
    // อุปกรณ์ฮาร์ดแวร์ในวง LAN (ไฟ Tally / แผงปุ่ม ESP32) — ดู hwlink.rs
    if path == "/hw" {
        if cfg.hw_lan {
            hwlink::control(sink, source).await;
        } else {
            let _ = sink
                .send(Message::Text(
                    json!({ "type": "hw-error", "message": "ใช้อุปกรณ์ในวง LAN ได้เฉพาะ Gateway ในแอปเดสก์ท็อป" })
                        .to_string()
                        .into(),
                ))
                .await;
        }
        return Ok(());
    }
    if path == "/srt-in/data" {
        ingest::data(
            sink,
            source,
            params.get("id").map(String::as_str).unwrap_or(""),
        )
        .await;
        return Ok(());
    }

    // 29.97 / 59.94 (NTSC) → fps 30 / 60 แบบ ×1000/1001
    let fps_raw = params.get("fps").map(|v| v.as_str()).unwrap_or("30");
    let ntsc = fps_raw == "29.97" || fps_raw == "59.94";
    let fps = if ntsc {
        fps_raw
            .parse::<f64>()
            .map(|f| f.round() as u32)
            .unwrap_or(30)
    } else {
        fps_raw
            .parse::<u32>()
            .ok()
            .filter(|f| [24, 25, 30, 50, 60].contains(f))
            .unwrap_or(30)
    };
    let kbps = params
        .get("vb")
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(4500)
        .clamp(500, MAX_KBPS);
    let height = params
        .get("res")
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(0)
        .min(4320);
    let video_copy = params.get("vcopy").is_some_and(|v| v == "1");

    // ข้อความที่จะส่งกลับไปหน้า WebMix (ส่งจาก task เดียวตามลำดับ)
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Message>();
    let writer = tokio::spawn(async move {
        while let Some(m) = out_rx.recv().await {
            let close = matches!(m, Message::Close(_));
            if sink.send(m).await.is_err() || close {
                break;
            }
        }
        // ตอบรับการปิดให้ครบขั้นตอน — หน้า WebMix จะได้รู้ว่าเป็นการหยุดตามปกติ (1000) ไม่ใช่เน็ตหลุด
        let _ = sink.close().await;
    });

    let mut session = Session::new(
        cfg.clone(),
        srt_supported,
        fps,
        kbps,
        height,
        out_tx.clone(),
        format!("[{peer}]"),
    );
    session.video_copy = video_copy;
    session.ntsc = ntsc;
    eprintln!("{} connected", session.tag);

    if let Some(legacy) = params.get("rtmp").cloned() {
        if !is_rtmp(&legacy) {
            let _ = out_tx.send(reject("invalid rtmp url"));
        } else {
            session.start_encoder();
            session.add_dest(json!({ "id": "default", "name": "RTMP", "url": legacy }));
        }
    }

    let ticker = {
        let s = session.clone();
        tokio::spawn(async move {
            let mut iv = tokio::time::interval(Duration::from_secs(2));
            loop {
                iv.tick().await;
                s.tick_kbps();
                s.report();
            }
        })
    };

    while let Some(msg) = source.next().await {
        match msg {
            Ok(Message::Binary(data)) => {
                session.write_input(data.to_vec());
                session.wait_input_room().await;
            }
            Ok(Message::Text(text)) => {
                let Ok(v) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                match v.get("type").and_then(Value::as_str) {
                    Some("start") => {
                        session.start_encoder();
                        if let Some(list) = v.get("destinations").and_then(Value::as_array) {
                            for d in list {
                                session.add_dest(d.clone());
                            }
                        }
                    }
                    Some("add") => {
                        session.start_encoder();
                        if let Some(d) = v.get("destination") {
                            session.add_dest(d.clone());
                        }
                    }
                    Some("stop") => {
                        if let Some(id) = v.get("id").and_then(Value::as_str) {
                            session.stop_dest(id);
                        }
                    }
                    Some("probe") => {
                        if let Some(d) = v.get("destination") {
                            let id: String = d
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .chars()
                                .take(40)
                                .collect();
                            let url = d
                                .get("url")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string();
                            let (ffmpeg, out) = (cfg.ffmpeg.clone(), out_tx.clone());
                            tokio::spawn(async move {
                                let (ok, message) = probe_dest(&ffmpeg, &url).await;
                                let _ = out.send(Message::Text(json!({ "type": "probe", "id": id, "ok": ok, "message": message }).to_string().into()));
                            });
                        }
                    }
                    _ => {}
                }
            }
            Ok(Message::Close(_)) | Err(_) => break,
            _ => {}
        }
    }

    ticker.abort();
    session.close();
    let _ = out_tx.send(Message::Close(Some(CloseFrame {
        code: CloseCode::Normal,
        reason: "".into(),
    })));
    let _ = tokio::time::timeout(Duration::from_secs(2), writer).await;
    eprintln!("{} disconnected", session.tag);
    Ok(())
}

/// ตรวจปลายทางโดยไม่ออกอากาศ: เชื่อมต่อและขอเผยแพร่ด้วยรหัสสตรีม (เซิร์ฟเวอร์ต้องตอบรับ) แต่ไม่ส่งภาพเลยสักเฟรม
/// ส่งแค่หัวของแทร็กเสียงเปล่า แพลตฟอร์มจึงไม่เริ่มไลฟ์ — รหัสผิด/เซิร์ฟเวอร์ปฏิเสธ = ffmpeg เปิดปลายทางไม่ได้
async fn probe_dest(ffmpeg: &str, url: &str) -> (bool, String) {
    if !is_rtmp(url) && !is_srt(url) {
        let l = url.to_ascii_lowercase();
        let msg = if l.starts_with("ndi://") || l.starts_with("omt://") || l.starts_with("lan://") {
            "ส่งออกในวง LAN — ไม่ต้องตรวจรหัส"
        } else {
            "URL ต้องเป็น rtmp://, rtmps:// หรือ srt://host:port"
        };
        return (false, msg.into());
    }
    let args = probe_args(url);
    let child = quiet(Command::new(ffmpeg).args(&args))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn();
    let Ok(child) = child else {
        return (false, "เปิด ffmpeg ไม่ได้".into());
    };
    match tokio::time::timeout(Duration::from_secs(15), child.wait_with_output()).await {
        Err(_) => (
            false,
            "ปลายทางไม่ตอบภายใน 15 วินาที — ตรวจที่อยู่ Server และไฟร์วอลล์".into(),
        ),
        Ok(Err(e)) => (false, e.to_string()),
        Ok(Ok(out)) if out.status.success() => (true, String::new()),
        Ok(Ok(out)) => {
            let lines: Vec<String> = String::from_utf8_lossy(&out.stderr)
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty() && !l.contains("Output file is empty"))
                .collect();
            (false, explain_ffmpeg_error(&lines))
        }
    }
}

/// เสียงเปล่าสำหรับตรวจปลายทาง — แปลงเป็น s16 ใน lavfi เอง: anullsrc ให้ u8 ซึ่ง ffmpeg ของแอป Android ไม่มีตัวถอด (pcm_u8)
/// (desktop/android/build-ffmpeg.sh เปิดเฉพาะ pcm_s16le / pcm_f32le) · emulator-test.sh รันคำสั่งเดียวกันกับ ffmpeg ของ Android
const PROBE_AUDIO: &str = "anullsrc=r=44100:cl=mono,aformat=sample_fmts=s16";

fn probe_args(url: &str) -> Vec<String> {
    let mut args: Vec<String> = [
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        PROBE_AUDIO,
        "-t",
        "0",
        "-c:a",
        "aac",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    args.extend(output_args(url));
    args
}

fn is_rtmp(url: &str) -> bool {
    let l = url.to_ascii_lowercase();
    (l.starts_with("rtmp://") || l.starts_with("rtmps://"))
        && url.len() > 8
        && !url.chars().any(char::is_whitespace)
}

fn is_srt(url: &str) -> bool {
    // srt://host:port[?query]
    if !url.to_ascii_lowercase().starts_with("srt://") || url.chars().any(char::is_whitespace) {
        return false;
    }
    let rest = &url[6..];
    let hostport = rest.split('?').next().unwrap_or("");
    if hostport.contains('/') || hostport.contains('#') {
        return false;
    }
    match hostport.rsplit_once(':') {
        Some((h, p)) => !h.is_empty() && !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()),
        None => false,
    }
}

fn mask_url(url: &str) -> String {
    if url.to_ascii_lowercase().starts_with("srt:") {
        url.split('?').next().unwrap_or("").to_string() + "?***"
    } else {
        match url.rfind('/') {
            Some(i) => format!("{}/***", &url[..i]),
            None => "***".into(),
        }
    }
}

/// ตัวเข้ารหัสวิดีโอ — การ์ดจอช่วยให้ 4K ลื่น
fn video_args(cfg: &Config, height: u32) -> Vec<String> {
    let v: Vec<&str> = match cfg.video_encoder.as_str() {
        "h264_nvenc" => vec![
            "-c:v",
            "h264_nvenc",
            "-preset",
            "p4",
            "-tune",
            "ll",
            "-rc",
            "cbr",
            "-profile:v",
            "high",
            "-bsf:v",
            "dump_extra",
        ],
        "h264_qsv" => vec![
            "-c:v",
            "h264_qsv",
            "-preset",
            "veryfast",
            "-profile:v",
            "high",
            "-bsf:v",
            "dump_extra",
        ],
        "h264_videotoolbox" => vec![
            "-c:v",
            "h264_videotoolbox",
            "-realtime",
            "1",
            "-profile:v",
            "high",
            "-bsf:v",
            "dump_extra",
        ],
        "h264_amf" => vec![
            "-c:v",
            "h264_amf",
            "-usage",
            "lowlatency",
            "-profile:v",
            "high",
            "-bsf:v",
            "dump_extra",
        ],
        // Android: ตัวเข้ารหัสฮาร์ดแวร์ของเครื่องผ่าน NDK MediaCodec (ไม่ต้องมี Java VM ในโปรเซส ffmpeg)
        "h264_mediacodec" => vec![
            "-c:v",
            "h264_mediacodec",
            "-ndk_codec",
            "1",
            "-bsf:v",
            "dump_extra",
        ],
        _ => {
            let preset = if !cfg.x264_preset.is_empty() {
                cfg.x264_preset.as_str()
            } else if height >= 1440 {
                "superfast"
            } else {
                "veryfast"
            };
            return [
                "-c:v",
                "libx264",
                "-preset",
                preset,
                "-tune",
                "zerolatency",
                "-profile:v",
                "high",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect();
        }
    };
    v.into_iter().map(String::from).collect()
}

/// SRT: MPEG-TS แพ็กเก็ตละ 1316 ไบต์, passphrase ส่งเป็นตัวเลือกของ ffmpeg (ไม่ถอดรหัส %xx ใน URL)
fn output_args(url: &str) -> Vec<String> {
    if is_srt(url) {
        if let Ok(u) = url::Url::parse(url) {
            let mut pairs: Vec<(String, String)> = u.query_pairs().into_owned().collect();
            let passphrase = pairs
                .iter()
                .find(|(k, _)| k == "passphrase")
                .map(|(_, v)| v.clone());
            pairs.retain(|(k, _)| k != "passphrase");
            if !pairs.iter().any(|(k, _)| k == "pkt_size") {
                pairs.push(("pkt_size".into(), "1316".into()));
            }
            if !pairs.iter().any(|(k, _)| k == "mode") {
                pairs.push(("mode".into(), "caller".into()));
            }
            let q: String = url::form_urlencoded::Serializer::new(String::new())
                .extend_pairs(pairs)
                .finish();
            let host = u.host_str().unwrap_or("");
            let port = u.port().map(|p| format!(":{p}")).unwrap_or_default();
            let mut args: Vec<String> = ["-f", "mpegts", "-mpegts_flags", "+resend_headers"]
                .iter()
                .map(|s| s.to_string())
                .collect();
            if let Some(p) = passphrase.filter(|p| !p.is_empty()) {
                args.push("-passphrase".into());
                args.push(p);
            }
            args.push(format!("srt://{host}{port}?{q}"));
            return args;
        }
    }
    vec!["-f".into(), "flv".into(), url.into()]
}

#[derive(Default)]
struct Dest {
    id: String,
    name: String,
    url: String,
    state: &'static str,
    message: String,
    bytes: u64,
    kbps: u64,
    wanted: bool,
    /// "" = แนวนอนตาม Program · "crop" / "fit" = รับภาพจากตัวเข้ารหัสแนวตั้งแบบนั้น
    vertical: String,
    /// ช่องส่งข้อมูลไปยัง ffmpeg ของปลายทางนี้ (None = ไม่ได้ทำงาน)
    tx: Option<mpsc::Sender<Bytes>>,
    /// ไบต์ที่รอส่งให้ ffmpeg ของปลายทางนี้ — เพิ่มขึ้นเรื่อย ๆ = เน็ตขาออกไปปลายทางไม่พอ
    queued: Arc<AtomicU64>,
    /// Backlog limit / keyframe-aligned dropping for this destination (`drops`, `dropped_ms` in status)
    gate: OutGate,
    /// รุ่นของโปรเซส — ใช้แยกโปรเซสเก่าที่ปิดช้าออกจากตัวใหม่
    generation: u64,
}

struct State {
    dests: Vec<Dest>,
    encoder_tx: Option<EncoderInput>,
    encoder_started: bool,
    encoder_stats: Option<(f64, f64)>,
    /// ตัวเข้ารหัสภาพแนวตั้ง (แบบ, ช่องส่ง MPEG-TS ของ Program เข้าไป)
    verticals: Vec<VerticalFeed>,
    closed: bool,
}

/// ส่วนหัวของสตรีม WebM ที่แอปส่งมา (EBML + Segment Info + Tracks ก่อน Cluster แรก)
/// ใช้เริ่มตัวเข้ารหัสตัวใหม่กลางไลฟ์: ส่วนหัว + ข้อมูลตั้งแต่ Cluster ถัดไป
#[derive(Default)]
struct InputHead {
    bytes: Vec<u8>,
    done: bool,
    usable: bool,
    /// รอ Cluster ถัดไปเพื่อป้อนตัวเข้ารหัสตัวใหม่
    resync: bool,
    restarts: Vec<Instant>,
}

fn find_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

#[derive(Clone)]
struct Session {
    cfg: Arc<Config>,
    /// ค่าที่ใช้กับตัวเข้ารหัสจริง (เปลี่ยนเป็น libx264 เมื่อตัวเข้ารหัสฮาร์ดแวร์ล่มซ้ำระหว่างไลฟ์)
    enc_cfg: Arc<Mutex<Arc<Config>>>,
    input_head: Arc<Mutex<InputHead>>,
    srt_supported: bool,
    fps: u32,
    kbps: u32,
    height: u32,
    /// วิดีโอที่รับมาเป็น H.264 แล้ว — ไม่ต้องเข้ารหัสซ้ำ
    video_copy: bool,
    /// เฟรมเรต NTSC (29.97 / 59.94): fps × 1000/1001
    ntsc: bool,
    out: mpsc::UnboundedSender<Message>,
    tag: String,
    st: Arc<Mutex<State>>,
    last_tick: Arc<Mutex<Instant>>,
    /// ไบต์ที่รับจากไคลเอนต์ในช่วงล่าสุด → kbps (ทดสอบอัปโหลดก่อนไลฟ์)
    rx_bytes: Arc<AtomicU64>,
    rx_kbps: Arc<AtomicU64>,
    /// Backpressure threshold for the encoder input, bytes (see `input_backlog_cap`).
    input_cap: usize,
}

impl Session {
    /// อัตราเฟรมสำหรับ ffmpeg (-r / fps=) เช่น "30" หรือ "30000/1001"
    fn rate(&self) -> String {
        if self.ntsc {
            format!("{}/1001", self.fps * 1000)
        } else {
            self.fps.to_string()
        }
    }
    /// อัตราเฟรมสำหรับ NDI / OMT (ตัวเศษ, ตัวส่วน)
    fn rate_pair(&self) -> (i32, i32) {
        if self.ntsc {
            (self.fps as i32 * 1000, 1001)
        } else {
            (self.fps as i32, 1)
        }
    }

    fn new(
        cfg: Arc<Config>,
        srt_supported: bool,
        fps: u32,
        kbps: u32,
        height: u32,
        out: mpsc::UnboundedSender<Message>,
        tag: String,
    ) -> Self {
        Self {
            enc_cfg: Arc::new(Mutex::new(cfg.clone())),
            input_head: Arc::new(Mutex::new(InputHead::default())),
            cfg,
            srt_supported,
            fps,
            kbps,
            height,
            video_copy: false,
            ntsc: false,
            out,
            tag,
            st: Arc::new(Mutex::new(State {
                dests: Vec::new(),
                encoder_tx: None,
                encoder_started: false,
                encoder_stats: None,
                verticals: Vec::new(),
                closed: false,
            })),
            last_tick: Arc::new(Mutex::new(Instant::now())),
            rx_bytes: Arc::new(AtomicU64::new(0)),
            rx_kbps: Arc::new(AtomicU64::new(0)),
            input_cap: input_backlog_cap(kbps),
        }
    }

    fn send(&self, v: Value) {
        let _ = self.out.send(Message::Text(v.to_string().into()));
    }

    fn report(&self) {
        let st = self.st.lock().unwrap();
        let dests: Vec<Value> = st
            .dests
            .iter()
            .map(|d| {
                let live = d.state == "live";
                // lag = ข้อมูลที่ค้างอยู่ คิดเป็นมิลลิวินาทีของสตรีม (ให้แอปลดบิตเรตเมื่อค้างมาก)
                let lag = if live { d.queued.load(Ordering::Relaxed) * 8 / (self.kbps as u64 + 160) } else { 0 };
                // drops = times the gateway skipped ahead to a keyframe because the destination was too slow,
                // dropped_ms = stream skipped in total (same unit as lag)
                let dropped_ms = d.gate.dropped_bytes * 8 / (self.kbps as u64 + 160);
                json!({ "id": d.id, "name": d.name, "state": d.state, "message": d.message, "kbps": if live { d.kbps } else { 0 }, "lag": lag, "drops": d.gate.drops, "dropped_ms": dropped_ms })
            })
            .collect();
        let encoder = st
            .encoder_stats
            .map(|(speed, fps)| json!({ "speed": speed, "fps": fps }));
        let backlog = st.encoder_tx.as_ref().map_or(0, |e| e.backlog.queued()) as u64;
        drop(st);
        // input_backlog = input waiting for the encoder, ms of stream (same unit as destination lag)
        self.send(json!({
            "type": "status", "destinations": dests, "encoder": encoder,
            "rx": self.rx_kbps.load(Ordering::Relaxed),
            "input_backlog": backlog * 8 / (self.kbps as u64 + 160),
            "input_backlog_bytes": backlog,
        }));
    }

    fn tick_kbps(&self) {
        let mut last = self.last_tick.lock().unwrap();
        let secs = last.elapsed().as_secs_f64().max(0.5);
        *last = Instant::now();
        drop(last);
        let rx = self.rx_bytes.swap(0, Ordering::Relaxed);
        self.rx_kbps.store(
            (rx as f64 * 8.0 / 1000.0 / secs).round() as u64,
            Ordering::Relaxed,
        );
        let mut st = self.st.lock().unwrap();
        for d in st.dests.iter_mut() {
            d.kbps = (d.bytes as f64 * 8.0 / 1000.0 / secs).round() as u64;
            d.bytes = 0;
        }
    }

    fn write_input(&self, data: Vec<u8>) {
        self.rx_bytes
            .fetch_add(data.len() as u64, Ordering::Relaxed);
        let tx = self
            .st
            .lock()
            .unwrap()
            .encoder_tx
            .as_ref()
            .map(|e| (e.tx.clone(), e.backlog.clone()));
        let mut data = data;
        {
            let mut h = self.input_head.lock().unwrap();
            if !h.done {
                if h.bytes.is_empty() && !data.starts_with(&EBML_MAGIC) {
                    h.done = true; // ไม่ใช่ WebM — ตัวเข้ารหัสล่มแล้วจะปิดการเชื่อมต่อแบบเดิม
                } else if let Some(i) = find_bytes(&data, &WEBM_CLUSTER) {
                    h.bytes.extend_from_slice(&data[..i]);
                    h.done = true;
                    h.usable = true;
                } else {
                    h.bytes.extend_from_slice(&data);
                    if h.bytes.len() > HEAD_MAX {
                        h.bytes = Vec::new();
                        h.done = true;
                    }
                }
            }
            if h.resync {
                // ตัวเข้ารหัสตัวใหม่: ส่วนหัว + ข้อมูลตั้งแต่ Cluster ถัดไป (ก่อนหน้านั้นทิ้ง)
                if tx.is_none() {
                    return;
                }
                let Some(i) = find_bytes(&data, &WEBM_CLUSTER) else {
                    return;
                };
                let mut v = h.bytes.clone();
                v.extend_from_slice(&data[i..]);
                data = v;
                h.resync = false;
            }
        }
        if let Some((tx, backlog)) = tx {
            let n = data.len();
            backlog.add(n);
            if tx.send(data).is_err() {
                backlog.take(n);
            }
        }
    }

    /// Backpressure: wait while the encoder's input backlog is over the cap.
    /// Called by the WebSocket reader after each binary frame, so a slow ffmpeg slows reading
    /// (and, via TCP, the browser's upload) instead of piling input up in RAM.
    async fn wait_input_room(&self) {
        let Some(backlog) = self
            .st
            .lock()
            .unwrap()
            .encoder_tx
            .as_ref()
            .map(|e| e.backlog.clone())
        else {
            return;
        };
        if backlog.queued() <= self.input_cap {
            return;
        }
        if !backlog.wait_room(self.input_cap, INPUT_STALL).await {
            eprintln!(
                "{} encoder input stalled ({} KiB queued)",
                self.tag,
                backlog.queued() >> 10
            );
        }
    }

    /// ตัวเข้ารหัสล่มระหว่างไลฟ์ (เช่น Android เรียกตัวเข้ารหัสฮาร์ดแวร์คืนตอนแอปไปอยู่เบื้องหลัง):
    /// เริ่มตัวใหม่ทันทีในการเชื่อมต่อเดิม แล้วเริ่มปลายทางใหม่ให้ได้ MPEG-TS ชุดใหม่ตั้งแต่ต้น
    /// ล่มซ้ำ (หรือล่มภายใน 5 วินาทีหลังเริ่ม) กับตัวเข้ารหัสฮาร์ดแวร์ → ใช้ libx264 แทน
    /// คืน false = เริ่มใหม่ไม่ได้ (ไม่ใช่ WebM / ล่มบ่อยเกิน) ให้ปิดการเชื่อมต่อแบบเดิม
    fn restart_encoder(&self, ran: Duration) -> bool {
        {
            let mut h = self.input_head.lock().unwrap();
            if !h.usable {
                return false;
            }
            let now = Instant::now();
            h.restarts
                .retain(|t| now.duration_since(*t) < Duration::from_secs(60));
            if h.restarts.len() >= ENCODER_RESTARTS_PER_MIN {
                return false;
            }
            h.restarts.push(now);
            let mut enc = self.enc_cfg.lock().unwrap();
            if !self.video_copy
                && enc.video_encoder != "libx264"
                && (h.restarts.len() >= 2 || ran < Duration::from_secs(5))
            {
                eprintln!(
                    "{} encoder {} failed again — switching to libx264",
                    self.tag, enc.video_encoder
                );
                let mut c = (**enc).clone();
                c.video_encoder = "libx264".into();
                *enc = Arc::new(c);
            }
            h.resync = true;
        }
        let ids: Vec<String> = {
            let mut st = self.st.lock().unwrap();
            if st.closed {
                return true;
            }
            st.encoder_tx = None;
            st.encoder_started = false;
            st.verticals.clear(); // ตัวเข้ารหัสแนวตั้งปิดแล้วเริ่มใหม่เอง (มีปลายทางแนวตั้งรออยู่)
            st.dests
                .iter()
                .filter(|d| d.wanted && d.tx.is_some())
                .map(|d| d.id.clone())
                .collect()
        };
        eprintln!(
            "{} restarting encoder ({} destination(s))",
            self.tag,
            ids.len()
        );
        self.start_encoder();
        for id in ids {
            self.spawn_dest(&id);
        }
        self.report();
        true
    }

    /// ตัวเข้ารหัสกลาง: WebM จากเบราว์เซอร์ → H.264/AAC MPEG-TS (ส่ง SPS/PPS ซ้ำทุกคีย์เฟรม ปลายทางที่เริ่มกลางคันจึงต่อได้)
    fn start_encoder(&self) {
        {
            let mut st = self.st.lock().unwrap();
            if st.encoder_started || st.closed {
                return;
            }
            st.encoder_started = true;
        }
        let (fps, kbps) = (self.rate(), self.kbps);
        let cfg = self.enc_cfg.lock().unwrap().clone();
        let mut args: Vec<String> = [
            "-hide_banner",
            "-loglevel",
            "warning",
            "-stats",
            "-stats_period",
            "2",
            "-i",
            "pipe:0",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        if self.video_copy {
            args.extend(["-c:v", "copy"].iter().map(|s| s.to_string()));
        } else {
            args.extend(video_args(&cfg, self.height));
            // ภาพจากเบราว์เซอร์เป็นช่วงเต็ม (0–255) → แปลงเป็นช่วงจำกัดแบบออกอากาศ แล้วติดป้าย BT.709
            args.extend(["-vf", "scale=out_range=tv"].iter().map(|s| s.to_string()));
            args.extend(COLOR_TAGS.iter().map(|s| s.to_string()));
            for a in [
                "-pix_fmt",
                pix_fmt(&cfg.video_encoder),
                "-r",
                &fps,
                "-g",
                &(self.fps * 2).to_string(),
                "-keyint_min",
                &(self.fps * 2).to_string(),
                "-sc_threshold",
                "0",
                "-b:v",
                &format!("{kbps}k"),
                "-maxrate",
                &format!("{kbps}k"),
                "-bufsize",
                &format!("{}k", kbps * 2),
            ] {
                args.push(a.to_string());
            }
        }
        for a in [
            "-c:a",
            "aac",
            "-ar",
            "48000",
            "-b:a",
            "128k",
            "-f",
            "mpegts",
            "-mpegts_flags",
            "+resend_headers",
            "pipe:1",
        ] {
            args.push(a.to_string());
        }
        let venc = if self.video_copy {
            "copy (H.264 จากเบราว์เซอร์)"
        } else {
            cfg.video_encoder.as_str()
        };
        eprintln!(
            "{} encoder start {}p{} {}kbps {}",
            self.tag, self.height, self.fps, kbps, venc
        );
        let child = quiet(Command::new(&self.cfg.ffmpeg).args(&args))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child = match child {
            Ok(c) => c,
            Err(e) => {
                let _ = self.out.send(Message::Close(Some(CloseFrame {
                    code: CloseCode::Error,
                    reason: format!("ffmpeg not available: {e}").into(),
                })));
                return;
            }
        };
        let stdin = child.stdin.take().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let (tx, rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let backlog = Arc::new(InputBacklog::default());
        self.st.lock().unwrap().encoder_tx = Some(EncoderInput {
            tx,
            backlog: backlog.clone(),
        });
        // ปิด stdin (เมื่อ encoder_tx ถูกทิ้ง) → ffmpeg เขียนส่วนท้ายแล้วจบเอง
        tokio::spawn(feed_encoder(rx, backlog, stdin));
        // อ่านความเร็วการเข้ารหัสจากบรรทัดสถานะของ ffmpeg (speed=1.0x คือทันเวลาจริง)
        {
            let s = self.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut buf = Vec::new();
                loop {
                    buf.clear();
                    let mut byte = [0u8; 1];
                    // บรรทัดสถานะจบด้วย \r ไม่ใช่ \n
                    loop {
                        match reader.read(&mut byte).await {
                            Ok(0) | Err(_) => return,
                            Ok(_) => {
                                if byte[0] == b'\r' || byte[0] == b'\n' {
                                    break;
                                }
                                buf.push(byte[0]);
                            }
                        }
                    }
                    let line = String::from_utf8_lossy(&buf);
                    if let Some(speed) = field(&line, "speed=") {
                        let fps = field(&line, "fps=").unwrap_or(0.0);
                        s.st.lock().unwrap().encoder_stats = Some((speed, fps));
                    } else if !line.trim().is_empty() {
                        eprintln!("{} encoder: {}", s.tag, line.trim());
                    }
                }
            });
        }
        // กระจายข้อมูลที่เข้ารหัสแล้วไปทุกปลายทางที่ทำงานอยู่
        {
            let s = self.clone();
            tokio::spawn(async move {
                let mut ts = lanview::TsChunker::default();
                let cap = dest_backlog_cap(s.kbps);
                loop {
                    // read straight into the chunker's buffer; chunks are shared slices of it
                    match stdout.read_buf(ts.read_buf()).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let pieces = ts.chunks();
                            let psi = ts.psi();
                            let mut st = s.st.lock().unwrap();
                            let st = &mut *st;
                            for piece in pieces {
                                let (chunk, cut) = (piece.data, piece.cut);
                                for v in st.verticals.iter_mut() {
                                    v.gate.offer(&v.tx, &v.queued, &chunk, cut, cap, psi);
                                }
                                for d in st.dests.iter_mut() {
                                    if !d.vertical.is_empty() {
                                        continue;
                                    }
                                    if let Some(tx) = &d.tx {
                                        d.bytes +=
                                            d.gate.offer(tx, &d.queued, &chunk, cut, cap, psi);
                                    }
                                }
                            }
                        }
                    }
                }
            });
        }
        let s = self.clone();
        let started = Instant::now();
        tokio::spawn(async move {
            let code = child.wait().await.ok().and_then(|c| c.code());
            eprintln!("{} encoder exited ({code:?})", s.tag);
            if s.st.lock().unwrap().closed || s.restart_encoder(started.elapsed()) {
                return;
            }
            let _ = s.out.send(Message::Close(Some(CloseFrame {
                code: CloseCode::Error,
                reason: format!("encoder exited ({code:?})").into(),
            })));
        });
    }

    /// MPEG-TS ของ Program → ครอป/ย่อเป็น 9:16 → MPEG-TS ไปปลายทางแนวตั้งแบบเดียวกัน (เสียงคัดลอกตามเดิม)
    fn start_vertical(&self, mode: &str) {
        {
            let st = self.st.lock().unwrap();
            if st.closed || st.verticals.iter().any(|v| v.mode == mode) {
                return;
            }
        }
        let (w, h) = vertical_size(self.height);
        let (fps, kbps) = (self.fps, self.kbps);
        let mut args: Vec<String> = [
            "-hide_banner",
            "-loglevel",
            "warning",
            "-nostats",
            "-probesize",
            "5000000",
            "-analyzeduration",
            "3000000",
            "-f",
            "mpegts",
            "-i",
            "pipe:0",
            "-vf",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        args.push(vertical_filter(mode, w, h));
        let cfg = self.enc_cfg.lock().unwrap().clone();
        args.extend(video_args(&cfg, h));
        args.extend(COLOR_TAGS.iter().map(|s| s.to_string()));
        for a in [
            "-pix_fmt",
            pix_fmt(&cfg.video_encoder),
            "-r",
            &self.rate(),
            "-g",
            &(fps * 2).to_string(),
            "-keyint_min",
            &(fps * 2).to_string(),
            "-sc_threshold",
            "0",
            "-b:v",
            &format!("{kbps}k"),
            "-maxrate",
            &format!("{kbps}k"),
            "-bufsize",
            &format!("{}k", kbps * 2),
            "-c:a",
            "copy",
            "-f",
            "mpegts",
            "-mpegts_flags",
            "+resend_headers",
            "pipe:1",
        ] {
            args.push(a.to_string());
        }
        eprintln!("{} vertical {} {}x{}", self.tag, mode, w, h);
        let child = quiet(Command::new(&self.cfg.ffmpeg).args(&args))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child = match child {
            Ok(c) => c,
            Err(e) => {
                eprintln!("{} vertical {}: {e}", self.tag, mode);
                return;
            }
        };
        let (tx, mut rx) = mpsc::channel::<Bytes>(DEST_QUEUE);
        let queued = Arc::new(AtomicU64::new(0));
        self.st.lock().unwrap().verticals.push(VerticalFeed {
            mode: mode.to_string(),
            tx: tx.clone(),
            queued: queued.clone(),
            gate: OutGate::starting(),
        });
        let mut stdin = child.stdin.take().unwrap();
        tokio::spawn(async move {
            while let Some(chunk) = rx.recv().await {
                if stdin.write_all(&chunk).await.is_err() {
                    break;
                }
                release(&queued, chunk.len());
            }
        });
        {
            let stderr = child.stderr.take().unwrap();
            let tag = format!("{} vertical {}", self.tag, mode);
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if !line.trim().is_empty() {
                        eprintln!("{tag}: {}", line.trim());
                    }
                }
            });
        }
        {
            let mut stdout = child.stdout.take().unwrap();
            let s = self.clone();
            let mode = mode.to_string();
            tokio::spawn(async move {
                let mut ts = lanview::TsChunker::default();
                let cap = dest_backlog_cap(s.kbps);
                loop {
                    // read straight into the chunker's buffer; chunks are shared slices of it
                    match stdout.read_buf(ts.read_buf()).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let pieces = ts.chunks();
                            let psi = ts.psi();
                            let mut st = s.st.lock().unwrap();
                            for piece in pieces {
                                let (chunk, cut) = (piece.data, piece.cut);
                                for d in st.dests.iter_mut().filter(|d| d.vertical == mode) {
                                    if let Some(tx) = &d.tx {
                                        d.bytes +=
                                            d.gate.offer(tx, &d.queued, &chunk, cut, cap, psi);
                                    }
                                }
                            }
                        }
                    }
                }
            });
        }
        let s = self.clone();
        let mode = mode.to_string();
        tokio::spawn(async move {
            let code = child.wait().await.ok().and_then(|c| c.code());
            eprintln!("{} vertical {} exited ({code:?})", s.tag, mode);
            let again = {
                let mut st = s.st.lock().unwrap();
                st.verticals
                    .retain(|v| !(v.mode == mode && v.tx.same_channel(&tx)));
                !st.closed && st.dests.iter().any(|d| d.wanted && d.vertical == mode)
            };
            // ล่มระหว่างไลฟ์ → เริ่มใหม่ ถ้ายังมีปลายทางแนวตั้งแบบนี้อยู่
            if again {
                tokio::time::sleep(RETRY).await;
                s.start_vertical(&mode);
            }
        });
    }

    fn dest_error(&self, id: &str, name: &str, message: &str) {
        self.send(json!({ "type": "status", "destinations": [{ "id": id, "name": name, "state": "error", "message": message, "kbps": 0 }] }));
    }

    fn add_dest(&self, raw: Value) {
        let id: String = raw
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(40)
            .collect();
        let name: String = raw
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(&id)
            .chars()
            .take(40)
            .collect();
        let url = raw
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let vertical = match raw.get("vertical").and_then(Value::as_str) {
            Some(m @ ("crop" | "fit")) => m.to_string(),
            _ => String::new(),
        };
        if id.is_empty() {
            return;
        }
        let net = netvideo::parse_url(&url);
        let lan = lanview::is_lan(&url);
        if lan && lanview::parse_url(&url).is_none() {
            return self.dest_error(&id, &name, "ลิงก์ดูในวง LAN ไม่ถูกต้อง");
        }
        if !is_rtmp(&url) && !is_srt(&url) && net.is_none() && !lan {
            return self.dest_error(
                &id,
                &name,
                "URL ต้องเป็น rtmp://, rtmps://, srt://host:port, ndi://ชื่อ หรือ omt://ชื่อ",
            );
        }
        if let Some((proto, _)) = net {
            if let Err(e) = netvideo::available(proto) {
                return self.dest_error(&id, &name, &e);
            }
        }
        if is_srt(&url) && !self.srt_supported {
            return self.dest_error(
                &id,
                &name,
                "ffmpeg ในเครื่องนี้ไม่รองรับ SRT (ต้องเป็น ffmpeg ที่คอมไพล์พร้อม libsrt)",
            );
        }
        {
            let mut st = self.st.lock().unwrap();
            if !st.dests.iter().any(|d| d.id == id) {
                if st.dests.len() >= self.cfg.max_destinations {
                    drop(st);
                    return self.dest_error(
                        &id,
                        &name,
                        &format!("เกินจำนวนปลายทางสูงสุด ({})", self.cfg.max_destinations),
                    );
                }
                st.dests.push(Dest {
                    id: id.clone(),
                    name: name.clone(),
                    state: "stopped",
                    ..Default::default()
                });
            }
            let d = st.dests.iter_mut().find(|d| d.id == id).unwrap();
            d.url = url;
            d.vertical = if net.is_some() || lan {
                String::new()
            } else {
                vertical.clone()
            };
            d.wanted = true;
            if d.tx.is_some() {
                drop(st);
                return self.report();
            }
        }
        if !vertical.is_empty() && net.is_none() && !lan {
            self.start_vertical(&vertical);
        }
        self.spawn_dest(&id);
        self.report();
    }

    fn stop_dest(&self, id: &str) {
        let mut st = self.st.lock().unwrap();
        if let Some(d) = st.dests.iter_mut().find(|d| d.id == id) {
            d.wanted = false;
            d.message.clear();
            // ปิดช่องส่งข้อมูล → stdin ของ ffmpeg ปิด → ffmpeg จบเอง (ถ้าไม่จบใน 3 วินาทีจะถูกปิด)
            if d.tx.take().is_none() {
                d.state = "stopped";
            }
        }
        drop(st);
        self.report();
    }

    fn spawn_dest(&self, id: &str) {
        let (url, name, generation) = {
            let mut st = self.st.lock().unwrap();
            if st.closed {
                return;
            }
            let Some(d) = st.dests.iter_mut().find(|d| d.id == id) else {
                return;
            };
            d.state = "connecting";
            d.message.clear();
            d.generation += 1;
            (d.url.clone(), d.name.clone(), d.generation)
        };
        // LiveLan: ตัด MPEG-TS เป็น HLS เองในโปรเซสนี้ ไม่ต้องใช้ ffmpeg
        if let Some((key, title)) = lanview::parse_url(&url) {
            self.run_lan(id, generation, key, title, name);
            return;
        }
        let net = netvideo::parse_url(&url);
        // NDI / OMT ในแอปเดสก์ท็อป: หน้าเว็บส่งภาพ Program ดิบเข้ามาเอง → ส่งตรง ไม่ต้องใช้ ffmpeg
        if let Some((proto, src_name)) = net.clone() {
            if feed::enabled() {
                self.run_net_direct(id, generation, proto, src_name, name);
                return;
            }
        }
        // NDI / OMT: ถอดรหัส Program เป็นเฟรมดิบ — ภาพ UYVY ทาง stdout · เสียงทาง TCP ภายในเครื่อง
        let net_audio = match net {
            Some(_) => match std::net::TcpListener::bind("127.0.0.1:0")
                .and_then(|l| l.set_nonblocking(true).map(|_| l))
                .and_then(TcpListener::from_std)
            {
                Ok(l) => Some(l),
                Err(e) => return self.dest_failed(id, &format!("เปิดช่องเสียงภายในไม่ได้: {e}")),
            },
            None => None,
        };
        let (nw, nh) = (((self.height * 16 / 9) + 1) & !1, self.height & !1);
        let mut args: Vec<String> = if net.is_some() {
            vec!["-hide_banner", "-loglevel", "error", "-nostats"]
        } else {
            vec![
                "-hide_banner",
                "-loglevel",
                "error",
                "-nostats",
                "-progress",
                "pipe:1",
            ]
        }
        .into_iter()
        .map(String::from)
        .collect();
        // NDI/OMT: ถอดรหัสเธรดเดียว — แบบหลายเธรดต่อเฟรมหน่วงภาพไว้เท่าจำนวนเธรด (เครื่องหลายคอร์ = หลายร้อยมิลลิวินาที)
        if net.is_some() {
            args.extend(["-threads", "1", "-flags", "low_delay"].map(String::from));
            // ถอดรหัสด้วยชิปของเครื่อง (Mac: VideoToolbox · Windows: D3D11) — ลด CPU มาก · ไม่มี/ใช้ไม่ได้ = CPU ตามเดิม
            if let Some(hw) = hw_decoder(&self.cfg.ffmpeg) {
                args.extend(["-hwaccel".to_string(), hw.to_string()]);
            }
        }
        // ต้องอ่านนานกว่า 1 ช่วงคีย์เฟรม ปลายทางที่เริ่มกลางไลฟ์จึงเจอ SPS/PPS เสมอ
        args.extend(
            [
                "-probesize",
                "5000000",
                "-analyzeduration",
                "3000000",
                "-f",
                "mpegts",
                "-i",
                "pipe:0",
            ]
            .map(String::from),
        );
        if let (Some(_), Some(l)) = (&net, &net_audio) {
            let port = l.local_addr().map(|a| a.port()).unwrap_or(0);
            args.extend([
                "-map".into(),
                "0:v:0".into(),
                "-vf".into(),
                format!("scale={nw}:{nh}:flags=bicubic,fps={}", self.rate()),
                "-pix_fmt".into(),
                "uyvy422".into(),
                "-f".into(),
                "rawvideo".into(),
                "pipe:1".into(),
                "-map".into(),
                "0:a:0".into(),
                "-ac".into(),
                "2".into(),
                "-ar".into(),
                "48000".into(),
                "-f".into(),
                "f32le".into(),
                format!("tcp://127.0.0.1:{port}"),
            ]);
        } else {
            args.push("-c".into());
            args.push("copy".into());
            args.extend(output_args(&url));
        }
        eprintln!("{} → {} {}", self.tag, name, mask_url(&url));
        let child = quiet(Command::new(&self.cfg.ffmpeg).args(&args))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child: Child = match child {
            Ok(c) => c,
            Err(e) => {
                let mut st = self.st.lock().unwrap();
                if let Some(d) = st.dests.iter_mut().find(|d| d.id == id) {
                    d.state = "error";
                    d.message = format!("เปิด ffmpeg ไม่ได้: {e}");
                }
                return;
            }
        };
        let (tx, mut rx) = mpsc::channel::<Bytes>(DEST_QUEUE);
        let queued = Arc::new(AtomicU64::new(0));
        {
            let mut st = self.st.lock().unwrap();
            if let Some(d) = st.dests.iter_mut().find(|d| d.id == id) {
                d.tx = Some(tx);
                d.queued = queued.clone();
                d.gate.restart();
            }
        }
        let mut stdin = child.stdin.take().unwrap();
        tokio::spawn(async move {
            while let Some(chunk) = rx.recv().await {
                if stdin.write_all(&chunk).await.is_err() {
                    break;
                }
                release(&queued, chunk.len());
            }
        });
        let stdout = child.stdout.take().unwrap();
        if let (Some((proto, src_name)), Some(listener)) = (net, net_audio) {
            self.run_net_sender(id, generation, proto, src_name, stdout, listener, (nw, nh));
        } else {
            // live = ffmpeg เขียนข้อมูลออกไปยังปลายทางได้จริงแล้ว (out_time เริ่มเดิน)
            {
                let s = self.clone();
                let id = id.to_string();
                tokio::spawn(async move {
                    let mut lines = BufReader::new(stdout).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        if let Some(v) = line.strip_prefix("out_time_us=") {
                            if v.trim().parse::<i64>().map(|t| t > 0).unwrap_or(false) {
                                let mut st = s.st.lock().unwrap();
                                if let Some(d) = st
                                    .dests
                                    .iter_mut()
                                    .find(|d| d.id == id && d.generation == generation)
                                {
                                    if d.state == "connecting" {
                                        d.state = "live";
                                        eprintln!("{} ✓ {} live", s.tag, d.name);
                                        drop(st);
                                        s.report();
                                    }
                                }
                            }
                        }
                    }
                });
            }
        }
        let recent_err = Arc::new(Mutex::new(Vec::<String>::new()));
        {
            let stderr = child.stderr.take().unwrap();
            let recent_err = recent_err.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if !line.trim().is_empty() {
                        let mut r = recent_err.lock().unwrap();
                        r.push(line.trim().chars().take(300).collect());
                        if r.len() > 12 {
                            r.remove(0);
                        }
                    }
                }
            });
        }
        let s = self.clone();
        let id = id.to_string();
        tokio::spawn(async move {
            // ปิดได้ช้าสุด 3 วินาทีหลังหยุดส่งข้อมูล
            let status = loop {
                tokio::select! {
                    r = child.wait() => break r.ok(),
                    _ = tokio::time::sleep(Duration::from_millis(500)) => {
                        let stopping = {
                            let st = s.st.lock().unwrap();
                            st.closed || st.dests.iter().find(|d| d.id == id).map(|d| d.generation != generation || d.tx.is_none()).unwrap_or(true)
                        };
                        if stopping {
                            match tokio::time::timeout(Duration::from_secs(3), child.wait()).await {
                                Ok(r) => break r.ok(),
                                Err(_) => { let _ = child.kill().await; break None; }
                            }
                        }
                    }
                }
            };
            let was_live;
            let retry = {
                let mut st = s.st.lock().unwrap();
                let closed = st.closed;
                let Some(d) = st
                    .dests
                    .iter_mut()
                    .find(|d| d.id == id && d.generation == generation)
                else {
                    return;
                };
                d.tx = None;
                was_live = d.state == "live";
                if !d.wanted || closed {
                    d.state = "stopped";
                    false
                } else {
                    d.state = "error";
                    let err = explain_ffmpeg_error(&recent_err.lock().unwrap());
                    d.message = if err.is_empty() {
                        format!("การเชื่อมต่อปิดลง ({:?})", status.and_then(|c| c.code()))
                    } else {
                        err
                    };
                    eprintln!("{} ✕ {}: {}", s.tag, d.name, d.message);
                    true
                }
            };
            s.report();
            if retry {
                tokio::time::sleep(if was_live { RETRY_LIVE } else { RETRY }).await;
                let again = {
                    let st = s.st.lock().unwrap();
                    !st.closed
                        && st.dests.iter().any(|d| {
                            d.id == id && d.wanted && d.tx.is_none() && d.generation == generation
                        })
                };
                if again {
                    s.spawn_dest(&id);
                    s.report();
                }
            }
        });
    }

    fn dest_failed(&self, id: &str, message: &str) {
        let mut st = self.st.lock().unwrap();
        if let Some(d) = st.dests.iter_mut().find(|d| d.id == id) {
            d.state = "error";
            d.message = message.to_string();
        }
    }

    /// LiveLan: รับ MPEG-TS ของ Program → ตัดเป็น HLS เก็บในหน่วยความจำ → เซิร์ฟเวอร์ในวง LAN ส่งให้เบราว์เซอร์
    fn run_lan(&self, id: &str, generation: u64, key: String, title: String, name: String) {
        let reg = match lanview::register(&key, &title) {
            Ok(v) => v,
            Err(e) => return self.dest_failed(id, &e),
        };
        let (tx, mut rx) = mpsc::channel::<Bytes>(DEST_QUEUE);
        let queued = Arc::new(AtomicU64::new(0));
        {
            let mut st = self.st.lock().unwrap();
            if let Some(d) = st
                .dests
                .iter_mut()
                .find(|d| d.id == id && d.generation == generation)
            {
                d.tx = Some(tx);
                d.queued = queued.clone();
                d.gate.restart();
                d.message = format!("ดูในเบราว์เซอร์: {}", reg.url);
            }
        }
        eprintln!("{} → {} LiveLan", self.tag, name);
        let s = self.clone();
        let id = id.to_string();
        tokio::spawn(async move {
            // segments go to memory (lanview::HlsStore): no disk I/O on this async task
            let mut seg = lanview::Segmenter::new(reg.store.clone());
            while let Some(chunk) = rx.recv().await {
                release(&queued, chunk.len());
                let before = seg.segments();
                seg.feed(&chunk);
                if before == 0 && seg.segments() > 0 {
                    let mut st = s.st.lock().unwrap();
                    if let Some(d) = st
                        .dests
                        .iter_mut()
                        .find(|d| d.id == id && d.generation == generation)
                    {
                        if d.state == "connecting" {
                            d.state = "live";
                        }
                    }
                    drop(st);
                    eprintln!("{} ✓ {} live", s.tag, name);
                    s.report();
                }
            }
            // เลิกส่งเฉพาะของรอบนี้ — รอบใหม่ (ถ้ามี) ใช้ที่เก็บของตัวเอง
            lanview::unregister(&reg);
            let mut st = s.st.lock().unwrap();
            let Some(d) = st
                .dests
                .iter_mut()
                .find(|d| d.id == id && d.generation == generation)
            else {
                return;
            };
            d.tx = None;
            d.state = "stopped";
            d.message.clear();
            drop(st);
            s.report();
        });
    }

    /// เฟรม UYVY จาก ffmpeg + เสียงจาก TCP → แหล่ง NDI / OMT · แสดงจำนวนเครื่องที่รับอยู่ในสถานะปลายทาง
    /// NDI / OMT จากภาพดิบที่หน้าเว็บส่งมา (feed) — ไม่มี ffmpeg · หยุดเมื่อสั่งหยุด / ปิดเซสชัน / เริ่มรุ่นใหม่
    fn run_net_direct(
        &self,
        id: &str,
        generation: u64,
        proto: netvideo::Proto,
        src_name: String,
        name: String,
    ) {
        // ช่องข้อมูล MPEG-TS ไม่ได้ใช้ แต่ต้องมีไว้ให้คำสั่งหยุดปิดได้ (ทิ้งข้อมูลที่ส่งมา)
        let (tx, mut rx) = mpsc::channel::<Bytes>(DEST_QUEUE);
        let queued = Arc::new(AtomicU64::new(0));
        {
            let queued = queued.clone();
            tokio::spawn(async move {
                while let Some(chunk) = rx.recv().await {
                    release(&queued, chunk.len());
                }
            });
        }
        {
            let mut st = self.st.lock().unwrap();
            if let Some(d) = st
                .dests
                .iter_mut()
                .find(|d| d.id == id && d.generation == generation)
            {
                d.tx = Some(tx);
                d.queued = queued;
                d.gate = OutGate::default();
            }
        }
        let rx = feed::subscribe();
        let s = self.clone();
        let id = id.to_string();
        let fps = self.rate_pair();
        std::thread::spawn(move || {
            let sender = match netvideo::Sender::new(proto, &src_name) {
                Ok(x) => x,
                Err(e) => {
                    s.dest_failed(&id, &e);
                    s.stop_dest(&id);
                    return;
                }
            };
            eprintln!(
                "{} {} source \"{src_name}\" direct from Program",
                s.tag,
                proto.label()
            );
            let (mut live, mut seen, mut waiting) = (false, -1, false);
            let mut checked = Instant::now();
            loop {
                let m = rx.recv_timeout(Duration::from_millis(500));
                // ยังต้องทำงานอยู่ไหม
                {
                    let mut st = s.st.lock().unwrap();
                    let closed = st.closed;
                    let Some(d) = st
                        .dests
                        .iter_mut()
                        .find(|d| d.id == id && d.generation == generation)
                    else {
                        break;
                    };
                    if closed || d.tx.is_none() {
                        d.state = "stopped";
                        d.message.clear();
                        drop(st);
                        s.report();
                        break;
                    }
                    let fresh = feed::fresh(2000);
                    if !fresh && !waiting {
                        waiting = true;
                        d.message = "ไม่มีภาพจาก Program — หน้า WebMix หยุดส่งภาพ".into();
                        drop(st);
                        s.report();
                    } else if fresh && waiting {
                        waiting = false;
                        d.message.clear();
                        seen = -1;
                    }
                }
                match m {
                    Ok(feed::Frame::Video {
                        uyvy,
                        width,
                        height,
                    }) => {
                        sender.video(&uyvy, width, height, fps);
                        if !live {
                            live = true;
                            let mut st = s.st.lock().unwrap();
                            if let Some(d) = st
                                .dests
                                .iter_mut()
                                .find(|d| d.id == id && d.generation == generation)
                            {
                                d.state = "live";
                            }
                            drop(st);
                            eprintln!("{} ✓ {} live (direct)", s.tag, name);
                            s.report();
                        }
                    }
                    Ok(feed::Frame::Audio { samples, rate }) => sender.audio(&samples, rate),
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                    Err(_) => break,
                }
                if live && checked.elapsed() > Duration::from_secs(1) {
                    checked = Instant::now();
                    let n = sender.connections();
                    if n != seen && !waiting {
                        seen = n;
                        let msg = if n > 0 {
                            format!("{} “{src_name}” · ผู้รับ {n} เครื่อง · ส่งตรง", proto.label())
                        } else {
                            format!("{} “{src_name}” · ยังไม่มีเครื่องรับ · ส่งตรง", proto.label())
                        };
                        let mut st = s.st.lock().unwrap();
                        if let Some(d) = st
                            .dests
                            .iter_mut()
                            .find(|d| d.id == id && d.generation == generation)
                        {
                            d.message = msg;
                        }
                        drop(st);
                        s.report();
                    }
                }
            }
        });
    }

    #[allow(clippy::too_many_arguments)]
    fn run_net_sender(
        &self,
        id: &str,
        generation: u64,
        proto: netvideo::Proto,
        src_name: String,
        mut stdout: tokio::process::ChildStdout,
        listener: TcpListener,
        size: (u32, u32),
    ) {
        enum Msg {
            Video(Vec<u8>),
            Audio(Vec<f32>),
        }
        let (tx, rx) = std::sync::mpsc::channel::<Msg>();
        let pending = Arc::new(AtomicU64::new(0));
        let (w, h) = size;
        let fps = self.rate_pair();
        // ภาพ: อ่านทีละเฟรมเต็ม ส่งให้เธรดของไลบรารี · ข้อมูลมาเป็นช่วง ๆ (ก้อนละ ~0.2 วิ) จึงต้องพักได้ ~1 วินาที
        // (เดิมพักได้แค่ 6 เฟรม → เฟรมที่มาพร้อมกันถูกทิ้งเกือบหมด ภาพปลายทางกระตุก/เฟรมเรตไม่สม่ำเสมอ)
        let cap = (self.fps.max(1) as u64).max(10);
        let keep = self.fps.max(1) as u64 / 5 + 4;
        // frames in flight are normally ≤ keep (older ones are skipped), plus the one being read
        let pool = Arc::new(FramePool::new((w * h * 2) as usize, keep as usize + 2));
        {
            let (tx, pending, pool) = (tx.clone(), pending.clone(), pool.clone());
            tokio::spawn(async move {
                let mut frame = pool.take();
                while stdout.read_exact(&mut frame).await.is_ok() {
                    if pending.load(Ordering::Relaxed) < cap {
                        pending.fetch_add(1, Ordering::Relaxed);
                        // hand this buffer over and read the next frame into a recycled one
                        let full = std::mem::replace(&mut frame, pool.take());
                        if tx.send(Msg::Video(full)).is_err() {
                            break;
                        }
                    }
                }
            });
        }
        // เสียง: ffmpeg ต่อเข้ามาที่พอร์ตภายใน แล้วส่ง f32 สเตอริโอมาเรื่อย ๆ
        {
            let tx = tx.clone();
            tokio::spawn(async move {
                let Ok(Ok((mut sock, _))) =
                    tokio::time::timeout(Duration::from_secs(20), listener.accept()).await
                else {
                    return;
                };
                let mut buf = vec![0u8; 960 * 2 * 4];
                loop {
                    match sock.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(mut n) => {
                            // ให้ได้ครบทีละตัวอย่าง (4 ไบต์ × 2 ช่อง)
                            while n % 8 != 0 {
                                match sock.read(&mut buf[n..n + 1]).await {
                                    Ok(1) => n += 1,
                                    _ => return,
                                }
                            }
                            let samples: Vec<f32> = buf[..n]
                                .as_chunks::<4>()
                                .0
                                .iter()
                                .map(|b| f32::from_le_bytes(*b))
                                .collect();
                            if tx.send(Msg::Audio(samples)).is_err() {
                                break;
                            }
                        }
                    }
                }
            });
        }
        drop(tx);
        let s = self.clone();
        let id = id.to_string();
        std::thread::spawn(move || {
            let sender = match netvideo::Sender::new(proto, &src_name) {
                Ok(x) => x,
                Err(e) => {
                    s.dest_failed(&id, &e);
                    s.stop_dest(&id);
                    return;
                }
            };
            eprintln!(
                "{} {} source \"{src_name}\" {w}x{h}@{:.2}",
                s.tag,
                proto.label(),
                fps.0 as f64 / fps.1.max(1) as f64
            );
            let mut live = false;
            let mut seen = -1;
            // ปล่อยเฟรมตามจังหวะ fps — ffmpeg ถอดรหัสมาเป็นชุด ๆ ถ้าส่งทันทีผู้รับจะเห็นกระตุก
            let frame_dur = Duration::from_secs_f64(fps.1.max(1) as f64 / fps.0.max(1) as f64);
            let mut next_at: Option<Instant> = None;
            let mut checked = Instant::now();
            while let Ok(m) = rx.recv() {
                match m {
                    Msg::Video(f) => {
                        // ค้างในคิวเกินหนึ่งก้อนข้อมูล (~0.2 วิ) + 3 เฟรม = หน่วงสะสม → ข้ามเฟรมเก่าทิ้งจนตามทัน
                        // (ต้นทางกับตัวส่งเดินที่ fps เดียวกัน คิวที่ค้างจะไม่ลดเอง — เดิมยอมค้างถึง ~0.6 วิ ภาพหน่วงตลอด)
                        if pending.load(Ordering::Relaxed) > keep {
                            pending.fetch_sub(1, Ordering::Relaxed);
                            pool.put(f);
                            continue;
                        }
                        // เริ่มใหม่ = รอให้มีเฟรมพักไว้สัก 3 เฟรมก่อน จังหวะที่ส่งออกจะไม่สะดุดตามข้อมูลที่มาไม่สม่ำเสมอ
                        let target = next_at.unwrap_or_else(|| Instant::now() + frame_dur * 3);
                        let now = Instant::now();
                        if target > now {
                            std::thread::sleep(target - now);
                        }
                        // ช้ากว่ากำหนดเกิน 2 เฟรม (เช่น ต้นทางสะดุด) → ตั้งจังหวะใหม่ ไม่เร่งส่งชดเชย
                        let base = if now > target + frame_dur * 2 {
                            now + frame_dur * 2
                        } else {
                            target
                        };
                        next_at = Some(base + frame_dur);
                        pending.fetch_sub(1, Ordering::Relaxed);
                        sender.video(&f, w, h, fps);
                        // the send copies / finishes with the frame synchronously → reuse it
                        pool.put(f);
                        let mut st = s.st.lock().unwrap();
                        let Some(d) = st
                            .dests
                            .iter_mut()
                            .find(|d| d.id == id && d.generation == generation)
                        else {
                            break;
                        };
                        if !live {
                            live = true;
                            d.state = "live";
                            drop(st);
                            eprintln!("{} ✓ {} live", s.tag, src_name);
                            s.report();
                        }
                    }
                    Msg::Audio(a) => sender.audio(&a, 48000),
                }
                if checked.elapsed() > Duration::from_secs(1) {
                    checked = Instant::now();
                    let n = sender.connections();
                    if n != seen {
                        seen = n;
                        let msg = if n > 0 {
                            format!("{} “{src_name}” · ผู้รับ {n} เครื่อง", proto.label())
                        } else {
                            format!("{} “{src_name}” · ยังไม่มีเครื่องรับ", proto.label())
                        };
                        let mut st = s.st.lock().unwrap();
                        if let Some(d) = st
                            .dests
                            .iter_mut()
                            .find(|d| d.id == id && d.generation == generation)
                        {
                            d.message = msg;
                        }
                        drop(st);
                        s.report();
                    }
                }
            }
        });
    }

    fn close(&self) {
        let mut st = self.st.lock().unwrap();
        st.closed = true;
        st.encoder_tx = None; // ปิด stdin ของตัวเข้ารหัส
        st.verticals.clear(); // ปิด stdin ของตัวเข้ารหัสแนวตั้ง
        for d in st.dests.iter_mut() {
            d.wanted = false;
            d.tx = None;
        }
    }
}

fn field(line: &str, key: &str) -> Option<f64> {
    let i = line.find(key)? + key.len();
    let rest = line[i..].trim_start();
    let num: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    num.parse().ok()
}

/// ตัวถอดรหัสฮาร์ดแวร์ที่ ffmpeg ตัวนี้มี (ถามครั้งเดียวต่อโปรแกรม) — ใส่ `-hwaccel` ที่ไม่มีจะทำให้ ffmpeg ไม่ยอมเริ่ม
pub fn hw_decoder(ffmpeg: &str) -> Option<&'static str> {
    static HW: std::sync::OnceLock<Option<&'static str>> = std::sync::OnceLock::new();
    *HW.get_or_init(|| {
        let want: &[&'static str] = if cfg!(target_os = "macos") {
            &["videotoolbox"]
        } else if cfg!(windows) {
            &["d3d11va", "dxva2"]
        } else {
            &[]
        };
        if want.is_empty() {
            return None;
        }
        let mut cmd = std::process::Command::new(ffmpeg);
        cmd.args(["-hide_banner", "-hwaccels"])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let out = cmd.output().ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let have: Vec<&str> = text.lines().map(str::trim).collect();
        let hw = want.iter().copied().find(|w| have.contains(w));
        eprintln!(
            "hardware decode for NDI/OMT: {}",
            hw.unwrap_or("none (CPU)")
        );
        hw
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const VPID: u16 = 0x100;
    const APID: u16 = 0x101;
    const PMT_PID: u16 = 0x1000;

    fn ts_header(pid: u16, pusi: bool) -> [u8; 188] {
        let mut p = [0xffu8; 188];
        p[0] = 0x47;
        p[1] = (if pusi { 0x40 } else { 0 }) | (pid >> 8) as u8;
        p[2] = pid as u8;
        p[3] = 0x10; // payload only
        p
    }

    fn pat() -> [u8; 188] {
        let mut p = ts_header(0, true);
        // pointer, table_id, section_length=13, tsid, version, section, last, program 1 → PMT_PID, CRC
        let sec = [
            0x00,
            0x00,
            0xb0,
            0x0d,
            0x00,
            0x01,
            0xc1,
            0x00,
            0x00,
            0x00,
            0x01,
            0xe0 | (PMT_PID >> 8) as u8,
            PMT_PID as u8,
            0,
            0,
            0,
            0,
        ];
        p[4..4 + sec.len()].copy_from_slice(&sec);
        p
    }

    fn pmt() -> [u8; 188] {
        let mut p = ts_header(PMT_PID, true);
        // section_length = 9 (header after length) + 5 + 5 (two streams) + 4 (CRC) = 23
        let sec = [
            0x00,
            0x02,
            0xb0,
            23,
            0x00,
            0x01,
            0xc1,
            0x00,
            0x00,
            0xe0 | (VPID >> 8) as u8,
            VPID as u8,
            0xf0,
            0x00,
            0x1b,
            0xe0 | (VPID >> 8) as u8,
            VPID as u8,
            0xf0,
            0x00,
            0x0f,
            0xe0 | (APID >> 8) as u8,
            APID as u8,
            0xf0,
            0x00,
            0,
            0,
            0,
            0,
        ];
        p[4..4 + sec.len()].copy_from_slice(&sec);
        p
    }

    /// Media packet carrying a running sequence number in its last 4 bytes.
    fn media(pid: u16, pes_start: bool, key: bool, seq: u32) -> [u8; 188] {
        let mut p = ts_header(pid, pes_start);
        if key {
            p[3] = 0x30; // adaptation field + payload
            p[4] = 1;
            p[5] = 0x40; // random_access_indicator
        }
        p[184..].copy_from_slice(&seq.to_be_bytes());
        p
    }

    fn pid_of(p: &[u8]) -> u16 {
        (((p[1] & 0x1f) as u16) << 8) | p[2] as u16
    }

    /// A slow destination behind the gate: backlog stays under the byte limit, and every time the
    /// stream resumes after a drop (and at the very start) it starts with PAT + PMT + a keyframe.
    #[test]
    fn slow_destination_drops_whole_gops_and_resumes_at_keyframe() {
        // synthetic encoder output: PAT/PMT then frames of 40 packets, keyframe every 30 frames
        let mut stream = Vec::new();
        let mut seq = 0u32;
        let mut pes_starts = std::collections::HashSet::new();
        for frame in 0..900u32 {
            if frame % 10 == 0 {
                stream.extend_from_slice(&pat());
                stream.extend_from_slice(&pmt());
            }
            for i in 0..40 {
                if i == 0 {
                    pes_starts.insert(seq);
                }
                stream.extend_from_slice(&media(VPID, i == 0, i == 0 && frame % 30 == 0, seq));
                seq += 1;
            }
            pes_starts.insert(seq);
            stream.extend_from_slice(&media(APID, true, false, seq));
            seq += 1;
        }
        let cap = 400 * 188u64; // ~1/2 GOP: forces drops
        let (tx, mut rx) = mpsc::channel::<Bytes>(DEST_QUEUE);
        let queued = AtomicU64::new(0);
        let mut gate = OutGate::starting();
        let mut ts = lanview::TsChunker::default();
        let mut last_seq: Option<u32> = None;
        let (mut resumes, mut peak, mut received) = (0u64, 0u64, 0usize);
        let (mut credit, mut next) = (0usize, None::<Bytes>);
        // pipe reads not aligned to packets; the destination drains 3/4 of the input rate,
        // then the input ends and the destination drains what is left
        let reads = stream.chunks(5000).chain(std::iter::repeat_n(&[][..], 100));
        for read in reads {
            for piece in ts.push(read) {
                gate.offer(&tx, &queued, &piece.data, piece.cut, cap, ts.psi());
            }
            peak = peak.max(queued.load(Ordering::Relaxed));
            credit += 3750;
            loop {
                if next.is_none() {
                    next = rx.try_recv().ok();
                }
                let Some(chunk) = next.take_if(|c| c.len() <= credit) else {
                    if next.is_none() {
                        credit = 0; // idle link: no saved-up burst
                    }
                    break;
                };
                credit -= chunk.len();
                release(&queued, chunk.len());
                received += chunk.len();
                assert_eq!(chunk.len() % 188, 0, "chunks are whole TS packets");
                let pkts: Vec<&[u8]> = chunk.chunks(188).collect();
                let mut psi_first = true;
                for (i, p) in pkts.iter().enumerate() {
                    let pid = pid_of(p);
                    if pid == 0 || pid == PMT_PID {
                        continue;
                    }
                    let s = u32::from_be_bytes(p[184..].try_into().unwrap());
                    if last_seq.is_none_or(|l| s != l + 1) {
                        // a gap never cuts a frame: the last packet delivered ended its PES
                        if let Some(l) = last_seq {
                            assert!(pes_starts.contains(&(l + 1)), "drop began mid-PES");
                        }
                        // start or gap: the chunk must be PAT, PMT, then a video keyframe
                        assert!(psi_first && i == 2, "resumed chunk starts with PAT+PMT");
                        assert_eq!(pid_of(pkts[0]), 0);
                        assert_eq!(pid_of(pkts[1]), PMT_PID);
                        assert_eq!(pid, VPID);
                        assert!(
                            p[1] & 0x40 != 0 && p[3] & 0x20 != 0 && p[5] & 0x40 != 0,
                            "keyframe"
                        );
                        resumes += 1;
                    }
                    psi_first = false;
                    last_seq = Some(s);
                }
            }
        }
        // a continuation chunk finishing an admitted frame may go over by at most one PES
        let pes = 41 * 188;
        assert!(peak <= cap + pes, "backlog {peak} over the limit {cap}");
        assert!(gate.drops > 0 && gate.dropped_bytes > 0);
        assert_eq!(queued.load(Ordering::Relaxed), 0);
        let open_drop = gate.dropping as u64; // input may end while still waiting for a keyframe
        assert_eq!(
            resumes,
            gate.drops + 1 - open_drop,
            "every drop resumed at a keyframe"
        );
        assert!(
            received > stream.len() / 3,
            "still delivers most of the stream"
        );
    }

    #[test]
    fn gate_passes_everything_when_fast_and_resumes_anywhere_without_ts() {
        let psi = lanview::TsPsi::default();
        let mut g = OutGate::default();
        let c = Bytes::from(vec![1u8; 1000]);
        let cut = lanview::Cut::default();
        assert!(g.admit(&c, cut, 0, 10_000, &psi).is_some());
        assert!(g.admit(&c, cut, 9_500, 10_000, &psi).is_none());
        assert_eq!(g.drops, 1);
        // not MPEG-TS: no keyframes to wait for, resume once below half
        assert!(g.admit(&c, cut, 6_000, 10_000, &psi).is_none());
        assert!(g.admit(&c, cut, 4_000, 10_000, &psi).is_some());
        assert_eq!(dest_backlog_cap(6000), 6160 * 1000 / 8 * 3);
        assert_eq!(dest_backlog_cap(0), DEST_BACKLOG_FALLBACK);
    }

    #[test]
    fn frame_pool_reuses_buffers_in_steady_state() {
        // 1080p UYVY; reader → sender with up to 6 frames in flight, like run_net_sender
        let pool = FramePool::new(1920 * 1080 * 2, 8);
        let mut in_flight = std::collections::VecDeque::new();
        let mut frame = pool.take();
        for i in 0..3000usize {
            frame[0] = i as u8;
            in_flight.push_back(std::mem::replace(&mut frame, pool.take()));
            if in_flight.len() > 6 || i % 7 == 0 {
                let f = in_flight.pop_front().unwrap();
                pool.put(f);
            }
        }
        // allocations are bounded by the frames in flight, not by the frames sent
        let allocated = pool.allocated.load(Ordering::Relaxed);
        assert!(
            allocated <= 8,
            "allocated {allocated} buffers for 3000 frames"
        );
        // more than `keep` returned at once: the extra buffers are freed, not pinned
        for f in in_flight.drain(..) {
            pool.put(f);
        }
        for _ in 0..10 {
            pool.put(vec![0u8; 1920 * 1080 * 2]);
        }
        assert_eq!(pool.free.lock().unwrap().len(), 8);
        pool.put(vec![0u8; 4]); // wrong size (never happens) is dropped
        assert_eq!(pool.take().len(), 1920 * 1080 * 2);
    }

    #[test]
    fn input_backlog_cap_is_three_seconds_of_input() {
        assert_eq!(input_backlog_cap(4500), (4500 + 160) * 1000 / 8 * 3);
        assert_eq!(input_backlog_cap(0), INPUT_BACKLOG_FALLBACK);
        assert_eq!(input_backlog_cap(1), INPUT_BACKLOG_MIN);
    }

    #[tokio::test]
    async fn input_backpressure_bounds_backlog_with_slow_encoder() {
        // ffmpeg stand-in that reads 4 KiB every 2 ms (~2 MB/s) through a tiny pipe
        let (stdin, mut ffmpeg) = tokio::io::duplex(1024);
        let (tx, rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let backlog = Arc::new(InputBacklog::default());
        let writer = tokio::spawn(feed_encoder(rx, backlog.clone(), stdin));
        let reader = tokio::spawn(async move {
            let mut buf = vec![0u8; 4096];
            let mut total = 0usize;
            loop {
                match ffmpeg.read(&mut buf).await {
                    Ok(0) | Err(_) => return total,
                    Ok(n) => total += n,
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        });
        // the browser pushes much faster than that: 400 × 16 KiB frames as fast as possible
        let (cap, chunk, frames) = (64 * 1024, 16 * 1024, 400);
        let mut peak = 0;
        let mut waited = false;
        for _ in 0..frames {
            backlog.add(chunk);
            tx.send(vec![7u8; chunk]).unwrap();
            peak = peak.max(backlog.queued());
            if backlog.queued() > cap {
                waited = true;
                assert!(backlog.wait_room(cap, Duration::from_secs(10)).await);
            }
        }
        assert!(waited, "backpressure never engaged");
        // never more than the cap plus the frame that crossed it
        assert!(peak <= cap + chunk, "peak {peak}");
        drop(tx);
        writer.await.unwrap();
        assert_eq!(backlog.queued(), 0);
        assert_eq!(
            reader.await.unwrap(),
            chunk * frames,
            "no input bytes dropped"
        );
    }

    #[tokio::test]
    async fn input_backpressure_releases_when_encoder_goes_away() {
        let backlog = Arc::new(InputBacklog::default());
        backlog.add(1 << 20);
        let b = backlog.clone();
        let w = tokio::spawn(async move { b.wait_room(1024, Duration::from_secs(10)).await });
        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(EncoderInput {
            tx: mpsc::unbounded_channel().0,
            backlog: backlog.clone(),
        });
        assert!(
            w.await.unwrap(),
            "waiter released by encoder drop, not by the stall timeout"
        );
        // a wedged encoder only stalls the reader for the stall timeout
        let stuck = InputBacklog::default();
        stuck.add(1 << 20);
        assert!(!stuck.wait_room(1024, Duration::from_millis(20)).await);
    }

    #[test]
    fn explains_ffmpeg_errors() {
        let l = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let dns = explain_ffmpeg_error(&l(&["[tcp @ 0x55d1] Failed to resolve hostname live-api-s.facebook.com: No address associated with hostname", "[out#0/flv @ 0x1] Error opening output rtmps://x: I/O error", "Error opening output files: I/O error"]));
        assert!(dns.starts_with("หาเซิร์ฟเวอร์ไม่เจอ (DNS)"), "{dns}");
        assert!(
            dns.contains("tcp: Failed to resolve hostname live-api-s.facebook.com"),
            "{dns}"
        );
        let tls = explain_ffmpeg_error(&l(&[
            "[tls @ 0x1] mbedtls_ssl_handshake returned -0x7780",
            "Error opening output files: I/O error",
        ]));
        assert!(tls.starts_with("เชื่อมต่อแบบเข้ารหัส"), "{tls}");
        assert_eq!(
            explain_ffmpeg_error(&l(&["something odd"])),
            "something odd"
        );
        let key = explain_ffmpeg_error(&l(&["[rtmp @ 0x1] Server error: rtmps://live-api-s.facebook.com:443/rbtmp/FB-123-SECRET bad"]));
        assert!(!key.contains("SECRET") && key.contains("***"), "{key}");
        assert_eq!(explain_ffmpeg_error(&[]), "");
    }

    #[test]
    fn probe_audio_needs_only_android_decoders() {
        // ffmpeg ของแอป Android มีตัวถอดเสียง PCM แค่ s16le / f32le — lavfi ต้องส่ง s16 ไม่ใช่ u8 (ค่าเริ่มต้นของ anullsrc)
        let a = probe_args("rtmp://127.0.0.1/live/x");
        let i = a.iter().position(|x| x == "-i").unwrap();
        assert!(a[i + 1].contains("aformat=sample_fmts=s16"), "{:?}", a);
        let build = include_str!("../../android/build-ffmpeg.sh");
        assert!(
            build.contains("pcm_s16le"),
            "Android ffmpeg must keep the pcm_s16le decoder"
        );
    }

    #[tokio::test]
    async fn pick_encoder_falls_back_to_x264() {
        // ไม่มี ffmpeg หรือตัวเข้ารหัสใช้ไม่ได้ → libx264
        assert_eq!(
            pick_encoder("/nonexistent/ffmpeg", &["h264_nvenc"]).await,
            "libx264"
        );
        if probe_ffmpeg("ffmpeg").await.is_some() {
            // ชื่อที่ไม่รู้จักไม่ถูกเลือก (video_args จะตีความเป็น libx264 แต่รายงานผิดชื่อ)
            assert_eq!(
                pick_encoder("ffmpeg", &["h264_does_not_exist"]).await,
                "libx264"
            );
            // AMF (การ์ดจอ AMD บน Windows) ไม่มีใน ffmpeg ของ Linux → ตกไปที่ libx264
            assert_eq!(pick_encoder("ffmpeg", &["h264_amf"]).await, "libx264");
        }
    }

    #[test]
    fn vertical_filters() {
        assert_eq!(vertical_size(720), (720, 1280));
        assert_eq!(vertical_size(1080), (1080, 1920));
        assert_eq!(
            vertical_filter("crop", 720, 1280),
            "crop=ih*9/16:ih,scale=720:1280,setsar=1"
        );
        assert!(
            vertical_filter("fit", 1080, 1920).contains("boxblur")
                && vertical_filter("fit", 1080, 1920).contains("overlay=0:(H-h)/2")
        );
    }

    #[test]
    fn url_checks() {
        assert!(is_rtmp("rtmp://a.rtmp.youtube.com/live2/key"));
        assert!(!is_rtmp("http://x"));
        assert!(is_srt("srt://host:9000"));
        assert!(is_srt("srt://host:9000?streamid=abc&latency=500000"));
        assert!(!is_srt("srt://host"));
        assert!(!is_srt("srt://host:9000/path"));
    }

    #[test]
    fn srt_args_move_passphrase_out_of_url() {
        let a = output_args(
            "srt://example.com:9000?streamid=cam%201&passphrase=s%40cret+pass1&latency=500000",
        );
        assert_eq!(
            a[0..4],
            ["-f", "mpegts", "-mpegts_flags", "+resend_headers"]
        );
        let i = a.iter().position(|x| x == "-passphrase").unwrap();
        assert_eq!(a[i + 1], "s@cret pass1");
        let url = a.last().unwrap();
        assert!(url.starts_with("srt://example.com:9000?"));
        assert!(!url.contains("passphrase"));
        assert!(
            url.contains("pkt_size=1316")
                && url.contains("mode=caller")
                && url.contains("latency=500000")
        );
    }

    #[test]
    fn rtmp_args() {
        assert_eq!(
            output_args("rtmp://x/app/key"),
            ["-f", "flv", "rtmp://x/app/key"]
        );
        assert_eq!(mask_url("rtmp://x/app/key"), "rtmp://x/app/***");
        assert_eq!(mask_url("srt://x:9000?passphrase=1"), "srt://x:9000?***");
    }

    #[test]
    fn stats_parsing() {
        let l = "frame=  120 fps= 30 q=23.0 size=    512KiB time=00:00:04.00 bitrate=1048.6kbits/s speed=0.98x";
        assert_eq!(field(l, "speed="), Some(0.98));
        assert_eq!(field(l, "fps="), Some(30.0));
    }

    #[test]
    fn token_compare() {
        assert!(same_secret("abc", "abc"));
        assert!(!same_secret("abc", "abd"));
        assert!(!same_secret("abc", "abcd"));
    }
}
