//! LiveLan: ดู Program ในเบราว์เซอร์จากเครื่องอื่นในวง LAN เดียวกัน (มือถือ / แท็บเล็ต / คอม)
//!
//! ปลายทาง `lan://<key>?name=<ชื่อ>` = ffmpeg ตัดสตรีม H.264/AAC ที่เข้ารหัสแล้วเป็น HLS (ไม่เข้ารหัสซ้ำ)
//! เก็บไว้ในหน่วยความจำ (ไม่เขียนดิสก์ — ไม่บล็อกงานส่งต่อสตรีม) แล้วเซิร์ฟเวอร์ HTTP ในเครื่องนี้ (ทุกการ์ดเครือข่าย พอร์ต 8090–8099) ส่งให้เบราว์เซอร์:
//! `http://<ip-ในวง-LAN>:<พอร์ต>/v/<key>/` — Safari / iPhone เล่น HLS เอง · เบราว์เซอร์อื่นใช้ hls.js ที่ฝังมากับแอป
//! key สุ่มจากแอป: คนในวงเดียวกันที่ไม่มีลิงก์ดูไม่ได้

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::{Arc, Mutex, OnceLock};

use bytes::{Bytes, BytesMut};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const HLS_JS: &[u8] = include_bytes!("../../../assets/vendor/hls-1.5.20.min.js");
const PORT_FIRST: u16 = 8090;
const PORT_LAST: u16 = 8099;

struct Server {
    port: u16,
    /// key → (HLS ในหน่วยความจำ, ชื่อที่แสดง, เลขการลงทะเบียน)
    streams: HashMap<String, (HlsStore, String, u64)>,
}

/// Segments kept for viewers: the playlist (`LIST_SIZE`) + 3 that just left it, so a slow
/// device that loaded an older playlist can still fetch them (same as the old on-disk files).
const KEEP_SEGS: usize = LIST_SIZE + 3;
/// Byte cap for those extra (no longer listed) segments. Listed segments are never evicted,
/// otherwise a player holding the current playlist would get 404s.
const KEEP_BYTES: usize = 64 << 20;

/// One LiveLan round's HLS output, kept in memory and served straight from there.
/// `Bytes` = the HTTP server answers with a refcounted clone, never a copy, and never touches disk.
#[derive(Default)]
pub struct Hls {
    playlist: Option<Bytes>,
    /// (sequence number, segment) — oldest first
    segs: VecDeque<(u64, Bytes)>,
    bytes: usize,
}

pub type HlsStore = Arc<Mutex<Hls>>;

impl Hls {
    /// Add a finished segment and the playlist that now lists it. `first_listed` = the oldest
    /// sequence number in that playlist.
    fn publish(&mut self, seq: u64, seg: Bytes, playlist: Bytes, first_listed: u64) {
        self.bytes += seg.len();
        self.segs.push_back((seq, seg));
        self.playlist = Some(playlist);
        while let Some(&(old, ref data)) = self.segs.front() {
            let over_count = self.segs.len() > KEEP_SEGS;
            let over_bytes = self.bytes > KEEP_BYTES && old < first_listed;
            if !over_count && !over_bytes {
                break;
            }
            self.bytes -= data.len();
            self.segs.pop_front();
        }
    }

    /// The file `f` (already checked by `is_media_name`) if it is still kept.
    fn get(&self, f: &str) -> Option<Bytes> {
        if f == "index.m3u8" {
            return self.playlist.clone();
        }
        let digits = f.strip_prefix("seg")?.strip_suffix(".ts")?;
        let n: u64 = digits.parse().ok()?;
        // only the exact names the playlist uses ("seg000012.ts", not "seg12.ts")
        if format!("{n:06}") != digits {
            return None;
        }
        self.segs
            .iter()
            .find(|(s, _)| *s == n)
            .map(|(_, d)| d.clone())
    }
}

fn server() -> &'static Mutex<Option<Server>> {
    static S: OnceLock<Mutex<Option<Server>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(None))
}

/// แยก `lan://key?name=ชื่อ` → (key, ชื่อ) · key = a-z 0-9 ยาว 6–40
pub fn parse_url(url: &str) -> Option<(String, String)> {
    let (scheme, rest) = url.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("lan") {
        return None;
    }
    let (key, query) = rest.split_once('?').unwrap_or((rest, ""));
    let key = key.trim().trim_end_matches('/').to_ascii_lowercase();
    if !valid_key(&key) {
        return None;
    }
    let name: String = url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == "name")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .take(60)
        .collect();
    let name = if name.trim().is_empty() {
        "WebMix Program".to_string()
    } else {
        name.trim().to_string()
    };
    Some((key, name))
}

pub fn is_lan(url: &str) -> bool {
    url.get(..6)
        .map(|s| s.eq_ignore_ascii_case("lan://"))
        .unwrap_or(false)
}

fn valid_key(k: &str) -> bool {
    (6..=40).contains(&k.len())
        && k.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// ที่อยู่ IP ของเครื่องนี้ในวง LAN (การ์ดที่ออกเน็ต) — ใช้ UDP connect หาเส้นทาง ไม่มีการส่งข้อมูลจริง
pub fn lan_ip() -> IpAddr {
    let route = |to: &str| -> Option<IpAddr> {
        let s = UdpSocket::bind("0.0.0.0:0").ok()?;
        s.connect(to).ok()?;
        let ip = s.local_addr().ok()?.ip();
        (!ip.is_unspecified() && !ip.is_loopback()).then_some(ip)
    };
    // วงที่ไม่มีอินเทอร์เน็ต: ลองเส้นทางไปยังวงส่วนตัวที่พบบ่อย
    ["8.8.8.8:80", "192.168.1.1:9", "10.0.0.1:9", "172.16.0.1:9"]
        .iter()
        .find_map(|t| route(t))
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

/// การลงทะเบียนหนึ่งครั้ง: ที่เก็บ HLS ของตัวเอง (ไม่ใช้ร่วมกับรอบอื่น) · ใช้ตอนยกเลิกให้เลิกส่งเฉพาะของตัวเอง
pub struct Reg {
    pub key: String,
    pub store: HlsStore,
    pub url: String,
    token: u64,
}

/// เปิดเซิร์ฟเวอร์ (ครั้งแรก) แล้วลงทะเบียนสตรีม
/// แต่ละรอบใช้ที่เก็บใหม่ — รอบเก่าที่ปิดช้า (เชื่อมต่อใหม่ / เริ่มใหม่เร็ว ๆ) จะไม่ลบของรอบใหม่
pub fn register(key: &str, name: &str) -> Result<Reg, String> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let port = ensure_server()?;
    let token = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let store = HlsStore::default();
    if let Some(s) = server().lock().unwrap().as_mut() {
        s.streams
            .insert(key.to_string(), (store.clone(), name.to_string(), token));
    }
    Ok(Reg {
        key: key.to_string(),
        store,
        url: viewer_url(lan_ip(), port, key),
        token,
    })
}

pub fn viewer_url(ip: IpAddr, port: u16, key: &str) -> String {
    match ip {
        IpAddr::V6(v6) => format!("http://[{v6}]:{port}/v/{key}/"),
        IpAddr::V4(v4) => format!("http://{v4}:{port}/v/{key}/"),
    }
}

/// หยุดสตรีม: เลิกส่งไฟล์ถ้ายังไม่มีรอบใหม่มาแทน (หน่วยความจำของรอบนี้คืนเมื่อไม่มีใครถือ)
/// (เบราว์เซอร์ที่เปิดอยู่จะขึ้น "รอสัญญาณ" และต่อเองเมื่อเริ่มใหม่)
pub fn unregister(reg: &Reg) {
    if let Some(s) = server().lock().unwrap().as_mut() {
        if s.streams.get(&reg.key).map(|x| x.2) == Some(reg.token) {
            s.streams.remove(&reg.key);
        }
    }
}

/// พอร์ตของเซิร์ฟเวอร์ที่เปิดอยู่ (None = ยังไม่เปิด)
pub fn port() -> Option<u16> {
    server().lock().unwrap().as_ref().map(|s| s.port)
}

/// เรียกจากในตัวจัดการงานของ tokio เท่านั้น (ใช้ tokio::spawn)
fn ensure_server() -> Result<u16, String> {
    let mut s = server().lock().unwrap();
    if let Some(existing) = s.as_ref() {
        return Ok(existing.port);
    }
    let pref = std::env::var("WEBMIX_LAN_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok());
    let ports: Vec<u16> = match pref {
        Some(p) => vec![p],
        None => (PORT_FIRST..=PORT_LAST).chain([0]).collect(),
    };
    let listener = ports
        .into_iter()
        .find_map(|p| {
            std::net::TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), p)).ok()
        })
        .ok_or("เปิดพอร์ตสำหรับดูในวง LAN ไม่ได้")?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let listener = TcpListener::from_std(listener).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    // โฟลเดอร์ที่ค้างจากรุ่นก่อน (ที่เคยเขียน HLS ลงดิสก์ แล้วแอปปิดกะทันหัน) — ทำในเธรดแยก ไม่บล็อกงาน async
    tokio::task::spawn_blocking(|| {
        if let Ok(rd) = std::fs::read_dir(std::env::temp_dir()) {
            for e in rd.flatten() {
                if e.file_name().to_string_lossy().starts_with("webmix-lan-") {
                    let _ = std::fs::remove_dir_all(e.path());
                }
            }
        }
    });
    *s = Some(Server {
        port,
        streams: HashMap::new(),
    });
    drop(s);
    eprintln!("[lan] ดูในเบราว์เซอร์: พอร์ต {port}");
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            tokio::spawn(async move {
                let _ =
                    tokio::time::timeout(std::time::Duration::from_secs(30), serve(stream)).await;
            });
        }
    });
    Ok(port)
}

async fn serve(mut stream: TcpStream) -> std::io::Result<()> {
    let mut buf = vec![0u8; 4096];
    let mut n = 0;
    loop {
        let r = stream.read(&mut buf[n..]).await?;
        if r == 0 {
            return Ok(());
        }
        n += r;
        if buf[..n].windows(4).any(|w| w == b"\r\n\r\n") || n == buf.len() {
            break;
        }
    }
    let head = String::from_utf8_lossy(&buf[..n]);
    let mut parts = head.lines().next().unwrap_or("").split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    let path = target.split('?').next().unwrap_or("/");
    let head_only = method == "HEAD";
    if method != "GET" && !head_only {
        return respond(&mut stream, 405, "text/plain", b"method not allowed", false).await;
    }
    let (status, ctype, body): (u16, &str, Bytes) = route(path);
    respond(&mut stream, status, ctype, &body, head_only).await
}

fn route(path: &str) -> (u16, &'static str, Bytes) {
    let not_found = || {
        (
            404,
            "text/plain; charset=utf-8",
            Bytes::from_static(b"not found"),
        )
    };
    if path == "/" {
        return (
            200,
            "text/html; charset=utf-8",
            Bytes::from_static(INDEX_HTML.as_bytes()),
        );
    }
    let Some(rest) = path.strip_prefix("/v/") else {
        return not_found();
    };
    let (key, file) = rest.split_once('/').unwrap_or((rest, ""));
    if !valid_key(key) {
        return not_found();
    }
    match file {
        "" | "index.html" => {
            let title = server()
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|s| s.streams.get(key).map(|(_, n, _)| n.clone()))
                .unwrap_or_else(|| "WebMix".into());
            (
                200,
                "text/html; charset=utf-8",
                Bytes::from(VIEWER_HTML.replace("{{TITLE}}", &html_escape(&title))),
            )
        }
        "hls.js" => (
            200,
            "text/javascript; charset=utf-8",
            Bytes::from_static(HLS_JS),
        ),
        f if is_media_name(f) => {
            let store = server()
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|s| s.streams.get(key).map(|(h, _, _)| h.clone()));
            let Some(store) = store else {
                return not_found();
            };
            let file = store.lock().unwrap().get(f);
            match file {
                Some(b) => (
                    200,
                    if f.ends_with(".m3u8") {
                        "application/vnd.apple.mpegurl"
                    } else {
                        "video/mp2t"
                    },
                    b,
                ),
                None => not_found(),
            }
        }
        _ => not_found(),
    }
}

fn is_media_name(f: &str) -> bool {
    (f == "index.m3u8" || (f.starts_with("seg") && f.ends_with(".ts")))
        && f.len() < 40
        && f.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_')
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

async fn respond(
    stream: &mut TcpStream,
    status: u16,
    ctype: &str,
    body: &[u8],
    head_only: bool,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        _ => "Method Not Allowed",
    };
    let cache = if ctype.contains("mpegurl") || ctype.starts_with("text/html") {
        "no-cache, no-store"
    } else {
        "max-age=60"
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: {ctype}\r\ncontent-length: {}\r\ncache-control: {cache}\r\naccess-control-allow-origin: *\r\nx-content-type-options: nosniff\r\nconnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    if !head_only {
        stream.write_all(body).await?;
    }
    stream.flush().await
}

const INDEX_HTML: &str = r#"<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>WebMix LAN</title>
<body style="margin:0;font:16px system-ui,sans-serif;background:#0b0d12;color:#e8eaf0;display:grid;place-items:center;min-height:100vh;padding:16px;text-align:center">
<div><h1 style="font-size:20px">WebMix — ดูในวง LAN</h1><p style="color:#9aa3b2">เปิดลิงก์หรือสแกน QR จากหน้าต่าง “ไลฟ์” ในแอป WebMix เพื่อดูภาพ</p></div></body></html>"#;

const VIEWER_HTML: &str = r#"<!doctype html><html lang="th"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>{{TITLE}} · WebMix LAN</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:#000;color:#e8eaf0;font:15px system-ui,-apple-system,"Segoe UI",sans-serif}
#v{position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#000}
#bar{position:fixed;left:0;right:0;top:0;display:flex;gap:10px;align-items:center;padding:10px 14px;padding-top:max(10px,env(safe-area-inset-top));background:linear-gradient(#000c,#0000);transition:opacity .4s}
#bar b{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#st{margin-left:auto;font-size:13px;padding:3px 9px;border-radius:99px;background:#333;white-space:nowrap}
#st.live{background:#d92d3a}
#msg{position:fixed;inset:0;display:grid;place-items:center;text-align:center;padding:16px;color:#9aa3b2;pointer-events:none}
#tap{position:fixed;left:50%;bottom:max(24px,env(safe-area-inset-bottom));transform:translateX(-50%);padding:10px 18px;border-radius:99px;border:0;background:#fff;color:#000;font:inherit;font-weight:600}
.idle #bar{opacity:0}
</style></head><body>
<video id="v" playsinline autoplay muted controls></video>
<div id="bar"><b>{{TITLE}}</b><span id="st">กำลังเชื่อมต่อ…</span></div>
<div id="msg">กำลังเชื่อมต่อ…</div>
<button id="tap" hidden>🔊 เปิดเสียง</button>
<script src="hls.js"></script>
<script>
(function(){
  var v=document.getElementById('v'),st=document.getElementById('st'),msg=document.getElementById('msg'),tap=document.getElementById('tap');
  var src='index.m3u8',hls=null,timer=0;
  function state(t,live){st.textContent=t;st.className=live?'live':'';msg.textContent=live?'':t;}
  function retry(){clearTimeout(timer);timer=setTimeout(start,2500);}
  function playing(){state('LIVE',true);if(v.muted)tap.hidden=false;}
  function start(){
    if(hls){hls.destroy();hls=null;}
    fetch(src,{cache:'no-store'}).then(function(r){
      if(!r.ok){state('รอสัญญาณ — ยังไม่ได้เริ่มไลฟ์');return retry();}
      if(window.Hls&&Hls.isSupported()){
        hls=new Hls({liveSyncDurationCount:2,liveMaxLatencyDurationCount:5,maxLiveSyncPlaybackRate:1.2,lowLatencyMode:false,backBufferLength:10,manifestLoadingMaxRetry:2});
        hls.on(Hls.Events.ERROR,function(e,d){if(d.fatal){state('สัญญาณขาด — กำลังต่อใหม่');retry();}});
        hls.loadSource(src);hls.attachMedia(v);
      }else if(v.canPlayType('application/vnd.apple.mpegurl')){v.src=src;}
      else{state('เบราว์เซอร์นี้เล่นวิดีโอสดไม่ได้');return;}
      var p=v.play();if(p&&p.catch)p.catch(function(){});
    }).catch(function(){state('เชื่อมต่อเครื่องหลักไม่ได้');retry();});
  }
  v.addEventListener('playing',playing);
  v.addEventListener('error',function(){if(!hls){state('สัญญาณขาด — กำลังต่อใหม่');retry();}});
  v.addEventListener('waiting',function(){if(st.className)state('กำลังโหลด…');});
  tap.onclick=function(){v.muted=false;v.play();tap.hidden=true;};
  var idle=0;function wake(){document.body.classList.remove('idle');clearTimeout(idle);idle=setTimeout(function(){document.body.classList.add('idle');},3000);}
  ['mousemove','touchstart','keydown'].forEach(function(e){addEventListener(e,wake,{passive:true});});wake();
  start();
})();
</script></body></html>"#;

/// ตัด MPEG-TS (H.264 + AAC ที่เข้ารหัสแล้ว) เป็นไฟล์ HLS เอง — ไม่ต้องใช้ ffmpeg (ffmpeg ที่ฝังมากับแอปไม่มีตัวทำ HLS)
/// ตัดที่คีย์เฟรม (random access indicator ของแพ็กเก็ตภาพ) ช่วงละ ≥ 1.8 วินาที · ทุกไฟล์ขึ้นต้นด้วย PAT + PMT ล่าสุด
/// ไฟล์ที่ตัดเสร็จเก็บใน `HlsStore` (หน่วยความจำ) — ไม่มี I/O ดิสก์บนเส้นทางส่งต่อสตรีม
pub struct Segmenter {
    store: HlsStore,
    /// A partial packet (or unsynced bytes) left over from the previous chunk.
    rest: Vec<u8>,
    psi: TsPsi,
    cur: Vec<u8>,
    cur_pts: Option<u64>,
    last_pts: Option<u64>,
    seq: u64,
    /// (ลำดับ, ความยาววินาที) ของไฟล์ในเพลย์ลิสต์
    list: VecDeque<(u64, f64)>,
}

pub(crate) const TS: usize = 188;
const LIST_SIZE: usize = 6;
const MIN_SEG: u64 = 90_000 * 18 / 10;
const MAX_SEG: u64 = 90_000 * 8;

fn pts_diff(a: u64, b: u64) -> u64 {
    b.wrapping_sub(a) & ((1u64 << 33) - 1)
}

impl Segmenter {
    pub fn new(store: HlsStore) -> Self {
        Self {
            store,
            rest: Vec::new(),
            psi: TsPsi::default(),
            cur: Vec::new(),
            cur_pts: None,
            last_pts: None,
            seq: 0,
            list: Default::default(),
        }
    }

    /// จำนวนไฟล์ที่ตัดเสร็จแล้ว (> 0 = ดูได้)
    pub fn segments(&self) -> u64 {
        self.seq
    }

    /// Feed the next chunk. Packets are read in place from `data`; only a trailing partial packet
    /// is copied (and the gateway's chunks are whole packets, so normally nothing is).
    pub fn feed(&mut self, data: &[u8]) {
        if self.rest.is_empty() {
            let used = self.scan(data);
            self.rest.extend_from_slice(&data[used..]);
        } else {
            let mut buf = std::mem::take(&mut self.rest);
            buf.extend_from_slice(data);
            let used = self.scan(&buf);
            buf.drain(..used);
            self.rest = buf;
        }
    }

    /// Process every whole packet in `buf` (resyncing on 0x47); returns the bytes consumed.
    fn scan(&mut self, buf: &[u8]) -> usize {
        let mut i = 0;
        while buf.len() >= i + TS {
            if buf[i] != 0x47 {
                i += 1;
                continue;
            }
            let pkt: &[u8; TS] = buf[i..i + TS].try_into().unwrap();
            i += TS;
            self.packet(pkt);
        }
        i
    }

    fn packet(&mut self, p: &[u8; TS]) {
        let k = self.psi.inspect(p);
        if k.table {
            return;
        }
        let pid = k.pid;
        if k.video_start {
            let rai = k.rai;
            let pts = pes_pts(p, k.start);
            if let Some(t) = pts {
                self.last_pts = Some(t);
            }
            let due = match (self.cur_pts, pts) {
                (None, _) => rai,
                (Some(a), Some(b)) => {
                    let d = pts_diff(a, b);
                    (rai && d >= MIN_SEG) || d >= MAX_SEG
                }
                _ => false,
            };
            if let (true, Some(now)) = (due, pts) {
                if let Some(a) = self.cur_pts {
                    self.finish(pts_diff(a, now) as f64 / 90_000.0);
                }
                self.cur.clear();
                if let Some((pat, pmt)) = self.psi.tables() {
                    self.cur.extend_from_slice(pat);
                    self.cur.extend_from_slice(pmt);
                }
                self.cur_pts = Some(now);
            }
        }
        // ก่อนคีย์เฟรมแรก: ทิ้ง (เล่นไม่ได้)
        if self.cur_pts.is_some() && pid != 0 && Some(pid) != self.psi.pmt_pid {
            self.cur.extend_from_slice(p);
        }
    }

    fn finish(&mut self, dur: f64) {
        // hand the segment buffer over without copying; size the next one like this one
        let next = Vec::with_capacity(self.cur.len() + self.cur.len() / 8);
        let data = Bytes::from(std::mem::replace(&mut self.cur, next));
        let seq = self.seq;
        self.list.push_back((seq, dur));
        self.seq += 1;
        while self.list.len() > LIST_SIZE {
            self.list.pop_front();
        }
        let first = self.list.front().map(|x| x.0).unwrap_or(0);
        let target = self.list.iter().map(|x| x.1).fold(2.0f64, f64::max).ceil() as u64;
        let mut m = format!(
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:{target}\n#EXT-X-MEDIA-SEQUENCE:{first}\n#EXT-X-INDEPENDENT-SEGMENTS\n"
        );
        for (n, d) in &self.list {
            m.push_str(&format!("#EXTINF:{d:.3},\nseg{n:06}.ts\n"));
        }
        self.store
            .lock()
            .unwrap()
            .publish(seq, data, Bytes::from(m), first);
    }
}

/// What `TsPsi::inspect` learned about one MPEG-TS packet.
pub(crate) struct TsPacket {
    pub pid: u16,
    /// Offset of the payload (after the adaptation field).
    pub start: usize,
    /// The packet starts a PAT or PMT section (already remembered by `TsPsi`).
    pub table: bool,
    /// The packet starts a PES (of any elementary stream, not a PSI table).
    pub pes_start: bool,
    /// The packet starts a PES of the video stream.
    pub video_start: bool,
    /// ... and its adaptation field has random_access_indicator set (= a keyframe begins here).
    pub rai: bool,
}

/// Program tables of an MPEG-TS stream: the latest PAT and PMT packets and the H.264 video PID.
/// Shared by the HLS segmenter and the gateway's output backlog control (`TsChunker`).
#[derive(Default)]
pub(crate) struct TsPsi {
    pat: Option<Vec<u8>>,
    pmt_pid: Option<u16>,
    pmt: Option<Vec<u8>>,
    video_pid: Option<u16>,
}

impl TsPsi {
    /// The latest PAT and PMT packets (prepend them when a decoder joins / resumes mid-stream).
    pub(crate) fn tables(&self) -> Option<(&[u8], &[u8])> {
        Some((self.pat.as_deref()?, self.pmt.as_deref()?))
    }

    /// The video PID is known, so keyframes can be recognised.
    pub(crate) fn has_video(&self) -> bool {
        self.video_pid.is_some()
    }

    pub(crate) fn inspect(&mut self, p: &[u8; TS]) -> TsPacket {
        let pid = (((p[1] & 0x1f) as u16) << 8) | p[2] as u16;
        let pusi = p[1] & 0x40 != 0;
        let has_af = p[3] & 0x20 != 0;
        let has_payload = p[3] & 0x10 != 0;
        let start = if has_af { 5 + p[4] as usize } else { 4 };
        let mut pk = TsPacket {
            pid,
            start,
            table: false,
            pes_start: false,
            video_start: false,
            rai: false,
        };
        if pid == 0 && pusi && has_payload && start < TS {
            pk.table = true;
            self.pat = Some(p.to_vec());
            // PAT: pointer → ตาราง → โปรแกรมแรกที่ไม่ใช่ 0
            let t = start + 1 + p[start] as usize;
            if t + 12 <= TS {
                let len = (((p[t + 1] & 0x0f) as usize) << 8) | p[t + 2] as usize;
                let mut k = t + 8;
                while k + 4 <= (t + 3 + len).saturating_sub(4).min(TS) {
                    let prog = ((p[k] as u16) << 8) | p[k + 1] as u16;
                    if prog != 0 {
                        self.pmt_pid = Some((((p[k + 2] & 0x1f) as u16) << 8) | p[k + 3] as u16);
                        break;
                    }
                    k += 4;
                }
            }
            return pk;
        }
        if Some(pid) == self.pmt_pid && pusi && has_payload && start < TS {
            pk.table = true;
            self.pmt = Some(p.to_vec());
            let t = start + 1 + p[start] as usize;
            if t + 12 <= TS {
                let len = (((p[t + 1] & 0x0f) as usize) << 8) | p[t + 2] as usize;
                let end = (t + 3 + len).saturating_sub(4).min(TS);
                let info = (((p[t + 10] & 0x0f) as usize) << 8) | p[t + 11] as usize;
                let mut k = t + 12 + info;
                while k + 5 <= end {
                    let ty = p[k];
                    let es = (((p[k + 1] & 0x1f) as u16) << 8) | p[k + 2] as u16;
                    let el = (((p[k + 3] & 0x0f) as usize) << 8) | p[k + 4] as usize;
                    if ty == 0x1b && self.video_pid.is_none() {
                        self.video_pid = Some(es);
                    }
                    k += 5 + el;
                }
            }
            return pk;
        }
        pk.pes_start = pusi && has_payload && pid != 0;
        if Some(pid) == self.video_pid && pk.pes_start {
            pk.video_start = true;
            pk.rai = has_af && p[4] > 0 && p[5] & 0x40 != 0;
        }
        pk
    }
}

/// Where a chunk from `TsChunker` begins.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Cut {
    /// Begins a video keyframe (video PID, payload_unit_start + random_access_indicator).
    pub key: bool,
    /// Begins a PES (or PSI section): a safe place to start dropping. Other chunks continue the
    /// PES of the previous chunk (the pipe read ended inside it).
    pub start: bool,
}

pub(crate) struct TsChunk {
    /// A refcounted slice of the read buffer: cloning it for every output costs no copy.
    pub data: Bytes,
    pub cut: Cut,
}

/// Size of one read buffer for `TsChunker::read_buf`.
pub(crate) const READ_BUF: usize = TS * 700;
/// Allocate a fresh read buffer once less than this is left in the current one.
const READ_MIN: usize = TS * 16;

/// A chunk being assembled: a byte range of the read buffer (plus earlier ranges only if
/// unsynced bytes were skipped inside it — never with ffmpeg's output).
struct Span {
    start: usize,
    end: usize,
    cut: Cut,
    parts: Vec<(usize, usize)>,
}

/// Re-cuts an MPEG-TS byte stream (arbitrary pipe reads) into whole-packet chunks and starts a new
/// chunk at every PES start. ffmpeg's muxer writes each PES contiguously, so dropping from a
/// `cut.start` chunk up to a `cut.key` chunk never leaves a truncated frame behind.
/// A chunk also ends where a read ends (no added latency); the next one is then a continuation.
/// A partial trailing packet waits for the next read.
///
/// Zero-copy: the pipe is read straight into `rest` (`read_buf`), and the chunks are `Bytes`
/// slices of that buffer, shared by every output.
#[derive(Default)]
pub(crate) struct TsChunker {
    psi: TsPsi,
    rest: BytesMut,
}

impl TsChunker {
    pub(crate) fn psi(&self) -> &TsPsi {
        &self.psi
    }

    /// Buffer to read the next pipe read into (appending), then call `chunks`.
    pub(crate) fn read_buf(&mut self) -> &mut BytesMut {
        if self.rest.capacity() - self.rest.len() < READ_MIN {
            // the old buffer stays alive only as long as chunks queued for outputs refer to it
            self.rest.reserve(READ_BUF);
        }
        &mut self.rest
    }

    /// Copy `data` in and cut it (tests / callers that do not read into `read_buf`).
    #[cfg(test)]
    pub(crate) fn push(&mut self, data: &[u8]) -> Vec<TsChunk> {
        self.rest.extend_from_slice(data);
        self.chunks()
    }

    /// Cut the whole packets now in the buffer into chunks.
    pub(crate) fn chunks(&mut self) -> Vec<TsChunk> {
        let mut spans: Vec<Span> = Vec::new();
        let mut cur: Option<Span> = None;
        let buf = &self.rest[..];
        let mut i = 0;
        while buf.len() >= i + TS {
            if buf[i] != 0x47 {
                i += 1;
                continue;
            }
            let pkt: &[u8; TS] = buf[i..i + TS].try_into().unwrap();
            let k = self.psi.inspect(pkt);
            if k.pes_start {
                spans.extend(cur.take());
            }
            match &mut cur {
                Some(c) if c.end == i => c.end = i + TS,
                Some(c) => {
                    c.parts.push((c.start, c.end));
                    (c.start, c.end) = (i, i + TS);
                }
                None => {
                    cur = Some(Span {
                        start: i,
                        end: i + TS,
                        cut: Cut {
                            key: k.video_start && k.rai,
                            start: k.pes_start || k.table,
                        },
                        parts: Vec::new(),
                    })
                }
            }
            i += TS;
        }
        spans.extend(cur);
        let done = self.rest.split_to(i).freeze();
        spans
            .into_iter()
            .map(|sp| {
                let data = if sp.parts.is_empty() {
                    done.slice(sp.start..sp.end)
                } else {
                    let mut v = Vec::new();
                    for (a, b) in sp.parts.iter().chain([&(sp.start, sp.end)]) {
                        v.extend_from_slice(&done[*a..*b]);
                    }
                    Bytes::from(v)
                };
                TsChunk { data, cut: sp.cut }
            })
            .collect()
    }
}

/// PTS ของ PES ที่เริ่มในแพ็กเก็ตนี้ (90 kHz)
fn pes_pts(p: &[u8; TS], start: usize) -> Option<u64> {
    let h = p.get(start..start + 14)?;
    if h[0] != 0 || h[1] != 0 || h[2] != 1 || h[7] & 0x80 == 0 {
        return None;
    }
    let b = &h[9..14];
    Some(
        (((b[0] >> 1) & 0x07) as u64) << 30
            | (b[1] as u64) << 22
            | ((b[2] >> 1) as u64) << 15
            | (b[3] as u64) << 7
            | (b[4] >> 1) as u64,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse() {
        assert_eq!(
            parse_url("lan://abc123def?name=Main%20Hall"),
            Some(("abc123def".into(), "Main Hall".into()))
        );
        assert_eq!(
            parse_url("LAN://Abc123def"),
            Some(("abc123def".into(), "WebMix Program".into()))
        );
        assert_eq!(parse_url("lan://ab"), None);
        assert_eq!(parse_url("lan://../etc"), None);
        assert_eq!(parse_url("ndi://x"), None);
        assert!(is_lan("lan://x") && !is_lan("rtmp://x"));
    }

    #[test]
    fn media_names() {
        assert!(is_media_name("index.m3u8"));
        assert!(is_media_name("seg_00012.ts"));
        assert!(is_media_name("seg000012.ts"));
        assert!(!is_media_name("../x.ts"));
        assert!(!is_media_name("seg/../../a.ts"));
        assert!(!is_media_name("other.txt"));
    }

    #[test]
    fn urls() {
        assert_eq!(
            viewer_url(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 5)), 8090, "abcdef"),
            "http://192.168.1.5:8090/v/abcdef/"
        );
    }
    #[tokio::test]
    async fn old_round_does_not_delete_new_round() {
        let a = register("tokentest1", "A").unwrap();
        let b = register("tokentest1", "B").unwrap();
        assert!(!Arc::ptr_eq(&a.store, &b.store));
        unregister(&a);
        let served = server()
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .streams
            .get("tokentest1")
            .map(|x| x.0.clone());
        assert!(
            served.is_some_and(|h| Arc::ptr_eq(&h, &b.store)),
            "new round must survive the old round's cleanup"
        );
        unregister(&b);
        assert!(!server()
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .streams
            .contains_key("tokentest1"));
    }

    #[test]
    fn segment_ring_keeps_playlist_plus_three() {
        let store = HlsStore::default();
        let mut sg = Segmenter::new(store.clone());
        for i in 0..20u8 {
            sg.cur = vec![i; TS];
            sg.finish(2.0);
        }
        let h = store.lock().unwrap();
        assert_eq!(h.segs.len(), KEEP_SEGS);
        assert_eq!(h.bytes, KEEP_SEGS * TS);
        // 0..=10 evicted, 11..=13 kept past the playlist, 14..=19 listed
        assert!(h.get("seg000010.ts").is_none());
        assert_eq!(h.get("seg000011.ts").unwrap()[0], 11);
        assert_eq!(h.get("seg000019.ts").unwrap()[0], 19);
        assert!(h.get("seg19.ts").is_none() && h.get("seg_000019.ts").is_none());
        let m = String::from_utf8(h.get("index.m3u8").unwrap().to_vec()).unwrap();
        assert!(m.contains("#EXT-X-MEDIA-SEQUENCE:14\n"), "{m}");
        assert_eq!(m.matches(".ts").count(), LIST_SIZE);
        assert!(m.contains("seg000014.ts\n") && m.contains("seg000019.ts\n"));
    }

    #[test]
    fn segment_ring_byte_cap_spares_listed_segments() {
        let mut h = Hls::default();
        let big = KEEP_BYTES / 4;
        for seq in 0..9u64 {
            let first = seq.saturating_sub(LIST_SIZE as u64 - 1);
            h.publish(seq, Bytes::from(vec![0u8; big]), Bytes::new(), first);
        }
        // the cap only trims segments that left the playlist: all 6 listed ones stay
        assert_eq!(h.segs.len(), LIST_SIZE);
        assert_eq!(h.segs.front().unwrap().0, 3);
        assert_eq!(h.bytes, LIST_SIZE * big);
        assert!(
            Hls::default().get("index.m3u8").is_none(),
            "no playlist yet = 404"
        );
    }

    /// 188-byte TS packet with the given PID; `pts` = starts a PES with that PTS.
    fn pkt(pid: u16, pts: Option<u64>, key: bool) -> [u8; TS] {
        let mut p = [0xffu8; TS];
        p[0] = 0x47;
        p[1] = (if pts.is_some() { 0x40 } else { 0 }) | (pid >> 8) as u8;
        p[2] = pid as u8;
        let mut at = 4;
        if key {
            p[3] = 0x30;
            p[4] = 1;
            p[5] = 0x40;
            at = 6;
        } else {
            p[3] = 0x10;
        }
        if let Some(t) = pts {
            let h = [
                0,
                0,
                1,
                0xe0,
                0,
                0,
                0x80,
                0x80,
                5,
                0x21 | ((t >> 29) & 0x0e) as u8,
                (t >> 22) as u8,
                0x01 | ((t >> 14) & 0xfe) as u8,
                (t >> 7) as u8,
                0x01 | ((t << 1) & 0xfe) as u8,
            ];
            p[at..at + h.len()].copy_from_slice(&h);
        }
        p
    }

    fn psi_packets() -> Vec<u8> {
        // PAT: program 1 → PMT PID 0x100 · PMT: H.264 on PID 0x101
        let mut pat = [0xffu8; TS];
        pat[..4].copy_from_slice(&[0x47, 0x40, 0x00, 0x10]);
        let sec = [
            0, 0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xe1, 0x00, 0, 0, 0, 0,
        ];
        pat[4..4 + sec.len()].copy_from_slice(&sec);
        let mut pmt = [0xffu8; TS];
        pmt[..4].copy_from_slice(&[0x47, 0x41, 0x00, 0x10]);
        let sec = [
            0, 0x02, 0xb0, 18, 0, 1, 0xc1, 0, 0, 0xe1, 0x01, 0xf0, 0, 0x1b, 0xe1, 0x01, 0xf0, 0, 0,
            0, 0, 0,
        ];
        pmt[4..4 + sec.len()].copy_from_slice(&sec);
        [pat, pmt].concat()
    }

    #[test]
    fn segmenter_cuts_at_keyframes_from_unaligned_chunks() {
        let store = HlsStore::default();
        let mut sg = Segmenter::new(store.clone());
        let mut stream = psi_packets();
        // 1 frame / 0.5 s, keyframe every 4 frames (2 s), 3 packets per frame
        for f in 0..20u64 {
            stream.extend_from_slice(&pkt(0x101, Some(f * 45_000), f % 4 == 0));
            stream.extend_from_slice(&pkt(0x101, None, false));
            stream.extend_from_slice(&pkt(0x101, None, false));
        }
        // whole-packet chunks (fast path) and odd-sized ones (partial packet carried over)
        let (a, b) = stream.split_at(TS * 7);
        sg.feed(a);
        for c in b.chunks(1000) {
            sg.feed(c);
        }
        assert_eq!(sg.segments(), 4);
        let h = store.lock().unwrap();
        let s0 = h.get("seg000000.ts").unwrap();
        // PAT + PMT + 4 frames × 3 packets
        assert_eq!(s0.len(), TS * (2 + 12));
        assert_eq!(&s0[..2 * TS], &psi_packets()[..]);
        let m = String::from_utf8(h.get("index.m3u8").unwrap().to_vec()).unwrap();
        assert!(m.contains("#EXTINF:2.000,\nseg000000.ts\n"), "{m}");
    }

    #[test]
    fn chunker_slices_share_the_read_buffer() {
        let mut stream = psi_packets();
        for f in 0..6u64 {
            stream.extend_from_slice(&pkt(0x101, Some(f * 3000), f == 0));
            stream.extend_from_slice(&pkt(0x101, None, false));
        }
        let mut ts = TsChunker::default();
        let n = stream.len() - 100; // trailing partial packet waits
        ts.read_buf().extend_from_slice(&stream[..n]);
        let base = ts.rest.as_ptr() as usize;
        let chunks = ts.chunks();
        // PAT + PMT, then one chunk per frame (PES start); the partial last packet waits
        assert_eq!(chunks.len(), 1 + 6);
        assert_eq!(chunks[0].data.len(), 2 * TS);
        assert!(chunks[1].cut.key && chunks[1].cut.start && !chunks[2].cut.key);
        assert_eq!(chunks[6].data.len(), TS, "partial packet not emitted");
        for c in &chunks {
            let at = c.data.as_ptr() as usize;
            assert!(at >= base && at < base + n, "chunk is a slice, not a copy");
        }
        let joined: Vec<u8> = chunks.iter().flat_map(|c| c.data.to_vec()).collect();
        assert_eq!(&joined[..], &stream[..joined.len()]);
        ts.read_buf().extend_from_slice(&stream[n..]);
        let tail = ts.chunks();
        assert_eq!(tail.len(), 1);
        assert_eq!(&tail[0].data[..], &stream[stream.len() - TS..]);
        // garbage between packets is skipped and the chunk still comes out whole
        let mut g = TsChunker::default();
        let mut bad = pkt(0x101, Some(0), true).to_vec();
        bad.extend_from_slice(&[0u8; 5]);
        bad.extend_from_slice(&pkt(0x101, None, false));
        let out = g.push(&bad);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].data.len(), 2 * TS);
    }
}
