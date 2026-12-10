//! ไลฟ์ / บันทึกอยู่: ไม่ให้ระบบลดความเร็วแอปเมื่อหน้าต่างถูกบัง / ย่อ / เครื่องว่าง
//! - macOS: กัน App Nap + ตัวจับเวลาแม่นยำ (NSProcessInfo activity: UserInitiated | LatencyCritical)
//! - Windows: ปิดโหมดประหยัดพลังงาน EcoQoS ของโปรเซส + ลำดับความสำคัญสูงกว่าปกติ
//! - Linux: ไม่มีกลไกแบบนี้ (ไม่ทำอะไร)
use std::sync::Mutex;

#[cfg(target_os = "macos")]
mod imp {
    use objc2::rc::Retained;
    use objc2::runtime::{NSObjectProtocol, ProtocolObject};
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};

    pub struct Token(Retained<ProtocolObject<dyn NSObjectProtocol>>);
    // SAFETY: โทเคนของ activity เป็นอ็อบเจกต์ทึบที่ไม่เปลี่ยนค่า — NSProcessInfo เรียกจากเธรดใดก็ได้
    unsafe impl Send for Token {}

    pub fn begin() -> Option<Token> {
        let reason = NSString::from_str("WebMix Pro: live / recording");
        let t = NSProcessInfo::processInfo().beginActivityWithOptions_reason(
            NSActivityOptions::UserInitiated | NSActivityOptions::LatencyCritical,
            &reason,
        );
        Some(Token(t))
    }
    pub fn end(t: Token) {
        // SAFETY: โทเคนมาจาก beginActivityWithOptions_reason และปิดครั้งเดียว
        unsafe { NSProcessInfo::processInfo().endActivity(&t.0) }
    }
}

#[cfg(windows)]
mod imp {
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, ProcessPowerThrottling, SetPriorityClass, SetProcessInformation,
        ABOVE_NORMAL_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS,
        PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        PROCESS_POWER_THROTTLING_STATE,
    };

    pub struct Token;

    // control = ตัดสินเอง (ไม่ให้ระบบเลือก) · state 0 = ไม่ลดความเร็ว · control 0 = กลับไปให้ระบบเลือกเหมือนเดิม
    fn eco(control: u32) {
        let s = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: control,
            StateMask: 0,
        };
        // SAFETY: โครงสร้างถูกต้องตามขนาด · ผิดพลาด (Windows เก่า) = ไม่มีผล
        unsafe {
            SetProcessInformation(
                GetCurrentProcess(),
                ProcessPowerThrottling,
                &s as *const _ as *const core::ffi::c_void,
                core::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
            );
        }
    }
    pub fn begin() -> Option<Token> {
        eco(PROCESS_POWER_THROTTLING_EXECUTION_SPEED);
        // SAFETY: เปลี่ยนลำดับความสำคัญของโปรเซสตัวเอง
        unsafe { SetPriorityClass(GetCurrentProcess(), ABOVE_NORMAL_PRIORITY_CLASS) };
        Some(Token)
    }
    pub fn end(_: Token) {
        eco(0);
        // SAFETY: เปลี่ยนลำดับความสำคัญของโปรเซสตัวเอง
        unsafe { SetPriorityClass(GetCurrentProcess(), NORMAL_PRIORITY_CLASS) };
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    pub struct Token;
    pub fn begin() -> Option<Token> {
        None
    }
    pub fn end(_: Token) {}
}

static ACTIVE: Mutex<Option<imp::Token>> = Mutex::new(None);

/// เริ่ม / เลิก “กำลังทำงานสำคัญ” — เรียกซ้ำได้ (ไม่ซ้อน)
pub fn set_active(on: bool) {
    let mut cur = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    if on && cur.is_none() {
        *cur = imp::begin();
    } else if !on {
        if let Some(t) = cur.take() {
            imp::end(t);
        }
    }
}

/// เปิดอยู่ไหม (สำหรับทดสอบ)
pub fn active() -> bool {
    ACTIVE.lock().map(|c| c.is_some()).unwrap_or(false)
}
