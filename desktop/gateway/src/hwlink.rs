//! อุปกรณ์ฮาร์ดแวร์ในวง LAN (เช่นบอร์ด ESP32 จอสัมผัส): ไฟ Tally · แผงปุ่ม · จอสถานะ · รีโมตเสียง
//!
//! หน้า WebMix ↔ Gateway: WebSocket ที่ `/hw` (ต้องมี token เหมือนทางอื่น)
//!   gateway → { "type": "hw-ready", "port", "ip" }                       พร้อมรับอุปกรณ์
//!   gateway → { "type": "hw-open", "conn", "ip" } / { "type": "hw-close", "conn" }
//!   gateway → { "type": "hw", "conn", "msg": {…} }                       ข้อความจากอุปกรณ์
//!   client  → { "type": "hw-send", "conn": n | "all", "msg": {…} }        ส่งให้อุปกรณ์
//!   client  → { "type": "hw-kick", "conn": n }                            ตัดการเชื่อมต่อ
//!   client  → ข้อความไบนารี [conn u32 big-endian][flags u8: bit0 = ภาพเล็ก][ไฟล์ JPEG]  ภาพ Return แบบไม่ต้อง base64
//!             (hw-ready บอก "bin": true ว่ารองรับ) → ส่งให้อุปกรณ์เป็นบรรทัด {"t":"jpb","n":ความยาว,"s":0|1} ตามด้วยไบต์ JPEG ดิบ n ไบต์
//!
//! อุปกรณ์ ↔ Gateway: TCP พอร์ต 8110–8119 ข้อความ JSON ทีละบรรทัด (ขึ้นบรรทัดใหม่ = จบข้อความ)
//! หาเครื่อง: อุปกรณ์ broadcast UDP "WEBMIX-HW?" ไปพอร์ต 8110 → ตอบ "WEBMIX-HW <พอร์ต TCP>"
//!
//! Gateway เป็นแค่ตัวส่งต่อ — หน้า WebMix เป็นคนตัดสินว่าอุปกรณ์ไหนจับคู่แล้ว (รหัสเก็บที่หน้า WebMix)
//! เปิดเฉพาะเมื่อ Config.hw_lan = true (แอปเดสก์ท็อป) — Gateway บนเซิร์ฟเวอร์ไม่เปิดพอร์ตนี้

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

type Sink = SplitSink<WebSocketStream<TcpStream>, Message>;
type Source = SplitStream<WebSocketStream<TcpStream>>;

pub const PORT_FIRST: u16 = 8110;
pub const PORT_LAST: u16 = 8119;
pub const DISCOVERY_PORT: u16 = 8110;
const MAX_DEVICES: usize = 16;
/// ข้อความจากอุปกรณ์ยาวได้ไม่เกินนี้ (กันหน่วยความจำบวมจากอุปกรณ์ที่ส่งมั่ว)
const MAX_LINE: usize = 8 * 1024;
/// ข้อความถึงอุปกรณ์ (มีรูปตัวหนังสือแบบบิตแมปได้)
const MAX_OUT: usize = 64 * 1024;
/// อุปกรณ์ส่ง ping ทุก ~5 วินาที — เงียบเกินนี้ = หลุด
const IDLE: Duration = Duration::from_secs(20);

struct Dev {
    tx: mpsc::UnboundedSender<Vec<u8>>,
    ip: String,
    kill: Arc<Notify>,
}

#[derive(Default)]
struct Hub {
    studio: Option<(u64, mpsc::UnboundedSender<String>)>,
    studio_seq: u64,
    devices: HashMap<u32, Dev>,
    next: u32,
    port: Option<u16>,
}

fn hub() -> &'static Mutex<Hub> {
    static H: OnceLock<Mutex<Hub>> = OnceLock::new();
    H.get_or_init(|| Mutex::new(Hub::default()))
}

fn to_studio(v: Value) {
    let h = hub().lock().unwrap();
    if let Some((_, tx)) = &h.studio {
        let _ = tx.send(v.to_string());
    }
}

/// เปิดพอร์ตรับอุปกรณ์ (ครั้งแรกครั้งเดียว) — คืนพอร์ต TCP
pub async fn ensure_server() -> Result<u16, String> {
    if let Some(p) = hub().lock().unwrap().port {
        return Ok(p);
    }
    let mut listener = None;
    for p in PORT_FIRST..=PORT_LAST {
        if let Ok(l) = TcpListener::bind(SocketAddr::from(([0, 0, 0, 0], p))).await {
            listener = Some(l);
            break;
        }
    }
    let listener = listener
        .ok_or_else(|| format!("พอร์ต {PORT_FIRST}–{PORT_LAST} ถูกใช้หมด — ปิดโปรแกรมอื่นที่ใช้พอร์ตนี้"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    {
        let mut h = hub().lock().unwrap();
        if let Some(p) = h.port {
            return Ok(p); // อีกงานเปิดไปก่อนแล้ว
        }
        h.port = Some(port);
    }
    tokio::spawn(async move {
        loop {
            let Ok((stream, peer)) = listener.accept().await else {
                tokio::time::sleep(Duration::from_millis(200)).await;
                continue;
            };
            tokio::spawn(device(stream, peer));
        }
    });
    // หาเครื่อง: ตอบอุปกรณ์ที่ broadcast ถาม (เปิดไม่ได้ = ใส่ IP ที่อุปกรณ์เองได้)
    if let Ok(sock) = UdpSocket::bind(SocketAddr::from(([0, 0, 0, 0], DISCOVERY_PORT))).await {
        tokio::spawn(async move {
            let mut buf = [0u8; 64];
            loop {
                let Ok((n, from)) = sock.recv_from(&mut buf).await else {
                    continue;
                };
                if buf[..n].starts_with(b"WEBMIX-HW?") {
                    let _ = sock
                        .send_to(format!("WEBMIX-HW {port}").as_bytes(), from)
                        .await;
                }
            }
        });
    }
    Ok(port)
}

/// ที่อยู่ของเครื่องนี้ทุกวง (เช่น ต่อทั้งสาย LAN และ Wi-Fi) — ให้ผู้ใช้เลือกใส่ในบอร์ดได้ถูกวง
/// หาโดยถามระบบว่าจะออกทางไหนไปยังวงส่วนตัวแต่ละแบบ (ไม่ส่งข้อมูลจริง)
pub fn lan_ips() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for to in [
        "8.8.8.8:80",
        "192.168.0.1:9",
        "192.168.1.1:9",
        "10.0.0.1:9",
        "172.16.0.1:9",
    ] {
        let ip = std::net::UdpSocket::bind("0.0.0.0:0")
            .ok()
            .and_then(|s| s.connect(to).ok().and_then(|_| s.local_addr().ok()))
            .map(|a| a.ip());
        if let Some(ip) = ip.filter(|ip| !ip.is_unspecified() && !ip.is_loopback()) {
            let ip = ip.to_string();
            if !out.contains(&ip) {
                out.push(ip);
            }
        }
    }
    out
}

async fn device(stream: TcpStream, peer: SocketAddr) {
    let _ = stream.set_nodelay(true);
    // บอร์ดต่อเข้ามาทางที่อยู่ไหนของเครื่องนี้ (วงสาย LAN หรือ Wi-Fi)
    let via = stream
        .local_addr()
        .map(|a| a.ip().to_string())
        .unwrap_or_default();
    let (rd, mut wr) = stream.into_split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let kill = Arc::new(Notify::new());
    let ip = peer.ip().to_string();
    let conn = {
        let mut h = hub().lock().unwrap();
        if h.devices.len() >= MAX_DEVICES {
            return;
        }
        h.next = h.next.wrapping_add(1).max(1);
        let id = h.next;
        h.devices.insert(
            id,
            Dev {
                tx,
                ip: ip.clone(),
                kill: kill.clone(),
            },
        );
        id
    };
    to_studio(json!({ "type": "hw-open", "conn": conn, "ip": ip, "via": via }));
    let writer = tokio::spawn(async move {
        while let Some(bytes) = rx.recv().await {
            if wr.write_all(&bytes).await.is_err() {
                break;
            }
        }
        let _ = wr.shutdown().await;
    });
    let mut reader = BufReader::new(rd);
    let mut buf = Vec::with_capacity(512);
    loop {
        buf.clear();
        let mut limited = (&mut reader).take(MAX_LINE as u64 + 1);
        let read = limited.read_until(b'\n', &mut buf);
        let n = tokio::select! {
            r = tokio::time::timeout(IDLE, read) => match r { Ok(Ok(n)) => n, _ => break },
            _ = kill.notified() => break,
        };
        if n == 0 || (buf.len() > MAX_LINE && buf.last() != Some(&b'\n')) {
            break;
        }
        let text = String::from_utf8_lossy(&buf);
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(text) {
            if v.is_object() {
                to_studio(json!({ "type": "hw", "conn": conn, "msg": v }));
            }
        }
    }
    // ปล่อยตัวส่งของอุปกรณ์ → ข้อความที่ค้าง (เช่น "forget") ส่งให้ครบก่อนปิด
    hub().lock().unwrap().devices.remove(&conn);
    if tokio::time::timeout(Duration::from_secs(2), writer)
        .await
        .is_err()
    {
        eprintln!("[hw {conn}] write timeout");
    }
    to_studio(json!({ "type": "hw-close", "conn": conn }));
}

fn send_to(conn: &Value, msg: &Value) {
    let mut line = msg.to_string().into_bytes();
    if line.len() > MAX_OUT {
        return;
    }
    line.push(b'\n');
    let h = hub().lock().unwrap();
    if conn.as_str() == Some("all") {
        for d in h.devices.values() {
            let _ = d.tx.send(line.clone());
        }
    } else if let Some(d) = conn.as_u64().and_then(|c| h.devices.get(&(c as u32))) {
        let _ = d.tx.send(line);
    }
}

/// ภาพ Return แบบไบนารีจากหน้า WebMix: [conn u32 BE][flags][JPEG] → บรรทัดหัว + ไบต์ดิบ
fn send_jpeg(data: &[u8]) {
    if data.len() < 6 || data.len() - 5 > MAX_OUT {
        return;
    }
    let conn = u32::from_be_bytes([data[0], data[1], data[2], data[3]]);
    let jpg = &data[5..];
    let mut out = format!(
        "{{\"t\":\"jpb\",\"n\":{},\"s\":{}}}\n",
        jpg.len(),
        data[4] & 1
    )
    .into_bytes();
    out.extend_from_slice(jpg);
    if let Some(d) = hub().lock().unwrap().devices.get(&conn) {
        let _ = d.tx.send(out);
    }
}

/// หน้า WebMix เชื่อมต่อที่ /hw — เชื่อมใหม่แทนที่ของเดิม (หน้าเดียวคุมอุปกรณ์)
pub async fn control(mut sink: Sink, mut source: Source) {
    let port = match ensure_server().await {
        Ok(p) => p,
        Err(e) => {
            let _ = sink
                .send(Message::Text(
                    json!({ "type": "hw-error", "message": e })
                        .to_string()
                        .into(),
                ))
                .await;
            return;
        }
    };
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let me = {
        let mut h = hub().lock().unwrap();
        h.studio_seq += 1;
        let me = h.studio_seq;
        let _ = tx.send(
            json!({ "type": "hw-ready", "port": port, "ip": crate::lanview::lan_ip().to_string(), "ips": lan_ips(), "bin": true })
                .to_string(),
        );
        for (c, d) in &h.devices {
            let _ = tx.send(json!({ "type": "hw-open", "conn": c, "ip": d.ip }).to_string());
        }
        h.studio = Some((me, tx));
        me
    };
    let writer = tokio::spawn(async move {
        while let Some(t) = rx.recv().await {
            if sink.send(Message::Text(t.into())).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });
    while let Some(m) = source.next().await {
        match m {
            Ok(Message::Text(text)) => {
                let Ok(v) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                match v.get("type").and_then(Value::as_str) {
                    Some("hw-send") => {
                        if let (Some(c), Some(msg)) = (v.get("conn"), v.get("msg")) {
                            send_to(c, msg);
                        }
                    }
                    Some("hw-kick") => {
                        if let Some(c) = v.get("conn").and_then(Value::as_u64) {
                            if let Some(d) = hub().lock().unwrap().devices.get(&(c as u32)) {
                                d.kill.notify_one();
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Message::Binary(data)) => send_jpeg(&data),
            Ok(Message::Close(_)) | Err(_) => break,
            _ => {}
        }
    }
    {
        let mut h = hub().lock().unwrap();
        if h.studio.as_ref().is_some_and(|(id, _)| *id == me) {
            h.studio = None;
        }
    }
    writer.abort();
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncBufReadExt;

    type Rx = SplitStream<WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>>;
    async fn next(rx: &mut Rx) -> Value {
        let m = tokio::time::timeout(Duration::from_secs(5), rx.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        serde_json::from_str::<Value>(m.to_text().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn relays_between_studio_and_device() {
        let cfg = crate::Config {
            hw_lan: true,
            ..Default::default()
        };
        let gw = crate::start(cfg).await.unwrap();
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/hw", gw.addr))
            .await
            .unwrap();
        let (mut ws_tx, mut ws_rx) = ws.split();
        let ready = next(&mut ws_rx).await;
        assert_eq!(ready["type"], "hw-ready");
        let port = ready["port"].as_u64().unwrap() as u16;

        // UDP discovery
        let u = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        u.send_to(b"WEBMIX-HW?", ("127.0.0.1", DISCOVERY_PORT))
            .await
            .unwrap();
        let mut b = [0u8; 64];
        let (n, _) = tokio::time::timeout(Duration::from_secs(3), u.recv_from(&mut b))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            std::str::from_utf8(&b[..n]).unwrap(),
            format!("WEBMIX-HW {port}")
        );

        // device → studio
        let dev = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (drd, mut dwr) = dev.into_split();
        let open = next(&mut ws_rx).await;
        assert_eq!(open["type"], "hw-open");
        let conn = open["conn"].as_u64().unwrap();
        dwr.write_all(b"{\"t\":\"hello\",\"id\":\"cyd-1\"}\nnot json\n")
            .await
            .unwrap();
        let hello = next(&mut ws_rx).await;
        assert_eq!(hello["type"], "hw");
        assert_eq!(hello["conn"].as_u64(), Some(conn));
        assert_eq!(hello["msg"]["id"], "cyd-1");

        // studio → device
        ws_tx
            .send(Message::Text(
                json!({ "type": "hw-send", "conn": conn, "msg": { "t": "tally", "s": "pgm" } })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let mut lines = BufReader::new(drd).lines();
        let line = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["s"], "pgm");
        assert_eq!(ready["bin"], true);

        // studio → device: ภาพไบนารี → บรรทัดหัว jpb + ไบต์ดิบ (มี \n ในภาพได้)
        let jpg: Vec<u8> = vec![0xFF, 0xD8, b'\n', 0x00, 0xFF, 0xD9];
        let mut pkt = (conn as u32).to_be_bytes().to_vec();
        pkt.push(1);
        pkt.extend_from_slice(&jpg);
        ws_tx.send(Message::Binary(pkt.into())).await.unwrap();
        let head = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let hv: Value = serde_json::from_str(&head).unwrap();
        assert_eq!(hv["t"], "jpb");
        assert_eq!(hv["n"], 6);
        assert_eq!(hv["s"], 1);
        let mut raw = vec![0u8; 6];
        tokio::time::timeout(Duration::from_secs(5), lines.get_mut().read_exact(&mut raw))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(raw, jpg);

        // kick → close event
        ws_tx
            .send(Message::Text(
                json!({ "type": "hw-kick", "conn": conn })
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let close = next(&mut ws_rx).await;
        assert_eq!(close["type"], "hw-close");
        assert!(
            tokio::time::timeout(Duration::from_secs(5), lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .is_none()
        );

        // an over-long line drops the device
        let mut dev2 = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        assert_eq!(next(&mut ws_rx).await["type"], "hw-open");
        dev2.write_all(&vec![b'x'; MAX_LINE + 10]).await.unwrap();
        assert_eq!(next(&mut ws_rx).await["type"], "hw-close");
    }

    #[tokio::test]
    async fn closed_without_hw_lan() {
        let gw = crate::start(crate::Config::default()).await.unwrap();
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/hw", gw.addr))
            .await
            .unwrap();
        let (_tx, mut rx) = ws.split();
        let m = tokio::time::timeout(Duration::from_secs(5), rx.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let v: Value = serde_json::from_str(m.to_text().unwrap()).unwrap();
        assert_eq!(v["type"], "hw-error");
    }
}
