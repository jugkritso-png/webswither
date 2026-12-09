//! ภาพ/เสียงของ Program ที่หน้า WebMix ส่งตรงเข้ามาในโปรเซส (แอปเดสก์ท็อป) — ปลายทาง NDI / OMT ใช้ตรง ๆ
//! ไม่ต้องเข้ารหัส H.264 แล้วถอดกลับ: เบาเครื่องกว่ามาก และดีเลย์แค่ ~1 เฟรม
//! ภาพเป็น UYVY 4:2:2 (หน้าเว็บแปลงด้วย GPU) · เสียงเป็น f32 สเตอริโอสลับช่อง

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone)]
pub enum Frame {
    Video {
        uyvy: Arc<Vec<u8>>,
        width: u32,
        height: u32,
    },
    Audio {
        samples: Arc<Vec<f32>>,
        rate: u32,
    },
}

static ENABLED: AtomicBool = AtomicBool::new(false);
static LAST_VIDEO_MS: AtomicU64 = AtomicU64::new(0);
static SUBS: Mutex<Vec<SyncSender<Frame>>> = Mutex::new(Vec::new());

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// หน้าเว็บจะส่งภาพ Program มาเอง (เรียกก่อนเริ่มปลายทาง) · ปิด = ปลายทางใหม่กลับไปใช้ ffmpeg
pub fn set_enabled(on: bool) {
    ENABLED.store(on, Ordering::SeqCst);
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::SeqCst)
}

/// มีภาพเข้ามาภายใน `ms` มิลลิวินาทีที่ผ่านมา
pub fn fresh(ms: u64) -> bool {
    now_ms().saturating_sub(LAST_VIDEO_MS.load(Ordering::Relaxed)) < ms
}

/// รับภาพ/เสียงต่อจากนี้ · คิวเต็ม (ผู้รับช้า) = ข้ามเฟรมนั้น ไม่หน่วงสะสม
pub fn subscribe() -> Receiver<Frame> {
    let (tx, rx) = sync_channel(4);
    SUBS.lock().unwrap().push(tx);
    rx
}

fn publish(f: Frame) {
    SUBS.lock()
        .unwrap()
        .retain(|s| !matches!(s.try_send(f.clone()), Err(TrySendError::Disconnected(_))));
}

pub fn push_video(uyvy: Vec<u8>, width: u32, height: u32) -> bool {
    if width == 0 || height == 0 || uyvy.len() != (width * height * 2) as usize {
        return false;
    }
    LAST_VIDEO_MS.store(now_ms(), Ordering::Relaxed);
    publish(Frame::Video {
        uyvy: Arc::new(uyvy),
        width,
        height,
    });
    true
}

pub fn push_audio(samples: Vec<f32>, rate: u32) {
    if !samples.is_empty() && rate > 0 {
        publish(Frame::Audio {
            samples: Arc::new(samples),
            rate,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fan_out_and_drop_when_full() {
        let a = subscribe();
        let b = subscribe();
        assert!(push_video(vec![0; 8], 2, 2));
        assert!(!push_video(vec![0; 7], 2, 2));
        push_audio(vec![0.5, -0.5], 48000);
        assert!(matches!(a.recv().unwrap(), Frame::Video { width: 2, .. }));
        assert!(matches!(
            a.recv().unwrap(),
            Frame::Audio { rate: 48000, .. }
        ));
        for _ in 0..10 {
            push_audio(vec![0.0; 2], 48000);
        }
        drop(a);
        push_audio(vec![0.0; 2], 48000);
        let mut n = 0;
        while b.try_recv().is_ok() {
            n += 1;
        }
        assert_eq!(n, 4, "full queue drops instead of blocking");
        assert!(fresh(5000));
    }
}
