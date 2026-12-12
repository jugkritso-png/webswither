//! LiveLan: ดู Program ในเบราว์เซอร์จากเครื่องอื่นในวง LAN เดียวกัน (มือถือ / แท็บเล็ต / คอม)
//!
//! ปลายทาง `lan://<key>?name=<ชื่อ>` = ffmpeg ตัดสตรีม H.264/AAC ที่เข้ารหัสแล้วเป็น HLS (ไม่เข้ารหัสซ้ำ)
//! ลงโฟลเดอร์ชั่วคราว แล้วเซิร์ฟเวอร์ HTTP ในเครื่องนี้ (ทุกการ์ดเครือข่าย พอร์ต 8090–8099) ส่งให้เบราว์เซอร์:
//! `http://<ip-ในวง-LAN>:<พอร์ต>/v/<key>/` — Safari / iPhone เล่น HLS เอง · เบราว์เซอร์อื่นใช้ hls.js ที่ฝังมากับแอป
//! key สุ่มจากแอป: คนในวงเดียวกันที่ไม่มีลิงก์ดูไม่ได้

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const HLS_JS: &[u8] = include_bytes!("../../../assets/vendor/hls-1.5.20.min.js");
const PORT_FIRST: u16 = 8090;
const PORT_LAST: u16 = 8099;

struct Server {
    port: u16,
    /// key → (โฟลเดอร์ HLS, ชื่อที่แสดง, เลขการลงทะเบียน)
    streams: HashMap<String, (PathBuf, String, u64)>,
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

/// การลงทะเบียนหนึ่งครั้ง: โฟลเดอร์ของตัวเอง (ไม่ใช้ร่วมกับรอบอื่น) · ใช้ตอนยกเลิกให้ลบเฉพาะของตัวเอง
pub struct Reg {
    pub key: String,
    pub dir: PathBuf,
    pub url: String,
    token: u64,
}

/// เปิดเซิร์ฟเวอร์ (ครั้งแรก) แล้วลงทะเบียนสตรีม
/// แต่ละรอบใช้โฟลเดอร์ใหม่ — รอบเก่าที่ปิดช้า (เชื่อมต่อใหม่ / เริ่มใหม่เร็ว ๆ) จะไม่ลบไฟล์ของรอบใหม่
pub fn register(key: &str, name: &str) -> Result<Reg, String> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let port = ensure_server()?;
    let token = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("webmix-lan-{key}-{}-{token}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("สร้างโฟลเดอร์ชั่วคราวไม่ได้: {e}"))?;
    if let Some(s) = server().lock().unwrap().as_mut() {
        s.streams
            .insert(key.to_string(), (dir.clone(), name.to_string(), token));
    }
    Ok(Reg {
        key: key.to_string(),
        dir,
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

/// หยุดสตรีม: ลบโฟลเดอร์ของรอบนี้ · เลิกส่งไฟล์ถ้ายังไม่มีรอบใหม่มาแทน
/// (เบราว์เซอร์ที่เปิดอยู่จะขึ้น "รอสัญญาณ" และต่อเองเมื่อเริ่มใหม่)
pub fn unregister(reg: &Reg) {
    if let Some(s) = server().lock().unwrap().as_mut() {
        if s.streams.get(&reg.key).map(|x| x.2) == Some(reg.token) {
            s.streams.remove(&reg.key);
        }
    }
    let _ = std::fs::remove_dir_all(&reg.dir);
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
    // โฟลเดอร์ที่ค้างจากครั้งก่อน (แอปปิดกะทันหัน)
    if let Ok(rd) = std::fs::read_dir(std::env::temp_dir()) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().starts_with("webmix-lan-") {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    }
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
    let (status, ctype, body): (u16, &str, Vec<u8>) = route(path);
    respond(&mut stream, status, ctype, &body, head_only).await
}

fn route(path: &str) -> (u16, &'static str, Vec<u8>) {
    let not_found = || (404, "text/plain; charset=utf-8", b"not found".to_vec());
    if path == "/" {
        return (
            200,
            "text/html; charset=utf-8",
            INDEX_HTML.as_bytes().to_vec(),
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
                VIEWER_HTML
                    .replace("{{TITLE}}", &html_escape(&title))
                    .into_bytes(),
            )
        }
        "hls.js" => (200, "text/javascript; charset=utf-8", HLS_JS.to_vec()),
        f if is_media_name(f) => {
            let dir = server()
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|s| s.streams.get(key).map(|(d, _, _)| d.clone()));
            let Some(dir) = dir else {
                return not_found();
            };
            match std::fs::read(dir.join(f)) {
                Ok(b) => (
                    200,
                    if f.ends_with(".m3u8") {
                        "application/vnd.apple.mpegurl"
                    } else {
                        "video/mp2t"
                    },
                    b,
                ),
                Err(_) => not_found(),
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
pub struct Segmenter {
    dir: PathBuf,
    rest: Vec<u8>,
    psi: TsPsi,
    cur: Vec<u8>,
    cur_pts: Option<u64>,
    last_pts: Option<u64>,
    seq: u64,
    /// (ลำดับ, ความยาววินาที) ของไฟล์ในเพลย์ลิสต์
    list: std::collections::VecDeque<(u64, f64)>,
}

pub(crate) const TS: usize = 188;
const LIST_SIZE: usize = 6;
const MIN_SEG: u64 = 90_000 * 18 / 10;
const MAX_SEG: u64 = 90_000 * 8;

fn pts_diff(a: u64, b: u64) -> u64 {
    b.wrapping_sub(a) & ((1u64 << 33) - 1)
}

impl Segmenter {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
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

    pub fn feed(&mut self, data: &[u8]) -> std::io::Result<()> {
        self.rest.extend_from_slice(data);
        let mut i = 0;
        while self.rest.len() >= i + TS {
            if self.rest[i] != 0x47 {
                i += 1;
                continue;
            }
            let pkt: [u8; TS] = self.rest[i..i + TS].try_into().unwrap();
            i += TS;
            self.packet(&pkt)?;
        }
        self.rest.drain(..i);
        Ok(())
    }

    fn packet(&mut self, p: &[u8; TS]) -> std::io::Result<()> {
        let k = self.psi.inspect(p);
        if k.table {
            return Ok(());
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
                    self.finish(pts_diff(a, now) as f64 / 90_000.0)?;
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
        Ok(())
    }

    fn finish(&mut self, dur: f64) -> std::io::Result<()> {
        let name = format!("seg{:06}.ts", self.seq);
        // โฟลเดอร์ถูกลบไป (โปรแกรมล้างไฟล์ชั่วคราว ฯลฯ) → สร้างใหม่แล้วเขียนต่อ
        if !self.dir.is_dir() {
            std::fs::create_dir_all(&self.dir)?;
        }
        let tmp = self.dir.join(format!("{name}.tmp"));
        std::fs::write(&tmp, &self.cur)?;
        std::fs::rename(&tmp, self.dir.join(&name))?;
        self.list.push_back((self.seq, dur));
        self.seq += 1;
        while self.list.len() > LIST_SIZE {
            let (old, _) = self.list.pop_front().unwrap();
            // เก็บไฟล์ที่เพิ่งหลุดจากเพลย์ลิสต์ไว้อีก 3 ช่วง ให้เครื่องที่โหลดช้ายังดึงทัน
            if old >= 3 {
                let _ = std::fs::remove_file(self.dir.join(format!("seg{:06}.ts", old - 3)));
            }
        }
        let target = self.list.iter().map(|x| x.1).fold(2.0f64, f64::max).ceil() as u64;
        let mut m = format!(
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:{target}\n#EXT-X-MEDIA-SEQUENCE:{}\n#EXT-X-INDEPENDENT-SEGMENTS\n",
            self.list.front().map(|x| x.0).unwrap_or(0)
        );
        for (n, d) in &self.list {
            m.push_str(&format!("#EXTINF:{d:.3},\nseg{n:06}.ts\n"));
        }
        let tmp = self.dir.join("index.m3u8.tmp");
        std::fs::write(&tmp, m)?;
        std::fs::rename(&tmp, self.dir.join("index.m3u8"))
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
    pub data: Vec<u8>,
    pub cut: Cut,
}

/// Re-cuts an MPEG-TS byte stream (arbitrary pipe reads) into whole-packet chunks and starts a new
/// chunk at every PES start. ffmpeg's muxer writes each PES contiguously, so dropping from a
/// `cut.start` chunk up to a `cut.key` chunk never leaves a truncated frame behind.
/// A chunk also ends where a read ends (no added latency); the next one is then a continuation.
/// A partial trailing packet waits for the next read.
#[derive(Default)]
pub(crate) struct TsChunker {
    psi: TsPsi,
    rest: Vec<u8>,
}

impl TsChunker {
    pub(crate) fn psi(&self) -> &TsPsi {
        &self.psi
    }

    pub(crate) fn push(&mut self, data: &[u8]) -> Vec<TsChunk> {
        self.rest.extend_from_slice(data);
        let mut out = Vec::new();
        let mut cur: Vec<u8> = Vec::with_capacity(self.rest.len());
        let mut cut = Cut::default();
        let mut i = 0;
        while self.rest.len() >= i + TS {
            if self.rest[i] != 0x47 {
                i += 1;
                continue;
            }
            let pkt: [u8; TS] = self.rest[i..i + TS].try_into().unwrap();
            i += TS;
            let k = self.psi.inspect(&pkt);
            if k.pes_start && !cur.is_empty() {
                out.push(TsChunk {
                    data: std::mem::take(&mut cur),
                    cut,
                });
            }
            if cur.is_empty() {
                cut = Cut {
                    key: k.video_start && k.rai,
                    start: k.pes_start || k.table,
                };
            }
            cur.extend_from_slice(&pkt);
        }
        self.rest.drain(..i);
        if !cur.is_empty() {
            out.push(TsChunk { data: cur, cut });
        }
        out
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
        assert_ne!(a.dir, b.dir);
        unregister(&a);
        assert!(
            b.dir.is_dir(),
            "new round's folder must survive the old round's cleanup"
        );
        let served = server()
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .streams
            .get("tokentest1")
            .map(|x| x.0.clone());
        assert_eq!(served, Some(b.dir.clone()));
        unregister(&b);
        assert!(!b.dir.exists());
    }

    #[test]
    fn segmenter_recreates_missing_folder() {
        let dir = std::env::temp_dir().join(format!("webmix-segtest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut sg = Segmenter::new(dir.clone());
        sg.cur = vec![0x47; TS];
        sg.finish(2.0).unwrap();
        assert!(dir.join("seg000000.ts").is_file() && dir.join("index.m3u8").is_file());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
