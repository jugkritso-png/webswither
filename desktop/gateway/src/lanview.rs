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
    /// key → (โฟลเดอร์ HLS, ชื่อที่แสดง)
    streams: HashMap<String, (PathBuf, String)>,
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

/// เปิดเซิร์ฟเวอร์ (ครั้งแรก) แล้วลงทะเบียนสตรีม: คืน (โฟลเดอร์ HLS ที่ล้างแล้ว, URL สำหรับเปิดดู)
pub fn register(key: &str, name: &str) -> Result<(PathBuf, String), String> {
    let port = ensure_server()?;
    let dir = std::env::temp_dir().join(format!("webmix-lan-{key}"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("สร้างโฟลเดอร์ชั่วคราวไม่ได้: {e}"))?;
    if let Some(s) = server().lock().unwrap().as_mut() {
        s.streams
            .insert(key.to_string(), (dir.clone(), name.to_string()));
    }
    Ok((dir, viewer_url(lan_ip(), port, key)))
}

pub fn viewer_url(ip: IpAddr, port: u16, key: &str) -> String {
    match ip {
        IpAddr::V6(v6) => format!("http://[{v6}]:{port}/v/{key}/"),
        IpAddr::V4(v4) => format!("http://{v4}:{port}/v/{key}/"),
    }
}

/// หยุดสตรีม: เลิกส่งไฟล์ แล้วลบโฟลเดอร์ (เบราว์เซอร์ที่เปิดอยู่จะขึ้น "รอสัญญาณ" และต่อเองเมื่อเริ่มใหม่)
pub fn unregister(key: &str) {
    let removed = server()
        .lock()
        .unwrap()
        .as_mut()
        .and_then(|s| s.streams.remove(key));
    if let Some((dir, _)) = removed {
        let _ = std::fs::remove_dir_all(dir);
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
                .and_then(|s| s.streams.get(key).map(|(_, n)| n.clone()))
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
                .and_then(|s| s.streams.get(key).map(|(d, _)| d.clone()));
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
}
